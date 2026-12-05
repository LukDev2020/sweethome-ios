/**
 * SOS texts and calls, one Cloud Task each (functions sendSosSms / placeSosCall in
 * src/tasks/index.ts). The escalation step claims a target, marks it "queued" and
 * hands it here; the task records the outcome on the SOS (escalationSent[key] +
 * one escalation log entry).
 *
 *   sent / permanent failure (invalid number, unsubscribed…)  → recorded, done
 *   transient failure (Twilio 429 / 5xx / timeout)             → thrown: Cloud Tasks
 *     retries with backoff; the last attempt records it as failed
 *
 * The queues are rate-limited to what Twilio accepts (SOS_SMS / SOS_VOICE
 * _DISPATCH_PER_SECOND), so an earthquake's thousands of SOS queue up instead of
 * failing. Every task re-checks that the SOS is still open (not acknowledged, not
 * resolved) before texting or dialling; a call placed just as someone pressed
 * "I've got it" is hung up straight away.
 */
import * as admin from "firebase-admin";
import { sendSOSAlert } from "./fcm";
import { sendSOSSms, sendEmergencyContactSms } from "./sms";
import { initiateVoiceCall, cancelCall, publicLinkBaseUrl } from "./twilio";
import { reserveSms, recordSms, reserveVoiceMinute, forceVoiceMinute, releaseVoiceMinute } from "./fairUse";
import { createShareToken } from "./evidence";
import { userLang } from "./locale";
import { getDocsById } from "./batchRead";
import { dispatch } from "./taskDispatch";
import {
  sosRef, isActiveSOS, logLength, finishTarget, alertDetailsFor, markFairUseLimited,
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
}

