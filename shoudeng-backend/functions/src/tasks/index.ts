/**
 * Cloud Tasks queue functions for SOS escalation (2nd gen). Export from index.ts:
 *
 *   export { runEscalationStep, sendSosSms, placeSosCall } from "./tasks";
 *
 * Each function is also its queue (getFunctions().taskQueue("<name>") in
 * services/taskDispatch.ts). Deploy-time: the runtime service account needs
 * roles/cloudtasks.enqueuer (and run.invoker / cloudfunctions.invoker on these
 * functions).
 */
import { onTaskDispatched } from "firebase-functions/v2/tasks";
import { SOS_SECRETS } from "../config/params";
import { SOS_SMS_DISPATCH_PER_SECOND, SOS_VOICE_DISPATCH_PER_SECOND } from "../config/sosParams";
import { runDueSteps } from "../services/escalation";
import {
  handleSosSmsTask, handleSosCallTask, SMS_RETRY, CALL_RETRY, SosSmsTask, SosCallTask,
} from "../services/escalationDelivery";

/**
 * One escalation step (enqueued by onSOSCreated at triggeredAt + offset, or as a
 * wake-up after a slow / failed step): runs whatever is due under the step lease.
 */
export const runEscalationStep = onTaskDispatched<{ sosId: string }>(
  {
    retryConfig: { maxAttempts: 3, minBackoffSeconds: 5, maxBackoffSeconds: 30 },
    rateLimits: { maxConcurrentDispatches: 200, maxDispatchesPerSecond: 100 },
    timeoutSeconds: 300,
    memory: "512MiB",
    secrets: SOS_SECRETS,
  },
  async (req) => {
    const sosId = req.data?.sosId;
    if (typeof sosId !== "string" || !sosId) return;
    await runDueSteps(sosId);
  }
);

/** One SOS text; Twilio busy → thrown → retried by the queue (the last attempt records it failed). */
export const sendSosSms = onTaskDispatched<SosSmsTask>(
  {
    retryConfig: { ...SMS_RETRY, maxDoublings: 4 },
    rateLimits: { maxDispatchesPerSecond: SOS_SMS_DISPATCH_PER_SECOND, maxConcurrentDispatches: 50 },
    timeoutSeconds: 60,
    secrets: SOS_SECRETS,
  },
  async (req) => {
    await handleSosSmsTask(req.data, { final: req.retryCount >= SMS_RETRY.maxAttempts - 1 });
  }
);

/** One SOS call; re-checks the SOS is still open before dialling. */
export const placeSosCall = onTaskDispatched<SosCallTask>(
  {
    retryConfig: { ...CALL_RETRY, maxDoublings: 2 },
    rateLimits: { maxDispatchesPerSecond: SOS_VOICE_DISPATCH_PER_SECOND, maxConcurrentDispatches: 50 },
    timeoutSeconds: 60,
    secrets: SOS_SECRETS,
  },
  async (req) => {
    await handleSosCallTask(req.data, { final: req.retryCount >= CALL_RETRY.maxAttempts - 1 });
  }
);
