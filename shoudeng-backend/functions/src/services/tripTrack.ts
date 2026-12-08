/**
 * One definition of a recorded track, shared by every trip route and job:
 *
 *  - transport vocabulary (one enum; older values are read and mapped)
 *  - distance / moving time / duration / mode from the points (the same rules as
 *    iOS TripStats / TrackAccumulator, so the list, the detail and the PDF agree)
 *  - thinning a track for display (Douglas-Peucker, keeps detours)
 *  - GPX 1.1 output (namespaced, valid XML, segments split on gaps and jumps)
 *
 * Pure functions only (no Firestore): unit-tested directly.
 */
import { haversine, isFiniteNumber, isNonNegative } from "./autoTrips";
import { localTime, isValidTimeZone } from "./localTime";

// ---------------------------------------------------------------------------
// Transport vocabulary
// ---------------------------------------------------------------------------

/** The one vocabulary stored from now on (trip mode, ride segments, point activity, primary mode) */
export const TRANSPORT_MODES = ["walking", "running", "cycling", "automotive", "stationary", "unknown"] as const;
export type TransportMode = typeof TRANSPORT_MODES[number];

const ALIASES: Record<string, TransportMode> = {
  walking: "walking", walk: "walking", foot: "walking", onfoot: "walking", pedestrian: "walking",
  running: "running", run: "running",
  cycling: "cycling", cycle: "cycling", bike: "cycling", bicycle: "cycling", biking: "cycling",
  automotive: "automotive", driving: "automotive", drive: "automotive", car: "automotive", vehicle: "automotive",
  stationary: "stationary", still: "stationary",
  unknown: "unknown",
};

/**
 * Any mode word the apps have sent (walk/bike/drive, driving/cycling/…, CoreMotion's
 * automotive/stationary) → the shared enum. Absent → null; unrecognised text
 * ("Automotive!!", "飞行") → "unknown".
 */
export function normalizeTransportMode(v: unknown): TransportMode | null {
  if (v === undefined || v === null || v === "") return null;
  if (typeof v !== "string") return "unknown";
  return ALIASES[v.trim().toLowerCase()] ?? "unknown";
}

/**
 * `primaryTransportMode` as the apps already in the field read it
 * (walking / running / cycling / driving / stationary; nothing for unknown).
 */
export function legacyPrimaryMode(v: unknown): string | null {
  const m = normalizeTransportMode(v);
  if (m === null || m === "unknown") return null;
  return m === "automotive" ? "driving" : m;
}

/** A next-stop trip's `mode` as the apps read it (walk / bike / drive) */
export function legacyTripMode(v: unknown): string | null {
  switch (normalizeTransportMode(v)) {
  case "walking": case "running": return "walk";
  case "cycling": return "bike";
  case "automotive": return "drive";
  default: return null;
  }
}

// ---------------------------------------------------------------------------
// Distance, moving time, duration (the same rules as iOS TrackAccumulator)
// ---------------------------------------------------------------------------

/** A fix less accurate than this is not used for distance */
export const MAX_ACCURACY_M = 50;
/** Slower than this a step is standing still (GPS wander), m/s */
export const MIN_MOVING_SPEED = 0.5;
/** Faster than this between two fixes is a GPS jump, not travel, m/s (≈ 430 km/h) */
export const IMPLAUSIBLE_SPEED = 120;
/** Positions are averaged over the last few accurate fixes… */
export const SMOOTH_FIXES = 5;
/** …taken within this long */
export const SMOOTH_WINDOW_MS = 30_000;
/** A step counts once it is longer than this many times the two positions' accuracy */
export const STEP_ACCURACY_FACTOR = 2;
/** After this many jumps in a row the phone really is elsewhere: start again from there */
export const JUMP_RESET = 3;

export interface TrackPoint {
  latitude: number;
  longitude: number;
  accuracy?: number | null;
  speed?: number | null;
  timestamp: string;
  activityType?: string | null;
}

