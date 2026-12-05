import { onSchedule } from "firebase-functions/v2/scheduler";
import { advanceDueEscalations } from "../services/escalation";
import { SOS_SECRETS } from "../config/params";

/**
 * Durability backstop for SOS escalation: every minute, run any escalation step
 * that is due but was not run by its Cloud Task or the trigger (crash, failed
 * enqueue, cold start). Pages through every due SOS until a time budget (no fixed
 * cap): a running or failing SOS has its next time pushed forward, so it never
 * keeps the others waiting.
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
    const ran = await advanceDueEscalations({ budgetMs: 240_000 });
    if (ran > 0) console.log(`[Escalation] scheduler advanced ${ran} step(s)`);
  }
);
