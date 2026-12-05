/**
 * Bookkeeping on the sos_events document shared by the escalation state machine
 * (services/escalation.ts) and the SMS / call tasks (services/escalationDelivery.ts).
 *
 * Per-target sends: `escalationSent[key]` (key = "<step>:<guardianId>", "contact:<id>",
 * "crew:alert", …) is
 *   missing    not done yet
 *   "pending"  claimed by a step runner (`escalationPending[key]` = claim time, ms);
 *              a claim older than CLAIM_STALE_MS was left by a runner that died and is
 *              taken again (an SOS text sent twice beats one never sent)
 *   "queued"   handed to the SMS / call task queue, which records the outcome.
 *              Marked only AFTER the enqueue succeeded (and only while still "pending":
 *              a task that already finished is never set back). `escalationQueued[key]`
 *              = { queue, task, queuedAt, redispatch, retryAt?, checkSince? } keeps the
 *              task so the delivery backstop (escalationDeliveryBackstop.ts) can hand it
 *              to its queue again if it is still "queued" QUEUED_STALE_MS later (a task
 *              lost, or every attempt failed); `escalationDeliveryCheckAt` = when the
 *              earliest of them is due (the backstop's query).
 *   "sent" | "failed" | "skipped" (and `true` from older versions)   done
 */
import * as admin from "firebase-admin";
import type { SOSAlertDetails } from "./fcm";

const db = () => admin.firestore();

/** A step runner's claim on an SOS; renewed before every target, so only a dead runner loses it. */
export const LEASE_MS = 60_000;
/** A target claimed longer ago than this by a runner that has since lost its lease is retried. */
export const CLAIM_STALE_MS = 45_000;
/** Most escalation log entries kept on the SOS document; later ones go to sos_events/{id}/escalation_log. */
export const ESCALATION_LOG_MAX = 150;

export type TargetStatus = "pending" | "queued" | "sent" | "failed" | "skipped";

/** A target still "queued" this long after it was handed to its queue is handed over again. */
export const QUEUED_STALE_MS = 10 * 60_000;
/** After a task's last queue attempt failed: back to the backstop this soon. */
export const QUEUED_RETRY_MS = 60_000;
/** Most times one target is handed to its queue again before it is recorded as failed. */
export const MAX_REDISPATCH = 3;

export type DeliveryQueue = "sendSosSms" | "placeSosCall";

/** escalationQueued[key]: what the backstop needs to send it again */
export interface QueuedDelivery {
  queue: DeliveryQueue;
  task: Record<string, unknown>;
  /** When it was (last) handed to the queue (ms) */
  queuedAt: number;
  /** How many times the backstop handed it over again */
  redispatch: number;
  /** Due again at this time instead of queuedAt + QUEUED_STALE_MS (the queue gave up on it) */
  retryAt?: number;
  /** An attempt timed out at this time: look for what it may have sent before sending again */
  checkSince?: number;
}

/** When the backstop should look at a queued target again (ms). */
export function queuedDueAt(rec: Partial<QueuedDelivery> | undefined | null): number {
  if (typeof rec?.retryAt === "number") return rec.retryAt;
  return (typeof rec?.queuedAt === "number" ? rec.queuedAt : 0) + QUEUED_STALE_MS;
}

/** The earlier of a stored escalationDeliveryCheckAt and `ms`. */
export function earlierCheckAt(stored: unknown, ms: number): admin.firestore.Timestamp {
  const cur = (stored as { toMillis?: () => number } | null | undefined)?.toMillis?.();
  return admin.firestore.Timestamp.fromMillis(typeof cur === "number" && cur < ms ? cur : ms);
}

/** Done for the step runner (never claimed again). "queued" is followed up by the delivery backstop. */
export function isTargetDone(status: unknown): boolean {
  return status === true || status === "queued" || status === "sent" || status === "failed" || status === "skipped";
}

export function sosRef(sosId: string): admin.firestore.DocumentReference {
  return db().collection("sos_events").doc(sosId);
}

/** Open and not frozen (acknowledged / resolved SOS never text or ring anyone). */
export function isActiveSOS(d: admin.firestore.DocumentData | undefined | null): boolean {
  return !!d && !d.resolvedAt && d.escalationState !== "frozen";
}

