import { recordSOSLocation } from "../services/sosTracking";
import { confirmStillOk } from "../services/crew";
import { Router, Request, Response } from "express";
import * as admin from "firebase-admin";
import { authMiddleware } from "../middleware/auth";
import { createRateLimiter, RATE_LIMITS } from "../middleware/rateLimit";
import {
  insertHeartbeat,
  insertLocationReport,
  insertCheckin,
} from "../services/bigquery";
import { v4 as uuidv4 } from "uuid";
import { sendHomeSafeNotification } from "../services/fcm";
import { hhmm } from "../services/localTime";
import { deliverableTo, syntheticTag } from "../services/synthetic";
import { heartbeatDueFields, noteCheckin } from "../services/dueAt";
import { retentionFields } from "../services/accountData";

const router = Router();
const db = admin.firestore();

// This router is mounted at bare /v1: auth and the telemetry limiter are applied
// PER ROUTE. A router-level router.use() would run for every later /v1 route
// (Twilio callbacks, public share links, SOS) — 401s and a shared 429 bucket.
const telemetryLimit = createRateLimiter(RATE_LIMITS.telemetry);

/**
 * When a fix was taken. Reports reach us late through the phone's offline queue
 * (tunnel, flight, no signal), so the client's own timestamp is what the guardian
 * must see — never the time it arrived. A clock running ahead is clamped to now;
 * a missing or unreadable timestamp falls back to the server time.
 */
export function fixTime(raw: unknown, nowMs: number = Date.now()): Date {
  if (typeof raw === "string" || typeof raw === "number") {
    const ms = new Date(raw).getTime();
    if (Number.isFinite(ms)) return new Date(Math.min(ms, nowMs));
  }
  return new Date(nowMs);
}

function isCoordinatePair(latitude: unknown, longitude: unknown): latitude is number {
  return typeof latitude === "number" && Number.isFinite(latitude) && latitude >= -90 && latitude <= 90 &&
    typeof longitude === "number" && Number.isFinite(longitude) && longitude >= -180 && longitude <= 180;
}

/**
 * How much older than the stored fix a report may be and still be applied. Both
 * times come from the phone's clock (`fixAt` is only ever written from report
 * timestamps), so this only absorbs small clock corrections and reports that
 * cross on the network; an offline-queue replay is minutes or hours older.
 */
export const FIX_ORDER_MARGIN_MS = 2 * 60 * 1000;

const millisOf = (v: unknown): number | null =>
  v && typeof (v as { toMillis?: unknown }).toMillis === "function" ? (v as { toMillis(): number }).toMillis() : null;

/**
 * Store a report's fix in user_telemetry unless a clearly newer report fix is
 * already there (an old report replayed from the offline queue must not move the
 * pin back). Ordering uses `fixAt`, written only here from the phone's fix time:
 * documents from before this field (server-time locationTimestamp) and heartbeats
 * never refuse a report, so a phone whose clock runs behind the server is not
 * locked out. Returns false when the fix was older.
 */
async function storeFixIfNewer(
  userId: string,
  fix: { latitude: number; longitude: number; accuracy: number | null; at: Date }
): Promise<boolean> {
  const ref = db.collection("user_telemetry").doc(userId);
  return db.runTransaction(async (t) => {
    const storedMs = millisOf((await t.get(ref)).data()?.fixAt);
    if (storedMs !== null && fix.at.getTime() < storedMs - FIX_ORDER_MARGIN_MS) return false;
    const at = admin.firestore.Timestamp.fromDate(fix.at);
    t.set(ref, {
      latitude: fix.latitude,
      longitude: fix.longitude,
      accuracy: fix.accuracy,
      locationTimestamp: at,
      // never moves back (a report inside the margin may be slightly older)
      fixAt: storedMs !== null && storedMs > fix.at.getTime() ? admin.firestore.Timestamp.fromMillis(storedMs) : at,
    }, { merge: true });
    return true;
  });
}

/**
 * POST /v1/heartbeat
 * Record a heartbeat signal from the iOS client.
 * Written to BigQuery for time-series analysis.
 */
