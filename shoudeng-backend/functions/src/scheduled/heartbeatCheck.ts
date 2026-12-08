import { onSchedule } from "firebase-functions/v2/scheduler";
import * as admin from "firebase-admin";
import { PUSH_SECRETS } from "../config/params";
import { sendDeviceOfflineAlert } from "../services/watchPush";
import { offlineLevelFor, offlineLevelOffsetMs } from "../services/watch";
import { runTripLateCheck } from "../services/tripShare";
import { runAdvisoryBackstop } from "../services/advisories";
import {
  HEARTBEAT_MISSING_THRESHOLD_MIN, HEARTBEAT_MISSING_THRESHOLD_MS, Budget, Stats, bump, deliverOutbox, displayNameOf,
  forEachDue, guardiansToTell, logStats, millisOf, openOutbox, startBudget, telemetryRef, tsOf,
} from "../services/dueAt";

export { HEARTBEAT_MISSING_THRESHOLD_MIN };

const db = () => admin.firestore();
const PREFIX = "heartbeatOutbox";
/** Function timeout; the run stops starting new work well before it */
const TIMEOUT_SECONDS = 300;
const BUDGET_MS = 240_000;

/**
 * Every 5 minutes: people whose phone has been silent for more than 30 minutes —
 * told again at 4 h, 12 h and then every 24 h (services/watch.ts offlineLevelFor)
 * until a heartbeat arrives or a guardian acknowledges the period. Reads only
 * user_telemetry docs with heartbeatAlertDueAt <= now (set by every heartbeat and by
 * each alert, for the next level), then outboxes left by a run that died mid-send.
 * Then shared trips past their ETA (services/tripShare.ts). Then, with the time
 * left, the travel-advisory backstop (services/advisories.ts runAdvisoryBackstop):
 * fan-outs whose Cloud Tasks stalled and pushes that crashed between claim and send
 * (two cheap queries when there is nothing to do; no function of its own).
 */
export const checkHeartbeatMissing = onSchedule({
  schedule: "every 5 minutes",
  secrets: PUSH_SECRETS,
  timeoutSeconds: TIMEOUT_SECONDS,
  memory: "512MiB",
  // A failed run is simply the next run's work (claims make overlap safe)
  retryCount: 0,
}, async () => {
  const started = Date.now();
  await runHeartbeatCheck();
  await runTripLateCheck().catch((error) => console.error("[Heartbeat] trip late check failed:", error));
  const left = Math.max(20_000, BUDGET_MS + 30_000 - (Date.now() - started));
  await runAdvisoryBackstop({ budgetMs: left }).catch((error) => console.error("[Heartbeat] advisory backstop failed:", error));
});

export async function runHeartbeatCheck(now: Date = new Date(), budget: Budget = startBudget(BUDGET_MS)): Promise<Stats> {
  const stats: Stats = {};
  const nowTs = tsOf(now.getTime());
  try {
    await forEachDue("Heartbeat", db().collection("user_telemetry").where("heartbeatAlertDueAt", "<=", nowTs).orderBy("heartbeatAlertDueAt"),
      async (doc) => {
        const outcome = await claimHeartbeatAlert(doc.id, now);
        if (outcome === "armed") bump(stats, `delivery_${(await deliverHeartbeatAlert(doc.id, now)).status}`);
        return outcome;
      }, { budget, stats });
    // Outboxes whose sender died (lease ran out)
    await forEachDue("Heartbeat", db().collection("user_telemetry").where("heartbeatOutboxUntil", "<=", nowTs).orderBy("heartbeatOutboxUntil"),
      async (doc) => `recovered_${(await deliverHeartbeatAlert(doc.id, now)).status}`, { budget, stats });
  } catch (error) {
    console.error("[Heartbeat] run failed:", error);
  }
  logStats("Heartbeat", stats);
  return stats;
}

const isoOf = (ms: number) => new Date(ms).toISOString();

/**
 * Claim the next alert level of this silent period (keyed by the last heartbeat's
 * time) in one transaction: a level is claimed once, however many runs overlap.
 * The next level is armed at once. A guardian's acknowledgement of the period stops
 * further levels. Someone who never sent a heartbeat is never alerted ("never_seen").
 */
export async function claimHeartbeatAlert(userId: string, now: Date): Promise<string> {
  const ref = telemetryRef(userId);
  return db().runTransaction(async (tx) => {
    const data = (await tx.get(ref)).data();
    if (!data) return "gone";
    const lastMs = millisOf(data.lastHeartbeat);
    if (lastMs === null) {
      tx.update(ref, { heartbeatAlertDueAt: null });
      return "never_seen";
    }
    if (!(now.getTime() - lastMs > HEARTBEAT_MISSING_THRESHOLD_MS)) {
      tx.update(ref, { heartbeatAlertDueAt: tsOf(lastMs + HEARTBEAT_MISSING_THRESHOLD_MS + 1) });
      return "not_due";
    }
    const period = isoOf(lastMs);
    if (data.attentionByKind?.offline?.period === period) {
      tx.update(ref, { heartbeatAlertDueAt: null });
      return "acknowledged";
    }
    // Alerted before for this period (a doc from before levels: level 1)
    const told = data.heartbeatAlertedFor === period
      ? (typeof data.heartbeatAlertLevel === "number" ? data.heartbeatAlertLevel : 1)
      : 0;
    const level = offlineLevelFor(now.getTime() - lastMs);
    if (level <= told) {
      tx.update(ref, { heartbeatAlertDueAt: tsOf(lastMs + offlineLevelOffsetMs(told + 1) + 1) });
      return "already";
    }
    tx.update(ref, {
      heartbeatAlertDueAt: tsOf(lastMs + offlineLevelOffsetMs(level + 1) + 1),
      heartbeatAlertedFor: period,
      heartbeatAlertLevel: level,
      ...openOutbox(PREFIX, `${period}#${level}`, now.getTime(), { period, level }),
    });
    return "armed";
  });
}

export function deliverHeartbeatAlert(userId: string, now: Date) {
  return deliverOutbox(telemetryRef(userId), {
    prefix: PREFIX,
    now: now.getTime(),
    // The phone came back (or a guardian took it on) before anyone was told: nothing to say
    wanted: (data, outbox) => {
      const lastMs = millisOf(data.lastHeartbeat);
      const period = (outbox.period as string | undefined) ?? outbox.window;
      return lastMs !== null && isoOf(lastMs) === period && data.attentionByKind?.offline?.period !== period;
    },
    prepare: async (_data, outbox) => {
      const period = (outbox.period as string | undefined) ?? outbox.window;
      const level = typeof outbox.level === "number" ? outbox.level : 1;
      const [name, guardians] = await Promise.all([displayNameOf(userId), guardiansToTell(userId, "heartbeat missing")]);
      const minutes = Math.round((now.getTime() - Date.parse(period)) / 60_000);
      if (guardians.length > 0) console.log(`[Heartbeat] missing for ${userId} (${minutes} min, level ${level}), telling ${guardians.length}`);
      return { recipients: guardians, send: (g) => sendDeviceOfflineAlert(g, userId, name, period, level, minutes) };
    },
  });
}

/**
 * One person, now (tests and tools): alert if silent past the next level of this
 * silence that was not told yet. Returns true when an alert was started.
 */
export async function checkUser(userId: string, _userName?: string, now: Date = new Date()): Promise<boolean> {
  if ((await claimHeartbeatAlert(userId, now)) !== "armed") return false;
  await deliverHeartbeatAlert(userId, now);
  return true;
}
