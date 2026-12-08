import { Router, Request, Response } from "express";
import * as admin from "firebase-admin";
import { authMiddleware } from "../middleware/auth";
import { v4 as uuidv4 } from "uuid";
import { createRateLimiter, RATE_LIMITS } from "../middleware/rateLimit";
import { canViewMovement, sharesAutoTrips, autoTripSettingsOf, NOT_SHARED, MovementKind } from "../services/movementAccess";
import {
  CLIENT_ITEM_ID_RE, ADDRESS_MAX, PLACE_NAME_MAX, MAX_RIDE_POINTS, MAX_RIDE_SEGMENTS,
  EXIT_PRECISIONS, EXIT_CONFIDENCES, SEGMENT_MODES, LAST_EXIT_WINDOW_MS,
  isFiniteNumber, isLatitude, isLongitude, isNonNegative, parseDate, optionalText, escapeXml, haversine,
  exitSummary, startSummary, tripSource, lastExitSince, deleteAllRecursive, deleteAllFlat,
} from "../services/autoTrips";
import { sendAutoTripRequest } from "../services/fcm";
import { alertCopyFor, nameOr } from "../services/pushCopy";
import { hhmm } from "../services/localTime";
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

/** Validates POST /v1/trip/auto; returns the error message or the cleaned ride. */
function parseRide(body: Record<string, unknown>): string | RideInput {
  const { clientTripId, startTime, endTime, start, exit, segments, points, totalDistanceMeters } = body;
  if (typeof clientTripId !== "string" || !CLIENT_ITEM_ID_RE.test(clientTripId)) return "Invalid clientTripId";
  const startAt = parseDate(startTime);
  const endAt = parseDate(endTime);
  if (!startAt || !endAt) return "startTime and endTime must be ISO-8601 dates";
  if (endAt.getTime() < startAt.getTime()) return "endTime is before startTime";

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
    const mode = typeof g.transportMode === "string" && (SEGMENT_MODES as readonly string[]).includes(g.transportMode)
      ? g.transportMode : "unknown";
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
      activityType: typeof p.activityType === "string" ? p.activityType.slice(0, 20) : null,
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

    let distance = ride.totalDistanceMeters;
    if (distance === null) {
      distance = 0;
      for (let i = 1; i < ride.points.length; i++) {
        const a = ride.points[i - 1], b = ride.points[i];
        distance += haversine(a.latitude as number, a.longitude as number, b.latitude as number, b.longitude as number);
      }
    }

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
      primaryTransportMode: "driving",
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
      running: emptyRunning(),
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

/** Longest activity label kept (CoreMotion names are short) */
const ACTIVITY_MAX = 32;

/**
 * A Live Track point as stored, or null when it can't be used: latitude/longitude
 * must be in range; a timestamp, when sent, must be a readable date (stored as
 * ISO so string order is time order). Missing timestamp = arrival time.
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
  const activity = optionalText(p.activityType, ACTIVITY_MAX);
  return {
    latitude: p.latitude,
    longitude: p.longitude,
    accuracy: isNonNegative(p.accuracy) ? p.accuracy : 0,
    altitude: isFiniteNumber(p.altitude) ? p.altitude : null,
    speed: isNonNegative(p.speed) ? p.speed : null,
    timestamp,
    activityType: activity ?? null,
  };
}

/**
 * POST /v1/trip/:tripId/points
 * Add GPS points to an active trip.
 */
router.post("/:tripId/points", async (req: Request, res: Response) => {
  const uid = req.uid!;
  const { tripId } = req.params;
  const { points } = req.body;

  if (!Array.isArray(points) || points.length === 0) {
    res.status(400).json({ error: "points array is required" });
    return;
  }

  // Points are ordered by their timestamp and /end sums distances between them,
  // so only real coordinates and readable times are stored (cap 100 per request);
  // the rest are skipped and counted.
  const capped = points.slice(0, 100);
  const nowIso = new Date().toISOString();
  const clean = capped
    .map((raw: unknown) => cleanTripPoint(raw, nowIso))
    .filter((p: Record<string, unknown> | null): p is Record<string, unknown> => p !== null)
    .sort((a: Record<string, unknown>, b: Record<string, unknown>) => String(a.timestamp).localeCompare(String(b.timestamp)));
  const added = clean.length;
  const rejected = capped.length - added;

  try {
    const tripRef = db.collection("trips").doc(tripId);
    // One transaction per upload: the points get the next write-order numbers
    // (`seq`, continuing pointCount) and the running distance moves on from the
    // trip as it is now. Two uploads at once are serialised (the second runs
    // again), so seq never repeats and a reader that sees seq N has every seq
    // below N (Live Track's ?sinceSeq cursor cannot skip a late batch).
    const outcome = await db.runTransaction(async (t) => {
      const tripDoc = await t.get(tripRef);
      const trip = tripDoc.exists ? tripDoc.data() : undefined;
      if (!trip || trip.userId !== uid) return "not_found" as const;
      if (trip.status !== "recording") return "not_recording" as const;
      if (added === 0) return "invalid" as const;
      const base = typeof trip.pointCount === "number" && trip.pointCount >= 0 ? Math.floor(trip.pointCount) : 0;
      clean.forEach((point: Record<string, unknown>, i: number) => {
        t.set(tripRef.collection("points").doc(), { ...point, seq: base + i + 1 });
      });
      // Trips started before running totals existed keep none (summed at /end)
      const running = advanceRunning(trip.running, clean);
      t.update(tripRef, { pointCount: base + added, ...(running ? { running } : {}) });
      return "ok" as const;
    });
    if (outcome === "not_found") {
      res.status(404).json({ error: "Trip not found" });
    } else if (outcome === "not_recording") {
      res.status(400).json({ error: "Trip is not recording" });
    } else if (outcome === "invalid") {
      res.status(400).json({ error: "Invalid point", rejected });
    } else {
      res.json({ success: true, added, ...(rejected > 0 && { rejected }) });
    }
  } catch (error) {
    console.error("[Trip] add points error:", error);
    res.status(500).json({ error: "Failed to add points" });
  }
});

/**
 * POST /v1/trip/:tripId/end
 * End a recording trip. Calculates summary stats.
 */
router.post("/:tripId/end", async (req: Request, res: Response) => {
  const uid = req.uid!;
  const { tripId } = req.params;

  try {
    const tripRef = db.collection("trips").doc(tripId);
    const tripDoc = await tripRef.get();
    if (!tripDoc.exists || tripDoc.data()?.userId !== uid) {
      res.status(404).json({ error: "Trip not found" });
      return;
    }
    if (tripDoc.data()?.status !== "recording") {
      res.status(400).json({ error: "Trip is not recording" });
      return;
    }

    const tripData = tripDoc.data()!;
    const now = admin.firestore.Timestamp.now();
    const startTime = tripData.startTime.toDate();
    const durationSeconds = (now.toDate().getTime() - startTime.getTime()) / 1000;

    let totalDistance = 0;
    let usable = 0;
    let speedSum = 0;
    let speedCount = 0;
    const running = tripData.running as Running | undefined;
    if (running && !running.dirty && isNonNegative(running.distanceMeters)) {
      // Every point arrived in time order: the running totals are exact, no need
      // to read the (possibly thousands of) points again
      totalDistance = running.distanceMeters;
      usable = running.usable ?? 0;
      speedSum = running.speedSum ?? 0;
      speedCount = running.speedCount ?? 0;
    } else {
      // Older trips, or points that came out of order: sum them all, in time order
      const pointsSnap = await tripRef.collection("points")
        .orderBy("timestamp", "asc")
        .get();

      let prevLat = 0, prevLng = 0;
      // Points stored before validation existed may be unusable: skip them so one
      // bad point can't turn the whole distance into NaN.
      let havePrev = false;
      pointsSnap.docs.forEach((doc) => {
        const p = doc.data();
        if (!isLatitude(p.latitude) || !isLongitude(p.longitude)) return;
        usable++;
        if (havePrev) {
          totalDistance += haversine(prevLat, prevLng, p.latitude, p.longitude);
        }
        prevLat = p.latitude;
        prevLng = p.longitude;
        havePrev = true;
        if (isNonNegative(p.speed)) { speedSum += p.speed; speedCount++; }
      });
    }

    // Infer primary transport mode from average speed
    const avgSpeed = speedCount > 0 ? speedSum / speedCount : 0;
    const avgSpeedKmh = avgSpeed * 3.6;
    let primaryMode = "stationary";
    if (avgSpeedKmh > 80) primaryMode = "driving";
    else if (avgSpeedKmh > 15) primaryMode = "cycling";
    else if (avgSpeedKmh > 1) primaryMode = "walking";

    await tripRef.update({
      status: "completed",
      endTime: now,
      totalDistanceMeters: Math.round(totalDistance),
      durationSeconds: Math.round(durationSeconds),
      primaryTransportMode: primaryMode,
      ...(tripData.lateCheckAt !== undefined && { lateCheckAt: null }),
    });
    if (wasShared(tripData)) await afterTripClosed(uid, tripId);

    res.json({
      tripId,
      totalDistanceMeters: Math.round(totalDistance),
      pointCount: usable,
      durationSeconds: Math.round(durationSeconds),
    });
  } catch (error) {
    console.error("[Trip] end error:", error);
    res.status(500).json({ error: "Failed to end trip" });
  }
});

/**
 * POST /v1/trip/:tripId/cancel
 * Cancel a recording trip.
 */
router.post("/:tripId/cancel", async (req: Request, res: Response) => {
  const uid = req.uid!;
  const { tripId } = req.params;

  try {
    const tripRef = db.collection("trips").doc(tripId);
    const tripDoc = await tripRef.get();
    if (!tripDoc.exists || tripDoc.data()?.userId !== uid) {
      res.status(404).json({ error: "Trip not found" });
      return;
    }

    await tripRef.update({
      status: "cancelled",
      endTime: admin.firestore.Timestamp.now(),
      ...(tripDoc.data()?.lateCheckAt !== undefined && { lateCheckAt: null }),
    });
    if (wasShared(tripDoc.data())) await afterTripClosed(uid, tripId);

    res.json({ success: true });
  } catch (error) {
    console.error("[Trip] cancel error:", error);
    res.status(500).json({ error: "Failed to cancel trip" });
  }
});

// ---------------------------------------------------------------------------
// Running totals (so /end doesn't re-read every point) and point paging
// ---------------------------------------------------------------------------

/**
 * trips/{id}.running: distance and speed totals kept as points arrive, valid while
 * every batch came in time order. A batch older than the last point (an offline
 * replay) or a lost race sets `dirty`, and /end sums the points as before.
 */
export interface Running {
  distanceMeters: number;
  usable: number;
  speedSum: number;
  speedCount: number;
  last: { latitude: number; longitude: number; timestamp: string } | null;
  dirty: boolean;
}

export function emptyRunning(): Running {
  return { distanceMeters: 0, usable: 0, speedSum: 0, speedCount: 0, last: null, dirty: false };
}

/**
 * The running totals after these (clean) points, or null when the trip keeps none.
 * Points are taken in time order; a batch that starts before the last stored point
 * marks the totals dirty.
 */
export function advanceRunning(current: unknown, points: Record<string, unknown>[]): Running | null {
  if (!current || typeof current !== "object") return null;
  const r = { ...emptyRunning(), ...(current as Partial<Running>) };
  if (r.dirty) return r;
  const sorted = [...points].sort((a, b) => String(a.timestamp).localeCompare(String(b.timestamp)));
  if (r.last && sorted.length > 0 && String(sorted[0].timestamp) < r.last.timestamp) return { ...r, dirty: true };
  let last = r.last;
  for (const p of sorted) {
    const lat = p.latitude as number;
    const lng = p.longitude as number;
    if (last) r.distanceMeters += haversine(last.latitude, last.longitude, lat, lng);
    r.usable++;
    if (isNonNegative(p.speed)) { r.speedSum += p.speed as number; r.speedCount++; }
    last = { latitude: lat, longitude: lng, timestamp: String(p.timestamp) };
  }
  return { ...r, last };
}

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

/** At most `max` items, evenly spaced, always keeping the first and the last. */
export function downsample<T>(items: T[], max: number): T[] {
  if (items.length <= max) return items;
  const out: T[] = [];
  const step = (items.length - 1) / (max - 1);
  for (let i = 0; i < max; i++) out.push(items[Math.round(i * step)]);
  return out;
}

/** One trip for the list / detail (shape decoded by iOS TripSummary) */
function tripSummaryOut(id: string, d: admin.firestore.DocumentData) {
  return {
    id,
    userId: d.userId,
    status: d.status,
    startTime: d.startTime?.toDate().toISOString(),
    endTime: d.endTime?.toDate().toISOString() || null,
    totalDistanceMeters: d.totalDistanceMeters || 0,
    pointCount: d.pointCount || 0,
    durationSeconds: d.durationSeconds || 0,
    primaryTransportMode: d.primaryTransportMode || null,
    source: tripSource(d),
    exit: exitSummary(d),
    ...nextStopSummary(d),
  };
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
 * from/to (optional) keep trips that started in [from, to): a day report or an
 * older day of history is then not limited to the newest 50 trips.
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
    if (from) query = query.where("startTime", ">=", admin.firestore.Timestamp.fromDate(from));
    if (to) query = query.where("startTime", "<", admin.firestore.Timestamp.fromDate(to));
    const tripsSnap = await query
      .orderBy("startTime", "desc")
      .limit(100)
      .get();

    let docs = tripsSnap.docs;
    if (sourceFilter) docs = docs.filter((doc) => tripSource(doc.data()) === sourceFilter);
    // The link was checked above; automatic rides also need the person's "share" choice
    if (!own && docs.some((doc) => tripSource(doc.data()) === "auto") && !(await sharesAutoTrips(targetUserId))) {
      docs = docs.filter((doc) => tripSource(doc.data()) !== "auto");
    }

    res.json({ trips: docs.slice(0, 50).map((doc) => tripSummaryOut(doc.id, doc.data())) });
  } catch (error) {
    console.error("[Trip] list error:", error);
    res.status(500).json({ error: "Failed to list trips" });
  }
});

