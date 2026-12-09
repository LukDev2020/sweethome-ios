/**
 * SOS texts and calls, one Cloud Task each (functions sendSosSms / placeSosCall in
 * src/tasks/index.ts). The escalation step claims a target ("pending"), hands it to
 * its queue, and only then marks it "queued" (if still pending: the task may have
 * finished already); the task records the outcome on the SOS (escalationSent[key] +
 * one escalation log entry).
 *
 *   sent / permanent failure (invalid number, unsubscribed…)  → recorded, done
 *   transient failure (Twilio 429 / 5xx / timeout)             → thrown: Cloud Tasks
 *     retries with backoff
 *   the queue's last attempt failed (anything at all)          → never thrown away:
 *     left "queued" for the delivery backstop (escalationDeliveryBackstop.ts), which
 *     hands it to the queue again (up to MAX_REDISPATCH times; then recorded failed)
 *   a create that timed out                                    → the retry first asks
 *     Twilio whether the text / call exists (services/twilioLookup.ts): never a
 *     second call to the same guardian, a second text only if Twilio can't be asked
 *     on the very last attempt
 *
 * The queues are rate-limited to what Twilio accepts (SOS_SMS / SOS_VOICE
 * _DISPATCH_PER_SECOND), so an earthquake's thousands of SOS queue up instead of
 * failing. Every task re-checks that the SOS is still open (not acknowledged, not
 * resolved) before texting or dialling — except an emergency-contact text of an SOS
 * the system closed (superseded / timed out): nobody else hears of that SOS. A call
 * placed just as someone pressed "I've got it" is hung up straight away.
 */
import * as admin from "firebase-admin";
import { sendSOSAlert } from "./fcm";
import { sendSOSSms, sendEmergencyContactSms } from "./sms";
import { placeVoiceCall, cancelCall, publicLinkBaseUrl } from "./twilio";
import { TransientSendError } from "./twilioErrors";
import {
  reserveSms, recordSms, reserveVoiceMinute, forceVoiceMinute, releaseVoiceMinute, reserveContactSms, releaseContactSms,
  CONTACT_SMS_PER_DAY,
} from "./fairUse";
import { createShareToken } from "./evidence";
import { userLang } from "./locale";
import { getDocsById } from "./batchRead";
import { dispatch } from "./taskDispatch";
import {
  sosRef, isActiveSOS, logLength, finishTarget, alertDetailsFor, markFairUseLimited, closedBySystem,
  DeliveryQueue, QueuedDelivery, QUEUED_STALE_MS, QUEUED_RETRY_MS, MAX_REDISPATCH, earlierCheckAt,
} from "./escalationStore";

const db = () => admin.firestore();

/** Matches MAX_CONTACTS in routes/emergencyContacts.ts */
export const MAX_EMERGENCY_CONTACTS = 10;

/** Retry policy of the sendSosSms queue (also used to tell the last attempt) */
export const SMS_RETRY = { maxAttempts: 5, minBackoffSeconds: 10, maxBackoffSeconds: 120 };
/** Retry policy of the placeSosCall queue: a call retried much later is no longer useful */
export const CALL_RETRY = { maxAttempts: 3, minBackoffSeconds: 15, maxBackoffSeconds: 60 };

export interface SosSmsTask {
  sosId: string;
  /** The escalationSent key this text settles */
  key: string;
  kind: "fallback" | "share" | "contact";
  /** Escalation log `hop` */
  hop: number;
  guardianId?: string;
  contactId?: string;
  /** share: include this guardian's own 48 h location link */
  withLink?: boolean;
  /** fallback: log channel when the text fails */
  failChannel?: string;
  /** When the step ran (ms): the fair-use month is counted at this time */
  at: number;
  /** How many times the delivery backstop handed this target over again (0 / absent: first time) */
  redispatch?: number;
}

export interface SosCallTask {
  sosId: string;
  key: string;
  guardianId: string;
  round: number;
  isLastRound: boolean;
  at: number;
  redispatch?: number;
}