interface Fix { latitude: number; longitude: number; accuracy: number; t: number }

/**
 * Running totals of a track, kept on the trip as points arrive (`trips/{id}.track`,
 * v: 2). Valid while every batch came in time order; a batch older than the newest
 * point sets `dirty` and the trip is summed again from its points.
 */
export interface TrackState {
  v: 2;
  distanceMeters: number;
  movingSeconds: number;
  /** m/s, over the steps counted */
  maxSpeed: number;
  /** Points with usable coordinates and time */
  usable: number;
  firstAt: string | null;
  lastAt: string | null;
  /** The last accurate fixes (positions are their average) */
  window: Fix[];
  /** The averaged position distance was last counted from */
  anchor: Fix | null;
  /** The last fix taken (jumps are measured from it) */
  lastFix: Fix | null;
  /** Fixes rejected as jumps in a row */
  jumps: number;
  /** Points per reported activity (shared vocabulary, unknown left out) */
  activity: Partial<Record<TransportMode, number>>;
  dirty: boolean;
}

export function emptyTrack(): TrackState {
  return { v: 2, distanceMeters: 0, movingSeconds: 0, maxSpeed: 0, usable: 0, firstAt: null, lastAt: null,
    window: [], anchor: null, lastFix: null, jumps: 0, activity: {}, dirty: false };
}

const accOf = (v: unknown) => (isNonNegative(v) ? v : 0);

/**
 * The totals after these points (taken in time order). The same rule as iOS
 * (TrackAccumulator), so the list, the trip screen and the PDF agree:
 *  1. a fix with accuracy worse than 50 m is left out (it still counts for duration);
 *  2. a fix more than 120 m/s from the last one taken is a jump: left out (three in
 *     a row: the phone really moved, start again from there, nothing counted);
 *  3. the position is the average of the last 5 accurate fixes (within 60 s), its
 *     accuracy their average accuracy ÷ √n;
 *  4. a step from the last counted position counts once it is longer than twice the
 *     two positions' accuracy and at a speed of at least 0.5 m/s (the phone's
 *     reported speed, else distance ÷ time); a slow step only moves the anchor;
 *  5. moving time: each counted step's distance ÷ its speed (at most its time).
 */
export function advanceTrack(current: TrackState | null | undefined, points: TrackPoint[]): TrackState {
  const s: TrackState = current && current.v === 2
    ? { ...emptyTrack(), ...current, activity: { ...current.activity }, window: [...(current.window ?? [])] }
    : emptyTrack();
  if (s.dirty) return s;
  const sorted = points
    .filter((p) => isFiniteNumber(p.latitude) && isFiniteNumber(p.longitude) && !isNaN(Date.parse(p.timestamp)))
    .sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
  if (sorted.length === 0) return s;
  if (s.lastAt && Date.parse(sorted[0].timestamp) < Date.parse(s.lastAt)) return { ...s, dirty: true };
  for (const p of sorted) {
    const t = Date.parse(p.timestamp);
    s.usable++;
    if (s.firstAt === null) s.firstAt = new Date(t).toISOString();
    s.lastAt = new Date(t).toISOString();
    const act = normalizeTransportMode(p.activityType);
    if (act && act !== "unknown") s.activity[act] = (s.activity[act] ?? 0) + 1;

    const acc = accOf(p.accuracy);
    if (acc > MAX_ACCURACY_M) continue;
    const fix: Fix = { latitude: p.latitude, longitude: p.longitude, accuracy: acc, t };
    if (s.lastFix) {
      const dt = (t - s.lastFix.t) / 1000;
      if (dt <= 0) continue;
      const d = haversine(s.lastFix.latitude, s.lastFix.longitude, fix.latitude, fix.longitude);
      if (d / dt > IMPLAUSIBLE_SPEED) {
        s.jumps++;
        if (s.jumps < JUMP_RESET) continue;
        s.window = [];
        s.anchor = null;
      }
    }
    s.jumps = 0;
    s.lastFix = fix;
    s.window.push(fix);
    s.window = s.window.filter((f) => t - f.t <= SMOOTH_WINDOW_MS).slice(-SMOOTH_FIXES);
    const n = s.window.length;
    const here: Fix = {
      latitude: s.window.reduce((a, f) => a + f.latitude, 0) / n,
      longitude: s.window.reduce((a, f) => a + f.longitude, 0) / n,
      accuracy: s.window.reduce((a, f) => a + f.accuracy, 0) / n / Math.sqrt(n),
      t,
    };
    if (!s.anchor) { s.anchor = here; continue; }
    const dt = (t - s.anchor.t) / 1000;
    if (dt <= 0) continue;
    const d = haversine(s.anchor.latitude, s.anchor.longitude, here.latitude, here.longitude);
    if (d < STEP_ACCURACY_FACTOR * (s.anchor.accuracy + here.accuracy)) continue;
    const v = isNonNegative(p.speed) ? p.speed : d / dt;
    if (v < MIN_MOVING_SPEED || d / dt > IMPLAUSIBLE_SPEED) { s.anchor = here; continue; }
    s.distanceMeters += d;
    s.movingSeconds += Math.min(dt, d / v);
    s.maxSpeed = Math.max(s.maxSpeed, Math.min(v, IMPLAUSIBLE_SPEED));
    s.anchor = here;
  }
  return s;
}

