import * as admin from "firebase-admin";
import { activeSOSDoc } from "./escalation";
import { sameWorldRecipients } from "./synthetic";
import { TtlCache } from "./concurrency";

// ---------------------------------------------------------------------------
// Live location during an SOS
// ---------------------------------------------------------------------------
//
// While an SOS is open, every location report moves the SOS position and adds to
// its trail (thinned: a point every 15 s or 15 m).
//
// The SOS document is also written by the escalation, acknowledgements and the crew,
// and read by every guardian's status poll, so the trail is kept off it:
//   - sos_events/{id}/trail/{fixMs}: every kept point (evidence, incident reports)
//   - the SOS document: the latest fix + an overview `trail` of at most
//     TRAIL_PARENT_MAX points — the last TRAIL_RECENT_POINTS at full detail, older
//     ones thinned — so the apps' map still draws the whole path from one read
//   - at most one write per SOS_LOCATION_MIN_INTERVAL_MS of fix time per SOS

/** Most points the SOS document's own `trail` holds (the full trail is in the subcollection). */
export const TRAIL_PARENT_MAX = 60;
/** The newest points kept at full detail on the SOS document. */
export const TRAIL_RECENT_POINTS = 20;
/** Kept for callers: the most points the SOS document's `trail` holds. */
export const TRAIL_MAX_POINTS = TRAIL_PARENT_MAX;
export const TRAIL_MIN_GAP_MS = 15_000;
export const TRAIL_MIN_MOVE_M = 15;
/** At most one SOS location write per this much fix time (a phone reporting every second costs 1 write / 5 s). */
export const SOS_LOCATION_MIN_INTERVAL_MS = 5_000;

export interface TrailPoint { latitude: number; longitude: number; at: string }

const db = () => admin.firestore();

/** Metres between two coordinates (haversine). */
export function distanceMeters(a: { latitude: number; longitude: number }, b: { latitude: number; longitude: number }): number {
  const r = 6_371_000;
  const rad = (d: number) => (d * Math.PI) / 180;
  const dLat = rad(b.latitude - a.latitude);
  const dLng = rad(b.longitude - a.longitude);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.latitude)) * Math.cos(rad(b.latitude)) * Math.sin(dLng / 2) ** 2;
  return 2 * r * Math.asin(Math.sqrt(h));
}

/** Whether a new point is worth keeping in the trail. */
export function shouldAppend(last: TrailPoint | undefined, next: TrailPoint): boolean {
  if (!last) return true;
  const gap = Date.parse(next.at) - Date.parse(last.at);
  return gap >= TRAIL_MIN_GAP_MS || distanceMeters(last, next) >= TRAIL_MIN_MOVE_M;
}

/**
 * The SOS document's overview trail with one more point: past TRAIL_PARENT_MAX the
 * older part is halved (every other point), the newest TRAIL_RECENT_POINTS stay.
 */
export function withTrailPoint(trail: TrailPoint[], point: TrailPoint): TrailPoint[] {
  const next = [...trail, point];
  if (next.length <= TRAIL_PARENT_MAX) return next;
  const recent = next.slice(-TRAIL_RECENT_POINTS);
  const older = next.slice(0, next.length - TRAIL_RECENT_POINTS).filter((_, i) => i % 2 === 0);
  return [...older, ...recent];
}

const isCoordinate = (lat: unknown, lng: unknown): lat is number =>
  typeof lat === "number" && typeof lng === "number" && Number.isFinite(lat) && Number.isFinite(lng) &&
  Math.abs(lat) <= 90 && Math.abs(lng as number) <= 180;

/**
 * How much older than the SOS's last fix a report may be and still move it. Both
 * are phone fix times (`fixAt` is only written here), so this only absorbs small
 * clock corrections; a report replayed from the offline queue is far older.
 */
export const SOS_FIX_ORDER_MARGIN_MS = 2 * 60 * 1000;

/**
 * Fix time (ms) of the last SOS location this instance wrote, per person: skips the
 * query too. Bounded (one gen-2 instance serves many people); an entry only has to
 * live for the throttle interval — after that the SOS document's own fixAt decides.
 */
const lastWrittenFix = new TtlCache<number>(SOS_LOCATION_MIN_INTERVAL_MS * 2, 20_000);

/** Tests only. */
export function __resetSosTrackingForTests(): void {
  lastWrittenFix.clear();
}