export interface Attempt {
  /** No retry follows: a transient failure is recorded as failed instead of thrown */
  final: boolean;
}

const LAST: Attempt = { final: true };

/** Already settled by an earlier delivery of the same task. */
function settled(status: unknown): boolean {
  return status === true || status === "sent" || status === "failed" || status === "skipped";
}

// ---------------------------------------------------------------------------
// Dispatch (from the escalation step)
// ---------------------------------------------------------------------------

/** Cloud Tasks id of one hand-over (a backstop re-dispatch gets its own, so it is not de-duplicated away) */
export function deliveryTaskId(queue: DeliveryQueue, task: { sosId: string; key: string; redispatch?: number }): string {
  const n = task.redispatch ?? 0;
  return `${queue === "sendSosSms" ? "sms" : "call"}|${task.sosId}|${task.key}${n > 0 ? `|r${n}` : ""}`;
}

/** Hand the text to the SMS queue (or send it now, without one), then mark it queued. */
export async function queueSosSms(task: SosSmsTask): Promise<void> {
  await dispatch("sendSosSms", { ...task }, { id: deliveryTaskId("sendSosSms", task), dispatchDeadlineSeconds: 60 },
    () => handleSosSmsTask(task, LAST));
  await markQueued("sendSosSms", task);
}

/** Hand the call to the call queue (or call now, without one), then mark it queued. */
export async function queueSosCall(task: SosCallTask): Promise<void> {
  await dispatch("placeSosCall", { ...task }, { id: deliveryTaskId("placeSosCall", task), dispatchDeadlineSeconds: 60 },
    () => handleSosCallTask(task, LAST));
  await markQueued("placeSosCall", task);
}

/** Firestore keeps no `undefined`: the task as stored on the SOS */
function storable(task: SosSmsTask | SosCallTask): Record<string, unknown> {
  return JSON.parse(JSON.stringify(task)) as Record<string, unknown>;
}

/**
 * After the enqueue: "pending" → "queued", with the task kept for the backstop.
 * Only while still pending — the task (or the inline send) may already have recorded
 * the outcome, which must never be set back. Never throws: if this write fails the
 * target stays "pending" (a step runner re-claims a stale claim and the enqueue is
 * de-duplicated), and the task records its outcome either way.
 */
async function markQueued(queue: DeliveryQueue, task: SosSmsTask | SosCallTask, nowMs = Date.now()): Promise<void> {
  const ref = sosRef(task.sosId);
  try {
    await db().runTransaction(async (t) => {
      const d = (await t.get(ref)).data();
      if (!d || d.escalationSent?.[task.key] !== "pending") return;
      const rec: QueuedDelivery = { queue, task: storable(task), queuedAt: nowMs, redispatch: task.redispatch ?? 0 };
      t.update(ref, {
        [`escalationSent.${task.key}`]: "queued",
        [`escalationPending.${task.key}`]: admin.firestore.FieldValue.delete(),
        [`escalationQueued.${task.key}`]: rec,
        escalationDeliveryCheckAt: earlierCheckAt(d.escalationDeliveryCheckAt, nowMs + QUEUED_STALE_MS),
      });
    });
  } catch (error) {
    console.error(`[Escalation] ${task.sosId} ${task.key} handed to ${queue} but not marked queued:`, error);
  }
}

/** escalationQueued[key].checkSince: an attempt timed out (earliest such time kept). Never throws. */
async function noteUncertain(sosId: string, key: string, since: number): Promise<void> {
  const ref = sosRef(sosId);
  await db().runTransaction(async (t) => {
    const cur = (await t.get(ref)).data()?.escalationQueued?.[key]?.checkSince;
    if (typeof cur === "number" && cur <= since) return;
    t.update(ref, { [`escalationQueued.${key}.checkSince`]: since });
  }).catch((err) => console.warn(`[Escalation] ${sosId} ${key}: timed-out attempt not noted:`, err));
}

