import { onSchedule } from "firebase-functions/v2/scheduler";
import * as admin from "firebase-admin";
import { PUSH_SECRETS } from "../config/params";
import { sendCheckinReminder } from "../services/fcm";
import {
  CHECKIN_OVERDUE_HOURS, CHECKIN_OVERDUE_MS, UNWATCHED_RECHECK_MS, Budget, Stats, bump, deliverOutbox, displayNameOf,
  forEachDue, guardiansToTell, localDateOf, logStats, millisOf, nextCheckinRepeatAt, openOutbox, startBudget,
  telemetryRef, tsOf,
} from "../services/dueAt";
import { retentionFields } from "../services/accountData";
import { timelineEntry } from "../services/timelineEntry";

export { CHECKIN_OVERDUE_HOURS };

const db = () => admin.firestore();
const PREFIX = "checkinOutbox";
const TIMEOUT_SECONDS = 300;
const BUDGET_MS = 240_000;

/**
 * Every 15 minutes: watched people who have not checked in for 8 hours. Their
 * guardians get one reminder per local day (the person's time zone). Reads only
 * user_telemetry docs with checkinOverdueAt <= now, then outboxes left by a run
 * that died mid-send.
 */
export const checkCheckinOverdue = onSchedule({
  schedule: "every 15 minutes",
  secrets: PUSH_SECRETS,
  timeoutSeconds: TIMEOUT_SECONDS,
  memory: "512MiB",
  retryCount: 0,
}, async () => {
  await runCheckinOverdue();
});

export async function runCheckinOverdue(now: Date = new Date(), budget: Budget = startBudget(BUDGET_MS)): Promise<Stats> {
  const stats: Stats = {};
  const nowTs = tsOf(now.getTime());
  try {
    await forEachDue("CheckinOverdue", db().collection("user_telemetry").where("checkinOverdueAt", "<=", nowTs).orderBy("checkinOverdueAt"),
      async (doc) => {
        const outcome = await claimCheckinReminder(doc.id, now, stats);
        if (outcome === "armed") bump(stats, `delivery_${(await deliverCheckinReminder(doc.id, now)).status}`);
        return outcome;
      }, { budget, stats });
    await forEachDue("CheckinOverdue", db().collection("user_telemetry").where("checkinOutboxUntil", "<=", nowTs).orderBy("checkinOutboxUntil"),
      async (doc) => `recovered_${(await deliverCheckinReminder(doc.id, now)).status}`, { budget, stats });
  } catch (error) {
    console.error("[CheckinOverdue] run failed:", error);
  }
  // Watched people the job met who never sent a heartbeat (no heartbeat alert is possible for them)
  logStats("CheckinOverdue", stats);
  return stats;
}

/**
 * Claim today's reminder (local day) in one transaction. The last check-in is the later
 * of user_telemetry.lastCheckInAt and the newest check-in doc (lastCheckInAt can lag:
 * its write after a check-in may have failed and still be waiting for the trigger's
 * retry), else account creation.
 */
export async function claimCheckinReminder(userId: string, now: Date, stats: Stats = {}): Promise<string> {
  const ref = telemetryRef(userId);
  const nowMs = now.getTime();
  return db().runTransaction(async (tx) => {
    const data = (await tx.get(ref)).data();
    if (!data) return "gone";
    const user = (await tx.get(db().collection("users").doc(userId))).data();
    if (!user) {
      tx.update(ref, { checkinOverdueAt: null });
      return "gone";
    }
    const recorded = millisOf(data.lastCheckInAt);
    const latest = await tx.get(db().collection("checkins")
      .where("userId", "==", userId).orderBy("timestamp", "desc").limit(1));
    const newestDoc = latest.empty ? null : millisOf(latest.docs[0].get("timestamp"));
    let lastMs: number | null = recorded === null ? newestDoc : newestDoc === null ? recorded : Math.max(recorded, newestDoc);
    const fromCheckin = lastMs !== null;
    lastMs ??= millisOf(user.createdAt);
    if (lastMs === null) {
      tx.update(ref, { checkinOverdueAt: tsOf(nowMs + UNWATCHED_RECHECK_MS) });
      return "no_history";
    }
    // Catch lastCheckInAt up when the check-in docs are ahead of it
    const known = fromCheckin && (recorded === null || recorded < lastMs) ? { lastCheckInAt: tsOf(lastMs) } : {};
    if (nowMs - lastMs <= CHECKIN_OVERDUE_MS) {
      tx.update(ref, { ...known, checkinOverdueAt: tsOf(lastMs + CHECKIN_OVERDUE_MS + 1) });
      return "not_due";
    }
    if (data.lastHeartbeat === undefined) bump(stats, "neverSentHeartbeat");
    const tz = user.timeZone;
    const day = localDateOf(nowMs, tz);
    const next = tsOf(nextCheckinRepeatAt(nowMs, tz));
    // Once a day: the job runs every 15 min and the person may stay overdue for days
    if (data.checkinAlertedFor === day) {
      tx.update(ref, { ...known, checkinOverdueAt: next });
      return "already";
    }
    tx.update(ref, {
      ...known,
      checkinOverdueAt: next,
      checkinAlertedFor: day,
      ...openOutbox(PREFIX, day, nowMs, { lastCheckinMs: lastMs }),
    });
    return "armed";
  });
}

export function deliverCheckinReminder(userId: string, now: Date) {
  return deliverOutbox(telemetryRef(userId), {
    prefix: PREFIX,
    now: now.getTime(),
    // Checked in meanwhile: no reminder
    wanted: (data, outbox) => {
      const last = millisOf(data.lastCheckInAt);
      return last === null || last <= (outbox.lastCheckinMs as number);
    },
    prepare: async () => {
      const [name, guardians] = await Promise.all([displayNameOf(userId), guardiansToTell(userId, "check-in overdue")]);
      if (guardians.length > 0) console.log(`[CheckinOverdue] ${userId} overdue, reminding ${guardians.length}`);
      return { recipients: guardians, send: (g) => sendCheckinReminder(g, name) };
    },
    // Timeline after the reminders went out, once per local day (deterministic id)
    finish: async (tx, _data, outbox, told) => {
      if (told === 0) return;
      const keep = await retentionFields(userId, "checkin", now.getTime());
      tx.set(db().collection("timeline_entries").doc(`missedCheckIn_${userId}_${outbox.window}`), timelineEntry({
        userId,
        timestamp: tsOf(now.getTime()),
        type: "missedCheckIn",
        description: "超时未报平安",
        detail: null,
        ...keep,
      }));
    },
  });
}
