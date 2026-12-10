import { Router, Request, Response } from "express";
import * as admin from "firebase-admin";
import { authMiddleware } from "../middleware/auth";
import { v4 as uuidv4 } from "uuid";
import { createRateLimiter, RATE_LIMITS } from "../middleware/rateLimit";
import { canViewMovement, sharesAutoTrips, autoTripSettingsOf, NOT_SHARED, MovementKind } from "../services/movementAccess";
import {
  CLIENT_ITEM_ID_RE, ADDRESS_MAX, PLACE_NAME_MAX, MAX_RIDE_POINTS, MAX_RIDE_SEGMENTS,
  EXIT_PRECISIONS, EXIT_CONFIDENCES, SEGMENT_MODES, LAST_EXIT_WINDOW_MS,
  isFiniteNumber, isLatitude, isLongitude, isNonNegative, parseDate, optionalText,
  exitSummary, startSummary, tripSource, lastExitSince, deleteAllRecursive, deleteAllFlat,
} from "../services/autoTrips";
import { sendAutoTripRequest } from "../services/fcm";
import { alertCopyFor, nameOr } from "../services/pushCopy";
import { hhmm } from "../services/localTime";
import {
  normalizeTransportMode, legacyPrimaryMode, emptyTrack, advanceTrack, trackTotals, TrackPoint,
  downsample as dpDownsample, buildGpx, localDateOf, GpxWaypoint,
} from "../services/tripTrack";
import {
  finalizeTrip, pointWindow, isStaleRecording, readPaged, readTripPoints, polylineOf, POLYLINE_MAX,
} from "../services/tripFinalize";
import { sameSyntheticWorld, syntheticTag } from "../services/synthetic";
import {
  parseTripShare, tripShareFields, afterTripStarted, afterTripClosed, markTripArrived, TripShareError,
} from "../services/tripShare";

const router = Router();
const db = admin.firestore();

router.use(authMiddleware);
router.use(createRateLimiter(RATE_LIMITS.telemetry));

/** A guardian may ask the same person once a week */
const REQUEST_INTERVAL_DAYS = 7;

// ---------------------------------------------------------------------------
// Automatic rides (1.1). Static paths come before the /:tripId routes.
// ---------------------------------------------------------------------------

/**
 * GET /v1/trip/auto/settings
 * The caller's own switch: { enabled, recordPlaces, shareWithGuardians, consentVersion, updatedAt }.
 * With ?userId= (a person the caller looks after): only { shared }.
 */
router.get("/auto/settings", async (req: Request, res: Response) => {
  const uid = req.uid!;
  const target = typeof req.query.userId === "string" && req.query.userId ? req.query.userId : uid;
  try {
    if (target === uid) {
      const user = await db.collection("users").doc(uid).get();
      res.json(autoTripSettingsOf(user.data()));
      return;
    }
    const link = await db.collection("guardian_links").doc(`${uid}_${target}`).get();
    if (!link.exists || link.data()?.status !== "active") {
      res.status(403).json({ error: NOT_SHARED });
      return;
    }
    const [visible, user] = await Promise.all([
      canViewMovement(uid, target, "auto"),
      db.collection("users").doc(target).get(),
    ]);
    res.json({ shared: visible && user.data()?.autoTrips?.enabled === true });
  } catch (error) {
    console.error("[Trip] auto settings read error:", error);
    res.status(500).json({ error: "Failed to load settings" });
  }
});

/**
 * PUT /v1/trip/auto/settings
 * Body: { enabled, recordPlaces?, shareWithGuardians, consentVersion? }. Only the
 * person can turn automatic trips on (nobody can do it for them).
 */
router.put("/auto/settings", async (req: Request, res: Response) => {
  const uid = req.uid!;
  const { enabled, recordPlaces, shareWithGuardians, consentVersion } = req.body ?? {};
  if (typeof enabled !== "boolean" || typeof shareWithGuardians !== "boolean") {
    res.status(400).json({ error: "enabled and shareWithGuardians must be true or false" });
    return;
  }
  if (recordPlaces !== undefined && typeof recordPlaces !== "boolean") {
    res.status(400).json({ error: "recordPlaces must be true or false" });
    return;
  }
  if (consentVersion !== undefined && consentVersion !== null &&
      (typeof consentVersion !== "string" || consentVersion.length > 20)) {
    res.status(400).json({ error: "consentVersion must be a short string" });
    return;
  }
  try {
    const ref = db.collection("users").doc(uid);
    const before = autoTripSettingsOf((await ref.get()).data());
    const now = admin.firestore.Timestamp.now();
    const autoTrips: Record<string, unknown> = {
      enabled,
      recordPlaces: typeof recordPlaces === "boolean" ? recordPlaces : before.recordPlaces,
      shareWithGuardians,
      updatedAt: now,
    };
    if (typeof consentVersion === "string") autoTrips.consentVersion = consentVersion;
    if (enabled && !before.enabled) autoTrips.enabledAt = now;
    await ref.set({ autoTrips }, { merge: true });
    res.json(autoTripSettingsOf((await ref.get()).data()));
  } catch (error) {
    console.error("[Trip] auto settings write error:", error);
    res.status(500).json({ error: "Failed to save settings" });
  }
});

interface RideInput {
  clientTripId: string;
  start: Date;
  end: Date;
  startPlace: Record<string, unknown>;
  exit: Record<string, unknown>;
  segments: Record<string, unknown>[];
  points: Record<string, unknown>[];
  totalDistanceMeters: number | null;
}

/** How far ahead of the server a phone's clock may be for a ride it uploads */
const RIDE_CLOCK_SLACK_MS = 15 * 60_000;