router.post("/heartbeat", authMiddleware, telemetryLimit, async (req: Request, res: Response) => {
  const {
    userId,
    timestamp,
    source,
    batteryLevel,
    batteryState,
    latitude,
    longitude,
    accuracy,
  } = req.body;

  if (!userId || !timestamp) {
    res.status(400).json({ error: "userId and timestamp are required" });
    return;
  }

  if (userId !== req.uid) {
    res.status(403).json({ error: "Cannot submit heartbeat for another user" });
    return;
  }

  // Real-time state in Firestore first (guardian dashboard, widget) — it must not
  // depend on BigQuery being reachable.
  try {
    // The heartbeat's timestamp is when it was sent, not when its fix was taken
    // (on a relaunch it carries iOS's cached fix, which can be old), and the app
    // sends it just before the /location/report for the same fix. So its position
    // is only a fallback until the first report: it never writes fixAt and never
    // replaces a report's position (and so can't make that report look stale).
    const ref = db.collection("user_telemetry").doc(userId);
    await db.runTransaction(async (t) => {
      const current = (await t.get(ref)).data();
      const hasReportFix = millisOf(current?.fixAt) !== null;
      t.set(ref, {
        ...(typeof batteryLevel === "number" && { batteryLevel }),
        ...(batteryState && { batteryState }),
        ...(!hasReportFix && isCoordinatePair(latitude, longitude) && {
          latitude,
          longitude,
          accuracy: typeof accuracy === "number" ? accuracy : null,
          locationTimestamp: admin.firestore.Timestamp.fromDate(fixTime(timestamp)),
        }),
        lastHeartbeat: admin.firestore.Timestamp.now(),
        ...heartbeatDueFields(new Date(), current),
      }, { merge: true });
    });
  } catch (error) {
    console.warn("[Telemetry] user_telemetry heartbeat write failed:", error);
  }

  try {
    await insertHeartbeat({
      userId,
      timestamp,
      source: source || "unknown",
      batteryLevel,
      batteryState,
      latitude,
      longitude,
      accuracy,
    });
    res.json({ success: true });
  } catch (error) {
    console.error("[Telemetry] heartbeat insert error:", error);
    // Don't fail the request — heartbeats are best-effort (non-fatal; the next one follows)
    res.json({ success: true, warning: "Heartbeat not stored" });
  }
});

/** BigQuery down or overloaded (retry helps) vs. a missing table or rejected row (it doesn't) */
function bigQueryErrorIsTransient(error: unknown): boolean {
  const e = error as { code?: unknown; name?: string; message?: string };
  if (e?.name === "PartialFailureError" || /not found/i.test(e?.message ?? "")) return false;
  return !(e?.code === 404 || e?.code === 400 || e?.code === 403);
}

/**
 * POST /v1/location/report
 * Record a location report from the iOS client.
 * Written to BigQuery for time-series and trail reconstruction.
 */
router.post("/location/report", authMiddleware, telemetryLimit, async (req: Request, res: Response) => {
  const {
    userId,
    latitude,
    longitude,
    accuracy,
    altitude,
    speed,
    timestamp,
    isInSafeZone,
    safeZoneName,
    activityType,
    encryptedPayload,
  } = req.body;

  if (!userId || latitude === undefined || longitude === undefined) {
    res
      .status(400)
      .json({ error: "userId, latitude, and longitude are required" });
    return;
  }

  if (userId !== req.uid) {
    res.status(403).json({ error: "Cannot submit location for another user" });
    return;
  }

  if (!isCoordinatePair(latitude, longitude)) {
    res.status(400).json({ error: "latitude must be -90..90 and longitude -180..180" });
    return;
  }

  const at = fixTime(timestamp);
  let current = true;
  try {
    current = await storeFixIfNewer(userId, {
      latitude,
      longitude: longitude as number,
      accuracy: typeof accuracy === "number" ? accuracy : null,
      at,
    });
  } catch (error) {
    console.warn("[Telemetry] user_telemetry location write failed:", error);
  }

  // During an SOS the guardians' map follows this position. Ordered against the
  // SOS's own last fix, not user_telemetry: a failed or refused telemetry write
  // must never freeze the SOS map.
  await recordSOSLocation(userId, latitude, longitude, at);

  try {
    await insertLocationReport({
      userId,
      latitude,
      longitude,
      accuracy: accuracy || 0,
      altitude,
      speed,
      timestamp: at.toISOString(),
      isInSafeZone,
      safeZoneName,
      ...(activityType && { activityType }),
      ...(encryptedPayload && { encryptedPayload }),
    });

    res.json({ success: true, ...(!current && { stale: true }) });
  } catch (error) {
    console.error("[Telemetry] location insert error:", error);
    if (bigQueryErrorIsTransient(error)) {
      // The phone keeps the report in its offline queue and sends it again
      res.status(503).json({ error: "Location not stored yet, retry later", retryable: true });
    } else {
      // Missing table / rejected row: retrying the same report can't help
      res.json({ success: true, warning: "Location not stored" });
    }
  }
});

