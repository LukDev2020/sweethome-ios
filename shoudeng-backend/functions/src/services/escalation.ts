import * as admin from "firebase-admin";
import { crewResponsesFor } from "./crew";
import {
  sendSOSAlert,
  sendSOSAcknowledgedToGuardian,
  sendSOSAcknowledgedToProtected,
  SOSAlertDetails,
} from "./fcm";
import { sendSOSSms, sendEmergencyContactSms, hasAppInstalled } from "./sms";
import { initiateVoiceCall, publicLinkBaseUrl } from "./twilio";
import { reserveSms, recordSms, reserveVoiceMinute, forceVoiceMinute, releaseVoiceMinute } from "./fairUse";
import { createShareToken } from "./evidence";
import { localTime, onDutyAt } from "./localTime";
import { userLang } from "./locale";
import { toIso } from "./time";
import { sosVehicleExitOut } from "./autoTrips";
import { sameSyntheticWorld, sameWorldRecipients } from "./synthetic";

/** Matches MAX_CONTACTS in routes/emergencyContacts.ts */
const MAX_EMERGENCY_CONTACTS = 10;

const db = admin.firestore();

/**
 * SOS escalation as a durable state machine on the sos_events document.
 *
 *   hop1   +0s    push the on-duty guardian(s) (SMS if push fails)
 *   hop2   +30s   push every guardian (SMS if no app / push fails)
 *   voice1 +90s   phone call to every guardian ("press 1 = I'm handling it")
 *   share  +120s  SMS every guardian; those allowed to see location get their own 48 h link
 *   voice2 +210s  call again
 *   voice3 +330s  call again (last round) → "exhausted"
 *
 * The next step and its due time live on the document
 * (escalationNextStep / escalationNextAt). onSOSCreated drives the steps inline
 * while its instance is alive; the advanceEscalations scheduler (every minute)
 * picks up anything due — so a crashed or timed-out instance never loses the
 * escalation. Each step is claimed with a lease in a transaction, and each
 * (step, target) send is recorded, so a re-delivered trigger or a concurrent
 * scheduler run never double-calls anyone.
 *
 * Acknowledging (app button or keypad 1) freezes the machine.
 */

export type EscalationStep = "hop1" | "hop2" | "voice1" | "share" | "voice2" | "voice3";

export const ESCALATION_PLAN: { step: EscalationStep; offsetMs: number; state: string }[] = [
  { step: "hop1", offsetMs: 0, state: "hop1_notified" },
  { step: "hop2", offsetMs: 30_000, state: "hop2_allNotified" },
  { step: "voice1", offsetMs: 90_000, state: "hop3_voiceCalling" },
  { step: "share", offsetMs: 120_000, state: "hop4_shareSent" },
  { step: "voice2", offsetMs: 210_000, state: "hop3_voiceCalling" },
  { step: "voice3", offsetMs: 330_000, state: "hop3_voiceCalling" },
];
export const VOICE_ROUNDS = 3;
const LEASE_MS = 90_000;

export const RESOLUTIONS = [
  "guardianConfirmedSafe",
  "protectedCancelled",
  "responderHandled",
  "falseAlarm",
  "timeout",
] as const;
export type Resolution = typeof RESOLUTIONS[number];

function planIndex(step: string | null | undefined): number {
  return ESCALATION_PLAN.findIndex((p) => p.step === step);
}

/** Fields written on a new SOS so the scheduler can drive it even if onCreate never fires. */
export function initialEscalationFields(now: admin.firestore.Timestamp) {
  return {
    escalationState: "initiated",
    escalationNextStep: "hop1" as EscalationStep,
    escalationNextAt: now,
    escalationLeaseUntil: null,
    escalationSent: {} as Record<string, boolean>,
    escalationLog: [],
  };
}

function ts(ms: number) {
  return admin.firestore.Timestamp.fromMillis(ms);
}

