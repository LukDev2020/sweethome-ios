import * as admin from "firebase-admin";
import { toIso } from "./time";
import { checkinDueFields } from "./dueAt";
import { activityFields } from "./watch";
import { syntheticTag } from "./synthetic";
import { ADDRESS_FORMAT } from "./geocoding";

/**
 * Denormalised state on user_telemetry/{personId}, so the per-request hot paths
 * (location reports, the guardian dashboard, the widget) read one document instead
 * of running a query per person:
 *
 *   activeSosId            the person's open SOS id, or null when none
 *   activeSosVerifiedAt    when that was last confirmed against sos_events
 *   guardianCount          active guardian links (protection layers)
 *   lastCheckInAt          newest check-in (+ checkinOverdueAt, see noteCheckIn)
 *   address (+ addressLat / addressLng / addressAt)   street / district, looked
 *                          up when the person moved ADDRESS_REFRESH_METERS; null when
 *                          that lookup found nothing (tried again from addressRetryAt)
 *
 * Every field is a hint with a safe fallback: a missing field means "unknown" and
 * the caller runs the query it always ran. activeSosId is kept by the sos_events
 * trigger (triggers/telemetrySync.ts) and, for zero lag, by direct calls from the
 * SOS code (markActiveSos / clearActiveSos). A "no SOS" answer older than
 * ACTIVE_SOS_RECHECK_MS is checked again, so even if neither ever ran, a new SOS is
 * picked up within that window.
 */

const db = () => admin.firestore();
const telemetryRef = (personId: string) => db().collection("user_telemetry").doc(personId);

/**
 * A person's stored address (user_telemetry.address, looked up at write time) is
 * looked up again once they are this far from where it was.
 */
export const ADDRESS_REFRESH_METERS = 200;

/** How long an activeSosId answer is trusted before it is checked against sos_events again */
export const ACTIVE_SOS_RECHECK_MS = 2 * 60 * 1000;

const millis = (v: unknown): number | null =>
  v && typeof (v as { toMillis?: unknown }).toMillis === "function" ? (v as { toMillis(): number }).toMillis() : null;

/**
 * What user_telemetry says about an open SOS: the id, null (none), or undefined
 * when it doesn't know (never recorded, or not confirmed recently).
 */
export function activeSosFromTelemetry(tel: admin.firestore.DocumentData | undefined, nowMs = Date.now()): string | null | undefined {
  if (!tel || !("activeSosId" in tel)) return undefined;
  const verified = millis(tel.activeSosVerifiedAt);
  if (verified === null || nowMs - verified > ACTIVE_SOS_RECHECK_MS) return undefined;
  return typeof tel.activeSosId === "string" ? tel.activeSosId : null;
}

/** The fields that record an answer (for a transaction that already holds the doc) */
export function activeSosFields(sosId: string | null, now = new Date()): Record<string, unknown> {
  return { activeSosId: sosId, activeSosVerifiedAt: admin.firestore.Timestamp.fromDate(now) };
}

/** The person's unresolved SOS events (same query as escalation.activeSOSDoc) */
export function openSosQuery(personId: string) {
  return db().collection("sos_events")
    .where("protectedPersonId", "==", personId)
    .where("resolvedAt", "==", null);
}

/** Newest open SOS id in a query result, or null */
export function newestOpenSosId(docs: admin.firestore.QueryDocumentSnapshot[]): string | null {
  if (docs.length === 0) return null;
  const at = (d: admin.firestore.QueryDocumentSnapshot) => millis(d.data().triggeredAt) ?? 0;
  return [...docs].sort((a, b) => at(b) - at(a))[0].id;
}

/**
 * For the SOS code, right after an SOS is created: the next location report follows
 * it without waiting for the trigger. Never throws.
 */
export async function markActiveSos(personId: string, sosId: string, now = new Date()): Promise<void> {
  try {
    await telemetryRef(personId).set({ ...activeSosFields(sosId, now), ...syntheticTag(personId) }, { merge: true });
  } catch (error) {
    console.warn("[Telemetry] activeSosId mark failed:", (error as Error).message);
  }
}

/**
 * For the SOS code, after an SOS is resolved. Only clears when the stored id is
 * this SOS (a newer one opened since stays), and re-checks for another open one.
 * Never throws.
 */
export async function clearActiveSos(personId: string, sosId: string): Promise<void> {
  try {
    const tel = (await telemetryRef(personId).get()).data();
    if (tel && typeof tel.activeSosId === "string" && tel.activeSosId !== sosId) return;
    await syncActiveSos(personId);
  } catch (error) {
    console.warn("[Telemetry] activeSosId clear failed:", (error as Error).message);
  }
}

/**
 * Re-derive activeSosId from sos_events. Only touches an existing telemetry doc
 * (an erased account's doc is never brought back). Returns the id (or null).
 */
export async function syncActiveSos(personId: string, now = new Date()): Promise<string | null | undefined> {
  const ref = telemetryRef(personId);
  return db().runTransaction(async (t) => {
    const [tel, open] = await Promise.all([t.get(ref), t.get(openSosQuery(personId))]);
    if (!tel.exists) return undefined;
    const id = newestOpenSosId(open.docs);
    t.update(ref, activeSosFields(id, now));
    return id;
  });
}