/** Validates POST /v1/trip/auto; returns the error message or the cleaned ride. */
function parseRide(body: Record<string, unknown>): string | RideInput {
  const { clientTripId, startTime, endTime, start, exit, segments, points, totalDistanceMeters } = body;
  if (typeof clientTripId !== "string" || !CLIENT_ITEM_ID_RE.test(clientTripId)) return "Invalid clientTripId";
  const startAt = parseDate(startTime);
  const endAt = parseDate(endTime);
  if (!startAt || !endAt) return "startTime and endTime must be ISO-8601 dates";
  if (endAt.getTime() < startAt.getTime()) return "endTime is before startTime";
  // A ride from the future (a phone clock far ahead) became the guardian's "last
  // exit" and hid every real ride until that date passed
  const latest = Date.now() + RIDE_CLOCK_SLACK_MS;
  if (endAt.getTime() > latest) return "endTime is in the future";

  if (!start || typeof start !== "object") return "start is required";
  const s = start as Record<string, unknown>;
  if (!isLatitude(s.latitude) || !isLongitude(s.longitude) || !isNonNegative(s.accuracy)) return "Invalid start location";
  const sAddress = optionalText(s.address, ADDRESS_MAX);
  const sPlace = optionalText(s.placeName, PLACE_NAME_MAX);
  if (sAddress === undefined || sPlace === undefined) return "Invalid start address";

  if (!exit || typeof exit !== "object") return "exit is required";
  const e = exit as Record<string, unknown>;
  if (!isLatitude(e.latitude) || !isLongitude(e.longitude) || !isNonNegative(e.accuracy)) return "Invalid exit location";
  const exitAt = parseDate(e.time);
  if (!exitAt) return "Invalid exit time";
  if (exitAt.getTime() > latest) return "exit time is in the future";
  if (!(EXIT_PRECISIONS as readonly string[]).includes(e.precision as string)) return "Invalid exit precision";
  if (!(EXIT_CONFIDENCES as readonly string[]).includes(e.confidence as string)) return "Invalid exit confidence";
  const eAddress = optionalText(e.address, ADDRESS_MAX);
  const ePlace = optionalText(e.placeName, PLACE_NAME_MAX);
  if (eAddress === undefined || ePlace === undefined) return "Invalid exit address";
  if (e.likelyOwnVehicle !== undefined && e.likelyOwnVehicle !== null && typeof e.likelyOwnVehicle !== "boolean") {
    return "likelyOwnVehicle must be true or false";
  }

  const segs = segments === undefined || segments === null ? [] : segments;
  if (!Array.isArray(segs) || segs.length > MAX_RIDE_SEGMENTS) return `segments: at most ${MAX_RIDE_SEGMENTS}`;
  const cleanSegs: Record<string, unknown>[] = [];
  for (const raw of segs) {
    const g = (raw ?? {}) as Record<string, unknown>;
    const gs = parseDate(g.startTime);
    const ge = parseDate(g.endTime);
    if (!gs || !ge) return "Invalid segment time";
    // One vocabulary (services/tripTrack.ts): older words are mapped, anything else is unknown
    const norm = normalizeTransportMode(g.transportMode);
    const mode = norm && (SEGMENT_MODES as readonly string[]).includes(norm) ? norm : "unknown";
    cleanSegs.push({
      startTime: gs.toISOString(),
      endTime: ge.toISOString(),
      transportMode: mode,
      distanceMeters: isNonNegative(g.distanceMeters) ? g.distanceMeters : 0,
      pointCount: isNonNegative(g.pointCount) ? Math.round(g.pointCount) : 0,
    });
  }

  if (!Array.isArray(points)) return "points must be an array";
  if (points.length > MAX_RIDE_POINTS) return `points: at most ${MAX_RIDE_POINTS}`;
  const cleanPoints: Record<string, unknown>[] = [];
  for (const raw of points) {
    const p = (raw ?? {}) as Record<string, unknown>;
    const at = parseDate(p.timestamp);
    if (!isLatitude(p.latitude) || !isLongitude(p.longitude) || !at) return "Invalid point";
    cleanPoints.push({
      latitude: p.latitude,
      longitude: p.longitude,
      accuracy: isNonNegative(p.accuracy) ? p.accuracy : 0,
      altitude: isFiniteNumber(p.altitude) ? p.altitude : null,
      speed: isFiniteNumber(p.speed) && p.speed >= 0 ? p.speed : null,
      timestamp: at.toISOString(),
      activityType: normalizeTransportMode(p.activityType),
    });
  }
  if (totalDistanceMeters !== undefined && totalDistanceMeters !== null && !isNonNegative(totalDistanceMeters)) {
    return "Invalid totalDistanceMeters";
  }

  return {
    clientTripId,
    start: startAt,
    end: endAt,
    startPlace: { latitude: s.latitude, longitude: s.longitude, accuracy: s.accuracy, address: sAddress, placeName: sPlace },
    exit: {
      latitude: e.latitude, longitude: e.longitude, accuracy: e.accuracy,
      time: admin.firestore.Timestamp.fromDate(exitAt),
      precision: e.precision, confidence: e.confidence,
      address: eAddress, placeName: ePlace,
      parked: false,
      likelyOwnVehicle: e.likelyOwnVehicle === true,
    },
    segments: cleanSegs,
    points: cleanPoints,
    totalDistanceMeters: isNonNegative(totalDistanceMeters) ? totalDistanceMeters : null,
  };
}

/**
 * POST /v1/trip/auto
 * One whole automatic ride: { clientTripId, startTime, endTime, start, exit, segments, points }.
 * Idempotent: the doc id is auto_<clientTripId>, so a retried upload returns 200.
 */
router.post("/auto", async (req: Request, res: Response) => {
  const uid = req.uid!;
  const ride = parseRide(req.body ?? {});
  if (typeof ride === "string") {
    res.status(400).json({ error: ride });
    return;
  }
  const tripId = `auto_${ride.clientTripId}`;
  const ref = db.collection("trips").doc(tripId);

  const existingAnswer = async (): Promise<boolean> => {
    const existing = await ref.get();
    if (!existing.exists) return false;
    if (existing.data()?.userId === uid) res.status(200).json({ tripId, created: false });
    else res.status(409).json({ error: "Trip id already used" });
    return true;
  };

  try {
    // A retry of a ride already saved is answered first, even if the switch is now off
    if (await existingAnswer()) return;
    const user = await db.collection("users").doc(uid).get();
    if (user.data()?.autoTrips?.enabled !== true) {
      res.status(403).json({ error: "Auto trips are off" });
      return;
    }

    // The phone's distance when sent, else the points' (the same rules as every trip)
    const distance = ride.totalDistanceMeters ?? trackTotals(ride.points as unknown as TrackPoint[]).distanceMeters;

    const now = admin.firestore.Timestamp.now();
    const batch = db.batch();
    batch.create(ref, {
      userId: uid,
      source: "auto",
      kind: "ride",
      clientTripId: ride.clientTripId,
      status: "completed",
      startTime: admin.firestore.Timestamp.fromDate(ride.start),
      endTime: admin.firestore.Timestamp.fromDate(ride.end),
      totalDistanceMeters: Math.round(distance),
      pointCount: ride.points.length,
      durationSeconds: Math.round((ride.end.getTime() - ride.start.getTime()) / 1000),
      primaryTransportMode: "automotive",
      segments: ride.segments,
      start: ride.startPlace,
      exit: ride.exit,
      detectorVersion: "1",
      createdAt: now,
      ...syntheticTag(uid),
    });
    ride.points.forEach((p, i) => {
      // Ordered ids keep the points readable in the console; order comes from timestamp
      batch.set(ref.collection("points").doc(`p${String(i).padStart(3, "0")}`), { ...p, seq: i + 1 });
    });
    try {
      await batch.commit();
    } catch (error) {
      // Two uploads of the same ride at once: the loser answers like a retry
      if ((error as { code?: number }).code === 6 && await existingAnswer()) return;
      throw error;
    }
    res.status(201).json({ tripId, created: true });
  } catch (error) {
    console.error("[Trip] auto upload error:", error);
    res.status(500).json({ error: "Failed to save the ride" });
  }
});

