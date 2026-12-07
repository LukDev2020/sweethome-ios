import * as admin from "firebase-admin";

/**
 * Fair use of SOS SMS and voice calls (docs/pricing/PRICING.md): SMS fallback and voice
 * escalation are part of every plan, up to this much per protected person per calendar
 * month (UTC). Beyond it, repeat texts and later call rounds become push reminders.
 * Never blocked: the SOS itself, its push alerts, texts to emergency contacts when
 * nobody else can be reached (only a per-day ceiling, below), and the safety floor — each guardian's first fallback
 * text (push failed / no app) and first call of every SOS (see escalation.ts).
 *
 * Usage lives in sos_usage/{personId}_{YYYY-MM}: smsCount, voiceMinutes (and the
 * emergency-contact texts of the last day in sos_usage/{personId}_contacts).
 * A call reserves 1 minute when it is placed; the Twilio status callback settles it to
 * the billed minutes (rounded up, 0 when unanswered) — see settleVoiceCall.
 */
export const FAIR_USE = {
  smsPerMonth: 50,
  voiceMinutesPerMonth: 30,
} as const;

const db = admin.firestore();
const USAGE = "sos_usage";

/** "2026-11" — calendar month in UTC */
export function usageMonth(d: Date = new Date()): string {
  return d.toISOString().slice(0, 7);
}

function usageRef(personId: string, month: string) {
  return db.collection(USAGE).doc(`${personId}_${month}`);
}

/** Take `count` SMS from this month's allowance; false (nothing taken) if it would go over. */
export async function reserveSms(personId: string, count = 1, now: Date = new Date()): Promise<boolean> {
  const month = usageMonth(now);
  const ref = usageRef(personId, month);
  return db.runTransaction(async (tx) => {
    const used = Number((await tx.get(ref)).data()?.smsCount ?? 0);
    if (used + count > FAIR_USE.smsPerMonth) return false;
    tx.set(ref, {
      personId, month,
      smsCount: used + count,
      updatedAt: admin.firestore.Timestamp.now(),
    }, { merge: true });
    return true;
  });
}

/** Count SMS that are sent regardless of the cap (emergency contacts when there are no guardians). */
export async function recordSms(personId: string, count = 1, now: Date = new Date()): Promise<void> {
  const month = usageMonth(now);
  await usageRef(personId, month).set({
    personId, month,
    smsCount: admin.firestore.FieldValue.increment(count),
    updatedAt: admin.firestore.Timestamp.now(),
  }, { merge: true });
}

export interface VoiceReservation { personId: string; month: string }

/** Reserve one minute for a call about to be placed; null when the month's minutes are used up. */
export async function reserveVoiceMinute(personId: string, now: Date = new Date()): Promise<VoiceReservation | null> {
  const month = usageMonth(now);
  const ref = usageRef(personId, month);
  return db.runTransaction(async (tx) => {
    const used = Number((await tx.get(ref)).data()?.voiceMinutes ?? 0);
    if (used + 1 > FAIR_USE.voiceMinutesPerMonth) return null;
    tx.set(ref, {
      personId, month,
      voiceMinutes: used + 1,
      updatedAt: admin.firestore.Timestamp.now(),
    }, { merge: true });
    return { personId, month };
  });
}

/**
 * A minute for a call that must go out even past the allowance (the safety floor):
 * counted like any other, never refused.
 */
export async function forceVoiceMinute(personId: string, now: Date = new Date()): Promise<VoiceReservation> {
  const month = usageMonth(now);
  await usageRef(personId, month).set({
    personId, month,
    voiceMinutes: admin.firestore.FieldValue.increment(1),
    updatedAt: admin.firestore.Timestamp.now(),
  }, { merge: true });
  return { personId, month };
}

/** Give back a reservation whose call was never placed. */
export async function releaseVoiceMinute(r: VoiceReservation): Promise<void> {
  await usageRef(r.personId, r.month).set({
    voiceMinutes: admin.firestore.FieldValue.increment(-1),
    updatedAt: admin.firestore.Timestamp.now(),
  }, { merge: true });
}