function millis(v: unknown): number | null {
  const t = v as { toMillis?: () => number } | null;
  return t && typeof t.toMillis === "function" ? t.toMillis() : null;
}

interface SOSDoc {
  protectedPersonId: string;
  triggeredAt: admin.firestore.Timestamp;
  resolvedAt: admin.firestore.Timestamp | null;
  escalationState: string;
  escalationNextStep: EscalationStep | null;
  escalationNextAt: admin.firestore.Timestamp | null;
  escalationLeaseUntil: admin.firestore.Timestamp | null;
  escalationSent?: Record<string, boolean>;
  /** Guardians already texted about this SOS (any SMS step) */
  escalationSms?: Record<string, boolean>;
  latitude?: number | null;
  longitude?: number | null;
  batteryLevel?: number | null;
  acknowledgedBy?: string | null;
}

export interface AdvanceResult {
  ran: EscalationStep | null;
  /** When the next step is due (ms epoch), or null when the machine has stopped. */
  nextAt: number | null;
}

/**
 * Run the due step of one SOS, if any. Safe to call concurrently and repeatedly.
 */
export async function advanceEscalation(sosId: string, now: Date = new Date()): Promise<AdvanceResult> {
  const ref = db.collection("sos_events").doc(sosId);
  const nowMs = now.getTime();

  // 1. Claim the due step
  const claim = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) return { kind: "stop" as const };
    const d = snap.data() as SOSDoc;
    if (d.resolvedAt || d.escalationState === "frozen" || !d.escalationNextStep) {
      return { kind: "stop" as const };
    }
    const dueAt = millis(d.escalationNextAt) ?? nowMs;
    if (dueAt > nowMs) return { kind: "wait" as const, nextAt: dueAt };
    const leaseUntil = millis(d.escalationLeaseUntil);
    if (leaseUntil && leaseUntil > nowMs) return { kind: "wait" as const, nextAt: leaseUntil };
    tx.update(ref, { escalationLeaseUntil: ts(nowMs + LEASE_MS) });
    return { kind: "run" as const, step: d.escalationNextStep, data: d };
  });

  if (claim.kind === "stop") return { ran: null, nextAt: null };
  if (claim.kind === "wait") return { ran: null, nextAt: claim.nextAt };

  const { step, data } = claim;
  let stop = false;
  let stateOverride: string | null = null;
  try {
    const outcome = await runStep(sosId, step, data, now);
    stop = outcome.stop;
    stateOverride = outcome.state ?? null;
  } catch (err) {
    // Leave the lease to expire: the scheduler retries this step; per-target
    // markers prevent repeating sends that already went out.
    console.error(`[Escalation] ${sosId} step ${step} failed:`, err);
    return { ran: null, nextAt: nowMs + LEASE_MS };
  }

  // 2. Commit progress
  const idx = planIndex(step);
  const next = stop ? undefined : ESCALATION_PLAN[idx + 1];
  const triggeredMs = millis(data.triggeredAt) ?? nowMs;
  const nextAtMs = next ? Math.max(triggeredMs + next.offsetMs, nowMs + 5_000) : null;

  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const d = snap.data() as SOSDoc | undefined;
    const halted = !d || d.resolvedAt || d.escalationState === "frozen";
    const update: Record<string, unknown> = {
      escalationLeaseUntil: null,
      escalationNextStep: halted || !next ? null : next.step,
      escalationNextAt: halted || nextAtMs === null ? null : ts(nextAtMs),
    };
    if (!halted) {
      update.escalationState = stateOverride ?? (next ? ESCALATION_PLAN[idx].state : "exhausted");
    }
    tx.update(ref, update);
    return { ran: step, nextAt: halted ? null : nextAtMs };
  });
}

// ---------------------------------------------------------------------------
// Steps
// ---------------------------------------------------------------------------

interface StepOutcome { stop: boolean; state?: string }

/**
 * Who an SOS escalates to. Only guardians in the person's world: a bot's drill never
 * pushes, texts or calls a real person, and a real SOS never goes to a bot (with no
 * real guardian left it goes to the emergency contacts, as with no guardian at all).
 */
