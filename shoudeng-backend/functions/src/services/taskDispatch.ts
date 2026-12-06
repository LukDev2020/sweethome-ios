/**
 * Cloud Tasks for SOS work (functions in src/tasks/index.ts):
 *
 *   runEscalationStep  one task per escalation step, scheduled at triggeredAt + offset
 *   sendSosSms         one task per SOS text (rate-limited to the Twilio sender)
 *   placeSosCall       one task per SOS call (rate-limited to the account's voice CPS)
 *
 * Deployed, tasks go through Cloud Tasks (firebase-admin/functions). In tests and the
 * emulator (no Cloud Run service) `enqueue` answers "inline" and the caller does the
 * work right away, as before tasks existed. A failed enqueue also falls back to doing
 * the work inline: an SOS text must never be lost because Cloud Tasks hiccupped.
 */
import * as crypto from "crypto";

export type QueueName = "runEscalationStep" | "sendSosSms" | "placeSosCall"
  // Travel advisory fan-out, one page of users per task (services/advisories.ts)
  | "fanOutAdvisoryPage";

export interface EnqueueOptions {
  /** De-duplication key (hashed into a Cloud Tasks id) */
  id?: string;
  /** When the task should run (default: now) */
  scheduleTime?: Date;
  /** How long one attempt may take before Cloud Tasks gives up on it (15–1800 s) */
  dispatchDeadlineSeconds?: number;
}

export type EnqueueResult = "enqueued" | "exists" | "inline";
type Enqueuer = (queue: QueueName, data: Record<string, unknown>, opts: EnqueueOptions) => Promise<EnqueueResult>;

let testEnqueuer: Enqueuer | null = null;

/** Tests: record / control enqueues (null = back to the default). */
export function __setTaskEnqueuerForTests(fn: Enqueuer | null): void {
  testEnqueuer = fn;
}

/**
 * Whether Cloud Tasks are used: deployed functions only. SOS_TASKS_INLINE=true turns
 * them off (e.g. before the queues' IAM is set up) — the trigger and the every-minute
 * backstop then drive escalation, and texts / calls are sent inline.
 */
export function cloudTasksEnabled(): boolean {
  return !!process.env.K_SERVICE
    && process.env.FUNCTIONS_EMULATOR !== "true"
    && process.env.SOS_TASKS_INLINE !== "true";
}

/** Cloud Tasks ids: [A-Za-z0-9_-], evenly distributed (hashed, never sequential). */
export function taskId(key: string): string {
  return crypto.createHash("sha256").update(key).digest("hex").slice(0, 40);
}

export async function enqueue(queue: QueueName, data: Record<string, unknown>, opts: EnqueueOptions = {}): Promise<EnqueueResult> {
  if (testEnqueuer) return testEnqueuer(queue, data, opts);
  if (!cloudTasksEnabled()) return "inline";
  // Loaded only where tasks are used (keeps it out of every cold start)
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { getFunctions } = require("firebase-admin/functions") as typeof import("firebase-admin/functions");
  const options: Record<string, unknown> = {};
  if (opts.id) options.id = taskId(opts.id);
  if (opts.scheduleTime && opts.scheduleTime.getTime() > Date.now() + 1000) options.scheduleTime = opts.scheduleTime;
  if (opts.dispatchDeadlineSeconds) options.dispatchDeadlineSeconds = opts.dispatchDeadlineSeconds;
  try {
    await getFunctions().taskQueue(queue).enqueue(data, options);
    return "enqueued";
  } catch (error) {
    const code = (error as { code?: string; errorInfo?: { code?: string } })?.errorInfo?.code ?? (error as { code?: string })?.code;
    if (code === "functions/task-already-exists") return "exists";
    throw error;
  }
}

/**
 * Hand work to a queue; if there is no queue (tests, emulator) or the enqueue fails,
 * run it here instead. Never loses the work.
 */
export async function dispatch(
  queue: QueueName, data: Record<string, unknown>, opts: EnqueueOptions, runInline: () => Promise<void>,
): Promise<EnqueueResult> {
  let result: EnqueueResult;
  try {
    result = await enqueue(queue, data, opts);
  } catch (error) {
    console.error(`[Tasks] enqueue to ${queue} failed; running inline:`, (error as Error)?.message ?? error);
    result = "inline";
  }
  if (result === "inline") await runInline();
  return result;
}