/**
 * DELETE /v1/trip/auto/all
 * Turning automatic trips off with "delete everything": every automatic ride
 * (with points) and every place stayed.
 */
router.delete("/auto/all", async (req: Request, res: Response) => {
  const uid = req.uid!;
  try {
    const deletedTrips = await deleteAllRecursive(
      db.collection("trips").where("userId", "==", uid).where("source", "==", "auto"));
    const deletedVisits = await deleteAllFlat(db.collection("place_visits").where("userId", "==", uid));
    res.json({ deletedTrips, deletedVisits });
  } catch (error) {
    console.error("[Trip] delete all auto error:", error);
    res.status(500).json({ error: "Failed to delete automatic trips" });
  }
});

/**
 * GET /v1/trip/last-exit?userId=
 * Where the person last got out of a vehicle (within 24 h), or { exit: null }.
 */
router.get("/last-exit", async (req: Request, res: Response) => {
  const uid = req.uid!;
  const target = typeof req.query.userId === "string" && req.query.userId ? req.query.userId : uid;
  try {
    if (!(await canViewMovement(uid, target, "auto"))) {
      res.status(403).json({ error: NOT_SHARED });
      return;
    }
    const last = await lastExitSince(target, Date.now() - LAST_EXIT_WINDOW_MS);
    const exit = last ? exitSummary(last.trip) : null;
    res.json({ exit: last && exit ? { tripId: last.tripId, ...exit } : null });
  } catch (error) {
    console.error("[Trip] last exit error:", error);
    res.status(500).json({ error: "Failed to load the last exit" });
  }
});

/**
 * POST /v1/trip/auto/request  { personId }
 * A guardian asks the person to turn on automatic trips. Only a push: the person
 * goes through consent and permissions on their own phone. Once a week per pair.
 */
router.post("/auto/request", async (req: Request, res: Response) => {
  const uid = req.uid!;
  const personId = req.body?.personId;
  if (typeof personId !== "string" || !personId || personId === uid) {
    res.status(400).json({ error: "personId is required" });
    return;
  }
  try {
    const link = await db.collection("guardian_links").doc(`${uid}_${personId}`).get();
    // Across the bot / real boundary a link does not count (no request, no push)
    if (!link.exists || link.data()?.status !== "active" || !sameSyntheticWorld(uid, personId)) {
      res.status(403).json({ error: "No active guardian link for this person" });
      return;
    }
    const ref = db.collection("auto_trip_requests").doc(`${uid}_${personId}`);
    const prev = await ref.get();
    const prevMs = prev.data()?.requestedAt?.toMillis?.() as number | undefined;
    const intervalMs = REQUEST_INTERVAL_DAYS * 86400_000;
    if (typeof prevMs === "number" && Date.now() - prevMs < intervalMs) {
      const retryAfterDays = Math.max(1, Math.ceil((prevMs + intervalMs - Date.now()) / 86400_000));
      res.status(429).json({ error: "Already asked", retryAfterDays });
      return;
    }
    await ref.set({
      guardianId: uid,
      personId,
      requestedAt: admin.firestore.Timestamp.now(),
      status: "pending",
    });
    try {
      const [guardian, copy] = await Promise.all([
        db.collection("users").doc(uid).get(),
        alertCopyFor(personId),
      ]);
      await sendAutoTripRequest(personId, nameOr(guardian.data()?.displayName, copy), uid);
    } catch (error) {
      console.warn("[Trip] auto trip request push failed:", (error as Error).message);
    }
    res.json({ sent: true });
  } catch (error) {
    console.error("[Trip] auto trip request error:", error);
    res.status(500).json({ error: "Failed to send the request" });
  }
});

/**
 * POST /v1/trip/start
 * Start a new trip recording. Optional next stop (all fields optional):
 *   { destination: { name, address?, latitude?, longitude? }, eta: ISO, mode: walk|bike|drive,
 *     shareWithGuardians: bool, shareWithCrew: bool }
 * Shared with guardians: pushed to them (trip_started) and shown in their list;
 * with the crew: an "on my way" note, only while on shift (services/tripShare.ts).
 */
router.post("/start", async (req: Request, res: Response) => {
  const uid = req.uid!;
  const tripId = uuidv4();
  const now = admin.firestore.Timestamp.now();
  const share = parseTripShare(req.body ?? {}, now.toDate().getTime());
  if ("error" in share) {
    res.status(400).json({ error: share.error });
    return;
  }
  const shareFields = tripShareFields(share);

  try {
    const trip = {
      userId: uid,
      source: "manual",
      status: "recording",
      startTime: now,
      endTime: null,
      totalDistanceMeters: 0,
      pointCount: 0,
      durationSeconds: 0,
      primaryTransportMode: null,
      segments: [],
      createdAt: now,
      track: emptyTrack(),
      ...shareFields,
      ...syntheticTag(uid),
    };
    await db.collection("trips").doc(tripId).set(trip);
    const shared = share.shareWithGuardians || share.shareWithCrew
      ? await afterTripStarted(uid, tripId, trip, now.toDate().getTime())
      : { guardiansNotified: 0, crew: false };

    res.status(201).json({
      tripId,
      startTime: now.toDate().toISOString(),
      ...(share.shareWithGuardians && { guardiansNotified: shared.guardiansNotified }),
      ...(share.shareWithCrew && { sharedWithCrew: shared.crew }),
    });
  } catch (error) {
    console.error("[Trip] start error:", error);
    res.status(500).json({ error: "Failed to start trip" });
  }
});

