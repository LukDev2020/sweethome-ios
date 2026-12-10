import { onSchedule } from "firebase-functions/v2/scheduler";
import * as admin from "firebase-admin";
import { sendPushToUser, throwIfPushFailed } from "../services/push";
import { PUSH_SECRETS } from "../config/params";
import { alertCopyFor, nameOr } from "../services/pushCopy";
import {
  Budget, Stats, bump, deliverOutbox, displayNameOf, forEachDue, guardiansToTell, logStats, millisOf, nextSilentEvents,
  openOutbox, silentWindowMinutes, startBudget, tsOf,
} from "../services/dueAt";
import { retentionFields } from "../services/accountData";
import { timelineEntry } from "../services/timelineEntry";

const db = () => admin.firestore();
const schedules = () => db().collection("silent_alarm_schedules");

/** Escalation to guardians (several misses in a row) */
const ALERT = "alertOutbox";
/** The silent push that asks the person to check in, at each scheduled time */
const PROMPT = "promptOutbox";
const TIMEOUT_SECONDS = 300;
const BUDGET_MS = 240_000;
/** A window that closed longer ago than this (job down) is skipped, not counted as a miss */
export const STALE_WINDOW_MS = 60 * 60_000;
const PROMPT_LEASE_MS = 2 * 60_000;

/**
 * Every 5 minutes. Per enabled schedule (silent_alarm_schedules/{uid}):
 *  - nextPromptAt <= now: a silent push asks the phone to show the check-in;
 *  - nextWindowCloseAt <= now: the window closed — confirmed in it, or one more miss;
 *    after gracePeriodMisses misses in a row, the guardians are told.
 * Each window is handled exactly once: the transaction that counts it also moves
 * nextWindowCloseAt to the next window. The guardians' alert goes through an outbox,
 * so a run that dies mid-send is finished by a later one.
 */
export const checkSilentAlarms = onSchedule({
  schedule: "every 5 minutes",
  secrets: PUSH_SECRETS,
  timeoutSeconds: TIMEOUT_SECONDS,
  memory: "512MiB",
  retryCount: 0,
}, async () => {
  await runSilentAlarmCheck();
});

export async function runSilentAlarmCheck(now: Date = new Date(), budget: Budget = startBudget(BUDGET_MS)): Promise<Stats> {
  const stats: Stats = {};
  const nowTs = tsOf(now.getTime());
  const step = async (name: string, run: () => Promise<unknown>) => {
    try {
      await run();
    } catch (error) {
      console.error(`[SilentAlarm] ${name} failed:`, error);
    }
  };
  // Windows first: they are what alerts guardians
  await step("windows", () => forEachDue("SilentAlarm", db().collection("silent_alarm_schedules").where("nextWindowCloseAt", "<=", nowTs).orderBy("nextWindowCloseAt"),
    async (doc) => {
      const outcome = await closeWindow(doc.id, now);
      if (outcome === "escalated") bump(stats, `delivery_${(await deliverEscalation(doc.id, now)).status}`);
      return outcome;
    }, { budget, stats }));
  await step("prompts", () => forEachDue("SilentAlarm", db().collection("silent_alarm_schedules").where("nextPromptAt", "<=", nowTs).orderBy("nextPromptAt"),
    async (doc) => {
      const outcome = await claimPrompt(doc.id, now);
      if (outcome === "prompt") bump(stats, `prompt_${(await deliverPrompt(doc.id, now)).status}`);
      return outcome;
    }, { budget, stats }));
  await step("alert recovery", () => forEachDue("SilentAlarm", db().collection("silent_alarm_schedules").where("alertOutboxUntil", "<=", nowTs).orderBy("alertOutboxUntil"),
    async (doc) => `recovered_${(await deliverEscalation(doc.id, now)).status}`, { budget, stats }));
  await step("prompt recovery", () => forEachDue("SilentAlarm", db().collection("silent_alarm_schedules").where("promptOutboxUntil", "<=", nowTs).orderBy("promptOutboxUntil"),
    async (doc) => `prompt_recovered_${(await deliverPrompt(doc.id, now)).status}`, { budget, stats }));
  logStats("SilentAlarm", stats);
  return stats;
}

async function timeZoneOf(tx: FirebaseFirestore.Transaction, userId: string, data: FirebaseFirestore.DocumentData) {
  return data.timeZone ?? (await tx.get(db().collection("users").doc(userId))).data()?.timeZone;
}

/**
 * The window closing at nextWindowCloseAt: confirmed, or a miss (counted once, with
 * its timeline entry, in the same transaction that moves to the next window).
 * Returns "escalated" when the guardians must be told.
 */
