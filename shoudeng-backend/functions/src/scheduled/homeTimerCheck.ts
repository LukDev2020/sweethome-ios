import { onSchedule } from "firebase-functions/v2/scheduler";
import * as admin from "firebase-admin";
import { sendPushToUser, throwIfPushFailed } from "../services/push";
import { PUSH_SECRETS } from "../config/params";
import { checkOverdueShifts, checkStillOk } from "../services/crew";
import { alertCopyFor, nameOr } from "../services/pushCopy";
import {
  Budget, Stats, bump, deliverOutbox, displayNameOf, forEachDue, guardiansToTell, logStats, millisOf, openOutbox,
  startBudget, tsOf,
} from "../services/dueAt";
import { retentionFields } from "../services/accountData";
import { timelineEntry } from "../services/timelineEntry";

const db = () => admin.firestore();
const timers = () => db().collection("home_timers");

/** Guardians' "late home" alert: escalating → notified */
const PREFIX = "escalationOutbox";
const LEASE_MS = 2 * 60_000;
const TIMEOUT_SECONDS = 300;
/** Each run stops starting new work after this; overlapping runs are safe (claims) */
const BUDGET_MS = 100_000;

/**
 * Scheduled function: runs every 1 minute.
 * Expired home timers (guardians told), rider shifts not ended, "Still OK?" checks.
 * Falls and safety timers (which raise an SOS) run in their own function,
 * checkSafetyDeadlines (scheduled/safetyChecks.ts), so nothing here can delay them.
 */
export const checkHomeTimerExpiry = onSchedule({
  schedule: "every 1 minutes",
  secrets: PUSH_SECRETS,
  timeoutSeconds: TIMEOUT_SECONDS,
  memory: "512MiB",
  retryCount: 0,
}, async () => {
  await runHomeTimerChecks();
});

export async function runHomeTimerChecks(now: Date = new Date(), budget: Budget = startBudget(BUDGET_MS)): Promise<void> {
  const step = async (name: string, run: () => Promise<unknown>) => {
    try {
      await run();
    } catch (error) {
      console.error(`[HomeTimer] ${name} failed:`, error);
    }
  };
  await step("home timers", () => escalateExpiredHomeTimers(now, budget));
  // Rider shifts past their planned end without a check-in (same 1-minute cadence)
  await step("shift check", () => checkOverdueShifts(now, budget));
  // "Still OK?" during night shifts
  await step("still-OK check", () => checkStillOk(now, budget));
}

/**
 * Active timers past their deadline: claimed in a transaction (status "escalated",
 * escalationState "escalating", outbox opened), then every guardian is told and
 * marked; the timeline entry and escalationState "notified" are written last. A run
 * that dies mid-send leaves escalationOutboxUntil behind for a later run.
 */
export async function escalateExpiredHomeTimers(now: Date = new Date(), budget: Budget = startBudget(BUDGET_MS)): Promise<Stats> {
  const stats: Stats = {};
  const nowTs = tsOf(now.getTime());
  await forEachDue("HomeTimer", db().collection("home_timers").where("status", "==", "active").where("deadline", "<=", nowTs).orderBy("deadline"),
    async (doc) => {
      const outcome = await claimHomeTimer(doc.id, now);
      if (outcome === "escalated") bump(stats, `delivery_${(await deliverHomeTimer(doc.id, now)).status}`);
      return outcome;
    }, { budget, stats });
  await forEachDue("HomeTimer", db().collection("home_timers").where("escalationOutboxUntil", "<=", nowTs).orderBy("escalationOutboxUntil"),
    async (doc) => `recovered_${(await deliverHomeTimer(doc.id, now)).status}`, { budget, stats });
  logStats("HomeTimer", stats);
  return stats;
}

async function claimHomeTimer(timerId: string, now: Date): Promise<string> {
  const ref = timers().doc(timerId);
  return db().runTransaction(async (tx) => {
    const timer = (await tx.get(ref)).data();
    if (!timer || timer.status !== "active") return "skipped";
    const deadline = millisOf(timer.deadline);
    // Extended meanwhile ("+15 min")
    if (deadline === null || deadline > now.getTime()) return "skipped";
    tx.update(ref, {
      status: "escalated",
      escalatedAt: tsOf(now.getTime()),
      escalationState: "escalating",
      ...openOutbox(PREFIX, String(deadline), now.getTime()),
    });
    return "escalated";
  });
}

function deliverHomeTimer(timerId: string, now: Date) {
  const ref = timers().doc(timerId);
  return deliverOutbox(ref, {
    prefix: PREFIX,
    now: now.getTime(),
    leaseMs: LEASE_MS,
    // "I'm home" (dismissed) or a client-side expiry meanwhile: nothing more to say
    wanted: (timer) => timer.status === "escalated",
    prepare: async (timer) => {
      const userId = timer.userId as string;
      const [userName, guardians] = await Promise.all([displayNameOf(userId), guardiansToTell(userId, "home timer overdue")]);
      console.log(`[HomeTimer] Timer expired for ${userId}, telling ${guardians.length} guardians`);
      return {
        recipients: guardians,
        send: async (guardianId) => {
          const copy = await alertCopyFor(guardianId);
          const r = await sendPushToUser(guardianId, {
            notification: {
              title: copy.homeTimerOverdueTitle,
              body: copy.homeTimerOverdueBody(nameOr(userName, copy), timer.label || undefined),
            },
            priority: 10,
            aps: {
              sound: "default",
              "interruption-level": "time-sensitive",
            },
            data: {
              action: "home_timer_expired",
              userId,
            },
          }, "home timer expired");
          // A throw keeps this guardian in the outbox for a later run
          throwIfPushFailed(r, "home timer expired");
        },
      };
    },
    // The timeline entry once (deterministic id), after the guardians were told
    finish: async (tx, timer, outbox) => {
      const userId = timer.userId as string;
      tx.set(db().collection("timeline_entries").doc(`homeTimerExpired_${timerId}_${outbox.window}`), timelineEntry({
        userId,
        timestamp: tsOf(now.getTime()),
        type: "homeTimerExpired",
        description: `回家计时超时：${timer.label}`,
        detail: null,
        params: { label: typeof timer.label === "string" ? timer.label : undefined },
        ...(await retentionFields(userId, "checkin", now.getTime())),
      }));
      return { escalationState: "notified" };
    },
  });
}