/** A next-stop trip shared with guardians or the crew (their views must drop it when it closes) */
const wasShared = (trip: admin.firestore.DocumentData | undefined) =>
  trip?.shareWithGuardians === true || trip?.shareWithCrew === true;

/**
 * POST /v1/trip/:tripId/arrived
 * The phone's geofence (100 m) saw the destination: guardians it was shared with are
 * told once (trip_arrived). The trip keeps recording until it is ended.
 */
router.post("/:tripId/arrived", async (req: Request, res: Response) => {
  try {
    const r = await markTripArrived(req.uid!, req.params.tripId, new Date());
    res.json({ success: true, alreadyArrived: !r.first, guardiansNotified: r.guardiansNotified });
  } catch (error) {
    if (error instanceof TripShareError) {
      res.status(error.status).json({ error: error.message });
      return;
    }
    console.error("[Trip] arrived error:", error);
    res.status(500).json({ error: "Failed to record the arrival" });
  }
});

/** A transaction that lost to concurrent writes (retryable): one definition, services/contention.ts */
import { isContention } from "../services/contention";
export { isContention };

/** Most points one upload may carry (the phone sends at most this many per request) */
export const MAX_POINTS_PER_REQUEST = 100;

/**
 * A Live Track point as stored, or null when it can't be used: latitude/longitude
 * must be in range; a timestamp, when sent, must be a readable date (stored as
 * ISO so string order is time order). Missing timestamp = arrival time. The
 * activity is mapped to the shared vocabulary (services/tripTrack.ts).
 */
export function cleanTripPoint(raw: unknown, nowIso: string): Record<string, unknown> | null {
  const p = (raw ?? {}) as Record<string, unknown>;
  if (!isLatitude(p.latitude) || !isLongitude(p.longitude)) return null;
  let timestamp = nowIso;
  if (p.timestamp !== undefined && p.timestamp !== null) {
    const at = parseDate(p.timestamp);
    if (!at) return null;
    timestamp = at.toISOString();
  }
  return {
    latitude: p.latitude,
    longitude: p.longitude,
    accuracy: isNonNegative(p.accuracy) ? p.accuracy : 0,
    altitude: isFiniteNumber(p.altitude) ? p.altitude : null,
    speed: isNonNegative(p.speed) ? p.speed : null,
    timestamp,
    activityType: normalizeTransportMode(p.activityType),
  };
}

/**
 * The point's document id: its time and place. A batch sent again (the answer was
 * lost, the phone retried) writes the same ids, so nothing is stored twice.
 */
export function pointDocId(p: Record<string, unknown>): string {
  const key = `${Number(p.latitude).toFixed(7)},${Number(p.longitude).toFixed(7)}`;
  let h = 0x811c9dc5;
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return `t${Date.parse(String(p.timestamp))}_${h.toString(16).padStart(8, "0")}`;
}

/**
 * POST /v1/trip/:tripId/points  { points: [...] }  (at most 100: more → 413)
 * Adds GPS points to the caller's trip. Answer: { success, added, duplicates?, rejected? }.
 *  - Idempotent: a point already stored (same time and place) is not added again.
 *  - A trip takes points from 12 h after its first point (services/tripFinalize.ts
 *    pointWindow), still recording or already ended — a batch that was on the way
 *    when it was stopped, or a buffer sent after a restart — and an ended trip's
 *    totals are summed again. Points outside the window are rejected (counted).
 *    A cancelled trip: 409. A trip left recording past 12.5 h is closed by the
 *    upload (the server's job would close it within 5 minutes anyway).
 */
router.post("/:tripId/points", async (req: Request, res: Response) => {
  const uid = req.uid!;
  const { tripId } = req.params;
  const { points } = req.body ?? {};

  if (!Array.isArray(points) || points.length === 0) {
    res.status(400).json({ error: "points array is required" });
    return;
  }
  if (points.length > MAX_POINTS_PER_REQUEST) {
    res.status(413).json({ error: `At most ${MAX_POINTS_PER_REQUEST} points per request`, max: MAX_POINTS_PER_REQUEST, received: points.length });
    return;
  }

  const nowIso = new Date().toISOString();
  const parsed = points
    .map((raw: unknown) => cleanTripPoint(raw, nowIso))
    .filter((p: Record<string, unknown> | null): p is Record<string, unknown> => p !== null)
    .sort((a: Record<string, unknown>, b: Record<string, unknown>) => String(a.timestamp).localeCompare(String(b.timestamp)));
  // The same point twice in one batch is one point
  const byId = new Map<string, Record<string, unknown>>();
  for (const p of parsed) byId.set(pointDocId(p), p);
  const invalid = points.length - parsed.length;

  try {
    const tripRef = db.collection("trips").doc(tripId);
    // One transaction per upload: the points get the next write-order numbers
    // (`seq`, continuing pointCount) and the running totals move on from the trip
    // as it is now. Two uploads (or an upload and /end) are serialised, so seq never
    // repeats, a reader that sees seq N has every seq below N, and /end's totals
    // include exactly the points stored.
    const outcome = await db.runTransaction(async (t) => {
      const tripDoc = await t.get(tripRef);
      const trip = tripDoc.exists ? tripDoc.data() : undefined;
      if (!trip || trip.userId !== uid) return { status: "not_found" as const };
      if (trip.status === "cancelled") return { status: "cancelled" as const };
      if (trip.status !== "recording" && trip.status !== "completed") return { status: "not_recording" as const };
      const batchFirst = byId.size > 0 ? Math.min(...[...byId.values()].map((p) => Date.parse(String(p.timestamp)))) : null;
      const window = pointWindow(trip, batchFirst);
      const inWindow = [...byId.entries()].filter(([, p]) => {
        const ms = Date.parse(String(p.timestamp));
        return !window || (ms >= window.fromMs && ms <= window.toMs);
      });
      const outside = byId.size - inWindow.length;
      if (inWindow.length === 0) return { status: "invalid" as const, rejected: invalid + outside };
      const existing = await t.getAll(...inWindow.map(([id]) => tripRef.collection("points").doc(id)));
      const fresh = inWindow.filter((_, i) => !existing[i].exists);
      const duplicates = inWindow.length - fresh.length + (parsed.length - byId.size);
      const base = typeof trip.pointCount === "number" && trip.pointCount >= 0 ? Math.floor(trip.pointCount) : 0;
      fresh.forEach(([id, point], i) => {
        t.set(tripRef.collection("points").doc(id), { ...point, seq: base + i + 1 });
      });
      if (fresh.length > 0) {
        const update: Record<string, unknown> = { pointCount: base + fresh.length };
        const firstFresh = String(fresh[0][1].timestamp);
        if (typeof trip.firstPointAt !== "string" || firstFresh < trip.firstPointAt) update.firstPointAt = firstFresh;
        // Recording: the running totals move on (an out-of-order batch marks them dirty)
        if (trip.status === "recording") {
          const track = trip.track?.v === 2 ? trip.track : null;
          if (track) update.track = advanceTrack(track, fresh.map(([, p]) => p as unknown as TrackPoint));
        } else if (trip.track) {
          update["track.dirty"] = true;
        }
        t.update(tripRef, update);
      }
      return { status: "ok" as const, added: fresh.length, duplicates, rejected: invalid + outside,
        ended: trip.status === "completed", stale: isStaleRecording(trip, Date.now()) };
    });
    if (outcome.status === "not_found") {
      res.status(404).json({ error: "Trip not found" });
    } else if (outcome.status === "cancelled") {
      res.status(409).json({ error: "Trip was cancelled", status: "cancelled" });
    } else if (outcome.status === "not_recording") {
      res.status(409).json({ error: "Trip is not recording" });
    } else if (outcome.status === "invalid") {
      res.status(400).json({ error: "Invalid point", rejected: outcome.rejected });
    } else {
      // A late batch for a trip already ended: its totals are summed again. A trip
      // left recording past 12.5 h (the phone was killed): closed now, with this batch
      if (outcome.ended && outcome.added > 0) await finalizeTrip(tripId, "recompute");
      else if (outcome.stale) await finalizeTrip(tripId, "auto");
      res.json({
        success: true,
        added: outcome.added,
        ...(outcome.duplicates > 0 && { duplicates: outcome.duplicates }),
        ...(outcome.rejected > 0 && { rejected: outcome.rejected }),
      });
    }
  } catch (error) {
    if (isContention(error)) {
      // Many uploads to one trip at once: try again shortly (the phone keeps the points)
      res.set("Retry-After", "2").status(503).json({ error: "Busy, retry", retryable: true });
      return;
    }
    console.error("[Trip] add points error:", error);
    res.status(500).json({ error: "Failed to add points" });
  }
});