/** The timed-out attempt this target must look for before sending again, if any */
function checkSinceOf(sos: admin.firestore.DocumentData, key: string): number | undefined {
  const v = sos.escalationQueued?.[key]?.checkSince;
  return typeof v === "number" ? v : undefined;
}

// ---------------------------------------------------------------------------
// Queue entry points (src/tasks/index.ts): the last attempt never throws work away
// ---------------------------------------------------------------------------

/** One delivery of a sendSosSms task. `retryCount`: Cloud Tasks' retry count of this delivery. */
export async function runSosSmsTask(task: SosSmsTask, retryCount: number): Promise<void> {
  const lastFromQueue = retryCount >= SMS_RETRY.maxAttempts - 1;
  const final = lastFromQueue && (task.redispatch ?? 0) >= MAX_REDISPATCH;
  try {
    await handleSosSmsTask(task, { final });
  } catch (error) {
    if (!lastFromQueue) throw error; // Cloud Tasks retries with backoff
    await handOverAfterLastAttempt("sendSosSms", task, error, final);
  }
}

/** One delivery of a placeSosCall task. */
export async function runSosCallTask(task: SosCallTask, retryCount: number): Promise<void> {
  const lastFromQueue = retryCount >= CALL_RETRY.maxAttempts - 1;
  const final = lastFromQueue && (task.redispatch ?? 0) >= MAX_REDISPATCH;
  try {
    await handleSosCallTask(task, { final });
  } catch (error) {
    if (!lastFromQueue) throw error;
    await handOverAfterLastAttempt("placeSosCall", task, error, final);
  }
}

/** The escalation log entry of a target given up on */
export function failedEntry(queue: DeliveryQueue, task: Record<string, unknown>): Record<string, unknown> {
  if (queue === "placeSosCall") return { hop: 3, round: task.round ?? null, targetId: task.guardianId ?? null, channel: "voice_failed" };
  const targetId = task.kind === "contact" ? `contact:${task.contactId}` : task.guardianId ?? null;
  return { hop: task.hop ?? null, targetId, channel: task.kind === "fallback" ? task.failChannel ?? "failed" : "sms_failed" };
}

/**
 * The queue's last attempt of this task failed (Twilio, Firestore, anything). Not
 * thrown (Cloud Tasks would just drop it): the target is left "queued" for the
 * delivery backstop to hand over again in QUEUED_RETRY_MS — or, when the backstop
 * already did that MAX_REDISPATCH times, recorded as failed. Never throws.
 */
async function handOverAfterLastAttempt(
  queue: DeliveryQueue, task: SosSmsTask | SosCallTask, error: unknown, final: boolean,
): Promise<void> {
  const ref = sosRef(task.sosId);
  const nowMs = Date.now();
  console.error(`[Escalation] ${task.sosId} ${task.key}: last ${queue} attempt failed` +
    `${final ? "; recorded as failed" : "; left for the delivery backstop"}:`, (error as Error)?.message ?? error);
  try {
    if (final) {
      const sos = (await ref.get()).data();
      if (!sos || settled(sos.escalationSent?.[task.key])) return;
      await finishTarget(task.sosId, task.key, "failed", failedEntry(queue, storable(task)), logLength(sos));
      return;
    }
    await db().runTransaction(async (t) => {
      const d = (await t.get(ref)).data();
      if (!d || settled(d.escalationSent?.[task.key])) return;
      const prev = (d.escalationQueued?.[task.key] ?? {}) as Partial<QueuedDelivery>;
      const rec: QueuedDelivery = {
        queue,
        task: storable(task),
        queuedAt: typeof prev.queuedAt === "number" ? prev.queuedAt : nowMs,
        redispatch: task.redispatch ?? 0,
        retryAt: nowMs + QUEUED_RETRY_MS,
        ...(typeof prev.checkSince === "number" && { checkSince: prev.checkSince }),
      };
      t.update(ref, {
        [`escalationSent.${task.key}`]: "queued",
        [`escalationPending.${task.key}`]: admin.firestore.FieldValue.delete(),
        [`escalationQueued.${task.key}`]: rec,
        escalationDeliveryCheckAt: earlierCheckAt(d.escalationDeliveryCheckAt, rec.retryAt!),
      });
    });
  } catch (err) {
    // Still "queued" (or "pending") with its record: the backstop finds it when it is due
    console.error(`[Escalation] ${task.sosId} ${task.key}: could not hand back to the backstop:`, err);
  }
}