export interface SosCallTask {
  sosId: string;
  key: string;
  guardianId: string;
  round: number;
  isLastRound: boolean;
  at: number;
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

/** Mark the target queued and hand it to the SMS queue (or send now, without one). */
export async function queueSosSms(task: SosSmsTask): Promise<void> {
  await markQueued(task.sosId, task.key);
  await dispatch("sendSosSms", { ...task }, { id: `sms|${task.sosId}|${task.key}`, dispatchDeadlineSeconds: 60 },
    () => handleSosSmsTask(task, LAST));
}

/** Mark the target queued and hand it to the call queue (or call now, without one). */
export async function queueSosCall(task: SosCallTask): Promise<void> {
  await markQueued(task.sosId, task.key);
  await dispatch("placeSosCall", { ...task }, { id: `call|${task.sosId}|${task.key}`, dispatchDeadlineSeconds: 60 },
    () => handleSosCallTask(task, LAST));
}

async function markQueued(sosId: string, key: string): Promise<void> {
  await sosRef(sosId).update({
    [`escalationSent.${key}`]: "queued",
    [`escalationPending.${key}`]: admin.firestore.FieldValue.delete(),
  });
}

// ---------------------------------------------------------------------------
// SMS task
// ---------------------------------------------------------------------------

export async function handleSosSmsTask(task: SosSmsTask, attempt: Attempt = LAST): Promise<void> {
  const snap = await sosRef(task.sosId).get();
  const sos = snap.data();
  if (!sos || settled(sos.escalationSent?.[task.key])) return;
  if (!isActiveSOS(sos)) {
    // Acknowledged or resolved while the text waited in the queue
    await finishTarget(task.sosId, task.key, "skipped", null, 0);
    return;
  }
  const personId = sos.protectedPersonId as string;
  const now = new Date(task.at);
  const len = logLength(sos);
  const ids = [personId, ...(task.guardianId ? [task.guardianId] : [])];
  const users = await getDocsById("users", ids);
  const person = users.get(personId) ?? {};
  const personName: string = person.displayName || "Protected Person";

  if (task.kind === "contact") {
    await sendContactSms(task, personId, person, personName, now, len, attempt);
    return;
  }

  const gid = task.guardianId!;
  // The guardian's only way to hear of this SOS (fallback) and not texted yet: past the allowance
  const floor = task.kind === "fallback" && !sos.escalationSms?.[gid];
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
      { throwOnTransient: !attempt.final, recipient: users.get(gid) ?? {} });
  } catch (error) {
    // Retried later: give the SMS back and drop the link that was not delivered
    if (reserved) await recordSms(personId, -1, now);
    if (share) await deleteShare(share.token);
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

/** Text one of the person's own emergency contacts (no guardians): counted, never capped. */
async function sendContactSms(
  task: SosSmsTask, ownerId: string, person: admin.firestore.DocumentData, personName: string,
  now: Date, len: number, attempt: Attempt,
): Promise<void> {
  const contact = (await emergencyContactsOf(ownerId)).find((c) => c.id === task.contactId);
  const targetId = `contact:${task.contactId}`;
  if (!contact) {
    await finishTarget(task.sosId, task.key, "failed", { hop: task.hop, targetId, channel: "sms_failed" }, len);
    return;
  }
  const share = await createEmergencyShare(ownerId);
  let ok: boolean;
  try {
    ok = await sendEmergencyContactSms(contact.phone, personName, userLang(person), share.url, ownerId,
      { throwOnTransient: !attempt.final });
  } catch (error) {
    await deleteShare(share.token);
    throw error;
  }
  if (!ok) await deleteShare(share.token);
  if (ok) await recordSms(ownerId, 1, now);
  await finishTarget(task.sosId, task.key, ok ? "sent" : "failed",
    { hop: task.hop, targetId, channel: ok ? "sms_contact" : "sms_failed" }, len,
    ok ? { emergencyContactsNotified: admin.firestore.FieldValue.increment(1) } : {});
}

/**
 * The person's emergency contacts, with the limits the contacts API enforces (10,
 * phone-shaped) re-applied in case the stored list did not come through the API.
 */
export async function emergencyContactsOf(personId: string): Promise<{ id: string; phone: string }[]> {
  const contactsDoc = await db().collection("emergency_contacts").doc(personId).get();
  const stored: unknown = contactsDoc.exists ? contactsDoc.data()?.contacts : [];
  return (Array.isArray(stored) ? stored : [])
    .filter((c): c is { id: string; phone: string } =>
      !!c && typeof c.id === "string" && c.id.length > 0
      && typeof c.phone === "string" && /^\+?[0-9 ()-]{3,32}$/.test(c.phone))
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

  // First round always rings (safety floor); later rounds within the allowance
  const reservation = (await reserveVoiceMinute(personId, now))
    ?? (task.round === 1 ? await forceVoiceMinute(personId, now) : null);
  if (!reservation) {
    // Monthly call minutes used up: remind by push instead of calling
    await markFairUseLimited(task.sosId);
    await remind();
    await finishTarget(task.sosId, task.key, "sent", { ...entry, channel: "push_fair_use_limit" }, len);
    return;
  }

  let callSid: string | null;
  try {
    callSid = await initiateVoiceCall(gid, task.sosId, personName, {
      round: task.round,
      isLastRound: task.isLastRound,
      fairUse: reservation,
      throwOnTransient: !attempt.final,
      recipient: guardian,
    });
  } catch (error) {
    await releaseVoiceMinute(reservation);
    throw error; // Twilio busy: the queue retries this call
  }
  if (!callSid) {
    await releaseVoiceMinute(reservation);
    // Twilio not configured, no number, or the call was refused: remind by push instead
    await remind();
  }
  await finishTarget(task.sosId, task.key, "sent",
    { ...entry, channel: callSid ? "voice" : "push_voice_unavailable", callSid: callSid ?? null }, len);

  // Acknowledged while we were dialling: hang up before the phone rings for nothing
  if (callSid && !isActiveSOS((await ref.get()).data())) await cancelCall(callSid);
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