/**
 * POST /v1/trip/:tripId/end
 * Ends a recording trip; totals from the points stored (services/tripTrack.ts):
 * distance without GPS wander and jumps, duration first → last point, mode.
 * In one transaction with the points uploads. Ending a trip already ended answers
 * its totals again (a retried request), with alreadyEnded.
 */
router.post("/:tripId/end", async (req: Request, res: Response) => {
  const uid = req.uid!;
  const { tripId } = req.params;
  try {
    const r = await finalizeTrip(tripId, "end", { uid });
    if (r.outcome === "not_found") {
      res.status(404).json({ error: "Trip not found" });
      return;
    }
    if (r.outcome === "cancelled") {
      res.status(409).json({ error: "Trip was cancelled", status: "cancelled" });
      return;
    }
    if (r.outcome !== "ended" && r.outcome !== "already_ended") {
      res.status(400).json({ error: "Trip is not recording" });
      return;
    }
    res.json({
      tripId,
      totalDistanceMeters: r.totalDistanceMeters,
      pointCount: r.pointCount,
      durationSeconds: r.durationSeconds,
      primaryTransportMode: legacyPrimaryMode(r.primaryTransportMode),
      transportMode: r.primaryTransportMode ?? null,
      ...(r.outcome === "already_ended" && { alreadyEnded: true }),
    });
  } catch (error) {
    if (isContention(error)) {
      res.set("Retry-After", "2").status(503).json({ error: "Busy, retry", retryable: true });
      return;
    }
    console.error("[Trip] end error:", error);
    res.status(500).json({ error: "Failed to end trip" });
  }
});

/**
 * POST /v1/trip/:tripId/cancel
 * Cancel a recording trip (an ended trip is deleted instead: 409). Cancelled
 * again: success.
 */
router.post("/:tripId/cancel", async (req: Request, res: Response) => {
  const uid = req.uid!;
  const { tripId } = req.params;

  try {
    const tripRef = db.collection("trips").doc(tripId);
    const outcome = await db.runTransaction(async (t) => {
      const doc = await t.get(tripRef);
      const trip = doc.exists ? doc.data() : undefined;
      if (!trip || trip.userId !== uid) return { status: "not_found" as const };
      if (trip.status === "cancelled") return { status: "already" as const };
      if (trip.status !== "recording") return { status: "ended" as const };
      t.update(tripRef, {
        status: "cancelled",
        endTime: admin.firestore.Timestamp.now(),
        ...(trip.lateCheckAt !== undefined && { lateCheckAt: null }),
      });
      return { status: "ok" as const, trip };
    });
    if (outcome.status === "not_found") {
      res.status(404).json({ error: "Trip not found" });
      return;
    }
    if (outcome.status === "ended") {
      res.status(409).json({ error: "Trip already ended (delete it instead)" });
      return;
    }
    if (outcome.status === "ok" && wasShared(outcome.trip)) await afterTripClosed(uid, tripId);
    res.json({ success: true });
  } catch (error) {
    console.error("[Trip] cancel error:", error);
    res.status(500).json({ error: "Failed to cancel trip" });
  }
});

// ---------------------------------------------------------------------------
// Point paging
// ---------------------------------------------------------------------------
/** ?sinceSeq: undefined when absent, a whole number ≥ 0 when valid, false otherwise */
export function parseSinceSeq(raw: unknown): number | undefined | false {
  if (raw === undefined) return undefined;
  const n = typeof raw === "string" && /^\d{1,15}$/.test(raw) ? Number(raw) : NaN;
  return Number.isSafeInteger(n) ? n : false;
}

/**
 * How far back ?since looks before the time it was given. Points are ordered by
 * their own (phone) timestamp, not by when they reached the server: a batch flushed
 * late (offline, background) can hold points older than the newest one a viewer
 * already has. Answers overlap by this much; the client dedupes by timestamp.
 * ?sinceSeq has no such gap.
 */
export const SINCE_OVERLAP_MS = 2 * 60_000;