function tooSoon(lastMs: number | null | undefined, atMs: number): boolean {
  return typeof lastMs === "number" && Math.abs(atMs - lastMs) < SOS_LOCATION_MIN_INTERVAL_MS;
}

/**
 * Move the person's open SOS (if any) to this position, unless the SOS already has
 * a clearly newer fix (a replayed offline report must not move the guardians' map
 * back) or one less than SOS_LOCATION_MIN_INTERVAL_MS away. Ordered against the SOS
 * document's own `fixAt`, never user_telemetry: an SOS opened before this field
 * existed always takes the report. Returns whether an SOS was updated. Never throws
 * into the location report.
 */
export async function recordSOSLocation(
  userId: string, latitude: unknown, longitude: unknown, at: Date = new Date()
): Promise<boolean> {
  if (!isCoordinate(latitude, longitude)) return false;
  const atMs = at.getTime();
  if (tooSoon(lastWrittenFix.get(userId), atMs)) return false;
  try {
    const open = await activeSOSDoc(userId);
    if (!open) return false;
    const seen = open.data()?.fixAt;
    if (tooSoon(typeof seen?.toMillis === "function" ? seen.toMillis() : null, atMs)) return false;
    const written = await db().runTransaction(async (t) => {
      const data = (await t.get(open.ref)).data() ?? {};
      const fixAtMs = typeof data.fixAt?.toMillis === "function" ? data.fixAt.toMillis() as number : null;
      if (fixAtMs !== null && atMs < fixAtMs - SOS_FIX_ORDER_MARGIN_MS) return false;
      if (tooSoon(fixAtMs, atMs)) return false;
      const trail: TrailPoint[] = Array.isArray(data.trail) ? data.trail : [];
      const point: TrailPoint = { latitude, longitude: longitude as number, at: at.toISOString() };
      const update: Record<string, unknown> = {
        latitude,
        longitude,
        locationUpdatedAt: admin.firestore.Timestamp.fromDate(at),
        fixAt: admin.firestore.Timestamp.fromMillis(Math.max(atMs, fixAtMs ?? atMs)),
      };
      // The trail stays in time order: a slightly older fix (inside the margin)
      // moves the pin but is not added after a newer point
      const last = trail[trail.length - 1];
      const inOrder = fixAtMs === null || !last || Date.parse(last.at) <= atMs;
      if (inOrder && shouldAppend(last, point)) {
        update.trail = withTrailPoint(trail, point);
        t.set(open.ref.collection("trail").doc(String(atMs)), { ...point, atMs });
      }
      t.update(open.ref, update);
      return true;
    });
    if (written) lastWrittenFix.set(userId, atMs);
    return written;
  } catch (error) {
    console.warn("[SOS] live location update failed:", error);
    return false;
  }
}

/**
 * The overview trail with these points merged in, in time order (one entry per fix
 * time), thinned like withTrailPoint when it grows past TRAIL_PARENT_MAX.
 */
export function mergeTrailPoints(trail: TrailPoint[], points: TrailPoint[]): TrailPoint[] {
  const byAt = new Map<string, TrailPoint>();
  for (const p of [...trail, ...points]) if (p && typeof p.at === "string") byAt.set(p.at, p);
  let merged = [...byAt.values()].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  while (merged.length > TRAIL_PARENT_MAX) {
    const recent = merged.slice(-TRAIL_RECENT_POINTS);
    const older = merged.slice(0, merged.length - TRAIL_RECENT_POINTS).filter((_, i) => i % 2 === 0);
    merged = [...older, ...recent];
  }
  return merged;
}

/**
 * A batch of reports (the phone's offline queue flushed after a dead zone) during an
 * SOS: EVERY point goes into the SOS trail, in time order — also points older than
 * the SOS's latest fix, which recordSOSLocation would refuse (they are exactly the
 * path the guardians could not see). One point per SOS_LOCATION_MIN_INTERVAL_MS of
 * fix time; each stored under its fix time (sos_events/{id}/trail/{fixMs}), so a
 * batch sent twice writes the same documents. The overview `trail` on the SOS gets
 * them merged in order; the pin moves only if the newest point is not older than
 * the SOS's fix (SOS_FIX_ORDER_MARGIN_MS). Returns how many points were stored.
 * Never throws into the location request.
 */
