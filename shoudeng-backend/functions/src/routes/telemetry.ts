import { recordSOSLocation, recordSOSTrailPoints } from "../services/sosTracking";
import { confirmStillOk } from "../services/crew";
import { Router, Request, Response } from "express";
import * as admin from "firebase-admin";
import { authMiddleware } from "../middleware/auth";
import { createRateLimiter, RATE_LIMITS } from "../middleware/rateLimit";
import {
  insertHeartbeat,
  insertLocationReport,
  insertLocationReports,
  insertCheckin,
} from "../services/bigquery";
import { v4 as uuidv4 } from "uuid";
import { sendHomeSafeNotification } from "../services/fcm";
import { cleanBatteryLevel, cleanBatteryState } from "../services/deviceFields";
import { pushClockTime } from "../services/pushTime";
import { getDocsById } from "../services/batchRead";
import { deliverableTo, syntheticTag } from "../services/synthetic";
import { heartbeatDueFields } from "../services/dueAt";
import { activityFields, moveActivityFields, isActivitySource } from "../services/watch";
import { retentionFields } from "../services/accountData";
import { mapLimit } from "../services/concurrency";
import { reverseGeocode, countryCodeAt, ADDRESS_FORMAT } from "../services/geocoding";
import { queueArrivalDelivery } from "../services/advisories";
import {
  activeSosFromTelemetry, activeSosFields, openSosQuery, newestOpenSosId, ADDRESS_REFRESH_METERS, metersBetween, noteCheckIn,
} from "../services/telemetryState";
import { timelineEntry } from "../services/timelineEntry";
import { answerContention } from "../services/contention";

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

interface StoredFix {
  /** false when a clearly newer fix was already stored (an offline replay) */
  current: boolean;
  /**
   * The person's open SOS per user_telemetry.activeSosId: an id, null when there
   * is none, undefined when unknown (the transaction failed). Read in the same
   * transaction, and re-checked against sos_events only when telemetry's answer is
   * missing or old — instead of one sos_events query per report.
   */
  activeSosId: string | null | undefined;
  /** Where the stored address was looked up (null: none yet) */
  addressAt: StoredAddress | null;
  /** user_telemetry.currentCountry before this report (null: not known) */
  country: string | null;
  /** While the country is unknown: when it may be looked up again at the same place (ms; null: now) */
  countryRetryAtMs: number | null;
  /** When the phone last reported its own country (ms; null: never / an app version that does not) */
  deviceCountryAtMs: number | null;
}

interface StoredAddress {
  latitude: number;
  longitude: number;
  /** The lookup there found nothing (or failed) */
  missing: boolean;
  /** …and may be tried again from this time (ms) */
  retryAtMs: number | null;
  /** Written in the current address format (geocoding.ts ADDRESS_FORMAT) */
  currentFormat: boolean;
}

/**
 * Store a report's fix in user_telemetry unless a clearly newer report fix is
 * already there (an old report replayed from the offline queue must not move the
 * pin back). Ordering uses `fixAt`, written only here from the phone's fix time:
 * documents from before this field (server-time locationTimestamp) and heartbeats
 * never refuse a report, so a phone whose clock runs behind the server is not
 * locked out.
 */