/** Owner or a guardian allowed to see this kind of trip */
async function mayView(uid: string, trip: admin.firestore.DocumentData): Promise<boolean> {
  if (trip.userId === uid) return true;
  const kind: MovementKind = tripSource(trip) === "auto" ? "auto" : "manual";
  return canViewMovement(uid, trip.userId, kind);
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
  //   ?maxPoints=N → at most N points, evenly thinned (first and last kept)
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

    // Fetch points: all of them, or (Live Track polling) only the new ones
    const pointsRef = db.collection("trips").doc(tripId).collection("points");
    const pointsSnap = await (sinceSeq !== undefined
      ? pointsRef.where("seq", ">", sinceSeq).orderBy("seq", "asc")
      : since
        ? pointsRef.where("timestamp", ">", new Date(Date.parse(since) - SINCE_OVERLAP_MS).toISOString()).orderBy("timestamp", "asc")
        : pointsRef.orderBy("timestamp", "asc")
    ).get();

    // Always answered in time order (a late batch can be older than earlier ones)
    const all = pointsSnap.docs.map(doc => doc.data())
      .sort((a, b) => String(a.timestamp).localeCompare(String(b.timestamp)));
    const newest = all.length > 0 ? all[all.length - 1].timestamp : undefined;
    const points = maxPoints ? downsample(all, maxPoints) : all;
    // The ?sinceSeq cursor for the next poll: the highest write-order number in
    // this answer. Points written before seq existed have none: a full read of such
    // a trip answers its pointCount (new points are numbered after it).
    let latestSeq = sinceSeq ?? 0;
    let numbered = false;
    for (const pt of all) {
      if (typeof pt.seq === "number") { numbered = true; latestSeq = Math.max(latestSeq, pt.seq); }
    }
    if (!numbered && sinceSeq === undefined && !since) {
      latestSeq = typeof tripData.pointCount === "number" ? tripData.pointCount : 0;
    }

    const trip = {
      ...tripSummaryOut(tripDoc.id, tripData),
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

    const pointsSnap = await db.collection("trips").doc(tripId)
      .collection("points")
      .orderBy("timestamp", "asc")
      .get();

    const startDate = tripData.startTime?.toDate().toISOString().split("T")[0] || "trip";
    const isAuto = tripSource(tripData) === "auto";

    let gpx = `<?xml version="1.0" encoding="UTF-8"?>\n`;
    gpx += `<gpx version="1.1" creator="Beaconify">\n`;

    // GPX 1.1 lists waypoints before tracks
    const exit = isAuto ? tripData.exit : null;
    if (exit && isFiniteNumber(exit.latitude) && isFiniteNumber(exit.longitude)) {
      const at: Date | null = typeof exit.time?.toDate === "function" ? exit.time.toDate() : null;
      let tz: string | null = null;
      if (at) {
        const owner = await db.collection("users").doc(tripData.userId).get();
        tz = owner.data()?.timeZone ?? null;
      }
      gpx += `  <wpt lat="${exit.latitude}" lon="${exit.longitude}">\n`;
      if (at) gpx += `    <time>${at.toISOString()}</time>\n`;
      gpx += `    <name>${escapeXml(at ? `Got out ${hhmm(at, tz)}` : "Got out")}</name>\n`;
      const desc = typeof exit.address === "string" ? exit.address : typeof exit.placeName === "string" ? exit.placeName : null;
      if (desc) gpx += `    <desc>${escapeXml(desc)}</desc>\n`;
      gpx += `    <type>vehicle_exit</type>\n`;
      gpx += `  </wpt>\n`;
    }

    gpx += `  <trk>\n    <name>${escapeXml(`${isAuto ? "Ride" : "Trip"} ${startDate}`)}</name>\n`;
    if (isAuto) gpx += `    <type>automotive</type>\n`;
    gpx += `    <trkseg>\n`;

    const track = pointsSnap.docs.map((doc) => doc.data())
      .filter((p) => isFiniteNumber(p.latitude) && isFiniteNumber(p.longitude));
    for (const p of maxPoints ? downsample(track, maxPoints) : track) {
      gpx += `      <trkpt lat="${p.latitude}" lon="${p.longitude}">\n`;
      if (isFiniteNumber(p.altitude)) gpx += `        <ele>${p.altitude}</ele>\n`;
      if (p.timestamp) gpx += `        <time>${escapeXml(String(p.timestamp))}</time>\n`;
      if (isFiniteNumber(p.speed)) gpx += `        <speed>${p.speed}</speed>\n`;
      gpx += `      </trkpt>\n`;
    }

    gpx += `    </trkseg>\n  </trk>\n</gpx>`;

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