/** ?since: undefined when absent, the ISO string when valid, false when unreadable */
export function parseSince(raw: unknown): string | undefined | false {
  if (raw === undefined) return undefined;
  const at = typeof raw === "string" ? parseDate(raw) : null;
  return at ? at.toISOString() : false;
}

/** Most points one detail / export answer can be thinned to (a ride holds ≤ MAX_RIDE_POINTS) */
const MAX_POINTS_CAP = 20_000;

/** ?maxPoints: undefined when absent, a number ≥ 2 when valid, false otherwise */
export function parseMaxPoints(raw: unknown): number | undefined | false {
  if (raw === undefined) return undefined;
  const n = typeof raw === "string" && /^\d+$/.test(raw) ? Number(raw) : NaN;
  return Number.isInteger(n) && n >= 2 ? Math.min(n, MAX_POINTS_CAP) : false;
}

/** At most `max` points, first and last kept, detours kept (Douglas-Peucker, services/tripTrack.ts) */
export const downsample = dpDownsample;

/**
 * One trip for the list / detail (shape decoded by iOS TripSummary).
 * primaryTransportMode keeps the words the apps in the field know (driving, not
 * automotive); transportMode is the shared vocabulary. timeZone: the person's
 * (IANA), so times can be shown where they were.
 */
function tripSummaryOut(id: string, d: admin.firestore.DocumentData, timeZone?: string | null) {
  const mode = normalizeTransportMode(d.primaryTransportMode);
  return {
    id,
    userId: d.userId,
    status: d.status,
    startTime: d.startTime?.toDate().toISOString(),
    endTime: d.endTime?.toDate().toISOString() || null,
    totalDistanceMeters: d.totalDistanceMeters || 0,
    pointCount: d.pointCount || 0,
    durationSeconds: d.durationSeconds || 0,
    primaryTransportMode: legacyPrimaryMode(mode),
    transportMode: mode,
    source: tripSource(d),
    exit: exitSummary(d),
    ...nextStopSummary(d),
    ...(typeof timeZone === "string" && timeZone && { timeZone }),
  };
}

/** The person's time zone (users/{uid}.timeZone), null when unknown */
async function timeZoneOf(userId: string): Promise<string | null> {
  const tz = (await db.collection("users").doc(userId).get()).data()?.timeZone;
  return typeof tz === "string" && tz ? tz : null;
}

/** How far before `from` the list looks for a trip still running into it (rides and trips last < 13 h) */
export const LIST_OVERLAP_LOOKBACK_MS = 24 * 3600_000;

/** The trip's time span overlaps [fromMs, toMs): a recording trip runs until now */
export function overlaps(d: admin.firestore.DocumentData, fromMs: number | null, toMs: number | null, nowMs: number): boolean {
  const start = d.startTime?.toMillis?.() as number | undefined;
  if (typeof start !== "number") return false;
  const end = typeof d.endTime?.toMillis === "function" ? d.endTime.toMillis() : Math.max(start, nowMs);
  if (toMs !== null && start >= toMs) return false;
  if (fromMs !== null && end < fromMs) return false;
  // A trip that ended exactly at `from` belongs to the window before (a point trip at `from` is in)
  if (fromMs !== null && end === fromMs && start < fromMs) return false;
  return true;
}

/**
 * The next stop a trip was started with (services/tripShare.ts), for history and the
 * PDF report: name and address only, never the coordinates. Trips without one get
 * no fields, so older apps see nothing new.
 */
export function nextStopSummary(d: admin.firestore.DocumentData) {
  const name = typeof d.destination?.name === "string" ? d.destination.name : null;
  if (!name) return {};
  const address = typeof d.destination?.address === "string" && d.destination.address ? d.destination.address : null;
  return {
    destination: { name, address },
    eta: d.eta?.toDate?.().toISOString() ?? null,
    arrivedAt: d.arrivedAt?.toDate?.().toISOString() ?? null,
  };
}

/**
 * GET /v1/trip/list?userId=&source=auto|manual&from=ISO&to=ISO
 * Trips of the caller or of a person they look after. A guardian needs an active
 * link that doesn't hide location; automatic rides also need the person to share them.
 * from/to (optional) keep trips whose time overlaps [from, to): a trip from 23:00
 * to 03:00 is in both days. A day report or an older day of history is then not
 * limited to the newest 50 trips. Each trip carries the person's timeZone.
 */
router.get("/list", async (req: Request, res: Response) => {
  const uid = req.uid!;
  const targetUserId = typeof req.query.userId === "string" && req.query.userId ? req.query.userId : uid;
  const sourceFilter = req.query.source === "auto" || req.query.source === "manual" ? req.query.source : null;

  const from = req.query.from === undefined ? undefined : parseDate(req.query.from);
  const to = req.query.to === undefined ? undefined : parseDate(req.query.to);
  if ((req.query.from !== undefined && !from) || (req.query.to !== undefined && !to) ||
      (from && to && from.getTime() >= to.getTime())) {
    res.status(400).json({ error: "from and to must be ISO 8601 dates, from before to" });
    return;
  }

  try {
    const own = targetUserId === uid;
    if (!own && !(await canViewMovement(uid, targetUserId, "manual"))) {
      res.status(403).json({ error: NOT_SHARED });
      return;
    }

    let query = db.collection("trips")
      .where("userId", "==", targetUserId)
      .where("status", "in", ["completed", "recording"]);
    // Started up to a day before `from` (still running into the window), before `to`
    if (from) query = query.where("startTime", ">=", admin.firestore.Timestamp.fromMillis(from.getTime() - LIST_OVERLAP_LOOKBACK_MS));
    if (to) query = query.where("startTime", "<", admin.firestore.Timestamp.fromDate(to));
    const [tripsSnap, timeZone] = await Promise.all([
      query.orderBy("startTime", "desc").limit(100).get(),
      timeZoneOf(targetUserId),
    ]);

    const nowMs = Date.now();
    let docs = tripsSnap.docs.filter((doc) => overlaps(doc.data(), from?.getTime() ?? null, to?.getTime() ?? null, nowMs));
    if (sourceFilter) docs = docs.filter((doc) => tripSource(doc.data()) === sourceFilter);
    // The link was checked above; automatic rides also need the person's "share" choice
    if (!own && docs.some((doc) => tripSource(doc.data()) === "auto") && !(await sharesAutoTrips(targetUserId))) {
      docs = docs.filter((doc) => tripSource(doc.data()) !== "auto");
    }

    res.json({ trips: docs.slice(0, 50).map((doc) => tripSummaryOut(doc.id, doc.data(), timeZone)) });
  } catch (error) {
    console.error("[Trip] list error:", error);
    res.status(500).json({ error: "Failed to list trips" });
  }
});

