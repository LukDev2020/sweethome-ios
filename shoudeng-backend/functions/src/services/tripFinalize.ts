/**
 * Closing a recorded trip and keeping its totals right (services/tripTrack.ts rules).
 *
 *  - POST /v1/trip/:id/end      → finalizeTrip(…, "end")      the person stops it
 *  - a late batch after the end  → finalizeTrip(…, "recompute") totals summed again
 *  - the 5-minute job            → runTripAutoClose             still "recording" 12.5 h
 *    after the start (the phone was killed or lost): closed by the server
 *
 * Everything runs in a transaction with the trip document: a points upload (which
 * updates the trip in its own transaction) and an end can't interleave, so the
 * totals always match the points stored.
 */
import * as admin from "firebase-admin";
import { Budget, Stats, forEachDue, logStats, startBudget, tsOf } from "./dueAt";
import { advanceTrack, downsample, emptyTrack, trackDurationSeconds, trackMode, TrackPoint, TrackState } from "./tripTrack";
import { afterTripClosed } from "./tripShare";

type Data = FirebaseFirestore.DocumentData;
const db = () => admin.firestore();

const MIN = 60_000;
/** The phone stops a recording after 12 h */
export const MAX_TRIP_MS = 12 * 60 * MIN;
/** The server closes a trip still "recording" this long after its start */
export const AUTO_CLOSE_AFTER_MS = MAX_TRIP_MS + 30 * MIN;
/** Phone and server clocks differ: points this far outside the trip's time are still taken */
export const TIME_SLACK_MS = 15 * MIN;

/** A trip left recording past the safety net (the guardians' card drops it, the job closes it) */
export function isStaleRecording(trip: Data | undefined, nowMs: number): boolean {
  const start = trip?.startTime?.toMillis?.() as number | undefined;
  return trip?.status === "recording" && typeof start === "number" && nowMs - start > AUTO_CLOSE_AFTER_MS;
}

/**
 * The time span a trip takes points for, on the phone's clock: 12 h (± the slack)
 * from its first point — the batch's own first point when none is stored yet.
 * Measured from the points, not the server's start time, so a phone whose clock is
 * off still records; the same for a trip already ended (a batch that was on the
 * way, or a buffer sent after a restart) — only a cancelled trip takes nothing.
 */
export function pointWindow(trip: Data, batchFirstMs: number | null): { fromMs: number; toMs: number } | null {
  const stored = typeof trip.firstPointAt === "string" ? Date.parse(trip.firstPointAt) : NaN;
  const first = Number.isFinite(stored) ? (batchFirstMs !== null ? Math.min(stored, batchFirstMs) : stored) : batchFirstMs;
  if (first === null) return null;
  // Anchored on the earliest point seen, so the window can only start earlier by the slack
  const anchor = Number.isFinite(stored) ? stored : first;
  return { fromMs: anchor - TIME_SLACK_MS, toMs: anchor + MAX_TRIP_MS + TIME_SLACK_MS };
}

/** Points per page when a whole track is read */
export const POINT_PAGE = 1000;
/** The thinned line kept on an ended trip (map views, ?maxPoints up to this) */
export const POLYLINE_MAX = 1000;

type Query = FirebaseFirestore.Query;
type Tx = FirebaseFirestore.Transaction;

/**
 * Every document of `query` (ordered), page by page (limit + startAfter), never one
 * unbounded read; inside a transaction when `tx` is given.
 */
export async function readPaged(query: Query, tx?: Tx): Promise<Data[]> {
  const out: Data[] = [];
  let after: FirebaseFirestore.QueryDocumentSnapshot | undefined;
  for (;;) {
    let q = query.limit(POINT_PAGE);
    if (after) q = q.startAfter(after);
    const page = tx ? await tx.get(q) : await q.get();
    for (const d of page.docs) out.push(d.data());
    if (page.docs.length < POINT_PAGE) break;
    after = page.docs[page.docs.length - 1];
  }
  return out;
}

/** A trip's points in time order (paged) */
export function readTripPoints(tripId: string, tx?: Tx): Promise<Data[]> {
  return readPaged(db().collection("trips").doc(tripId).collection("points").orderBy("timestamp", "asc"), tx);
}

/** The line stored on the trip (`polyline`): the points thinned to POLYLINE_MAX, detours kept */
export function polylineOf(points: Data[]): Data[] {
  return downsample(points as (Data & { latitude: number; longitude: number })[], POLYLINE_MAX);
}

/** The trip's running totals, when they can be trusted (v2, every batch in order) */
export function cleanTrack(trip: Data | undefined): TrackState | null {
  const t = trip?.track as TrackState | undefined;
  return t && t.v === 2 && t.dirty !== true ? t : null;
}

export type FinalizeReason = "end" | "auto" | "recompute";

export interface FinalizeResult {
  outcome: "ended" | "already_ended" | "cancelled" | "not_recording" | "not_found" | "not_stale" | "recomputed";
  tripId: string;
  totalDistanceMeters?: number;
  pointCount?: number;
  durationSeconds?: number;
  primaryTransportMode?: string | null;
}