async function storeFixIfNewer(
  userId: string,
  fix: { latitude: number; longitude: number; accuracy: number | null; at: Date },
  deviceCountry: string | null = null,
): Promise<StoredFix> {
  const ref = db.collection("user_telemetry").doc(userId);
  return db.runTransaction(async (t) => {
    const data = (await t.get(ref)).data();
    let activeSosId = activeSosFromTelemetry(data);
    let sosFields: Record<string, unknown> = {};
    if (activeSosId === undefined) {
      // Not known (or not confirmed lately): ask sos_events once and remember
      activeSosId = newestOpenSosId((await t.get(openSosQuery(userId))).docs);
      sosFields = activeSosFields(activeSosId);
    }
    const addressAt: StoredAddress | null = typeof data?.addressLat === "number" && typeof data?.addressLng === "number"
      ? {
        latitude: data.addressLat as number,
        longitude: data.addressLng as number,
        missing: typeof data.address !== "string",
        retryAtMs: millisOf(data.addressRetryAt),
        currentFormat: data.addressFormat === ADDRESS_FORMAT,
      }
      : null;

    const country = typeof data?.currentCountry === "string" ? data.currentCountry as string : null;
    const countryRetryAtMs = millisOf(data?.countryRetryAt);
    const deviceCountryAtMs = millisOf(data?.deviceCountryAt);
    const storedMs = millisOf(data?.fixAt);
    if (storedMs !== null && fix.at.getTime() < storedMs - FIX_ORDER_MARGIN_MS) {
      if (Object.keys(sosFields).length) t.set(ref, sosFields, { merge: true });
      return { current: false, activeSosId, addressAt, country, countryRetryAtMs, deviceCountryAtMs };
    }
    const at = admin.firestore.Timestamp.fromDate(fix.at);
    t.set(ref, {
      // Moved 200 m from where activity was last counted: the person did something
      ...moveActivityFields(data, fix, Date.now()),
      latitude: fix.latitude,
      longitude: fix.longitude,
      accuracy: fix.accuracy,
      locationTimestamp: at,
      // never moves back (a report inside the margin may be slightly older)
      fixAt: storedMs !== null && storedMs > fix.at.getTime() ? admin.firestore.Timestamp.fromMillis(storedMs) : at,
      // The phone's own answer for this fix (Apple's geocoder, see applyFix); the
      // country itself is recorded after the arrival push is queued
      ...(deviceCountry && { deviceCountry, deviceCountryAt: admin.firestore.Timestamp.now() }),
      ...sosFields,
      ...syntheticTag(userId),
    }, { merge: true });
    return { current: true, activeSosId, addressAt, country, countryRetryAtMs, deviceCountryAtMs };
  });
}

/** A lookup that found nothing (or failed) is tried again at the same place after this long */
export const ADDRESS_RETRY_MS = 30 * 60 * 1000;
/** Longest a location report waits for its address lookup (the lookup itself carries on) */
export const ADDRESS_WAIT_MS = 1000;

/**
 * Look the address up once the person is ADDRESS_REFRESH_METERS from where it was
 * last looked up (write time, so the guardian dashboard never geocodes on its own
 * path). Every attempt is recorded where it was made (addressLat / addressLng /
 * addressAt), also when it found nothing: then `address` is null and the same place
 * is not tried again before addressRetryAt (a failed lookup used to be retried on
 * every single report). The same lookup gives the country: currentCountry is
 * written only when it changes, and then the country's active travel advisories are
 * pushed (services/advisories.ts).
 *
 * While the country is not known at all (currentCountry null: a person who has not
 * moved 200 m since before countries were stored, or whose cell's cached answer had
 * no country), the same place is also looked up again for the country — at most
 * every ADDRESS_RETRY_MS (countryRetryAt), and without touching a stored address.
 *
 * `decideCountry` false: the phone reports its own country (recordDeviceCountry), so
 * this lookup only refreshes the address and never changes the country.
 * Never throws.
 */
async function refreshAddressIfMoved(
  userId: string,
  fix: { latitude: number; longitude: number },
  addressAt: StoredAddress | null,
  knownCountry: string | null = null,
  countryRetryAtMs: number | null = null,
  nowMs = Date.now(),
  decideCountry = true,
): Promise<void> {
  // An address written before ADDRESS_FORMAT ("TorontoOld TorontoCynthia Pass") is
  // looked up again once, as if she had moved (the cell's answer is usually cached)
  const moved = !addressAt || (!addressAt.missing && !addressAt.currentFormat) ||
    metersBetween(addressAt.latitude, addressAt.longitude, fix.latitude, fix.longitude) >= ADDRESS_REFRESH_METERS;
  const retryDue = !!addressAt?.missing && (addressAt.retryAtMs === null || addressAt.retryAtMs <= nowMs);
  const countryDue = decideCountry && knownCountry === null && (countryRetryAtMs === null || countryRetryAtMs <= nowMs);
  if (!moved && !retryDue && !countryDue) return;
  // Only here to learn the country: a stored address stays as it is
  const countryOnly = !moved && !retryDue;
  try {
    const address = await reverseGeocode(fix.latitude, fix.longitude);
    const country = decideCountry && address ? countryAt(fix) : null;
    const arrived = country !== null && country !== knownCountry;
    // The arrival push is queued BEFORE the new country is recorded: gen-2 may freeze
    // this (after-the-response) work at any point, and then either the country is not
    // written yet (the next report finds the arrival again) or the push is queued.
    if (arrived) await queueArrivalDelivery(userId, country, nowMs);
    const update: Record<string, unknown> = countryOnly ? {} : {
      address: address ?? null,
      addressFormat: ADDRESS_FORMAT,
      addressLat: fix.latitude,
      addressLng: fix.longitude,
      addressAt: admin.firestore.Timestamp.now(),
      addressRetryAt: address ? null : admin.firestore.Timestamp.fromMillis(nowMs + ADDRESS_RETRY_MS),
    };
    if (arrived) {
      Object.assign(update, { currentCountry: country, currentCountryAt: admin.firestore.Timestamp.now(), countryRetryAt: null });
    } else if (decideCountry && knownCountry === null && country === null) {
      update.countryRetryAt = admin.firestore.Timestamp.fromMillis(nowMs + ADDRESS_RETRY_MS);
    }
    if (Object.keys(update).length) await db.collection("user_telemetry").doc(userId).set(update, { merge: true });
  } catch (error) {
    console.warn("[Telemetry] address refresh failed:", (error as Error).message);
  }
}