export async function recordSOSTrailPoints(
  userId: string, points: { latitude: unknown; longitude: unknown; at: Date }[],
): Promise<number> {
  const sorted = points
    .filter((p) => isCoordinate(p.latitude, p.longitude) && Number.isFinite(p.at.getTime()))
    .sort((a, b) => a.at.getTime() - b.at.getTime());
  const kept: { point: TrailPoint; ms: number }[] = [];
  for (const p of sorted) {
    const ms = p.at.getTime();
    if (kept.length > 0 && ms - kept[kept.length - 1].ms < SOS_LOCATION_MIN_INTERVAL_MS) continue;
    kept.push({ ms, point: { latitude: p.latitude as number, longitude: p.longitude as number, at: p.at.toISOString() } });
  }
  if (kept.length === 0) return 0;
  try {
    const open = await activeSOSDoc(userId);
    if (!open) return 0;
    const newest = kept[kept.length - 1];
    const moved = await db().runTransaction(async (t) => {
      const data = (await t.get(open.ref)).data() ?? {};
      const fixAtMs = typeof data.fixAt?.toMillis === "function" ? data.fixAt.toMillis() as number : null;
      const trail: TrailPoint[] = Array.isArray(data.trail) ? data.trail : [];
      for (const k of kept) t.set(open.ref.collection("trail").doc(String(k.ms)), { ...k.point, atMs: k.ms });
      const update: Record<string, unknown> = { trail: mergeTrailPoints(trail, kept.map((k) => k.point)) };
      const movePin = fixAtMs === null || newest.ms >= fixAtMs - SOS_FIX_ORDER_MARGIN_MS;
      if (movePin) {
        update.latitude = newest.point.latitude;
        update.longitude = newest.point.longitude;
        update.locationUpdatedAt = admin.firestore.Timestamp.fromMillis(newest.ms);
        update.fixAt = admin.firestore.Timestamp.fromMillis(Math.max(newest.ms, fixAtMs ?? newest.ms));
      }
      t.update(open.ref, update);
      return movePin;
    });
    if (moved) lastWrittenFix.set(userId, newest.ms);
    return kept.length;
  } catch (error) {
    console.warn("[SOS] trail points from a batch not stored:", error);
    return 0;
  }
}

/**
 * The whole trail of an SOS, oldest first: the trail subcollection, merged with the
 * document's own `trail` (SOS from before the subcollection kept up to 300 points
 * there, and one open across the change has both).
 */
export async function fullSOSTrail(doc: admin.firestore.DocumentSnapshot): Promise<TrailPoint[]> {
  const parent: TrailPoint[] = Array.isArray(doc.data()?.trail) ? doc.data()!.trail : [];
  const snap = await doc.ref.collection("trail").orderBy("atMs").get();
  const byAt = new Map<string, TrailPoint>();
  for (const p of parent) if (p && typeof p.at === "string") byAt.set(p.at, { latitude: p.latitude, longitude: p.longitude, at: p.at });
  for (const d of snap.docs) {
    const p = d.data();
    if (typeof p.at === "string") byAt.set(p.at, { latitude: p.latitude, longitude: p.longitude, at: p.at });
  }
  return [...byAt.values()].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

// ---------------------------------------------------------------------------
// A route the person shared during the SOS ("going to the hospital")
// ---------------------------------------------------------------------------

export const ROUTE_MODES = ["walking", "driving", "transit"] as const;
export type RouteMode = typeof ROUTE_MODES[number];

export interface SharedRoute {
  name: string;
  latitude: number;
  longitude: number;
  mode: RouteMode;
  sharedAt: string;
}

/** Validates the body of POST /v1/sos/route; null when invalid. */
export function parseRoute(body: Record<string, unknown>, now: Date = new Date()): SharedRoute | null {
  const name = typeof body.name === "string" ? body.name.trim().slice(0, 120) : "";
  const mode = (ROUTE_MODES as readonly string[]).includes(body.mode as string) ? body.mode as RouteMode : "walking";
  if (!name || !isCoordinate(body.latitude, body.longitude)) return null;
  return { name, latitude: body.latitude as number, longitude: body.longitude as number, mode, sharedAt: now.toISOString() };
}

/**
 * Active guardians of a person (for SOS route / "safe" notices, crash reports,
 * shift watchers). Only those in the person's world: a bot's guardians are bots.
 */
export async function activeGuardianIds(personId: string): Promise<string[]> {
  const snap = await db().collection("guardian_links")
    .where("protectedPersonId", "==", personId).where("status", "==", "active").get();
  return sameWorldRecipients(personId, snap.docs.map((d) => d.data().guardianId as string), "guardians");
}
