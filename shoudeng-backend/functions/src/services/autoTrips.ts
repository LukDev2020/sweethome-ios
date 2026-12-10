import * as admin from "firebase-admin";

// Automatic rides (trips with source "auto"), the point where the person got out
// of the vehicle, and the places they stayed (place_visits). Shared by
// routes/trip.ts, routes/places.ts and the SOS trigger.

/** Client ids (rides, visits): the same shape as clientSOSId */
export const CLIENT_ITEM_ID_RE = /^[A-Za-z0-9-]{8,64}$/;

export const ADDRESS_MAX = 200;
export const PLACE_NAME_MAX = 120;
export const MAX_RIDE_POINTS = 450;
export const MAX_RIDE_SEGMENTS = 50;
export const EXIT_PRECISIONS = ["precise", "approximate", "coarse"] as const;
export const EXIT_CONFIDENCES = ["high", "low"] as const;
export const SEGMENT_MODES = ["automotive", "walking", "running", "cycling", "stationary", "unknown"] as const;

/** "Last exit" on the home card and for guardians */
export const LAST_EXIT_WINDOW_MS = 24 * 60 * 60 * 1000;
/** An SOS carries the exit only if the person got out this recently */
export const SOS_EXIT_WINDOW_MS = 12 * 60 * 60 * 1000;

// MARK: - Validation helpers (return undefined when invalid)

export const isFiniteNumber = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
export const isLatitude = (v: unknown): v is number => isFiniteNumber(v) && v >= -90 && v <= 90;
export const isLongitude = (v: unknown): v is number => isFiniteNumber(v) && v >= -180 && v <= 180;
export const isNonNegative = (v: unknown): v is number => isFiniteNumber(v) && v >= 0;

/**
 * A date-time with a time but no zone ("2026-12-08T09:00:00") would be read in the
 * SERVER's zone: a different instant on every machine. Those are refused (callers
 * answer 400); a zone (Z / ±hh:mm) is required. A bare date ("2026-12-08") is UTC
 * midnight in every JS engine, so it stays accepted.
 */
const HAS_TIME_RE = /\d[T ]\d{1,2}:\d{2}/;
const HAS_ZONE_RE = /(Z|[+-]\d{2}(:?\d{2})?)$/i;

/** An ISO-8601 string → Date, or undefined (also for a time without a zone) */
export function parseDate(v: unknown): Date | undefined {
  if (typeof v !== "string" || v.length > 40) return undefined;
  const t = v.trim();
  if (HAS_TIME_RE.test(t) && !HAS_ZONE_RE.test(t)) return undefined;
  const d = new Date(t);
  return isNaN(d.getTime()) ? undefined : d;
}

/**
 * Optional text: absent/null → null, a string → trimmed and cut to `max`,
 * anything else → undefined (invalid).
 */
export function optionalText(v: unknown, max: number): string | null | undefined {
  if (v === undefined || v === null) return null;
  if (typeof v !== "string") return undefined;
  const t = v.trim().slice(0, max);
  return t ? t : null;
}

export function escapeXml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}

