/**
 * Delivery backstop: an SOS text or call that was handed to its queue but never
 * settled is handed over again.
 *
 * A target is "queued" once its task was enqueued (escalationDelivery.ts). Normally
 * the task records "sent" / "failed" / "skipped" within seconds. It stays "queued"
 * only when something went wrong: the task was lost, the queue's every attempt
 * failed (handOverAfterLastAttempt sets `retryAt`), or the process died in between.
 * Each such SOS carries `escalationDeliveryCheckAt` (the earliest time one of its
 * queued targets is due), so this runs one indexed range query, a page at a time.
 *
 * Per target, in one transaction: still "queued" and due → `redispatch` + 1, a fresh
 * `queuedAt`, and a new Cloud Tasks id (`…|r<n>`, so the first task's id cannot
 * de-duplicate it away); past MAX_REDISPATCH → recorded as failed. Then the task is
 * dispatched (inline when Cloud Tasks is unavailable). The task handlers re-check
 * everything (settled, SOS still open, a timed-out attempt's text / call) before
 * sending, so a hand-over that races a slow first task sends nothing twice — except
 * an SMS whose earlier attempt Twilio could not confirm either way.
 */
import * as admin from "firebase-admin";
import { pLimit } from "./concurrency";
import { dispatch } from "./taskDispatch";
import {
  sosRef, finishTarget, logLength, queuedDueAt, QueuedDelivery, MAX_REDISPATCH, QUEUED_STALE_MS, QUEUED_RETRY_MS,
} from "./escalationStore";
import {
  runSosSmsTask, runSosCallTask, deliveryTaskId, failedEntry, SosSmsTask, SosCallTask, SMS_RETRY, CALL_RETRY,
} from "./escalationDelivery";

const db = () => admin.firestore();

export interface DeliveryBackstopOptions {
  now?: Date;
  pageSize?: number;
  budgetMs?: number;
  concurrency?: number;
}

/** Scheduler body (every minute, after advanceDueEscalations). Returns how many targets were handed over again. */
export async function redispatchStaleDeliveries(opts: DeliveryBackstopOptions = {}): Promise<number> {
  const pageSize = opts.pageSize ?? 100;
  const budgetMs = opts.budgetMs ?? 60_000;
  const started = Date.now();
  const nowMs = (opts.now ?? new Date()).getTime();
  let total = 0;
  let cursor: admin.firestore.DocumentSnapshot | undefined;
  for (;;) {
    if (Date.now() - started > budgetMs) {
      console.warn(`[Escalation] delivery backstop stopped after ${budgetMs} ms; the next run continues`);
      break;
    }
    let q = db().collection("sos_events")
      .where("escalationDeliveryCheckAt", "<=", admin.firestore.Timestamp.fromMillis(nowMs))
      .orderBy("escalationDeliveryCheckAt")
      .limit(pageSize);
    if (cursor) q = q.startAfter(cursor);
    const page = await q.get();
    if (page.empty) break;
    const limit = pLimit(opts.concurrency ?? 10);
    const counts = await Promise.all(page.docs.map((doc) => limit(async () => {
      try {
        return await redispatchSos(doc.id, nowMs);
      } catch (error) {
        console.error(`[Escalation] delivery backstop failed for ${doc.id}:`, error);
        return 0;
      }
    })));
    total += counts.reduce((a, b) => a + b, 0);
    cursor = page.docs[page.docs.length - 1];
    if (page.size < pageSize) break;
  }
  if (total > 0) console.warn(`[Escalation] delivery backstop handed ${total} SOS text(s) / call(s) over again`);
  return total;
}

/** One SOS: claim its due queued targets, then dispatch them. */
export async function redispatchSos(sosId: string, nowMs = Date.now()): Promise<number> {
  const ref = sosRef(sosId);
  let claimed: { key: string; rec: QueuedDelivery }[] = [];
  let given: { key: string; rec: QueuedDelivery }[] = [];
  let logLen = 0;
  await db().runTransaction(async (t) => {
    claimed = [];
    given = [];
    const d = (await t.get(ref)).data();
    if (!d) return;
    logLen = logLength(d);
    const queued = (d.escalationQueued ?? {}) as Record<string, QueuedDelivery>;
    const update: Record<string, unknown> = {};
    let next: number | null = null;
    const soon = (ms: number) => { next = next === null ? ms : Math.min(next, ms); };
    for (const [key, rec] of Object.entries(queued)) {
      if (!rec || typeof rec !== "object") continue;
      if (d.escalationSent?.[key] !== "queued") {
        // Settled (or given back to a step runner): the record is no longer needed
        update[`escalationQueued.${key}`] = admin.firestore.FieldValue.delete();
        continue;
      }
      const due = queuedDueAt(rec);
      if (due > nowMs) { soon(due); continue; }
      const n = (rec.redispatch ?? 0) + 1;
      if (n > MAX_REDISPATCH || (rec.queue !== "sendSosSms" && rec.queue !== "placeSosCall")) {
        given.push({ key, rec });
        soon(nowMs + QUEUED_RETRY_MS); // if recording the failure below fails, look again
        continue;
      }
      const { retryAt: _retryAt, ...rest } = rec;
      const fresh: QueuedDelivery = { ...rest, redispatch: n, queuedAt: nowMs, task: { ...rec.task, redispatch: n } };
      update[`escalationQueued.${key}`] = fresh;
      claimed.push({ key, rec: fresh });
      soon(nowMs + QUEUED_STALE_MS);
    }
    update.escalationDeliveryCheckAt = next === null ? null : admin.firestore.Timestamp.fromMillis(next);
    t.update(ref, update);
  });

  for (const { key, rec } of given) {
    console.error(`[Escalation] ${sosId} ${key}: still not delivered after ${MAX_REDISPATCH} hand-overs; recorded as failed`);
    await finishTarget(sosId, key, "failed", failedEntry(rec.queue, rec.task), logLen)
      .catch((err) => console.error(`[Escalation] ${sosId} ${key}: failure not recorded:`, err));
  }
  for (const { key, rec } of claimed) {
    const task = rec.task as unknown as SosSmsTask & SosCallTask;
    console.warn(`[Escalation] ${sosId} ${key}: still queued; handing to ${rec.queue} again (#${rec.redispatch})`);
    try {
      await dispatch(rec.queue, { ...rec.task }, { id: deliveryTaskId(rec.queue, task), dispatchDeadlineSeconds: 60 },
        // No queue (or the enqueue failed): send here, as the queue's last attempt would
        () => (rec.queue === "sendSosSms"
          ? runSosSmsTask(task, SMS_RETRY.maxAttempts - 1)
          : runSosCallTask(task, CALL_RETRY.maxAttempts - 1)));
    } catch (error) {
      // Still queued with a fresh queuedAt: handed over again when it is due
      console.error(`[Escalation] ${sosId} ${key}: hand-over failed:`, error);
    }
  }
  return claimed.length;
}