// ---------------------------------------------------------------------------
// Texts to emergency contacts (no guardians): never under the monthly allowance, but
// at most CONTACT_SMS_PER_DAY in any 24 h per SOS owner — repeated SOS must not turn
// the contacts list into a way to flood a number with texts. Pushes and calls to
// guardians are never capped here.
// ---------------------------------------------------------------------------

/** 10 contacts × 3 separate emergencies in a day, with room to spare */
export const CONTACT_SMS_PER_DAY = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

interface ContactText { at: number; slot: string }

/** sos_usage/{personId}_contacts: the contact texts of the last 24 h (`slot` = one SOS target) */
const contactTextsRef = (personId: string) => db.collection(USAGE).doc(`${personId}_contacts`);

const recentTexts = (stored: unknown, nowMs: number): ContactText[] =>
  (Array.isArray(stored) ? stored : []).filter((e): e is ContactText =>
    !!e && typeof e.at === "number" && typeof e.slot === "string" && e.at > nowMs - DAY_MS);

/**
 * Take one text from the owner's rolling 24 h allowance for `slot` (an SOS target:
 * a retry of the same one takes nothing more); false when it is used up.
 */
export async function reserveContactSms(personId: string, slot: string, now: Date = new Date()): Promise<boolean> {
  const nowMs = now.getTime();
  const ref = contactTextsRef(personId);
  return db.runTransaction(async (tx) => {
    const recent = recentTexts((await tx.get(ref)).data()?.contactTexts, nowMs);
    if (recent.some((e) => e.slot === slot)) return true;
    if (recent.length >= CONTACT_SMS_PER_DAY) return false;
    tx.set(ref, {
      personId,
      contactTexts: [...recent, { at: nowMs, slot }],
      updatedAt: admin.firestore.Timestamp.now(),
    }, { merge: true });
    return true;
  });
}

/** Give back the text of `slot` (it was not sent). */
export async function releaseContactSms(personId: string, slot: string): Promise<void> {
  const ref = contactTextsRef(personId);
  await db.runTransaction(async (tx) => {
    const stored = (await tx.get(ref)).data()?.contactTexts;
    if (!Array.isArray(stored) || !stored.some((e) => e?.slot === slot)) return;
    tx.update(ref, { contactTexts: stored.filter((e) => e?.slot !== slot), updatedAt: admin.firestore.Timestamp.now() });
  });
}

/** Billed minutes of a finished call: answered calls round up, others are free. */
export function billedMinutes(status: string, durationSeconds: number): number {
  if (status !== "completed" || !(durationSeconds > 0)) return 0;
  return Math.ceil(durationSeconds / 60);
}

const FINAL_STATUSES = new Set(["completed", "busy", "failed", "no-answer", "canceled"]);

/**
 * Twilio status callback for a call placed with a reservation: replace the reserved
 * minute with the billed minutes. Settles each call once.
 */
export async function settleVoiceCall(callRecordId: string, status: string, durationSeconds: number): Promise<void> {
  if (!FINAL_STATUSES.has(status)) return;
  // voice_calls doc id: the call's token (older records: its CallSid)
  const callRef = db.collection("voice_calls").doc(callRecordId);
  await db.runTransaction(async (tx) => {
    const call = (await tx.get(callRef)).data();
    const r = call?.fairUse as VoiceReservation | undefined;
    if (!r || call?.fairUseSettled) return;
    const delta = billedMinutes(status, durationSeconds) - 1;
    if (delta !== 0) {
      tx.set(usageRef(r.personId, r.month), {
        voiceMinutes: admin.firestore.FieldValue.increment(delta),
        updatedAt: admin.firestore.Timestamp.now(),
      }, { merge: true });
    }
    tx.update(callRef, { fairUseSettled: true });
  });
}