/** Active guardian links of a person (count aggregation: one read per 1000 links) */
function activeGuardiansCount(personId: string) {
  return db().collection("guardian_links")
    .where("protectedPersonId", "==", personId)
    .where("status", "==", "active")
    .count();
}

export async function countActiveGuardians(personId: string): Promise<number> {
  return (await activeGuardiansCount(personId).get()).data().count;
}

/**
 * Re-count guardianCount onto an existing telemetry doc (guardian_links trigger).
 * The count is read inside the transaction: two link triggers racing (one counted
 * before the other link was written, committed after it) would otherwise leave
 * the older count. A link written between the count and the commit makes the
 * transaction run again.
 */
export async function syncGuardianCount(personId: string): Promise<number | undefined> {
  const ref = telemetryRef(personId);
  return db().runTransaction(async (t) => {
    if (!(await t.get(ref)).exists) return undefined;
    const count = (await t.get(activeGuardiansCount(personId))).data().count;
    t.update(ref, { guardianCount: count });
    return count;
  });
}

/** guardianCount from telemetry when recorded, else counted. */
export async function guardianCountOf(personId: string, tel: admin.firestore.DocumentData | null | undefined): Promise<number> {
  return typeof tel?.guardianCount === "number" ? tel.guardianCount : countActiveGuardians(personId);
}

/**
 * The one writer of a person's check-in state on user_telemetry: lastCheckInAt
 * (dashboard, widget, overdue job) and checkinOverdueAt (= check-in + 8 h, the
 * scheduled check-in job's due-at, services/dueAt.ts). Raised to this check-in,
 * never moved back (a replayed older check-in, or the checkins trigger running after
 * the route already wrote the same time, is a read and no write). Called by the
 * routes that write a check-in (/checkin, arrival reports) and by the checkins
 * create trigger (onlyIfExists: an erased account's telemetry is never brought back).
 * Never throws by default (the route: the check-in itself is already stored); the
 * trigger passes `throwOnError` so a failed write is retried (retry: true) — a
 * lastCheckInAt left behind would send the guardians a false "missed check-in".
 */
export async function noteCheckIn(
  personId: string, at: Date, opts: { onlyIfExists?: boolean; throwOnError?: boolean } = {},
): Promise<void> {
  const ref = telemetryRef(personId);
  try {
    await db().runTransaction(async (t) => {
      const tel = await t.get(ref);
      if (opts.onlyIfExists && !tel.exists) return;
      const prev = millis(tel.data()?.lastCheckInAt);
      if (prev !== null && prev >= at.getTime()) return;
      // A check-in is also activity (source "checkin"; "real activity only" guardians ignore it)
      t.set(ref, {
        ...checkinDueFields(at), ...activityFields(tel.data(), at, "checkin", Date.now()), ...syntheticTag(personId),
      }, { merge: true });
    });
  } catch (error) {
    if (opts.throwOnError) throw error;
    console.warn("[Telemetry] check-in state update failed:", (error as Error).message);
  }
}

/** Newest check-in (ISO): telemetry's lastCheckInAt when recorded, else the checkins query. */
export async function lastCheckInIso(personId: string, tel: admin.firestore.DocumentData | null | undefined): Promise<string | null> {
  const recorded = toIso(tel?.lastCheckInAt);
  if (recorded) return recorded;
  const snap = await db().collection("checkins")
    .where("userId", "==", personId)
    .orderBy("timestamp", "desc")
    .limit(1)
    .get();
  return snap.empty ? null : toIso(snap.docs[0].data().timestamp);
}

/**
 * The address to show for this position: telemetry's stored one when it was looked
 * up within ADDRESS_REFRESH_METERS of it (plus a little slack), else `fallback`
 * (a cell-cached lookup; only for positions no report has geocoded yet). A lookup
 * there that found nothing recently (address null, addressRetryAt ahead) is not
 * repeated on the dashboard's path: no address.
 */
export async function addressFor(
  tel: admin.firestore.DocumentData | null | undefined,
  latitude: number,
  longitude: number,
  fallback: (lat: number, lng: number) => Promise<string | null>,
  nowMs = Date.now(),
): Promise<string | null> {
  const near = typeof tel?.addressLat === "number" && typeof tel?.addressLng === "number" &&
    metersBetween(tel.addressLat, tel.addressLng, latitude, longitude) <= ADDRESS_REFRESH_METERS * 1.25;
  // Only in the current format: an older one is looked up again (geocoding.ts
  // caches each cell, so this is usually a cache read), until her next report stores it
  if (near && typeof tel?.address === "string" && tel.addressFormat === ADDRESS_FORMAT) return tel.address;
  if (near && tel?.address === null && (millis(tel.addressRetryAt) ?? 0) > nowMs) return null;
  return fallback(latitude, longitude);
}

/** Haversine distance in metres */
export function metersBetween(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const r = 6_371_000;
  const rad = (d: number) => (d * Math.PI) / 180;
  const dLat = rad(lat2 - lat1);
  const dLng = rad(lng2 - lng1);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * r * Math.asin(Math.sqrt(h));
}
