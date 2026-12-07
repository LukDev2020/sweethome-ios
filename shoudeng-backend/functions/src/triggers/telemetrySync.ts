import { onDocumentWritten, onDocumentCreated } from "firebase-functions/v2/firestore";
import type { DocumentData } from "firebase-admin/firestore";
import { syncActiveSos, syncGuardianCount, noteCheckIn } from "../services/telemetryState";

/**
 * Keep the denormalised fields on user_telemetry (services/telemetryState.ts) in
 * step with the collections they summarise, whoever writes those collections:
 *
 *   sos_events/{id}       created / resolved / deleted  → activeSosId
 *   guardian_links/{id}   created / status change / deleted → guardianCount
 *   checkins/{id}         created                       → lastCheckInAt
 *
 * Each handler re-derives the value from the source collection (order-independent,
 * idempotent: a late or repeated event writes the same answer) and only touches a
 * telemetry document that exists (an erased account is never brought back). Every
 * reader falls back to the source query when a field is missing or stale, so a
 * missed event costs a query, never a wrong answer for long.
 */

const isOpen = (d: DocumentData | undefined) => !!d && (d.resolvedAt === null || d.resolvedAt === undefined);

/** sos_events write: re-sync only when the SOS opened, closed or went away (not on every trail update). */
export async function onSOSWrite(before: DocumentData | undefined, after: DocumentData | undefined): Promise<void> {
  if (isOpen(before) === isOpen(after) && before && after) return;
  const personId = (after?.protectedPersonId ?? before?.protectedPersonId) as unknown;
  if (typeof personId !== "string" || !personId) return;
  await syncActiveSos(personId);
}

/** guardian_links write: re-count when a link appeared, disappeared or changed status. */
export async function onGuardianLinkWrite(before: DocumentData | undefined, after: DocumentData | undefined): Promise<void> {
  if (before && after && before.status === after.status) return;
  const people = new Set([before?.protectedPersonId, after?.protectedPersonId]
    .filter((p): p is string => typeof p === "string" && p.length > 0));
  await Promise.all([...people].map((p) => syncGuardianCount(p)));
}

/**
 * checkins create (/checkin, arrival reports, anything later): raise lastCheckInAt.
 * A failed write throws, so the event is retried (the route's own write is best-effort).
 */
export async function onCheckinCreate(data: DocumentData | undefined): Promise<void> {
  const userId = data?.userId;
  const at = typeof data?.timestamp?.toDate === "function" ? (data.timestamp.toDate() as Date) : null;
  if (typeof userId !== "string" || !userId || !at || isNaN(at.getTime())) return;
  await noteCheckIn(userId, at, { onlyIfExists: true, throwOnError: true });
}

export const syncTelemetryOnSOSWrite = onDocumentWritten(
  { document: "sos_events/{sosId}", retry: true, timeoutSeconds: 60 },
  (event) => onSOSWrite(event.data?.before?.data(), event.data?.after?.data())
);

export const syncTelemetryOnGuardianLinkWrite = onDocumentWritten(
  { document: "guardian_links/{linkId}", retry: true, timeoutSeconds: 60 },
  (event) => onGuardianLinkWrite(event.data?.before?.data(), event.data?.after?.data())
);

export const syncTelemetryOnCheckinCreate = onDocumentCreated(
  { document: "checkins/{checkinId}", retry: true, timeoutSeconds: 60 },
  (event) => onCheckinCreate(event.data?.data())
);