/** Country of the cell just geocoded (from the same lookup, no extra call); null if unknown */
function countryAt(fix: { latitude: number; longitude: number }): string | null {
  try {
    return countryCodeAt(fix.latitude, fix.longitude);
  } catch {
    return null;
  }
}

/** Wait for `work` at most `ms` (it carries on in the background). */
function atMost(work: Promise<unknown>, ms: number): Promise<unknown> {
  let timer: NodeJS.Timeout | undefined;
  const cap = new Promise((resolve) => { timer = setTimeout(resolve, ms); });
  return Promise.race([work, cap]).finally(() => clearTimeout(timer));
}

/**
 * After the phone last reported its own country, the server's lookup (Google) does
 * not change the country for this long: a report sent before the phone's geocoder
 * answered must not flip the country back and forth at a border. An app version that
 * never reports one keeps the server lookup, and so does a phone that stopped
 * reporting it for a day.
 */
export const DEVICE_COUNTRY_TRUST_MS = 24 * 60 * 60 * 1000;

/** The country field of a location report: ISO 3166-1 alpha-2, upper-case; null if absent or malformed */
export function deviceCountryOf(value: unknown): string | null {
  return typeof value === "string" && /^[A-Za-z]{2}$/.test(value.trim()) ? value.trim().toUpperCase() : null;
}

/**
 * The phone's own country for a current fix (Apple's geocoder on the phone — the
 * same answer the app's consulate page uses; it also knows border areas, the sea
 * and places without a street address). Written only when it changes, after the
 * arrival push is queued (as refreshAddressIfMoved). Never throws.
 */
async function recordDeviceCountry(userId: string, country: string, knownCountry: string | null, nowMs: number): Promise<void> {
  if (country === knownCountry) return;
  try {
    await queueArrivalDelivery(userId, country, nowMs);
    await db.collection("user_telemetry").doc(userId).set({
      currentCountry: country,
      currentCountryAt: admin.firestore.Timestamp.now(),
      countryRetryAt: null,
    }, { merge: true });
  } catch (error) {
    console.warn("[Telemetry] device country not recorded:", (error as Error).message);
  }
}

/**
 * The fix is stored, then (unless telemetry knows there is no open SOS) the SOS
 * map follows it, then the address catches up — waited for at most ADDRESS_WAIT_MS,
 * so a slow geocoder never holds up a location report. `sosPoints`: every point of
 * a batch, all of which go to an open SOS's trail (the newest is `fix`).
 *
 * `deviceCountry`: the country the phone found for this fix. It decides the
 * country (recordDeviceCountry); without it the server's lookup does, unless the
 * phone reported one within DEVICE_COUNTRY_TRUST_MS. Never throws.
 */