// ---------------------------------------------------------------------------
// SMS task
// ---------------------------------------------------------------------------

export async function handleSosSmsTask(task: SosSmsTask, attempt: Attempt = LAST): Promise<void> {
  const snap = await sosRef(task.sosId).get();
  const sos = snap.data();
  if (!sos || settled(sos.escalationSent?.[task.key])) return;
  if (!isActiveSOS(sos) && !(task.kind === "contact" && closedBySystem(sos))) {
    // Acknowledged or resolved while the text waited in the queue
    await finishTarget(task.sosId, task.key, "skipped", null, 0);
    return;
  }
  const personId = sos.protectedPersonId as string;
  const now = new Date(task.at);
  const len = logLength(sos);
  const dedupeSince = checkSinceOf(sos, task.key);
  const ids = [personId, ...(task.guardianId ? [task.guardianId] : [])];
  const users = await getDocsById("users", ids);
  const person = users.get(personId) ?? {};
  const personName: string = person.displayName || "Protected Person";

  if (task.kind === "contact") {
    await sendContactSms(task, personId, person, personName, now, len, attempt, dedupeSince);
    return;
  }

  const gid = task.guardianId!;
  // The guardian's only way to hear of this SOS (fallback) and not texted yet: past the allowance
  // (no floor for an SOS opened past the per-hour trigger limit: its pushes still went out)
  const floor = task.kind === "fallback" && !sos.escalationSms?.[gid] && sos.triggerLimited !== true;
  const reserved = await reserveSms(personId, 1, now);
  if (!reserved && !floor) {
    await markFairUseLimited(task.sosId);
    await finishTarget(task.sosId, task.key, "skipped", { hop: task.hop, targetId: gid, channel: "sms_fair_use_limit" }, len);
    return;
  }

  let share: { token: string; url: string } | null = null;
  let ok: boolean;
  try {
    // One link per recipient, and only for a guardian allowed to see the location
    share = task.kind === "share" && task.withLink ? await createEmergencyShare(personId, gid) : null;
    ok = await sendSOSSms(gid, personName, task.sosId, share?.url,
      { throwOnTransient: !attempt.final, recipient: users.get(gid) ?? {}, dedupeSince });
  } catch (error) {
    // Retried later: give the SMS back. A link that was not delivered is dropped —
    // unless the attempt timed out (the text, link included, may have arrived)
    if (reserved) await recordSms(personId, -1, now);
    await afterThrownSend(task.sosId, task.key, error, share);
    throw error;
  }
  if (reserved && !ok) await recordSms(personId, -1, now);
  if (!reserved && ok) await recordSms(personId, 1, now);
  // An undelivered link (SMS off or failed) must not stay usable
  if (!ok && share) await deleteShare(share.token);

  const channel = task.kind === "share"
    ? (!ok ? "sms_failed" : task.withLink ? "sms_link" : "sms_no_link")
    : (ok ? "sms_fallback" : task.failChannel ?? "failed");
  await finishTarget(task.sosId, task.key, ok ? "sent" : "failed", { hop: task.hop, targetId: gid, channel }, len,
    ok ? { [`escalationSms.${gid}`]: true } : {});
}

