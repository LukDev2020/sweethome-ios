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
/** Every step stops starting work by then (room left for in-flight sends to finish) */
export const RUN_DEADLINE_MS = (TIMEOUT_SECONDS - 30) * 1000;
/** Most of the run for the heartbeat alerts, never more than this */
const HEARTBEAT_MAX_MS = 200_000;
/** Late shared trips, at most this */
const TRIP_LATE_MAX_MS = 50_000;
/** Kept back from earlier steps for the later ones */
const RESERVE_FOR_TRIPS_MS = 40_000;
const RESERVE_FOR_ADVISORIES_MS = 10_000;
/** A step with less than this left is skipped (the next run picks its work up) */
const MIN_STEP_MS = 2_000;
const BUDGET_MS = HEARTBEAT_MAX_MS;

/**
 * Time for one step of the run: what is left before RUN_DEADLINE_MS, minus what the
 * later steps keep back, at most `capMs` (0 = skip it). Derived from the time
 * actually left, so the three steps together never run past the function timeout.
 */
export function stepBudgetMs(startedMs: number, nowMs: number, capMs: number, reserveMs: number): number {
  const left = startedMs + RUN_DEADLINE_MS - nowMs - reserveMs;
  const ms = Math.min(capMs, left);
  return ms >= MIN_STEP_MS ? ms : 0;
}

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
  await runHeartbeatSteps();
});

/** The scheduled run's three steps, each on the time left (see stepBudgetMs) */
export async function runHeartbeatSteps(deps: {
  clock?: () => number;
  heartbeat?: (budget: Budget) => Promise<unknown>;
  tripLate?: (budget: Budget) => Promise<unknown>;
  advisories?: (budgetMs: number) => Promise<unknown>;
} = {}): Promise<{ heartbeatMs: number; tripLateMs: number; advisoriesMs: number }> {
  const clock = deps.clock ?? Date.now;
  const heartbeat = deps.heartbeat ?? ((b: Budget) => runHeartbeatCheck(new Date(), b));
  // runTripLateCheck(now, budget) takes its budget (a deadline) already
  const tripLate = deps.tripLate ?? ((b: Budget) => runTripLateCheck(new Date(), b));
  const advisories = deps.advisories ?? ((ms: number) => runAdvisoryBackstop({ budgetMs: ms }));
  const started = clock();

  const heartbeatMs = stepBudgetMs(started, clock(), HEARTBEAT_MAX_MS, RESERVE_FOR_TRIPS_MS + RESERVE_FOR_ADVISORIES_MS);
  if (heartbeatMs > 0) await heartbeat(startBudget(heartbeatMs, clock));

  const tripLateMs = stepBudgetMs(started, clock(), TRIP_LATE_MAX_MS, RESERVE_FOR_ADVISORIES_MS);
  if (tripLateMs > 0) {
    await tripLate(startBudget(tripLateMs, clock)).catch((error) => console.error("[Heartbeat] trip late check failed:", error));
  } else {
    console.warn("[Heartbeat] trip late check skipped: no time left in this run");
  }

  const advisoriesMs = stepBudgetMs(started, clock(), Number.POSITIVE_INFINITY, 0);
  if (advisoriesMs > 0) {
    await advisories(advisoriesMs).catch((error) => console.error("[Heartbeat] advisory backstop failed:", error));
  } else {
    console.warn("[Heartbeat] advisory backstop skipped: no time left in this run");
  }
  return { heartbeatMs, tripLateMs, advisoriesMs };
}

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