async function applyFix(
  userId: string,
  fix: { latitude: number; longitude: number; accuracy: number | null; at: Date },
  sosPoints?: { latitude: number; longitude: number; at: Date }[],
  deviceCountry: string | null = null,
): Promise<boolean> {
  let stored: StoredFix | null = null;
  try {
    stored = await storeFixIfNewer(userId, fix, deviceCountry);
  } catch (error) {
    console.warn("[Telemetry] user_telemetry location write failed:", error);
  }
  // During an SOS the guardians' map follows this position. Ordered against the
  // SOS's own last fix, not user_telemetry: a failed or refused telemetry write
  // must never freeze the SOS map (only a known "no SOS" skips it).
  const work: Promise<unknown>[] = [];
  if (stored?.activeSosId !== null) {
    work.push(sosPoints && sosPoints.length > 1
      ? recordSOSTrailPoints(userId, sosPoints)
      : recordSOSLocation(userId, fix.latitude, fix.longitude, fix.at));
  }
  if (stored?.current) {
    const nowMs = Date.now();
    const phoneDecides = deviceCountry !== null ||
      (stored.deviceCountryAtMs !== null && nowMs - stored.deviceCountryAtMs < DEVICE_COUNTRY_TRUST_MS);
    if (deviceCountry !== null) {
      work.push(atMost(recordDeviceCountry(userId, deviceCountry, stored.country, nowMs), ADDRESS_WAIT_MS));
    }
    work.push(atMost(refreshAddressIfMoved(userId, fix, stored.addressAt, stored.country, stored.countryRetryAtMs,
      nowMs, !phoneDecides), ADDRESS_WAIT_MS));
  }
  await Promise.all(work);
  return stored?.current ?? true;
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
    lastActiveAt,
    activitySource,
  } = req.body;

  if (!userId || !timestamp) {
    res.status(400).json({ error: "userId and timestamp are required" });
    return;
  }

  if (userId !== req.uid) {
    res.status(403).json({ error: "Cannot submit heartbeat for another user" });
    return;
  }
  // Optional (newer apps): when the person last did something (steps, motion, app
  // use, a move, a check-in). An unreadable time is ignored; a future one counts as now.
  const activeMs = typeof lastActiveAt === "string" ? Date.parse(lastActiveAt) : NaN;
  const activity = Number.isFinite(activeMs)
    ? { at: new Date(activeMs), source: isActivitySource(activitySource) ? activitySource : "app" as const }
    : null;

  // 0…1 (a whole percent is converted), one of BATTERY_STATES; garbage → null
  const battery = cleanBatteryLevel(batteryLevel);
  const batteryStateClean = cleanBatteryState(batteryState);

  // The BigQuery history insert starts first and runs alongside the Firestore
  // write below; neither waits for the other.
  const bigQueryInsert = insertHeartbeat({
    userId,
    timestamp,
    source: source || "unknown",
    batteryLevel: battery ?? undefined,
    batteryState: batteryStateClean ?? undefined,
    latitude,
    longitude,
    accuracy,
  }).then(() => true, (error) => {
    console.error("[Telemetry] heartbeat insert error:", error);
    return false;
  });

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
        ...(battery !== null && { batteryLevel: battery }),
        ...(batteryStateClean !== null && { batteryState: batteryStateClean }),
        ...(!hasReportFix && isCoordinatePair(latitude, longitude) && {
          latitude,
          longitude,
          accuracy: typeof accuracy === "number" ? accuracy : null,
          locationTimestamp: admin.firestore.Timestamp.fromDate(fixTime(timestamp)),
        }),
        lastHeartbeat: admin.firestore.Timestamp.now(),
        ...heartbeatDueFields(new Date(), current),
        ...(activity && activityFields(current, activity.at, activity.source, Date.now(), true)),
        ...syntheticTag(userId),
      }, { merge: true });
    });
  } catch (error) {
    console.warn("[Telemetry] user_telemetry heartbeat write failed:", error);
  }

  const stored = await bigQueryInsert;
  // Don't fail the request — heartbeats are best-effort (non-fatal; the next one follows)
  res.json(stored ? { success: true } : { success: true, warning: "Heartbeat not stored" });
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
 * Optional `countryCode`: the country the phone's geocoder found for this fix
 * (travel advisories go by it; see applyFix).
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
    countryCode,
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
  // Firestore (position, SOS map, address) and the BigQuery history in parallel
  const [current, bigQueryError] = await Promise.all([
    applyFix(userId, {
      latitude,
      longitude: longitude as number,
      accuracy: typeof accuracy === "number" ? accuracy : null,
      at,
    }, undefined, deviceCountryOf(countryCode)),
    insertLocationReport({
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
    }).then(() => null, (error: unknown) => error ?? new Error("insert failed")),
  ]);

  if (!bigQueryError) {
    res.json({ success: true, ...(!current && { stale: true }) });
    return;
  }
  console.error("[Telemetry] location insert error:", bigQueryError);
  if (bigQueryErrorIsTransient(bigQueryError)) {
    // The phone keeps the report in its offline queue and sends it again
    res.status(503).json({ error: "Location not stored yet, retry later", retryable: true });
  } else {
    // Missing table / rejected row: retrying the same report can't help
    res.json({ success: true, warning: "Location not stored" });
  }
});

