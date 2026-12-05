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
 *   "queued"   handed to the SMS / call task queue, which records the outcome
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