export async function closeWindow(userId: string, now: Date): Promise<string> {
  const ref = schedules().doc(userId);
  const nowMs = now.getTime();
  const keep = await retentionFields(userId, "checkin", nowMs);
  return db().runTransaction(async (tx) => {
    const data = (await tx.get(ref)).data();
    if (!data) return "gone";
    const closeAt = millisOf(data.nextWindowCloseAt);
    if (closeAt === null || closeAt > nowMs) return "not_due";
    const times = Array.isArray(data.times) ? data.times : [];
    if (data.enabled !== true || times.length === 0) {
      tx.update(ref, { nextWindowCloseAt: null, nextPromptAt: null });
      return "disabled";
    }
    const tz = await timeZoneOf(tx, userId, data);
    const windowMinutes = silentWindowMinutes(data);
    // The next window: after this one, and never one already long gone
    const next = nextSilentEvents(times, windowMinutes, tz, Math.max(closeAt, nowMs - STALE_WINDOW_MS)).closeAt;
    const advance = { nextWindowCloseAt: next === null ? null : tsOf(next), lastWindowClosedAt: tsOf(closeAt) };
    // Handled already (an older schedule doc moved back by hand): never twice
    const handled = millisOf(data.lastWindowClosedAt);
    if (handled !== null && handled >= closeAt) {
      tx.update(ref, advance);
      return "already";
    }
    if (nowMs - closeAt > STALE_WINDOW_MS) {
      tx.update(ref, advance);
      return "stale";
    }
    const windowStart = closeAt - windowMinutes * 60_000;
    const confirmed = millisOf(data.lastConfirmedAt);
    if (confirmed !== null && confirmed >= windowStart) {
      tx.update(ref, advance);
      return "confirmed";
    }
    const grace: number = data.gracePeriodMisses || 3;
    const misses = (data.consecutiveMisses || 0) + 1;
    tx.set(db().collection("timeline_entries").doc(`silentAlarmMissed_${userId}_${closeAt}`), timelineEntry({
      userId,
      type: "silent_alarm_missed",
      description: `Silent alarm check-in missed (${misses}/${grace})`,
      timestamp: tsOf(nowMs),
      params: { misses: String(misses), grace: String(grace) },
      ...keep,
    }));
    if (misses < grace) {
      tx.update(ref, { ...advance, consecutiveMisses: misses });
      return "missed";
    }
    console.log(`[SilentAlarm] Escalating for user ${userId} — ${misses} consecutive misses`);
    // Counter starts over after an escalation
    tx.update(ref, { ...advance, consecutiveMisses: 0, ...openOutbox(ALERT, String(closeAt), nowMs) });
    return "escalated";
  });
}

export function deliverEscalation(userId: string, now: Date) {
  const ref = schedules().doc(userId);
  return deliverOutbox(ref, {
    prefix: ALERT,
    now: now.getTime(),
    wanted: (data) => data.enabled === true,
    prepare: async () => {
      const [name, guardians] = await Promise.all([displayNameOf(userId), guardiansToTell(userId, "silent alarm")]);
      if (guardians.length === 0) console.warn(`[SilentAlarm] No guardians found for user ${userId}`);
      return {
        recipients: guardians,
        send: async (guardianId) => {
          const copy = await alertCopyFor(guardianId);
          const r = await sendPushToUser(guardianId, {
            notification: { title: copy.silentAlarmTitle, body: copy.silentAlarmBody(nameOr(name, copy)) },
            data: { action: "silent_alarm_escalation", protectedPersonId: userId },
          }, "silent alarm escalation");
          // A throw keeps this guardian in the outbox for a later run
          throwIfPushFailed(r, "silent alarm escalation");
        },
      };
    },
    finish: async (tx, _data, outbox, told) => {
      if (told === 0) return;
      const [copy, keep] = await Promise.all([alertCopyFor(userId), retentionFields(userId, "checkin", now.getTime())]);
      tx.set(db().collection("timeline_entries").doc(`silentAlarmEscalated_${userId}_${outbox.window}`), timelineEntry({
        userId,
        type: "silent_alarm_escalated",
        description: copy.silentAlarmTimeline,
        timestamp: tsOf(now.getTime()),
        ...keep,
      }));
    },
  });
}

/** The scheduled time came: move to the next one and open the prompt (if the window is still open). */
export async function claimPrompt(userId: string, now: Date): Promise<string> {
  const ref = schedules().doc(userId);
  const nowMs = now.getTime();
  return db().runTransaction(async (tx) => {
    const data = (await tx.get(ref)).data();
    if (!data) return "gone";
    const promptAt = millisOf(data.nextPromptAt);
    if (promptAt === null || promptAt > nowMs) return "not_due";
    const times = Array.isArray(data.times) ? data.times : [];
    if (data.enabled !== true || times.length === 0) {
      tx.update(ref, { nextWindowCloseAt: null, nextPromptAt: null });
      return "disabled";
    }
    const tz = await timeZoneOf(tx, userId, data);
    const windowMs = silentWindowMinutes(data) * 60_000;
    const next = nextSilentEvents(times, silentWindowMinutes(data), tz, Math.max(promptAt, nowMs)).promptAt;
    const advance = { nextPromptAt: next === null ? null : tsOf(next) };
    // Too late to answer this one (job was down): no point asking
    if (nowMs - promptAt >= windowMs) {
      tx.update(ref, advance);
      return "prompt_late";
    }
    tx.update(ref, { ...advance, ...openOutbox(PROMPT, String(promptAt), nowMs) });
    return "prompt";
  });
}

export function deliverPrompt(userId: string, now: Date) {
  return deliverOutbox(schedules().doc(userId), {
    prefix: PROMPT,
    now: now.getTime(),
    leaseMs: PROMPT_LEASE_MS,
    wanted: (data, outbox) => data.enabled === true && now.getTime() - Number(outbox.window) < silentWindowMinutes(data) * 60_000,
    prepare: async () => ({
      recipients: [userId],
      send: async (to) => {
        await sendPushToUser(to, { data: { action: "silent_alarm_checkin" }, aps: { "content-available": 1 } }, "silent alarm check-in");
      },
    }),
  });
}