/** Haversine distance in meters */
export function haversine(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371000;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLon = (lon2 - lon1) * Math.PI / 180;
  const a = Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
    Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

const tsToIso = (v: unknown): string | null => {
  const t = v as { toDate?: () => Date } | undefined;
  return t && typeof t.toDate === "function" ? t.toDate().toISOString() : null;
};
const tsMillis = (v: unknown): number | null => {
  const t = v as { toMillis?: () => number } | undefined;
  return t && typeof t.toMillis === "function" ? t.toMillis() : null;
};

// MARK: - Read models

export interface ExitSummary {
  latitude: number;
  longitude: number;
  accuracy: number;
  time: string | null;
  precision: string;
  confidence: string;
  address: string | null;
  placeName: string | null;
  parked: boolean;
  likelyOwnVehicle: boolean;
}

/** The exit stored on a trip doc, for the API (null for manual trips) */
export function exitSummary(trip: admin.firestore.DocumentData | undefined): ExitSummary | null {
  const e = trip?.exit;
  if (!e || typeof e !== "object") return null;
  return {
    latitude: e.latitude,
    longitude: e.longitude,
    accuracy: typeof e.accuracy === "number" ? e.accuracy : 0,
    time: tsToIso(e.time),
    precision: typeof e.precision === "string" ? e.precision : "approximate",
    confidence: typeof e.confidence === "string" ? e.confidence : "low",
    address: typeof e.address === "string" ? e.address : null,
    placeName: typeof e.placeName === "string" ? e.placeName : null,
    parked: e.parked === true,
    likelyOwnVehicle: e.likelyOwnVehicle === true,
  };
}

export interface StartSummary {
  latitude: number;
  longitude: number;
  accuracy: number;
  address: string | null;
  placeName: string | null;
}

export function startSummary(trip: admin.firestore.DocumentData | undefined): StartSummary | null {
  const s = trip?.start;
  if (!s || typeof s !== "object") return null;
  return {
    latitude: s.latitude,
    longitude: s.longitude,
    accuracy: typeof s.accuracy === "number" ? s.accuracy : 0,
    address: typeof s.address === "string" ? s.address : null,
    placeName: typeof s.placeName === "string" ? s.placeName : null,
  };
}

/** Trips without a source field were recorded by hand before 1.1 */
export const tripSource = (trip: admin.firestore.DocumentData | undefined): "auto" | "manual" =>
  trip?.source === "auto" ? "auto" : "manual";

/**
 * The person's most recent automatic ride whose exit happened at or after `sinceMs`
 * (and not after `untilMs`), or null.
 */
export async function lastExitSince(
  userId: string, sinceMs: number, untilMs = Number.POSITIVE_INFINITY
): Promise<{ tripId: string; trip: admin.firestore.DocumentData } | null> {
  const snap = await admin.firestore().collection("trips")
    .where("userId", "==", userId)
    .where("source", "==", "auto")
    .orderBy("endTime", "desc")
    .limit(5)
    .get();
  for (const doc of snap.docs) {
    const at = tsMillis(doc.data().exit?.time);
    if (at === null) continue;
    if (at >= sinceMs && at <= untilMs) return { tripId: doc.id, trip: doc.data() };
  }
  return null;
}

// MARK: - SOS

export interface SOSVehicleExit {
  latitude: number;
  longitude: number;
  accuracy: number;
  time: admin.firestore.Timestamp;
  address: string | null;
  precision: string;
  parked: boolean;
  /** How sure the phone was that this was a real exit ("high" / "low"); missing → "low" */
  confidence: string;
}

/** A known exit confidence, or the lowest one ("low") when missing or unknown */
export const exitConfidence = (v: unknown): string =>
  (EXIT_CONFIDENCES as readonly string[]).includes(v as string) ? v as string : "low";

/** The phone's `lastVehicleExit` on an SOS trigger, or null when missing/invalid. */
export function parseSOSVehicleExit(v: unknown): SOSVehicleExit | null {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const e = v as Record<string, unknown>;
  const time = parseDate(e.time);
  const address = optionalText(e.address, ADDRESS_MAX);
  if (!isLatitude(e.latitude) || !isLongitude(e.longitude) || !isNonNegative(e.accuracy) || !time) return null;
  if (address === undefined) return null;
  if (!(EXIT_PRECISIONS as readonly string[]).includes(e.precision as string)) return null;
  if (e.parked !== undefined && typeof e.parked !== "boolean") return null;
  return {
    latitude: e.latitude, longitude: e.longitude, accuracy: e.accuracy,
    time: admin.firestore.Timestamp.fromDate(time),
    address, precision: e.precision as string, parked: e.parked === true,
    confidence: exitConfidence(e.confidence),
  };
}

/**
 * What an SOS stores as `lastVehicleExit`, only when the person shares automatic rides
 * with their guardians: what the phone sent, or else the server's last exit within
 * 12 hours before the SOS. The phone checks the setting too; the server has the last
 * word, so an old or modified app can't store an exit for someone who chose "only me".
 * Never throws: an SOS must not fail because of this.
 */
export async function vehicleExitForSOS(personId: string, fromClient: unknown, nowMs = Date.now()): Promise<SOSVehicleExit | null> {
  try {
    const user = await admin.firestore().collection("users").doc(personId).get();
    const a = user.data()?.autoTrips;
    if (a?.enabled !== true || a?.shareWithGuardians !== true) return null;
    const sent = parseSOSVehicleExit(fromClient);
    if (sent) return sent;
    // A little slack for clocks: an exit stamped a minute "after" the press still counts
    const last = await lastExitSince(personId, nowMs - SOS_EXIT_WINDOW_MS, nowMs + 5 * 60 * 1000);
    if (!last) return null;
    const e = last.trip.exit;
    return {
      latitude: e.latitude, longitude: e.longitude,
      accuracy: typeof e.accuracy === "number" ? e.accuracy : 0,
      time: e.time,
      address: typeof e.address === "string" ? e.address : null,
      precision: typeof e.precision === "string" ? e.precision : "approximate",
      parked: e.parked === true,
      confidence: exitConfidence(e.confidence),
    };
  } catch (error) {
    console.warn("[SOS] last vehicle exit lookup failed:", (error as Error).message);
    return null;
  }
}

/** sos_events.lastVehicleExit for the API (ISO time) */
export function sosVehicleExitOut(v: unknown): {
  latitude: number; longitude: number; accuracy: number; time: string | null;
  address: string | null; precision: string; parked: boolean; confidence: string;
} | null {
  if (!v || typeof v !== "object") return null;
  const e = v as Record<string, unknown>;
  if (!isFiniteNumber(e.latitude) || !isFiniteNumber(e.longitude)) return null;
  return {
    latitude: e.latitude,
    longitude: e.longitude,
    accuracy: isFiniteNumber(e.accuracy) ? e.accuracy : 0,
    time: tsToIso(e.time),
    address: typeof e.address === "string" ? e.address : null,
    precision: typeof e.precision === "string" ? e.precision : "approximate",
    parked: e.parked === true,
    confidence: exitConfidence(e.confidence),
  };
}

// MARK: - Deletion

/** Delete every doc a query returns, page by page (subcollections included). */
export async function deleteAllRecursive(query: FirebaseFirestore.Query): Promise<number> {
  const db = admin.firestore();
  let total = 0;
  for (;;) {
    const snap = await query.limit(300).get();
    if (snap.empty) return total;
    await Promise.all(snap.docs.map((d) => db.recursiveDelete(d.ref)));
    total += snap.size;
    if (snap.size < 300) return total;
  }
}

/** Delete every doc a query returns (no subcollections), in batches. */
export async function deleteAllFlat(query: FirebaseFirestore.Query): Promise<number> {
  const db = admin.firestore();
  let total = 0;
  for (;;) {
    const snap = await query.limit(400).get();
    if (snap.empty) return total;
    const batch = db.batch();
    snap.docs.forEach((d) => batch.delete(d.ref));
    await batch.commit();
    total += snap.size;
    if (snap.size < 400) return total;
  }
}