/**
 * POST /v1/checkin
 * Record a check-in ("报平安") from the protected person.
 * Written to both Firestore (for real-time) and BigQuery (for history).
 */
router.post("/checkin", authMiddleware, telemetryLimit, async (req: Request, res: Response) => {
  const { userId, latitude, longitude, note } = req.body;

  if (!userId) {
    res.status(400).json({ error: "userId is required" });
    return;
  }

  if (userId !== req.uid) {
    res.status(403).json({ error: "Cannot submit checkin for another user" });
    return;
  }

  const now = new Date();
  const checkInId = uuidv4();

  try {
    // Write to Firestore for real-time status
    await db
      .collection("checkins")
      .doc(checkInId)
      .set({
        userId,
        timestamp: admin.firestore.Timestamp.fromDate(now),
        latitude: latitude || null,
        longitude: longitude || null,
        note: note || null,
        ...syntheticTag(userId),
        ...(await retentionFields(userId, "checkin", now.getTime())),
      });
    await noteCheckin(userId, now);

    // Write to BigQuery for history (non-blocking — table may not exist yet)
    try {
      await insertCheckin({
        userId,
        timestamp: now.toISOString(),
        latitude,
        longitude,
        note,
      });
    } catch (bqError) {
      console.warn("[Telemetry] BigQuery insertCheckin failed (non-fatal):", bqError);
    }

    // Add timeline entry
    await db.collection("timeline_entries").add({
      userId,
      timestamp: admin.firestore.Timestamp.fromDate(now),
      type: "checkIn",
      description: note || "报平安",
      detail: null,
      ...syntheticTag(userId),
      ...(await retentionFields(userId, "checkin", now.getTime())),
    });

    // Tell the guardians ("Mom is home safe · Chengdu 18:58"), at most once per
    // person per 10 minutes so repeated taps / retried requests don't spam.
    let guardiansNotified = 0;
    try {
      guardiansNotified = await notifyGuardiansOfCheckin(userId, now, note);
    } catch (pushError) {
      console.error("[Telemetry] check-in push failed (non-fatal):", pushError);
    }

    // A check-in also answers a rider's "Still OK?"
    await confirmStillOk(userId).catch(() => undefined);
    res.json({
      checkInId,
      timestamp: now.toISOString(),
      guardiansNotified,
    });
  } catch (error) {
    console.error("[Telemetry] checkin error:", error);
    res.status(500).json({ error: "Failed to record check-in" });
  }
});

/**
 * POST /v1/location/pause
 * Protected person pauses / resumes location sharing (privacy). Max 4 hours;
 * an SOS always overrides a pause on the device.
 * Body: { userId, paused: boolean, expiresAt?: ISO }
 */
export const MAX_PAUSE_MS = 4 * 60 * 60 * 1000;

router.post("/location/pause", authMiddleware, telemetryLimit, async (req: Request, res: Response) => {
  const { userId, paused, expiresAt } = req.body;
  if (userId !== req.uid) {
    res.status(403).json({ error: "Cannot pause tracking for another user" });
    return;
  }
  if (typeof paused !== "boolean") {
    res.status(400).json({ error: "paused (boolean) is required" });
    return;
  }

  const now = Date.now();
  let until: Date | null = null;
  if (paused) {
    const requested = expiresAt ? new Date(expiresAt).getTime() : now + MAX_PAUSE_MS;
    if (isNaN(requested) || requested <= now) {
      res.status(400).json({ error: "expiresAt must be a future ISO timestamp" });
      return;
    }
    until = new Date(Math.min(requested, now + MAX_PAUSE_MS));
  }

  try {
    await db.collection("user_telemetry").doc(userId).set(
      {
        trackingPaused: paused,
        trackingPausedUntil: until ? admin.firestore.Timestamp.fromDate(until) : null,
      },
      { merge: true }
    );
    await db.collection("timeline_entries").add({
      userId,
      timestamp: admin.firestore.Timestamp.now(),
      type: paused ? "trackingPaused" : "trackingResumed",
      description: paused ? "暂停了位置共享" : "恢复了位置共享",
      detail: until ? until.toISOString() : null,
    });
    res.json({ success: true, pausedUntil: until ? until.toISOString() : null });
  } catch (error) {
    console.error("[Telemetry] location pause error:", error);
    res.status(500).json({ error: "Failed to update tracking pause" });
  }
});

