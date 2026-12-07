import { onDocumentCreated } from "firebase-functions/v2/firestore";
import { onTaskDispatched } from "firebase-functions/v2/tasks";
import { PUSH_SECRETS } from "../config/params";
import { startAdvisoryFanout, runAdvisoryTask, AdvisoryTask } from "../services/advisories";

/**
 * travel_advisories/{id} created (operator script, later an automated source) →
 * queue page 0 of every country it covers (services/advisories.ts). Cheap and
 * idempotent: a retried trigger finds fanout.status set and does nothing; page tasks
 * are de-duplicated by id.
 */
export const fanOutAdvisoryOnCreate = onDocumentCreated(
  { document: "travel_advisories/{advisoryId}", retry: true, timeoutSeconds: 540, memory: "512MiB", secrets: PUSH_SECRETS },
  async (event) => {
    await startAdvisoryFanout(event.params.advisoryId);
  }
);

/**
 * Cloud Tasks queue: one page (ADVISORY_PAGE users in the country) of an advisory's
 * fan-out, which queues the next page itself — or one person's arrival in a country
 * ({ kind: "arrival" }, from the location report). A retried task pushes nobody twice
 * (advisory_deliveries claims). Deploy: the runtime service account needs
 * roles/cloudtasks.enqueuer AND run.invoker on this function (fanoutadvisorypage),
 * like the SOS queues (docs/ops/GEN2-MIGRATION.md §0.3, docs/ops/ADVISORIES.md).
 * Without run.invoker every task is enqueued, 403s and is dropped after 5 attempts:
 * only the 5-minute backstop (runAdvisoryBackstop) then pushes anyone.
 */
export const fanOutAdvisoryPage = onTaskDispatched<AdvisoryTask>(
  {
    retryConfig: { maxAttempts: 5, minBackoffSeconds: 10, maxBackoffSeconds: 300 },
    rateLimits: { maxConcurrentDispatches: 10, maxDispatchesPerSecond: 5 },
    timeoutSeconds: 300,
    memory: "512MiB",
    secrets: PUSH_SECRETS,
  },
  async (req) => {
    await runAdvisoryTask(req.data);
  }
);
