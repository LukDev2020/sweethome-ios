import { onSchedule } from "firebase-functions/v2/scheduler";
import { advanceDueEscalations } from "../services/escalation";
import { redispatchStaleDeliveries } from "../services/escalationDeliveryBackstop";
import { SOS_SECRETS } from "../config/params";

/**
 * Durability backstop for SOS escalation: every minute, run any escalation step
 * that is due but was not run by its Cloud Task or the trigger (crash, failed
 * enqueue, cold start). Pages through every due SOS until a time budget (no fixed
 * cap): a running or failing SOS has its next time pushed forward, so it never
 * keeps the others waiting. Then the delivery backstop: SOS texts / calls handed to
 * their queue that never settled (task lost, every attempt failed) are handed over
 * again (services/escalationDeliveryBackstop.ts).
 */
export const advanceEscalations = onSchedule(
  {
    schedule: "every 1 minutes",
    // Room for many SOS at once; the paging stops starting new pages at 240 s
    timeoutSeconds: 300,
    memory: "512MiB",
    retryCount: 0,
    secrets: SOS_SECRETS,
  },
  async () => {
    const started = Date.now();
    const ran = await advanceDueEscalations({ budgetMs: 200_000 });
    if (ran > 0) console.log(`[Escalation] scheduler advanced ${ran} step(s)`);
    // Whatever time is left (at least 20 s) for texts / calls that never settled
    const left = Math.max(20_000, 240_000 - (Date.now() - started));
    await redispatchStaleDeliveries({ budgetMs: left }).catch((error) =>
      console.error("[Escalation] delivery backstop failed:", error));
  }
);