/**
 * POST /v1/checkin
 * Record a check-in ("报平安") from the protected person.
 * Written to both Firestore (for real-time) and BigQuery (for history).
 */
router.post("/checkin", authMiddleware, telemetryLimit, async (req: Request, res: Response) => {
  const { userId } = req.body;
  // A check-in must never be refused for a bad extra: an unusable position is left
  // out (0 is a real coordinate; 999 or "abc" is not) and the note is text of at most
  // 500 characters (an object note used to reach the timeline and the family's push).
  const coord = (v: unknown, limit: number) =>
    typeof v === "number" && Number.isFinite(v) && Math.abs(v) <= limit ? v : null;
  let latitude = coord(req.body.latitude, 90);
  let longitude = coord(req.body.longitude, 180);
  if (latitude === null || longitude === null) latitude = longitude = null;
  const note = typeof req.body.note === "string" && req.body.note.trim() ? req.body.note.trim().slice(0, 500) : null;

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
    // The check-in itself: once this is written the check-in counts
    await db
      .collection("checkins")
      .doc(checkInId)
      .set({
        userId,
        timestamp: admin.firestore.Timestamp.fromDate(now),
        latitude,
        longitude,
        note,
        // The person tapped "报平安" (arrival reports write source "arrival")
        source: "manual",
        ...syntheticTag(userId),
        ...(await retentionFields(userId, "checkin", now.getTime())),
      });
    // lastCheckInAt + the overdue-check deadline (scheduled check-in job) move with the check-in
    await noteCheckIn(userId, now);
  } catch (error) {
    if (answerContention(res, error, "telemetry")) return;
    console.error("[Telemetry] checkin error:", error);
    res.status(500).json({ error: "Failed to record check-in" });
    return;
  }

  // Everything else side by side, none of it able to undo the check-in (a 500
  // here would make the phone send it again and the family get it twice):
  // BigQuery history, the timeline entry, the guardians' push ("Mom is home safe ·
  // Chengdu 18:58", at most once per person per 10 minutes) and a rider's "Still OK?".
  const [guardiansNotified] = await Promise.all([
    notifyGuardiansOfCheckin(userId, now, note).catch((pushError) => {
      console.error("[Telemetry] check-in push failed (non-fatal):", pushError);
      return 0;
    }),
    insertCheckin({
      userId,
      timestamp: now.toISOString(),
      latitude: latitude ?? undefined,
      longitude: longitude ?? undefined,
      note: note ?? undefined,
    }).catch((bqError) => {
      console.warn("[Telemetry] BigQuery insertCheckin failed (non-fatal):", bqError);
    }),
    db.collection("timeline_entries").add(timelineEntry({
      userId,
      timestamp: admin.firestore.Timestamp.fromDate(now),
      type: "checkIn",
      description: note || "报平安",
      detail: null,
      params: { source: "manual", note: note && note !== "报平安" ? note : undefined },
      ...(await retentionFields(userId, "checkin", now.getTime())),
    })).catch((timelineError) => {
      console.error("[Telemetry] check-in timeline entry failed (non-fatal):", timelineError);
    }),
    // A check-in also answers a rider's "Still OK?"
    confirmStillOk(userId).catch(() => undefined),
  ]);

  res.json({
    checkInId,
    timestamp: now.toISOString(),
    guardiansNotified,
  });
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
        ...syntheticTag(userId),
      },
      { merge: true }
    );
    await db.collection("timeline_entries").add({
      userId,
      timestamp: admin.firestore.Timestamp.now(),
      type: paused ? "trackingPaused" : "trackingResumed",
      description: paused ? "暂停了位置共享" : "恢复了位置共享",
      detail: until ? until.toISOString() : null,
      ...syntheticTag(userId),
      ...(await retentionFields(userId, "checkin", now)),
    });
    res.json({ success: true, pausedUntil: until ? until.toISOString() : null });
  } catch (error) {
    if (answerContention(res, error, "telemetry")) return;
    console.error("[Telemetry] location pause error:", error);
    res.status(500).json({ error: "Failed to update tracking pause" });
  }
});

export const CHECKIN_PUSH_DEDUPE_MS = 10 * 60 * 1000;
/** Guardians pushed at once for one check-in */
export const CHECKIN_PUSH_PARALLELISM = 5;