/** The totals of a whole track (any order) */
export function trackTotals(points: TrackPoint[]): TrackState {
  return advanceTrack(emptyTrack(), points);
}

/** Seconds from the first to the last point (0 with fewer than two) */
export function trackDurationSeconds(s: TrackState): number {
  if (!s.firstAt || !s.lastAt || s.usable < 2) return 0;
  return Math.max(0, Math.round((Date.parse(s.lastAt) - Date.parse(s.firstAt)) / 1000));
}

/**
 * The trip's mode: the activity most points reported, else distance ÷ moving time
 * (walking < 7 km/h, cycling 7–25, automotive > 25). Points but no movement:
 * stationary. No points: null.
 */
export function trackMode(s: TrackState): TransportMode | null {
  const acts = Object.entries(s.activity) as [TransportMode, number][];
  if (acts.length > 0) {
    const [mode, n] = acts.sort((a, b) => b[1] - a[1])[0];
    if (n * 2 >= s.usable) return mode;
  }
  if (s.usable < 2) return null;
  if (s.distanceMeters <= 0 || s.movingSeconds <= 0) return "stationary";
  const kmh = (s.distanceMeters / s.movingSeconds) * 3.6;
  if (kmh < 7) return "walking";
  if (kmh <= 25) return "cycling";
  return "automotive";
}

// ---------------------------------------------------------------------------
// Thinning for display: Douglas-Peucker to a target count
// ---------------------------------------------------------------------------

/** Metres from p to the segment a-b (local flat projection; fine at track scale) */
function offsetMeters(p: { latitude: number; longitude: number }, a: { latitude: number; longitude: number },
  b: { latitude: number; longitude: number }): number {
  const k = Math.cos(a.latitude * Math.PI / 180) * 111_320;
  const ax = 0, ay = 0;
  const bx = (b.longitude - a.longitude) * k, by = (b.latitude - a.latitude) * 110_540;
  const px = (p.longitude - a.longitude) * k, py = (p.latitude - a.latitude) * 110_540;
  const dx = bx - ax, dy = by - ay;
  const len2 = dx * dx + dy * dy;
  const u = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2));
  const cx = ax + u * dx - px, cy = ay + u * dy - py;
  return Math.sqrt(cx * cx + cy * cy);
}

/**
 * At most `max` points, first and last kept, chosen by Douglas-Peucker: the point
 * farthest from the line so far is added first, so a detour survives thinning
 * (evenly spaced picks used to cut it off).
 */