export const CHECKIN_PUSH_DEDUPE_MS = 10 * 60 * 1000;

/** Returns how many guardians were pushed (0 when deduped). */
export async function notifyGuardiansOfCheckin(userId: string, now: Date, note?: string): Promise<number> {
  const telRef = db.collection("user_telemetry").doc(userId);
  const claimed = await db.runTransaction(async (tx) => {
    const tel = await tx.get(telRef);
    const last = tel.exists ? tel.data()?.lastCheckinPushAt?.toMillis?.() : undefined;
    if (last && now.getTime() - last < CHECKIN_PUSH_DEDUPE_MS) return false;
    tx.set(telRef, { lastCheckinPushAt: admin.firestore.Timestamp.fromDate(now) }, { merge: true });
    return true;
  });
  if (!claimed) return 0;

  const [userDoc, links] = await Promise.all([
    db.collection("users").doc(userId).get(),
    db.collection("guardian_links")
      .where("protectedPersonId", "==", userId)
      .where("status", "==", "active")
      .get(),
  ]);
  const user = userDoc.data() ?? {};
  const name = user.displayName || "";
  const city = user.cityName || "";
  const time = hhmm(now, user.timeZone);
  const cleanNote = typeof note === "string" && note.trim() && note.trim() !== "报平安" ? note.trim().slice(0, 80) : undefined;

  let sent = 0;
  for (const link of links.docs) {
    const guardianId = link.data().guardianId;
    if (!deliverableTo(userId, guardianId, "check-in")) continue;
    if (await sendHomeSafeNotification(guardianId, userId, name, city, time, cleanNote)) sent++;
  }
  return sent;
}

/**
 * POST /v1/location/batch
 * Accept an array of queued location reports (from offline queue).
 * Reduces round-trips when device comes back online after being
 * in a tunnel, airplane, or poor connectivity area.
 */
router.post("/location/batch", authMiddleware, telemetryLimit, async (req: Request, res: Response) => {
  const { reports } = req.body;

  if (!Array.isArray(reports) || reports.length === 0) {
    res.status(400).json({ error: "reports array is required" });
    return;
  }

  // Cap at 100 reports per batch to prevent abuse
  const batch = reports.slice(0, 100);
  let successCount = 0;
  let errorCount = 0;

  for (const report of batch) {
    const {
      userId, latitude, longitude, accuracy, altitude,
      speed, timestamp, isInSafeZone, safeZoneName,
      activityType, encryptedPayload,
    } = report;

    // Skip reports that don't belong to the authenticated user
    if (userId !== req.uid) {
      errorCount++;
      continue;
    }

    if (!isCoordinatePair(latitude, longitude)) {
      errorCount++;
      continue;
    }

    try {
      await insertLocationReport({
        userId,
        latitude,
        longitude: longitude as number,
        accuracy: accuracy || 0,
        altitude,
        speed,
        timestamp: fixTime(timestamp).toISOString(),
        isInSafeZone,
        safeZoneName,
        ...(activityType && { activityType }),
        ...(encryptedPayload && { encryptedPayload }),
      });
      successCount++;
    } catch (error) {
      errorCount++;
      // Continue processing — don't fail the whole batch
    }
  }

  // The newest point of the batch is the person's position (sent after a dead
  // zone) and moves an open SOS, unless a newer fix already arrived.
  const nowMs = Date.now();
  const newest = batch
    .filter((r: any) => r.userId === req.uid && isCoordinatePair(r.latitude, r.longitude))
    .map((r: any) => ({ r, at: fixTime(r.timestamp, nowMs) }))
    .sort((a, b) => a.at.getTime() - b.at.getTime()).pop();
  if (newest) {
    try {
      await storeFixIfNewer(req.uid!, {
        latitude: newest.r.latitude,
        longitude: newest.r.longitude,
        accuracy: typeof newest.r.accuracy === "number" ? newest.r.accuracy : null,
        at: newest.at,
      });
    } catch (error) {
      console.warn("[Telemetry] user_telemetry batch write failed:", error);
    }
    await recordSOSLocation(req.uid!, newest.r.latitude, newest.r.longitude, newest.at);
  }

  res.json({ success: true, processed: successCount, errors: errorCount });
});

export default router;
