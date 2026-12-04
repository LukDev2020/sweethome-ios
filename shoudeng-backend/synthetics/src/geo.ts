/**
 * Geodesy helpers shared by the replay engine and the assertions.
 *
 * - `haversine` is byte-for-byte the backend's (functions/src/services/autoTrips.ts:54),
 *   so a distance the bot predicts is the distance /v1/trip/:id/end computes.
 * - `speedBand` is the backend's transport-mode rule (routes/trip.ts, POST /:tripId/end).
 * - `wgs84ToGcj02` / `gcj02ToWgs84`: traces are WGS-84 (what CoreLocation reports).
 *   AMap / Tencent coordinates are GCJ-02 and sit ~300–600 m off in Shanghai; convert
 *   them before they go into a trace.
 */

export interface LatLng {
  latitude: number;
  longitude: number;
}

const EARTH_RADIUS_M = 6371000;

/** Great-circle distance in metres (same constants and formula as the backend). */
export function haversine(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = EARTH_RADIUS_M;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLon = (lon2 - lon1) * Math.PI / 180;
  const a = Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
    Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export function distance(a: LatLng, b: LatLng): number {
  return haversine(a.latitude, a.longitude, b.latitude, b.longitude);
}

/** Sum of consecutive haversine legs. */
export function pathLength(points: LatLng[]): number {
  let total = 0;
  for (let i = 1; i < points.length; i++) total += distance(points[i - 1], points[i]);
  return total;
}

/** Initial bearing a→b in degrees (0 = north, clockwise). */
export function bearing(a: LatLng, b: LatLng): number {
  const φ1 = a.latitude * Math.PI / 180;
  const φ2 = b.latitude * Math.PI / 180;
  const Δλ = (b.longitude - a.longitude) * Math.PI / 180;
  const y = Math.sin(Δλ) * Math.cos(φ2);
  const x = Math.cos(φ1) * Math.sin(φ2) - Math.sin(φ1) * Math.cos(φ2) * Math.cos(Δλ);
  return (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
}

/** Linear interpolation (fine for the < 1 km legs of a trace). */
export function lerp(a: LatLng, b: LatLng, f: number): LatLng {
  return {
    latitude: a.latitude + (b.latitude - a.latitude) * f,
    longitude: a.longitude + (b.longitude - a.longitude) * f,
  };
}

/** Move a point by metres north / east (local flat-earth, fine below a few km). */
export function offsetMeters(p: LatLng, northM: number, eastM: number): LatLng {
  const dLat = (northM / EARTH_RADIUS_M) * 180 / Math.PI;
  const dLon = (eastM / (EARTH_RADIUS_M * Math.cos(p.latitude * Math.PI / 180))) * 180 / Math.PI;
  return { latitude: p.latitude + dLat, longitude: p.longitude + dLon };
}

// ---------------------------------------------------------------------------
// Transport mode: identical to routes/trip.ts POST /:tripId/end
// ---------------------------------------------------------------------------

export type TransportMode = "stationary" | "walking" | "cycling" | "driving";

/** The backend's band for an average speed in m/s. */
export function speedBand(avgSpeedMs: number): TransportMode {
  const kmh = avgSpeedMs * 3.6;
  if (kmh > 80) return "driving";
  if (kmh > 15) return "cycling";
  if (kmh > 1) return "walking";
  return "stationary";
}

/** The backend averages the speeds the phone reported (null / negative skipped). */
export function serverAverageSpeed(speeds: Array<number | null | undefined>): number {
  const valid = speeds.filter((s): s is number => s != null && s >= 0);
  return valid.length > 0 ? valid.reduce((a, b) => a + b, 0) / valid.length : 0;
}

// ---------------------------------------------------------------------------
// GCJ-02 (China's "Mars" datum) <-> WGS-84
// ---------------------------------------------------------------------------

const GCJ_A = 6378245.0;
const GCJ_EE = 0.00669342162296594323;

/** GCJ-02 is only applied inside mainland China (the usual rectangle test). */
export function outOfChina(lat: number, lng: number): boolean {
  return lng < 72.004 || lng > 137.8347 || lat < 0.8293 || lat > 55.8271;
}

function transformLat(x: number, y: number): number {
  let ret = -100.0 + 2.0 * x + 3.0 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * Math.sqrt(Math.abs(x));
  ret += (20.0 * Math.sin(6.0 * x * Math.PI) + 20.0 * Math.sin(2.0 * x * Math.PI)) * 2.0 / 3.0;
  ret += (20.0 * Math.sin(y * Math.PI) + 40.0 * Math.sin(y / 3.0 * Math.PI)) * 2.0 / 3.0;
  ret += (160.0 * Math.sin(y / 12.0 * Math.PI) + 320 * Math.sin(y * Math.PI / 30.0)) * 2.0 / 3.0;
  return ret;
}

function transformLng(x: number, y: number): number {
  let ret = 300.0 + x + 2.0 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * Math.sqrt(Math.abs(x));
  ret += (20.0 * Math.sin(6.0 * x * Math.PI) + 20.0 * Math.sin(2.0 * x * Math.PI)) * 2.0 / 3.0;
  ret += (20.0 * Math.sin(x * Math.PI) + 40.0 * Math.sin(x / 3.0 * Math.PI)) * 2.0 / 3.0;
  ret += (150.0 * Math.sin(x / 12.0 * Math.PI) + 300.0 * Math.sin(x / 30.0 * Math.PI)) * 2.0 / 3.0;
  return ret;
}

/** WGS-84 → GCJ-02 (the published forward transform). */
export function wgs84ToGcj02(p: LatLng): LatLng {
  const { latitude: lat, longitude: lng } = p;
  if (outOfChina(lat, lng)) return { latitude: lat, longitude: lng };
  let dLat = transformLat(lng - 105.0, lat - 35.0);
  let dLng = transformLng(lng - 105.0, lat - 35.0);
  const radLat = lat / 180.0 * Math.PI;
  let magic = Math.sin(radLat);
  magic = 1 - GCJ_EE * magic * magic;
  const sqrtMagic = Math.sqrt(magic);
  dLat = (dLat * 180.0) / ((GCJ_A * (1 - GCJ_EE)) / (magic * sqrtMagic) * Math.PI);
  dLng = (dLng * 180.0) / (GCJ_A / sqrtMagic * Math.cos(radLat) * Math.PI);
  return { latitude: lat + dLat, longitude: lng + dLng };
}

/**
 * GCJ-02 → WGS-84. There is no closed-form inverse: iterate the forward transform
 * (fixed point) until it lands on the input. Converges to well under a centimetre in
 * a handful of steps; the one-step "subtract the offset" shortcut is off by 1–2 m.
 */
export function gcj02ToWgs84(p: LatLng): LatLng {
  const { latitude: lat, longitude: lng } = p;
  if (outOfChina(lat, lng)) return { latitude: lat, longitude: lng };
  let wLat = lat;
  let wLng = lng;
  for (let i = 0; i < 30; i++) {
    const g = wgs84ToGcj02({ latitude: wLat, longitude: wLng });
    const dLat = g.latitude - lat;
    const dLng = g.longitude - lng;
    wLat -= dLat;
    wLng -= dLng;
    if (Math.abs(dLat) < 1e-10 && Math.abs(dLng) < 1e-10) break;
  }
  return { latitude: wLat, longitude: wLng };
}
