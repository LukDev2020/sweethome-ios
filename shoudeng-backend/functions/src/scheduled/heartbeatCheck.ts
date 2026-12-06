import { onSchedule } from "firebase-functions/v2/scheduler";
import * as admin from "firebase-admin";
import { PUSH_SECRETS } from "../config/params";
import { sendHeartbeatMissingAlert } from "../services/fcm";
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
 * Every 5 minutes: people whose phone has been silent for more than 30 minutes.
 * Reads only user_telemetry docs with heartbeatAlertDueAt <= now (set by every
 * heartbeat), then outboxes left by a run that died mid-send. Then, with the time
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
 * Claim the alert for this silent period (keyed by the last heartbeat's time) in one
 * transaction: a period is claimed once, however many runs overlap.
 * Someone who never sent a heartbeat is never alerted ("never_seen").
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
    const window = isoOf(lastMs);
    // Alert once per silent period, not every 5 minutes
    if (data.heartbeatAlertedFor === window) {
      tx.update(ref, { heartbeatAlertDueAt: null });
      return "already";
    }
    tx.update(ref, { heartbeatAlertDueAt: null, heartbeatAlertedFor: window, ...openOutbox(PREFIX, window, now.getTime()) });
    return "armed";
  });
}

export function deliverHeartbeatAlert(userId: string, now: Date) {
  return deliverOutbox(telemetryRef(userId), {
    prefix: PREFIX,
    now: now.getTime(),
    // The phone came back before anyone was told: nothing to say
    wanted: (data, outbox) => {
      const lastMs = millisOf(data.lastHeartbeat);
      return lastMs !== null && isoOf(lastMs) === outbox.window;
    },
    prepare: async (_data, outbox) => {
      const [name, guardians] = await Promise.all([displayNameOf(userId), guardiansToTell(userId, "heartbeat missing")]);
      const minutes = Math.round((now.getTime() - Date.parse(outbox.window)) / 60_000);
      if (guardians.length > 0) console.log(`[Heartbeat] missing for ${userId} (${minutes} min), telling ${guardians.length}`);
      return { recipients: guardians, send: (g) => sendHeartbeatMissingAlert(g, name, minutes) };
    },
  });
}

/**
 * One person, now (tests and tools): alert if silent past the threshold and not
 * yet alerted for this silence. Returns true when an alert was started.
 */
export async function checkUser(userId: string, _userName?: string, now: Date = new Date()): Promise<boolean> {
  if ((await claimHeartbeatAlert(userId, now)) !== "armed") return false;
  await deliverHeartbeatAlert(userId, now);
  return true;
}