/** A send threw (to be retried): note a timed-out attempt, drop a link that surely was not delivered. */
async function afterThrownSend(
  sosId: string, key: string, error: unknown, share: { token: string } | null,
): Promise<void> {
  const since = error instanceof TransientSendError ? error.uncertainSince : undefined;
  if (typeof since === "number") await noteUncertain(sosId, key, since);
  else if (share) await deleteShare(share.token);
}

/**
 * Text one of the person's own emergency contacts (no guardians): outside the monthly
 * allowance, but at most CONTACT_SMS_PER_DAY a day per owner (fairUse.ts) — else
 * repeated SOS could text any number hundreds of times an hour.
 */
async function sendContactSms(
  task: SosSmsTask, ownerId: string, person: admin.firestore.DocumentData, personName: string,
  now: Date, len: number, attempt: Attempt, dedupeSince: number | undefined,
): Promise<void> {
  const contact = (await emergencyContactsOf(ownerId)).find((c) => c.id === task.contactId);
  const targetId = `contact:${task.contactId}`;
  if (!contact) {
    await finishTarget(task.sosId, task.key, "failed", { hop: task.hop, targetId, channel: "sms_failed" }, len);
    return;
  }
  const slot = `${task.sosId}|${task.key}`;
  if (!(await reserveContactSms(ownerId, slot, now))) {
    console.warn(`[Escalation] SOS ${task.sosId}: ${targetId} skipped — ${CONTACT_SMS_PER_DAY} contact texts in 24 h`);
    await finishTarget(task.sosId, task.key, "skipped", { hop: task.hop, targetId, channel: "sms_contact_daily_limit" }, len);
    return;
  }
  const share = await createEmergencyShare(ownerId);
  let ok: boolean;
  try {
    ok = await sendEmergencyContactSms(contact.phone, personName, userLang(person), share.url, ownerId,
      { throwOnTransient: !attempt.final, dedupeSince });
  } catch (error) {
    await releaseContactSms(ownerId, slot).catch((e) => console.warn("[Escalation] contact text not given back:", e));
    await afterThrownSend(task.sosId, task.key, error, share);
    throw error;
  }
  if (!ok) await releaseContactSms(ownerId, slot).catch((e) => console.warn("[Escalation] contact text not given back:", e));
  if (!ok) await deleteShare(share.token);
  if (ok) await recordSms(ownerId, 1, now);
  await finishTarget(task.sosId, task.key, ok ? "sent" : "failed",
    { hop: task.hop, targetId, channel: ok ? "sms_contact" : "sms_failed" }, len,
    ok ? { emergencyContactsNotified: admin.firestore.FieldValue.increment(1) } : {});
}

/**
 * The person's emergency contacts, with the limits the contacts API enforces (10,
 * phone-shaped, one entry per phone) re-applied in case the stored list did not come
 * through the API (or was saved before duplicates were dropped).
 */