/**
 * Unless a push went out in the last 10 minutes, claims (lastCheckinPushAt on
 * user_telemetry, in a transaction) and sends the guardians' push. The check-in
 * itself (lastCheckInAt / checkinOverdueAt) is recorded by noteCheckIn before this.
 * Returns how many guardians were pushed (0 when deduped).
 */
export async function notifyGuardiansOfCheckin(userId: string, now: Date, note?: string): Promise<number> {
  const telRef = db.collection("user_telemetry").doc(userId);
  const at = admin.firestore.Timestamp.fromDate(now);
  const claimed = await db.runTransaction(async (tx) => {
    const tel = await tx.get(telRef);
    const data = tel.exists ? tel.data() : undefined;
    const last = millisOf(data?.lastCheckinPushAt);
    const claim = !(last !== null && now.getTime() - last < CHECKIN_PUSH_DEDUPE_MS);
    if (claim) tx.set(telRef, { lastCheckinPushAt: at }, { merge: true });
    return claim;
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
  const cleanNote = typeof note === "string" && note.trim() && note.trim() !== "报平安" ? note.trim().slice(0, 80) : undefined;

  const guardianIds = links.docs
    .map((link) => link.data().guardianId as string)
    .filter((guardianId) => deliverableTo(userId, guardianId, "check-in"));
  // The time in each guardian's own zone (with the zone's name when Mom's differs)
  const guardians = await getDocsById("users", guardianIds);
  // A few at a time: one slow guardian (APNs, many devices) doesn't hold up the rest
  const sent = await mapLimit(guardianIds, CHECKIN_PUSH_PARALLELISM, (guardianId) =>
    sendHomeSafeNotification(guardianId, userId, name, city,
      pushClockTime(now, guardians.get(guardianId)?.timeZone, user.timeZone), cleanNote).catch((error) => {
      console.error(`[Telemetry] check-in push to ${guardianId} failed:`, error);
      return false;
    }));
  return sent.filter(Boolean).length;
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
  const nowMs = Date.now();

  // Only the caller's own reports with real coordinates are kept
  const valid = batch
    .filter((r: any) => r && r.userId === req.uid && isCoordinatePair(r.latitude, r.longitude))
    .map((r: any) => ({ r, at: fixTime(r.timestamp, nowMs) }));
  const invalidCount = batch.length - valid.length;

  // The newest point of the batch is the person's position (sent after a dead
  // zone) and moves an open SOS, unless a newer fix already arrived. During an SOS
  // every point of the batch also goes into the SOS trail (the path through the
  // dead zone), older ones included.
  const newest = [...valid].sort((a, b) => a.at.getTime() - b.at.getTime()).pop();

  // One BigQuery insert for the whole batch (was one per report, in series), in
  // parallel with the Firestore position update
  const [inserted] = await Promise.all([
    valid.length === 0
      ? Promise.resolve({ inserted: 0, failed: 0, error: null as unknown })
      : insertLocationReports(valid.map(({ r, at }) => ({
        userId: r.userId as string,
        latitude: r.latitude as number,
        longitude: r.longitude as number,
        accuracy: r.accuracy || 0,
        altitude: r.altitude,
        speed: r.speed,
        timestamp: at.toISOString(),
        isInSafeZone: r.isInSafeZone,
        safeZoneName: r.safeZoneName,
        ...(r.activityType && { activityType: r.activityType }),
        ...(r.encryptedPayload && { encryptedPayload: r.encryptedPayload }),
      }))).then((r) => ({ ...r, error: null as unknown }), (error: unknown) => {
        console.error("[Telemetry] batch location insert error:", error);
        return { inserted: 0, failed: valid.length, error: error ?? new Error("insert failed") };
      }),
    newest
      ? applyFix(req.uid!, {
        latitude: newest.r.latitude,
        longitude: newest.r.longitude,
        accuracy: typeof newest.r.accuracy === "number" ? newest.r.accuracy : null,
        at: newest.at,
      }, valid.map(({ r, at }) => ({ latitude: r.latitude as number, longitude: r.longitude as number, at })),
      deviceCountryOf(newest.r.countryCode))
      : Promise.resolve(true),
  ]);

  if (inserted.error && bigQueryErrorIsTransient(inserted.error)) {
    // As /location/report: the phone keeps the batch and sends it again (everything
    // above is idempotent: same position, same SOS trail documents)
    res.status(503).json({ error: "Locations not stored yet, retry later", retryable: true });
    return;
  }
  res.json({ success: true, processed: inserted.inserted, errors: invalidCount + inserted.failed });
});

export default router;