async function activeGuardianIds(personId: string): Promise<string[]> {
  return [...(await activeGuardianLinks(personId)).keys()];
}

/**
 * The same guardians, each with their link (for what they may see: location and
 * battery follow the link's permissions, read at send time — never from a snapshot).
 */
export async function activeGuardianLinks(
  personId: string, label = "SOS escalation"
): Promise<Map<string, admin.firestore.DocumentData>> {
  const links = await db
    .collection("guardian_links")
    .where("protectedPersonId", "==", personId)
    .where("status", "==", "active")
    .get();
  const ok = new Set(sameWorldRecipients(personId, links.docs.map((d) => d.data().guardianId as string), label));
  const out = new Map<string, admin.firestore.DocumentData>();
  for (const d of links.docs) {
    const gid = d.data().guardianId as string;
    if (ok.has(gid) && !out.has(gid)) out.set(gid, d.data());
  }
  return out;
}

/**
 * Whether this guardian link may see the person's location (opt-out: only an explicit
 * `canSeeLocation: false` hides it). Applies during an SOS too: a guardian the person
 * hid her location from still gets the SOS, but never where she is.
 */
export function linkSeesLocation(link: admin.firestore.DocumentData | undefined | null): boolean {
  return link?.permissions?.canSeeLocation !== false;
}

/** Whether this guardian link may see the person's battery (opt-out, like location). */
export function linkSeesBattery(link: admin.firestore.DocumentData | undefined | null): boolean {
  return link?.permissions?.canSeeBattery !== false;
}

/** Guardians on duty right now in the protected person's local time. */
export async function onDutyGuardians(
  personId: string,
  guardianIds: string[],
  personTimeZone: string | null | undefined,
  now: Date
): Promise<string[]> {
  const t = localTime(now, personTimeZone);
  const slotsOf = await dutySlotsByGuardian(personId);
  // No schedule = always on duty
  return guardianIds.filter((gid) => {
    const slots = slotsOf.get(gid) ?? [];
    return slots.length === 0 || onDutyAt(slots, t);
  });
}

export interface DutySlotDoc { startHour: number; endHour: number; dayOfWeek: number; [key: string]: unknown }

/** Every active duty slot for this person, by guardian: one query for all guardians. */
export async function dutySlotsByGuardian(personId: string): Promise<Map<string, DutySlotDoc[]>> {
  const schedules = await db
    .collection("duty_schedules")
    .where("protectedPersonId", "==", personId)
    .where("isActive", "==", true)
    .get();
  const byGuardian = new Map<string, DutySlotDoc[]>();
  for (const d of schedules.docs) {
    const slot = d.data() as DutySlotDoc;
    const gid = slot.guardianId as string | undefined;
    if (!gid) continue;
    byGuardian.set(gid, [...(byGuardian.get(gid) ?? []), slot]);
  }
  return byGuardian;
}

async function logEntry(sosId: string, entry: Record<string, unknown>, sentKey?: string) {
  const update: Record<string, unknown> = {
    escalationLog: admin.firestore.FieldValue.arrayUnion({
      sentAt: admin.firestore.Timestamp.now(),
      deliveredAt: null,
      readAt: null,
      respondedAt: null,
      response: null,
      ...entry,
    }),
  };
  if (sentKey) update[`escalationSent.${sentKey}`] = true;
  await db.collection("sos_events").doc(sosId).update(update);
}

/**
 * An SOS SMS within the person's monthly fair-use allowance. null = allowance used up
 * (the guardian still got the push); a send that fails gives its SMS back.
 *
 * `floor`: the guardian's only way to hear of this SOS (their push failed or they have
 * no app) and they haven't been texted about it yet — sent even past the allowance,
 * and counted. A monthly cap must never be the reason nobody hears of an SOS.
 */