/**
 * Owner, or a guardian allowed to see this kind of trip: link active, location not
 * hidden, sharing not paused (services/movementAccess.ts). A cancelled trip is the
 * owner's only.
 */
async function mayView(uid: string, trip: admin.firestore.DocumentData): Promise<boolean> {
  if (trip.userId === uid) return true;
  if (trip.status === "cancelled") return false;
  const kind: MovementKind = tripSource(trip) === "auto" ? "auto" : "manual";
  return canViewMovement(uid, trip.userId, kind);
}

/**
 * A thinned view of an ENDED trip without reading its points: the line stored on the
 * trip (made at the end when the points were read, else here on the first view and
 * kept). null when every point is wanted anyway (maxPoints ≥ the trip's points or
 * above the stored line's size) or the trip is still recording.
 */
async function thinnedLine(tripId: string, trip: admin.firestore.DocumentData, maxPoints: number):
  Promise<{ all: admin.firestore.DocumentData[]; newest: string | undefined } | null> {
  if (trip.status !== "completed" || maxPoints > POLYLINE_MAX) return null;
  if (typeof trip.pointCount === "number" && trip.pointCount <= maxPoints) return null;
  let line = Array.isArray(trip.polyline) ? trip.polyline as admin.firestore.DocumentData[] : null;
  if (!line) {
    line = polylineOf(await readTripPoints(tripId));
    // Kept for the next view; a trip ended meanwhile again (late batch) clears it
    await db.collection("trips").doc(tripId).update({ polyline: line })
      .catch((error) => console.warn("[Trip] could not keep the line:", error));
  }
  const newest = typeof trip.track?.lastAt === "string" ? trip.track.lastAt
    : line.length > 0 ? String(line[line.length - 1].timestamp) : undefined;
  return { all: line, newest };
}

/**
 * GET /v1/trip/:tripId[?sinceSeq=N | ?since=ISO][&maxPoints=N]
 * Trip detail with its points (all, or the new ones for Live Track polling).
 *
 * Answer: { trip, points, segments, latestPointAt, latestSeq }
 *  - points: time order; each point written since this change carries `seq`, its
 *    write-order number in the trip (1, 2, 3 … with no gaps, numbered at upload)
 *  - latestSeq: the cursor for ?sinceSeq on the next poll (the highest seq in this
 *    answer; ?sinceSeq itself when nothing new; a trip with only older, unnumbered
 *    points answers its pointCount on a full read)
 *  - latestPointAt: the newest point time (the ?since cursor, kept for older apps)
 * Polling: first GET without a cursor, then ?sinceSeq=<latestSeq>; merge the new
 * points into the list by time (a batch flushed late can be older than points
 * already shown). ?since=<latestPointAt> still works: it answers every point after
 * since − 2 minutes (dedupe by timestamp), and can still miss a batch flushed
 * more than 2 minutes late — prefer ?sinceSeq. Given both, ?sinceSeq wins.
 */
router.get("/:tripId", async (req: Request, res: Response) => {
  const uid = req.uid!;
  const { tripId } = req.params;

  // Optional (Live Track polling):
  //   ?sinceSeq=N  → only points written after write-order number N (exact: no
  //                  late batch is skipped); the answer's latestSeq is the next N
  //   ?since=<ISO> → older cursor by point time: points after since − 2 min (the
  //                  overlap catches late batches; dedupe by timestamp)
  //   ?maxPoints=N → at most N points (Douglas-Peucker: first, last and detours
  //                  kept); an ended trip answers from its stored line (≤ 1000)
  const sinceSeq = parseSinceSeq(req.query.sinceSeq);
  const since = sinceSeq === undefined ? parseSince(req.query.since) : undefined;
  const maxPoints = parseMaxPoints(req.query.maxPoints);
  if (sinceSeq === false || since === false || maxPoints === false) {
    res.status(400).json({ error: "sinceSeq must be a whole number; since an ISO 8601 time; maxPoints a whole number from 2" });
    return;
  }

  try {
    const tripDoc = await db.collection("trips").doc(tripId).get();
    if (!tripDoc.exists) {
      res.status(404).json({ error: "Trip not found" });
      return;
    }

    const tripData = tripDoc.data()!;

    if (!(await mayView(uid, tripData))) {
      res.status(403).json({ error: NOT_SHARED });
      return;
    }

    // Fetch points: all of them (paged), only the new ones (Live Track polling), or
    // for a thinned view of an ended trip, its stored line (no point reads)
    const thinned = maxPoints && sinceSeq === undefined && !since
      ? await thinnedLine(tripId, tripData, maxPoints) : null;
    const pointsRef = db.collection("trips").doc(tripId).collection("points");
    const read = thinned ? thinned.all : await readPaged(sinceSeq !== undefined
      ? pointsRef.where("seq", ">", sinceSeq).orderBy("seq", "asc")
      : since
        ? pointsRef.where("timestamp", ">", new Date(Date.parse(since) - SINCE_OVERLAP_MS).toISOString()).orderBy("timestamp", "asc")
        : pointsRef.orderBy("timestamp", "asc"));

    // Always answered in time order (a late batch can be older than earlier ones)
    const all = (read as (admin.firestore.DocumentData & { latitude: number; longitude: number })[])
      .sort((a, b) => String(a.timestamp).localeCompare(String(b.timestamp)));
    const newest = thinned ? thinned.newest : all.length > 0 ? all[all.length - 1].timestamp : undefined;
    const points = maxPoints ? downsample(all, maxPoints) : all;
    // The ?sinceSeq cursor for the next poll: the highest write-order number in
    // this answer. Points written before seq existed have none: a full read of such
    // a trip answers its pointCount (new points are numbered after it).
    let latestSeq = sinceSeq ?? 0;
    let numbered = false;
    for (const pt of all) {
      if (typeof pt.seq === "number") { numbered = true; latestSeq = Math.max(latestSeq, pt.seq); }
    }
    if ((!numbered || thinned) && sinceSeq === undefined && !since) {
      latestSeq = typeof tripData.pointCount === "number" ? tripData.pointCount : latestSeq;
    }

    const trip = {
      ...tripSummaryOut(tripDoc.id, tripData, await timeZoneOf(tripData.userId)),
      start: startSummary(tripData),
    };

    res.json({
      trip,
      points,
      segments: tripData.segments || [],
      // The cursor for the next poll: the newest point's timestamp (or ?since when
      // nothing newer arrived)
      latestPointAt: typeof newest === "string" && (!since || newest > since) ? newest : since ?? newest ?? null,
      latestSeq,
    });
  } catch (error) {
    console.error("[Trip] detail error:", error);
    res.status(500).json({ error: "Failed to get trip" });
  }
});