export function downsample<T extends { latitude: number; longitude: number }>(items: T[], max: number): T[] {
  if (items.length <= max) return items;
  if (max < 2) return [items[0]];
  // Segments [i, j] waiting to be split, largest offset first (a small binary heap)
  type Seg = { i: number; j: number; k: number; d: number };
  const heap: Seg[] = [];
  const push = (s: Seg) => {
    heap.push(s);
    let c = heap.length - 1;
    while (c > 0) {
      const p = (c - 1) >> 1;
      if (heap[p].d >= heap[c].d) break;
      [heap[p], heap[c]] = [heap[c], heap[p]];
      c = p;
    }
  };
  const pop = (): Seg | undefined => {
    const top = heap[0];
    const last = heap.pop();
    if (heap.length > 0 && last) {
      heap[0] = last;
      let c = 0;
      for (;;) {
        const l = 2 * c + 1, r = l + 1;
        let m = c;
        if (l < heap.length && heap[l].d > heap[m].d) m = l;
        if (r < heap.length && heap[r].d > heap[m].d) m = r;
        if (m === c) break;
        [heap[m], heap[c]] = [heap[c], heap[m]];
        c = m;
      }
    }
    return top;
  };
  const consider = (i: number, j: number) => {
    if (j - i < 2) return;
    let k = -1, d = -1;
    for (let x = i + 1; x < j; x++) {
      const o = offsetMeters(items[x], items[i], items[j]);
      if (o > d) { d = o; k = x; }
    }
    push({ i, j, k, d });
  };
  const keep = new Set<number>([0, items.length - 1]);
  consider(0, items.length - 1);
  while (keep.size < max) {
    const s = pop();
    if (!s) break;
    keep.add(s.k);
    consider(s.i, s.k);
    consider(s.k, s.j);
  }
  return [...keep].sort((a, b) => a - b).map((i) => items[i]);
}

// ---------------------------------------------------------------------------
// GPX 1.1
// ---------------------------------------------------------------------------

export const GPX_NS = "http://www.topografix.com/GPX/1/1";
/** Garmin's TrackPointExtension v2 carries speed (m/s); widely read */
export const GPX_TPX_NS = "http://www.garmin.com/xmlschemas/TrackPointExtension/v2";
/** A new <trkseg> after this long without a point… */
export const GPX_GAP_MS = 5 * 60_000;
/** …or a step this long that is also implausibly fast (a GPS jump, a flight) */
export const GPX_JUMP_M = 1000;

/** Characters XML 1.0 does not allow (control characters, lone surrogates, U+FFFE/F) */
// eslint-disable-next-line no-control-regex
const XML_INVALID = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\uFFFE\uFFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/** Text for an element or attribute: invalid characters dropped, markup escaped */
export function xmlText(s: string): string {
  return s.replace(XML_INVALID, "")
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}

/** Track points split where the line should not be drawn through: a gap, a jump, a mode change */
export function gpxSegments<T extends TrackPoint>(points: T[]): T[][] {
  const out: T[][] = [];
  let prev: T | null = null;
  for (const p of points) {
    let split = prev === null;
    if (prev) {
      const dt = Date.parse(p.timestamp) - Date.parse(prev.timestamp);
      const d = haversine(prev.latitude, prev.longitude, p.latitude, p.longitude);
      if (dt > GPX_GAP_MS) split = true;
      else if (d > GPX_JUMP_M && (dt <= 0 || d / (dt / 1000) > IMPLAUSIBLE_SPEED)) split = true;
      else if ((prev.activityType ?? null) !== (p.activityType ?? null)) split = true;
    }
    if (split) out.push([]);
    out[out.length - 1].push(p);
    prev = p;
  }
  return out;
}

export interface GpxWaypoint {
  latitude: number;
  longitude: number;
  time?: string | null;
  name: string;
  desc?: string | null;
  type?: string | null;
}