async function fairUseSms(
  sosId: string, personId: string, gid: string, now: Date, send: () => Promise<boolean>,
  floor = false,
): Promise<boolean | null> {
  const reserved = await reserveSms(personId, 1, now);
  if (!reserved && !floor) {
    await markFairUseLimited(sosId);
    return null;
  }
  const ok = await send();
  if (reserved && !ok) await recordSms(personId, -1, now);
  if (!reserved && ok) await recordSms(personId, 1, now);
  if (ok) {
    await db.collection("sos_events").doc(sosId).update({ [`escalationSms.${gid}`]: true });
  }
  return ok;
}

async function markFairUseLimited(sosId: string) {
  await db.collection("sos_events").doc(sosId).update({ fairUseLimited: true });
}

async function stillActive(sosId: string): Promise<boolean> {
  const d = (await db.collection("sos_events").doc(sosId).get()).data();
  return !!d && !d.resolvedAt && d.escalationState !== "frozen";
}

async function runStep(sosId: string, step: EscalationStep, sos: SOSDoc, now: Date): Promise<StepOutcome> {
  const personId = sos.protectedPersonId;
  const userDoc = await db.collection("users").doc(personId).get();
  const user = userDoc.data() ?? {};
  const personName: string = user.displayName || "Protected Person";
  const sent = sos.escalationSent ?? {};
  const texted = sos.escalationSms ?? {};
  const links = await activeGuardianLinks(personId);
  const guardianIds = [...links.keys()];
  // Each guardian's alert carries only what their link lets them see
  const alertDetails = (gid: string): SOSAlertDetails => {
    const link = links.get(gid);
    const locate = linkSeesLocation(link);
    return {
      protectedPersonId: personId,
      batteryLevel: linkSeesBattery(link) ? sos.batteryLevel ?? null : null,
      latitude: locate ? sos.latitude ?? null : null,
      longitude: locate ? sos.longitude ?? null : null,
    };
  };

  if (guardianIds.length === 0) {
    if (step !== "hop1") return { stop: true };
    return notifyWithoutGuardians(sosId, personId, personName, user, sent, now);
  }

  switch (step) {
    case "hop1": {
      const onDuty = await onDutyGuardians(personId, guardianIds, user.timeZone, now);
      const targets = onDuty.length > 0 ? onDuty : guardianIds;
      for (const gid of targets) {
        const key = `hop1:${gid}`;
        if (sent[key]) continue;
        const push = await sendSOSAlert(gid, personName, sosId, alertDetails(gid));
        let channel = "push";
        if (push.allFailed) {
          const ok = await fairUseSms(sosId, personId, gid, now,
            () => sendSOSSms(gid, personName, sosId), !texted[gid]);
          if (ok) texted[gid] = true;
          channel = ok === null ? "sms_fair_use_limit" : ok ? "sms_fallback" : "failed";
        }
        await logEntry(sosId, { hop: 1, targetId: gid, channel }, key);
      }
      return { stop: false };
    }
    case "hop2": {
      for (const gid of guardianIds) {
        const key = `hop2:${gid}`;
        if (sent[key]) continue;
        const push = await sendSOSAlert(gid, personName, sosId, alertDetails(gid));
        let channel = "push";
        const hasApp = await hasAppInstalled(gid);
        if (!hasApp || push.allFailed) {
          const ok = await fairUseSms(sosId, personId, gid, now,
            () => sendSOSSms(gid, personName, sosId), !texted[gid]);
          if (ok) texted[gid] = true;
          channel = ok === null ? "sms_fair_use_limit" : ok ? "sms_fallback" : hasApp ? "push_failed" : "sms_failed";
        }
        await logEntry(sosId, { hop: 2, targetId: gid, channel }, key);
      }
      return { stop: false };
    }
    case "voice1":
    case "voice2":
    case "voice3": {
      const round = Number(step.slice(5));
      for (const gid of guardianIds) {
        const key = `${step}:${gid}`;
        if (sent[key]) continue;
        // Stop ringing phones the moment someone acknowledges
        if (!(await stillActive(sosId))) return { stop: true };
        // First round always rings (safety floor); later rounds within the allowance
        const reservation = (await reserveVoiceMinute(personId, now))
          ?? (round === 1 ? await forceVoiceMinute(personId, now) : null);
        if (!reservation) {
          // Monthly call minutes used up: remind by push instead of calling
          await markFairUseLimited(sosId);
          await sendSOSAlert(gid, personName, sosId, alertDetails(gid));
          await logEntry(sosId, { hop: 3, round, targetId: gid, channel: "push_fair_use_limit" }, key);
          continue;
        }
        const callSid = await initiateVoiceCall(gid, sosId, personName, {
          round,
          isLastRound: round === VOICE_ROUNDS,
          fairUse: reservation,
        });
        if (!callSid) {
          await releaseVoiceMinute(reservation);
          // Twilio not configured or the call failed: remind by push instead
          await sendSOSAlert(gid, personName, sosId, alertDetails(gid));
        }
        await logEntry(sosId, {
          hop: 3,
          round,
          targetId: gid,
          channel: callSid ? "voice" : "push_voice_unavailable",
          callSid: callSid ?? null,
        }, key);
      }
      return { stop: false };
    }
    case "share": {
      if (sent["share:link"]) return { stop: false };
      for (const gid of guardianIds) {
        const key = `share:${gid}`;
        if (sent[key]) continue;
        // One link per recipient, and only for a guardian allowed to see the location;
        // the others are texted about the SOS without a link
        const withLink = linkSeesLocation(links.get(gid));
        const ok = await fairUseSms(sosId, personId, gid, now, async () => {
          const share = withLink ? await createEmergencyShare(personId, gid) : null;
          const delivered = await sendSOSSms(gid, personName, sosId, share?.url);
          // An undelivered link (SMS off or failed) must not stay usable
          if (!delivered && share) await deleteShare(share.token);
          return delivered;
        });
        await logEntry(sosId, {
          hop: 4, targetId: gid,
          channel: ok === null ? "sms_fair_use_limit" : !ok ? "sms_failed" : withLink ? "sms_link" : "sms_no_link",
        }, key);
      }
      await db.collection("sos_events").doc(sosId).update({
        shareLinkSentAt: admin.firestore.Timestamp.now(),
        "escalationSent.share:link": true,
      });
      return { stop: false };
    }
  }
}