export async function emergencyContactsOf(personId: string): Promise<{ id: string; phone: string }[]> {
  const contactsDoc = await db().collection("emergency_contacts").doc(personId).get();
  const stored: unknown = contactsDoc.exists ? contactsDoc.data()?.contacts : [];
  const seen = new Set<string>();
  return (Array.isArray(stored) ? stored : [])
    .filter((c): c is { id: string; phone: string } =>
      !!c && typeof c.id === "string" && c.id.length > 0
      && typeof c.phone === "string" && /^\+?[0-9 ()-]{3,32}$/.test(c.phone))
    // Digits only, as phoneKey in routes/emergencyContacts.ts
    .filter((c) => {
      const key = c.phone.replace(/[^0-9]/g, "");
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, MAX_EMERGENCY_CONTACTS);
}

// ---------------------------------------------------------------------------
// Call task
// ---------------------------------------------------------------------------

export async function handleSosCallTask(task: SosCallTask, attempt: Attempt = LAST): Promise<void> {
  const ref = sosRef(task.sosId);
  const sos = (await ref.get()).data();
  if (!sos || settled(sos.escalationSent?.[task.key])) return;
  // Stop ringing phones the moment someone acknowledges
  if (!isActiveSOS(sos)) {
    await finishTarget(task.sosId, task.key, "skipped", null, 0);
    return;
  }
  const personId = sos.protectedPersonId as string;
  const gid = task.guardianId;
  const now = new Date(task.at);
  const len = logLength(sos);
  const [users, link] = await Promise.all([
    getDocsById("users", [personId, gid]),
    db().collection("guardian_links").doc(`${gid}_${personId}`).get(),
  ]);
  const personName: string = users.get(personId)?.displayName || "Protected Person";
  const guardian = users.get(gid) ?? {};
  const remind = () => sendSOSAlert(gid, personName, task.sosId, alertDetailsFor(personId, sos, link.data()), guardian);
  const entry = { hop: 3, round: task.round, targetId: gid };

  // First round always rings (safety floor); later rounds within the allowance.
  // An SOS opened past the per-hour trigger limit has no floor (pushes instead).
  const reservation = (await reserveVoiceMinute(personId, now))
    ?? (task.round === 1 && sos.triggerLimited !== true ? await forceVoiceMinute(personId, now) : null);
  if (!reservation) {
    // Monthly call minutes used up: remind by push instead of calling
    await markFairUseLimited(task.sosId);
    await remind();
    await finishTarget(task.sosId, task.key, "sent", { ...entry, channel: "push_fair_use_limit" }, len);
    return;
  }

  let call;
  try {
    call = await placeVoiceCall(gid, task.sosId, personName, {
      round: task.round,
      isLastRound: task.isLastRound,
      fairUse: reservation,
      throwOnTransient: !attempt.final,
      recipient: guardian,
      dedupeSince: checkSinceOf(sos, task.key),
    });
  } catch (error) {
    await releaseVoiceMinute(reservation);
    const since = error instanceof TransientSendError ? error.uncertainSince : undefined;
    if (typeof since === "number") await noteUncertain(task.sosId, task.key, since);
    throw error; // Twilio busy: the queue retries this call
  }
  if (call.outcome === "unknown") {
    // The create timed out and Twilio could not be asked: the phone may be ringing.
    // Never dialled again (it would ring twice); the minute stays reserved, and a push
    // makes sure the guardian hears of it either way.
    await remind();
    await finishTarget(task.sosId, task.key, "sent",
      { ...entry, channel: "voice", callSid: null, unconfirmed: true }, len);
    return;
  }
  const callSid = call.callSid;
  if (!callSid) {
    await releaseVoiceMinute(reservation);
    // Twilio not configured, no number, or the call was refused: remind by push instead
    await remind();
  }
  await finishTarget(task.sosId, task.key, "sent",
    { ...entry, channel: callSid ? "voice" : "push_voice_unavailable", callSid: callSid ?? null }, len);

  // Acknowledged while we were dialling: hang up before the phone rings for nothing
  if (callSid && !isActiveSOS((await ref.get()).data())) await cancelCall(callSid, call.token);
}

// ---------------------------------------------------------------------------
// Emergency links
// ---------------------------------------------------------------------------

/**
 * Public 48 h emergency link. The token itself is never logged. A link sent to a
 * guardian names them (`recipientGuardianId`): it stops working when they lose
 * location access, and is deleted with their link.
 */
export async function createEmergencyShare(
  personId: string, recipientGuardianId?: string
): Promise<{ token: string; url: string }> {
  const token = await createShareToken({
    protectedPersonId: personId,
    createdBy: "system_escalation",
    expiresInHours: 48,
    ...(recipientGuardianId && { recipientGuardianId }),
  });
  return { token, url: `${publicLinkBaseUrl()}/v1/evidence/share/${token}` };
}

async function deleteShare(token: string): Promise<void> {
  await db().collection("evidence_shares").doc(token).delete()
    .catch((err) => console.warn("[Escalation] undelivered share link cleanup failed:", err));
}