export interface GpxTrack {
  name: string;
  type?: string | null;
  points: (TrackPoint & { altitude?: number | null })[];
}

/** A GPX 1.1 document (waypoints first, as the schema orders them) */
export function buildGpx(o: { creator?: string; name?: string | null; time?: string | null;
  waypoints?: GpxWaypoint[]; tracks: GpxTrack[] }): string {
  let x = `<?xml version="1.0" encoding="UTF-8"?>\n`;
  x += `<gpx version="1.1" creator="${xmlText(o.creator ?? "Beaconify")}" xmlns="${GPX_NS}"`;
  x += ` xmlns:gpxtpx="${GPX_TPX_NS}" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"`;
  x += ` xsi:schemaLocation="${GPX_NS} http://www.topografix.com/GPX/1/1/gpx.xsd">\n`;
  if (o.name || o.time) {
    x += `  <metadata>\n`;
    if (o.name) x += `    <name>${xmlText(o.name)}</name>\n`;
    if (o.time) x += `    <time>${xmlText(o.time)}</time>\n`;
    x += `  </metadata>\n`;
  }
  for (const w of o.waypoints ?? []) {
    x += `  <wpt lat="${w.latitude}" lon="${w.longitude}">\n`;
    if (w.time) x += `    <time>${xmlText(w.time)}</time>\n`;
    x += `    <name>${xmlText(w.name)}</name>\n`;
    if (w.desc) x += `    <desc>${xmlText(w.desc)}</desc>\n`;
    if (w.type) x += `    <type>${xmlText(w.type)}</type>\n`;
    x += `  </wpt>\n`;
  }
  for (const t of o.tracks) {
    x += `  <trk>\n    <name>${xmlText(t.name)}</name>\n`;
    if (t.type) x += `    <type>${xmlText(t.type)}</type>\n`;
    const usable = t.points.filter((p) => isFiniteNumber(p.latitude) && isFiniteNumber(p.longitude));
    for (const seg of gpxSegments(usable)) {
      x += `    <trkseg>\n`;
      for (const p of seg) {
        x += `      <trkpt lat="${p.latitude}" lon="${p.longitude}">\n`;
        if (isFiniteNumber(p.altitude)) x += `        <ele>${p.altitude}</ele>\n`;
        if (p.timestamp) x += `        <time>${xmlText(String(p.timestamp))}</time>\n`;
        if (isFiniteNumber(p.speed)) {
          x += `        <extensions><gpxtpx:TrackPointExtension><gpxtpx:speed>${p.speed}</gpxtpx:speed>`;
          x += `</gpxtpx:TrackPointExtension></extensions>\n`;
        }
        x += `      </trkpt>\n`;
      }
      x += `    </trkseg>\n`;
    }
    x += `  </trk>\n`;
  }
  x += `</gpx>\n`;
  return x;
}

/** "2026-12-09" where the person was (their zone), else UTC */
export function localDateOf(at: Date, timeZone: unknown): string {
  return isValidTimeZone(timeZone) ? localTime(at, timeZone).date : at.toISOString().slice(0, 10);
}

/** "GMT+8" / "EST": the short name of a zone at a time ("" when unknown) */
export function zoneAbbreviation(at: Date, timeZone: unknown): string {
  if (!isValidTimeZone(timeZone)) return "";
  try {
    const parts = new Intl.DateTimeFormat("en-US", { timeZone, timeZoneName: "short" }).formatToParts(at);
    return parts.find((p) => p.type === "timeZoneName")?.value ?? "";
  } catch {
    return "";
  }
}

/** Two zones show different clocks at this time */
export function zonesDiffer(at: Date, a: unknown, b: unknown): boolean {
  if (!isValidTimeZone(a) || !isValidTimeZone(b)) return false;
  return localTime(at, a).date !== localTime(at, b).date || localTime(at, a).hour !== localTime(at, b).hour ||
    localTime(at, a).minute !== localTime(at, b).minute;
}