/**
 * Public 48 h emergency link. The token itself is never logged. A link sent to a
 * guardian names them (`recipientGuardianId`): it stops working when they lose
 * location access, and is deleted with their link.
 */
async function createEmergencyShare(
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

async function createEmergencyShareUrl(personId: string): Promise<string> {
  return (await createEmergencyShare(personId)).url;
}

async function deleteShare(token: string): Promise<void> {
  await db.collection("evidence_shares").doc(token).delete()
    .catch((err) => console.warn("[Escalation] undelivered share link cleanup failed:", err));
}

/**
 * Nobody to escalate to: text the user's personal emergency contacts (with the
 * emergency link) and mark the SOS so the app tells the user to call the local
 * emergency number instead of claiming "family notified".
 */
async function notifyWithoutGuardians(
  sosId: string,
  personId: string,
  personName: string,
  user: admin.firestore.DocumentData,
  sent: Record<string, boolean>,
  now: Date,
): Promise<StepOutcome> {
  const contactsDoc = await db.collection("emergency_contacts").doc(personId).get();
  // Same limits the contacts API enforces (10, phone-shaped), re-applied here in
  // case the stored list did not come through the API
  const stored: unknown = contactsDoc.exists ? contactsDoc.data()?.contacts : [];
  const contacts = (Array.isArray(stored) ? stored : [])
    .filter((c): c is { id: string; phone: string } =>
      !!c && typeof c.id === "string" && c.id.length > 0
      && typeof c.phone === "string" && /^\+?[0-9 ()-]{3,32}$/.test(c.phone))
    .slice(0, MAX_EMERGENCY_CONTACTS);
  let texted = 0;
  if (contacts.length > 0) {
    const url = await createEmergencyShareUrl(personId);
    for (const c of contacts) {
      const key = `contact:${c.id}`;
      if (sent[key]) { texted++; continue; }
      // The only way anyone hears of this SOS: counted, never capped
      const ok = await sendEmergencyContactSms(c.phone, personName, userLang(user), url, personId);
      if (ok) {
        texted++;
        await recordSms(personId, 1, now);
      }
      await logEntry(sosId, { hop: 1, targetId: `contact:${c.id}`, channel: ok ? "sms_contact" : "sms_failed" }, key);
    }
  }
  await db.collection("sos_events").doc(sosId).update({
    noGuardians: true,
    emergencyContactsNotified: texted,
  });
  console.warn(`[Escalation] SOS ${sosId}: no guardians; texted ${texted} emergency contact(s)`);
  return { stop: true, state: "no_guardians" };
}

// ---------------------------------------------------------------------------
// Acknowledge ("I've got it" / keypad 1)
// ---------------------------------------------------------------------------

export type AckResult =
  | { status: "acknowledged"; acknowledgedBy: string; alreadyAcknowledged: boolean }
  | { status: "not_found" | "resolved" | "forbidden" };

export async function acknowledgeSOS(
  sosId: string,
  guardianId: string,
  via: "app" | "voice" | "push_action"
): Promise<AckResult> {
  const ref = db.collection("sos_events").doc(sosId);

  const result = await db.runTransaction(async (tx): Promise<AckResult & { personId?: string }> => {
    const snap = await tx.get(ref);
    if (!snap.exists) return { status: "not_found" };
    const d = snap.data()!;
    if (d.resolvedAt) return { status: "resolved" };
    const link = await tx.get(db.collection("guardian_links").doc(`${guardianId}_${d.protectedPersonId}`));
    if (!link.exists || link.data()?.status !== "active") return { status: "forbidden" };
    // A bot can never stop a real person's escalation (nor a real user a bot's drill)
    if (!sameSyntheticWorld(guardianId, d.protectedPersonId)) return { status: "forbidden" };
    if (d.acknowledgedBy) {
      return { status: "acknowledged", acknowledgedBy: d.acknowledgedBy, alreadyAcknowledged: true };
    }
    const now = admin.firestore.Timestamp.now();
    tx.update(ref, {
      escalationState: "frozen",
      acknowledgedBy: guardianId,
      acknowledgedAt: now,
      acknowledgedVia: via,
      escalationNextStep: null,
      escalationNextAt: null,
      escalationLeaseUntil: null,
      escalationLog: admin.firestore.FieldValue.arrayUnion({
        hop: "ack",
        targetId: guardianId,
        sentAt: now,
        respondedAt: now,
        response: `acknowledged_${via}`,
      }),
    });
    return { status: "acknowledged", acknowledgedBy: guardianId, alreadyAcknowledged: false, personId: d.protectedPersonId };
  });

  if (result.status === "acknowledged" && !result.alreadyAcknowledged && result.personId) {
    const personId = result.personId;
    try {
      const [guardianDoc, personDoc] = await Promise.all([
        db.collection("users").doc(guardianId).get(),
        db.collection("users").doc(personId).get(),
      ]);
      const guardianName = guardianDoc.data()?.displayName || "Guardian";
      const personName = personDoc.data()?.displayName || "";
      await db.collection("timeline_entries").add({
        userId: personId,
        timestamp: admin.firestore.Timestamp.now(),
        type: "guardianAlert",
        description: `${guardianName} is handling the SOS`,
        detail: via,
      });
      const others = (await activeGuardianIds(personId)).filter((g) => g !== guardianId);
      await Promise.all([
        ...others.map((g) => sendSOSAcknowledgedToGuardian(g, guardianName, personName, sosId, personId)),
        sendSOSAcknowledgedToProtected(personId, guardianName, sosId),
      ]);
    } catch (err) {
      console.error(`[Escalation] ack notifications for ${sosId} failed:`, err);
    }
  }
  if (result.status === "acknowledged") {
    return { status: "acknowledged", acknowledgedBy: result.acknowledgedBy, alreadyAcknowledged: result.alreadyAcknowledged };
  }
  return { status: result.status };
}

// ---------------------------------------------------------------------------
// Read model shared by the guardian + protected views
// ---------------------------------------------------------------------------

export interface SOSStatus {
  sosEventId: string;
  protectedPersonId: string;
  personName: string;
  triggeredAt: string | null;
  triggerMethod: string | null;
  latitude: number | null;
  longitude: number | null;
  batteryLevel: number | null;
  escalationState: string;
  nextStep: string | null;
  nextStepAt: string | null;
  guardiansNotified: number;
  /** Which guardians a push or SMS actually reached (the SOS screen shows each) */
  notifiedGuardianIds: string[];
  callsPlaced: number;
  shareLinkSent: boolean;
  noGuardians: boolean;
  emergencyContactsNotified: number;
  acknowledgedBy: string | null;
  acknowledgedByName: string | null;
  acknowledgedAt: string | null;
  elapsedSeconds: number;
  /** Live position updated during the SOS (null before the first update) */
  locationUpdatedAt: string | null;
  /** Thinned path since the SOS started */
  trail: { latitude: number; longitude: number; at: string }[];
  /** Where the person said they are heading, if they shared a route */
  route: { name: string; latitude: number; longitude: number; mode: string; sharedAt: string } | null;
  /** Rider crews: how many crew mates were alerted, and who answered */
  crewNotified: number;
  crewResponses: { memberId: string; name: string; response: string; at: string | null; distanceM: number | null }[];
  /**
   * Where the person last got out of a vehicle before the SOS (automatic trips).
   * Absent when there is none or this guardian may not see the person's location.
   */
  lastVehicleExit?: NonNullable<ReturnType<typeof sosVehicleExitOut>>;
}

export async function sosStatus(
  doc: admin.firestore.DocumentSnapshot,
  now: Date = new Date()
): Promise<SOSStatus> {
  const d = doc.data()!;
  const log: { hop?: unknown; targetId?: string; channel?: string }[] = d.escalationLog ?? [];
  const notified = new Set(
    log.filter((e) => (e.hop === 1 || e.hop === 2) && e.channel && !String(e.channel).includes("failed"))
      .map((e) => e.targetId)
  );
  const [personDoc, ackDoc] = await Promise.all([
    db.collection("users").doc(d.protectedPersonId).get(),
    d.acknowledgedBy ? db.collection("users").doc(d.acknowledgedBy).get() : Promise.resolve(null),
  ]);
  const triggered = millis(d.triggeredAt);
  return {
    sosEventId: doc.id,
    protectedPersonId: d.protectedPersonId,
    personName: personDoc.data()?.displayName ?? "",
    triggeredAt: toIso(d.triggeredAt),
    triggerMethod: d.triggerMethod ?? null,
    latitude: typeof d.latitude === "number" ? d.latitude : null,
    longitude: typeof d.longitude === "number" ? d.longitude : null,
    batteryLevel: typeof d.batteryLevel === "number" ? d.batteryLevel : null,
    escalationState: d.escalationState ?? "initiated",
    nextStep: d.escalationNextStep ?? null,
    nextStepAt: toIso(d.escalationNextAt),
    guardiansNotified: [...notified].filter((t) => t && !String(t).startsWith("contact:")).length,
    notifiedGuardianIds: [...notified].filter((t): t is string => !!t && !String(t).startsWith("contact:")),
    callsPlaced: log.filter((e) => e.hop === 3 && e.channel === "voice").length,
    shareLinkSent: !!d.shareLinkSentAt,
    noGuardians: d.noGuardians === true,
    emergencyContactsNotified: d.emergencyContactsNotified ?? 0,
    acknowledgedBy: d.acknowledgedBy ?? null,
    acknowledgedByName: ackDoc?.data()?.displayName ?? null,
    acknowledgedAt: toIso(d.acknowledgedAt),
    elapsedSeconds: triggered ? Math.max(0, Math.round((now.getTime() - triggered) / 1000)) : 0,
    locationUpdatedAt: toIso(d.locationUpdatedAt),
    trail: Array.isArray(d.trail) ? d.trail : [],
    route: d.route ?? null,
    crewNotified: Array.isArray(d.crewNotified) ? d.crewNotified.length : 0,
    crewResponses: d.crewResponses ? await crewResponsesFor(d) : [],
    ...withVehicleExit(d.lastVehicleExit),
  };
}

/**
 * What a guardian may see of an SOS. Every guardian-facing SOS payload goes through
 * this: without location access there are no coordinates, trail, destination or
 * vehicle exit; without battery access no battery. The SOS itself (who, when,
 * escalation, who is handling it) is always shown. Returns a filtered copy.
 */
export function sosFor(link: admin.firestore.DocumentData | undefined | null, sos: SOSStatus): SOSStatus {
  const out: SOSStatus = { ...sos };
  if (!linkSeesLocation(link)) {
    out.latitude = null;
    out.longitude = null;
    out.trail = [];
    out.route = null;
    delete out.lastVehicleExit;
  }
  if (!linkSeesBattery(link)) out.batteryLevel = null;
  return out;
}

/** `lastVehicleExit` only when the SOS has one (older clients never saw the key) */
function withVehicleExit(v: unknown): Pick<SOSStatus, "lastVehicleExit"> {
  const exit = sosVehicleExitOut(v);
  return exit ? { lastVehicleExit: exit } : {};
}

/** The person's unresolved SOS, newest first (there should be at most one). */
export async function activeSOSDoc(personId: string): Promise<admin.firestore.DocumentSnapshot | null> {
  const snap = await db
    .collection("sos_events")
    .where("protectedPersonId", "==", personId)
    .where("resolvedAt", "==", null)
    .get();
  if (snap.empty) return null;
  return [...snap.docs].sort((a, b) => (millis(b.data().triggeredAt) ?? 0) - (millis(a.data().triggeredAt) ?? 0))[0];
}

/**
 * Drive steps inline while this function instance is alive (precise timing on
 * the happy path). The scheduler covers anything this misses.
 */
export async function runEscalationInline(
  sosId: string,
  budgetMs: number,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms))
): Promise<void> {
  const deadline = Date.now() + budgetMs;
  for (;;) {
    const r = await advanceEscalation(sosId, new Date());
    if (r.nextAt === null) return;
    const wait = r.nextAt - Date.now();
    if (Date.now() + Math.max(wait, 0) > deadline) return; // hand over to the scheduler
    if (wait > 0) await sleep(wait);
  }
}

/** Scheduler body: advance every unresolved SOS whose next step is due. */
export async function advanceDueEscalations(now: Date = new Date()): Promise<number> {
  const due = await db
    .collection("sos_events")
    .where("resolvedAt", "==", null)
    .where("escalationNextAt", "<=", admin.firestore.Timestamp.fromDate(now))
    .limit(50)
    .get();
  // Each SOS on its own: one slow Twilio call must not hold up the others
  const counts = await Promise.all(due.docs.map(async (doc) => {
    let n = 0;
    try {
      // A single scheduler tick may need to catch up several overdue steps
      for (let i = 0; i < ESCALATION_PLAN.length; i++) {
        const r = await advanceEscalation(doc.id, now);
        if (r.ran) n++;
        if (!r.ran || r.nextAt === null || r.nextAt > now.getTime()) break;
      }
    } catch (err) {
      console.error(`[Escalation] scheduler failed for ${doc.id}:`, err);
    }
    return n;
  }));
  const ran = counts.reduce((a, b) => a + b, 0);
  return ran;
}