/**
 * Closed by the system, not by a person: a new press superseded it, or it timed out.
 * Nobody said "I'm safe" or "I've got it", so the person's emergency contacts —
 * the only people who hear of an SOS without guardians — are still texted.
 */
export function closedBySystem(d: admin.firestore.DocumentData | undefined | null): boolean {
  return !!d?.resolvedAt && d.resolvedBy === "system";
}

/** Whether any emergency-contact text of this SOS is still on its way. */
export function hasOpenContactTexts(d: admin.firestore.DocumentData | undefined | null): boolean {
  return Object.entries((d?.escalationSent ?? {}) as Record<string, unknown>)
    .some(([k, v]) => k.startsWith("contact:") && (v === "pending" || v === "queued"));
}

export function logLength(d: admin.firestore.DocumentData | undefined | null): number {
  return Array.isArray(d?.escalationLog) ? d!.escalationLog.length : 0;
}

/** A full log entry (the shape the apps and the call-status webhook expect). */
export function logRecord(entry: Record<string, unknown>): Record<string, unknown> {
  return {
    sentAt: admin.firestore.Timestamp.now(),
    deliveredAt: null,
    readAt: null,
    respondedAt: null,
    response: null,
    ...entry,
  };
}

/**
 * Write `extra` to the SOS and append one log entry. The document keeps at most
 * ESCALATION_LOG_MAX entries (it is read by every status poll); past that, entries
 * go to the escalation_log subcollection. `currentLen` is the log length the caller
 * last read — concurrent writers may overshoot the cap by a few, never without bound.
 */
export async function appendLog(
  sosId: string, entry: Record<string, unknown>, currentLen: number, extra: Record<string, unknown> = {},
): Promise<void> {
  const ref = sosRef(sosId);
  const record = logRecord(entry);
  if (currentLen < ESCALATION_LOG_MAX) {
    await ref.update({ ...extra, escalationLog: admin.firestore.FieldValue.arrayUnion(record) });
    return;
  }
  await ref.collection("escalation_log").add(record);
  await ref.update({ ...extra, escalationLogOverflow: admin.firestore.FieldValue.increment(1) });
}

/** Record a target's outcome (and its log entry). */
export async function finishTarget(
  sosId: string, key: string, status: Exclude<TargetStatus, "pending">,
  entry: Record<string, unknown> | null, currentLen: number, extra: Record<string, unknown> = {},
): Promise<void> {
  const update: Record<string, unknown> = {
    ...extra,
    [`escalationSent.${key}`]: status,
    [`escalationPending.${key}`]: admin.firestore.FieldValue.delete(),
    [`escalationQueued.${key}`]: admin.firestore.FieldValue.delete(),
  };
  if (entry) await appendLog(sosId, entry, currentLen, update);
  else await sosRef(sosId).update(update);
}

/**
 * Whether this guardian link may see the person's location (opt-out: only an explicit
 * `canSeeLocation: false` hides it). Applies during an SOS too: a guardian the person
 * hid her location from still gets the SOS, but never where she is.
 */
export function linkSeesLocation(link: admin.firestore.DocumentData | undefined | null): boolean {
  return link?.permissions?.canSeeLocation !== false;
}

/** Whether this guardian link may see the person's battery (opt-out, like location). */
export function linkSeesBattery(link: admin.firestore.DocumentData | undefined | null): boolean {
  return link?.permissions?.canSeeBattery !== false;
}

/** A guardian's SOS alert carries only what their link lets them see. */
export function alertDetailsFor(
  personId: string, sos: admin.firestore.DocumentData, link: admin.firestore.DocumentData | undefined | null,
): SOSAlertDetails {
  const locate = linkSeesLocation(link);
  return {
    protectedPersonId: personId,
    batteryLevel: linkSeesBattery(link) ? sos.batteryLevel ?? null : null,
    latitude: locate ? sos.latitude ?? null : null,
    longitude: locate ? sos.longitude ?? null : null,
  };
}

export async function markFairUseLimited(sosId: string): Promise<void> {
  await sosRef(sosId).update({ fairUseLimited: true });
}
