import { onSchedule } from "firebase-functions/v2/scheduler";
import { PUSH_SECRETS } from "../config/params";
import { escalateUnansweredFalls } from "../services/safetyEvents";
import { escalateExpiredSafetyTimers } from "../services/safetyTimer";
import { startBudget } from "../services/dueAt";

/** Each run stops starting new work after this; overlapping runs are safe (claims) */
const BUDGET_MS = 100_000;

/**
 * Every minute, on its own (was the first step of checkHomeTimerExpiry): situations
 * where the phone went silent and the server must raise the SOS itself.
 *  - a detected fall nobody answered (locked face-down, app killed, battery dead);
 *  - a safety timer whose phone never checked in or raised the SOS.
 * Paged without a cap; claims with a lease, and claims whose SOS was never recorded
 * are finished by a later run.
 */
export const checkSafetyDeadlines = onSchedule({
  schedule: "every 1 minutes",
  secrets: PUSH_SECRETS,
  timeoutSeconds: 300,
  memory: "512MiB",
  retryCount: 0,
}, async () => {
  await runSafetyDeadlineChecks();
});

export async function runSafetyDeadlineChecks(now: number = Date.now()): Promise<{ falls: number; timers: number }> {
  const budget = startBudget(BUDGET_MS);
  let falls = 0;
  let timers = 0;
  // Falls first: nothing slower may delay them
  try {
    falls = await escalateUnansweredFalls(now, budget);
  } catch (error) {
    console.error("[Fall] unanswered fall check failed:", error);
  }
  try {
    timers = await escalateExpiredSafetyTimers(now, budget);
  } catch (error) {
    console.error("[SafetyTimer] expired timer check failed:", error);
  }
  return { falls, timers };
}