/**
 * GET /v1/trip/:tripId/export
 * Export trip as GPX format. Automatic rides are typed "automotive" and carry the
 * exit point as a waypoint.
 */
router.get("/:tripId/export", async (req: Request, res: Response) => {
  const uid = req.uid!;
  const { tripId } = req.params;
  // Optional: ?maxPoints=N → the track thinned to at most N points
  const maxPoints = parseMaxPoints(req.query.maxPoints);
  if (maxPoints === false) {
    res.status(400).json({ error: "maxPoints must be a whole number from 2" });
    return;
  }

  try {
    const tripDoc = await db.collection("trips").doc(tripId).get();
    if (!tripDoc.exists) {
      res.status(404).json({ error: "Trip not found" });
      return;
    }

    const tripData = tripDoc.data()!;

    if (!(await mayView(uid, tripData))) {
      res.status(403).json({ error: NOT_SHARED });
      return;
    }

    const thinned = maxPoints ? await thinnedLine(tripId, tripData, maxPoints) : null;
    const [pointsRead, timeZone] = await Promise.all([
      thinned ? Promise.resolve(thinned.all) : readTripPoints(tripId),
      timeZoneOf(tripData.userId),
    ]);

    const isAuto = tripSource(tripData) === "auto";
    const startAt: Date | null = tripData.startTime?.toDate?.() ?? null;
    // The person's date, not the server's (UTC): 01:00 in Shanghai is the next day
    const startDate = startAt ? localDateOf(startAt, timeZone) : "trip";

    const waypoints: GpxWaypoint[] = [];
    const exit = isAuto ? tripData.exit : null;
    if (exit && isFiniteNumber(exit.latitude) && isFiniteNumber(exit.longitude)) {
      const at: Date | null = typeof exit.time?.toDate === "function" ? exit.time.toDate() : null;
      const desc = typeof exit.address === "string" ? exit.address : typeof exit.placeName === "string" ? exit.placeName : null;
      waypoints.push({
        latitude: exit.latitude, longitude: exit.longitude,
        time: at ? at.toISOString() : null,
        name: at ? `Got out ${hhmm(at, timeZone)}` : "Got out",
        desc, type: "vehicle_exit",
      });
    }
    const track = pointsRead
      .filter((p) => isFiniteNumber(p.latitude) && isFiniteNumber(p.longitude)) as unknown as TrackPoint[];
    const gpx = buildGpx({
      name: `${isAuto ? "Ride" : "Trip"} ${startDate}`,
      time: startAt ? startAt.toISOString() : null,
      waypoints,
      tracks: [{
        name: `${isAuto ? "Ride" : "Trip"} ${startDate}`,
        type: isAuto ? "automotive" : normalizeTransportMode(tripData.primaryTransportMode),
        points: maxPoints ? downsample(track, maxPoints) : track,
      }],
    });

    res.set("Content-Type", "application/gpx+xml");
    res.set("Content-Disposition", `attachment; filename="${isAuto ? "ride" : "trip"}-${startDate}.gpx"`);
    res.send(gpx);
  } catch (error) {
    console.error("[Trip] export error:", error);
    res.status(500).json({ error: "Failed to export trip" });
  }
});

/**
 * PUT /v1/trip/:tripId/exit
 * Body: { parked?, placeName?, address? } — the owner marks where they parked or
 * names the exit point. Automatic rides only.
 */
router.put("/:tripId/exit", async (req: Request, res: Response) => {
  const uid = req.uid!;
  const { tripId } = req.params;
  const { parked } = req.body ?? {};
  if (parked !== undefined && typeof parked !== "boolean") {
    res.status(400).json({ error: "parked must be true or false" });
    return;
  }
  const update: Record<string, unknown> = {};
  for (const [field, max] of [["placeName", PLACE_NAME_MAX], ["address", ADDRESS_MAX]] as const) {
    if (!(field in (req.body ?? {}))) continue;
    const v = optionalText(req.body[field], max);
    if (v === undefined) {
      res.status(400).json({ error: `${field} must be a string` });
      return;
    }
    update[`exit.${field}`] = v;
  }

  try {
    const ref = db.collection("trips").doc(tripId);
    const doc = await ref.get();
    if (!doc.exists || doc.data()?.userId !== uid) {
      res.status(404).json({ error: "Trip not found" });
      return;
    }
    const trip = doc.data()!;
    if (tripSource(trip) !== "auto" || !trip.exit) {
      res.status(400).json({ error: "Only automatic trips have an exit point" });
      return;
    }
    if (typeof parked === "boolean") {
      update["exit.parked"] = parked;
      if (parked && trip.exit.parked !== true) update["exit.parkedMarkedAt"] = admin.firestore.Timestamp.now();
      if (!parked) update["exit.parkedMarkedAt"] = null;
    }
    if (Object.keys(update).length > 0) {
      update.updatedAt = admin.firestore.Timestamp.now();
      await ref.update(update);
    }
    res.json({ success: true });
  } catch (error) {
    console.error("[Trip] exit update error:", error);
    res.status(500).json({ error: "Failed to update the exit point" });
  }
});

/**
 * DELETE /v1/trip/:tripId
 * The owner deletes a trip (manual or automatic) with its points.
 */
router.delete("/:tripId", async (req: Request, res: Response) => {
  const uid = req.uid!;
  const { tripId } = req.params;
  try {
    const ref = db.collection("trips").doc(tripId);
    const doc = await ref.get();
    if (!doc.exists || doc.data()?.userId !== uid) {
      res.status(404).json({ error: "Trip not found" });
      return;
    }
    await db.recursiveDelete(ref);
    if (wasShared(doc.data())) await afterTripClosed(uid, tripId);
    res.json({ success: true });
  } catch (error) {
    console.error("[Trip] delete error:", error);
    res.status(500).json({ error: "Failed to delete trip" });
  }
});

export default router;