function summaryOf(tripId: string, d: Data, outcome: FinalizeResult["outcome"]): FinalizeResult {
  return {
    outcome, tripId,
    totalDistanceMeters: typeof d.totalDistanceMeters === "number" ? d.totalDistanceMeters : 0,
    pointCount: typeof d.track?.usable === "number" ? d.track.usable : (typeof d.pointCount === "number" ? d.pointCount : 0),
    durationSeconds: typeof d.durationSeconds === "number" ? d.durationSeconds : 0,
    primaryTransportMode: d.primaryTransportMode ?? null,
  };
}

/**
 * End (or sum again) a trip in one transaction with its points. `uid`: the owner
 * (checked for "end"). Shared trips leave the guardians' card afterwards.
 */
export async function finalizeTrip(tripId: string, reason: FinalizeReason, o: { uid?: string; now?: Date } = {}): Promise<FinalizeResult> {
  const now = o.now ?? new Date();
  const ref = db().collection("trips").doc(tripId);
  const result = await db().runTransaction(async (tx): Promise<{ r: FinalizeResult; closed: Data | null }> => {
    const snap = await tx.get(ref);
    const trip = snap.exists ? snap.data() : undefined;
    if (!trip || (o.uid !== undefined && trip.userId !== o.uid)) return { r: { outcome: "not_found", tripId }, closed: null };
    if (trip.status === "cancelled") return { r: { outcome: "cancelled", tripId }, closed: null };
    if (reason === "end" && trip.status === "completed") return { r: summaryOf(tripId, trip, "already_ended"), closed: null };
    if (reason === "recompute" && trip.status !== "completed") return { r: { outcome: "not_recording", tripId }, closed: null };
    if (reason !== "recompute" && trip.status !== "recording") return { r: { outcome: "not_recording", tripId }, closed: null };
    if (reason === "auto" && !isStaleRecording(trip, now.getTime())) return { r: { outcome: "not_stale", tripId }, closed: null };

    // Every point in time order (paged) unless the running totals are exact; when
    // read, the thinned line for map views is kept too (else made on first view)
    let track = reason === "recompute" ? null : cleanTrack(trip);
    let polyline: Data[] | null = null;
    if (!track) {
      const pts = await readTripPoints(tripId, tx);
      track = advanceTrack(emptyTrack(), pts as TrackPoint[]);
      polyline = polylineOf(pts);
    }
    const startMs = trip.startTime?.toMillis?.() ?? now.getTime();
    let endMs: number;
    if (reason === "recompute") endMs = trip.endTime?.toMillis?.() ?? now.getTime();
    else if (reason === "auto") endMs = track.lastAt ? Math.max(startMs, Date.parse(track.lastAt)) : startMs + MAX_TRIP_MS;
    else endMs = now.getTime();
    // Duration: first to last point; a trip with fewer than two points: start to end
    const duration = track.usable >= 2 ? trackDurationSeconds(track) : Math.max(0, Math.round((endMs - startMs) / 1000));
    const mode = trackMode(track);
    const update: Data = {
      totalDistanceMeters: Math.round(track.distanceMeters),
      durationSeconds: duration,
      primaryTransportMode: mode,
      track,
      polyline: polyline ?? admin.firestore.FieldValue.delete(),
    };
    if (reason !== "recompute") {
      update.status = "completed";
      update.endTime = tsOf(endMs);
      if (trip.lateCheckAt !== undefined) update.lateCheckAt = null;
      if (reason === "auto") update.closedBy = "server";
    }
    tx.update(ref, update);
    return {
      r: { ...summaryOf(tripId, { ...trip, ...update, track }, reason === "recompute" ? "recomputed" : "ended") },
      closed: reason === "recompute" ? null : trip,
    };
  });
  if (result.closed && (result.closed.shareWithGuardians === true || result.closed.shareWithCrew === true)) {
    await afterTripClosed(result.closed.userId, tripId);
  }
  return result.r;
}

/**
 * Trips still "recording" 12.5 h after their start (the phone stops at 12 h; it was
 * killed, lost or offline): closed with the totals of what reached the server.
 * Runs with the late check every 5 minutes. Index: trips (status, startTime).
 */
export async function runTripAutoClose(now: Date = new Date(), budget: Budget = startBudget(30_000)): Promise<Stats> {
  const stats: Stats = {};
  try {
    await forEachDue("TripAutoClose", db().collection("trips")
      .where("status", "==", "recording")
      .where("startTime", "<=", tsOf(now.getTime() - AUTO_CLOSE_AFTER_MS))
      .orderBy("startTime"),
    async (doc) => (await finalizeTrip(doc.id, "auto", { now })).outcome, { budget, stats });
  } catch (error) {
    console.error("[TripAutoClose] run failed:", error);
  }
  logStats("TripAutoClose", stats);
  return stats;
}
