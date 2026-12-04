/**
 * Expected values, computed — never hard-coded — so an assertion compares what the
 * server says against what it should say for exactly the points that were sent.
 *
 *  - `serverTripSummary(points)`: what POST /v1/trip/:id/end computes (routes/trip.ts):
 *    points ordered by the `timestamp` string, haversine sum (rounded), average of the
 *    reported speeds → speed band.
 *  - `reportStats(points)`: what the app's PDF / live track shows (TripStats.compute in
 *    ShouDeng/Services/Location/TripReport.swift), for the J1 "PDF data check".
 *  - `traceExpectations(trace)`: the noise-free profile of a trace (length, duration,
 *    mode band, max speed) — the reference a run is compared against.
 */
import { haversine, pathLength, serverAverageSpeed, speedBand, TransportMode } from "./geo";
import { resample, stamp, traceDurationMs } from "./replay";
import { Trace } from "./traces";

export interface PointLike {
  latitude: number;
  longitude: number;
  accuracy?: number;
  altitude?: number | null;
  speed?: number | null;
  timestamp: string;
}

export interface ServerTripSummary {
  totalDistanceMeters: number;
  pointCount: number;
  primaryTransportMode: TransportMode;
  averageReportedSpeed: number;
}

/** Same ordering, distance and band as the backend's /end. */
export function serverTripSummary(points: PointLike[]): ServerTripSummary {
  // Firestore orderBy("timestamp") on strings = code-unit order; stable for equal keys
  const sorted = points
    .map((p, i) => ({ p, i }))
    .sort((a, b) => (a.p.timestamp < b.p.timestamp ? -1 : a.p.timestamp > b.p.timestamp ? 1 : a.i - b.i))
    .map((x) => x.p);
  let total = 0;
  for (let i = 1; i < sorted.length; i++) {
    total += haversine(sorted[i - 1].latitude, sorted[i - 1].longitude, sorted[i].latitude, sorted[i].longitude);
  }
  const avg = serverAverageSpeed(sorted.map((p) => p.speed));
  return {
    totalDistanceMeters: Math.round(total),
    pointCount: sorted.length,
    primaryTransportMode: speedBand(avg),
    averageReportedSpeed: avg,
  };
}

export interface ReportStats {
  distanceMeters: number;
  durationSeconds: number;
  movingSeconds: number;
  averageSpeed: number;
  maxSpeed: number;
  elevationGain: number;
  elevationLoss: number;
  typicalAccuracy: number | null;
}

const MOVING_THRESHOLD = 0.5; // m/s
const ELEVATION_NOISE = 3; // m
const IMPLAUSIBLE_SPEED = 120; // m/s

/** TripStats.compute, point for point (the app keeps the order it received). */
export function reportStats(points: PointLike[]): ReportStats {
  const s: ReportStats = {
    distanceMeters: 0, durationSeconds: 0, movingSeconds: 0, averageSpeed: 0,
    maxSpeed: 0, elevationGain: 0, elevationLoss: 0, typicalAccuracy: null,
  };
  if (!points.length) return s;
  const t = (p: PointLike) => Date.parse(p.timestamp) / 1000;
  s.durationSeconds = Math.max(0, t(points[points.length - 1]) - t(points[0]));
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1];
    const b = points[i];
    const d = haversine(a.latitude, a.longitude, b.latitude, b.longitude);
    const dt = t(b) - t(a);
    const derived = dt > 0 ? d / dt : 0;
    if (dt > 0 && derived > IMPLAUSIBLE_SPEED) continue;
    const v = b.speed != null && b.speed >= 0 ? Math.min(b.speed, IMPLAUSIBLE_SPEED) : derived;
    s.distanceMeters += d;
    if (v > MOVING_THRESHOLD && dt > 0) s.movingSeconds += dt;
    s.maxSpeed = Math.max(s.maxSpeed, v);
  }
  s.averageSpeed = s.movingSeconds > 0 ? s.distanceMeters / s.movingSeconds : 0;
  s.maxSpeed = Math.max(s.maxSpeed, s.averageSpeed);
  const alts = points.map((p) => p.altitude).filter((a): a is number => a != null);
  if (alts.length) {
    let anchor = alts[0];
    for (const a of alts.slice(1)) {
      const delta = a - anchor;
      if (delta >= ELEVATION_NOISE) { s.elevationGain += delta; anchor = a; }
      else if (delta <= -ELEVATION_NOISE) { s.elevationLoss -= delta; anchor = a; }
    }
  }
  const accs = points.map((p) => p.accuracy ?? -1).filter((a) => a >= 0).sort((x, y) => x - y);
  if (accs.length) s.typicalAccuracy = accs[Math.floor(accs.length / 2)];
  return s;
}

/** Every number the PDF shows must be finite and non-negative. */
export function reportStatsProblems(s: ReportStats): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(s)) {
    if (v == null) continue;
    if (typeof v !== "number" || !Number.isFinite(v)) out.push(`${k} is not finite (${v})`);
    else if (v < 0) out.push(`${k} is negative (${v})`);
  }
  return out;
}

export interface TraceExpectations {
  /** Length of the trace polyline, gaps as straight chords (what the server sums) */
  lengthMeters: number;
  durationSeconds: number;
  /** Highest leg speed in the trace, m/s */
  maxSpeed: number;
  /** Band the server should give a noise-free replay */
  mode: TransportMode;
  /** Noise-free 1 Hz replay through the server formula */
  idealServer: ServerTripSummary;
  fixCount: number;
}

export function traceExpectations(trace: Trace): TraceExpectations {
  const all = trace.segments.flat();
  let maxSpeed = 0;
  for (const seg of trace.segments) {
    for (let i = 1; i < seg.length; i++) {
      const dt = (seg[i].t - seg[i - 1].t) / 1000;
      if (dt > 0) maxSpeed = Math.max(maxSpeed, haversine(seg[i - 1].latitude, seg[i - 1].longitude, seg[i].latitude, seg[i].longitude) / dt);
    }
  }
  const fixes = resample(trace, { noise: "none", dropRate: 0, speedJitter: 0 });
  const idealServer = serverTripSummary(stamp(fixes, Date.UTC(2026, 0, 1)));
  return {
    lengthMeters: pathLength(all),
    durationSeconds: traceDurationMs(trace) / 1000,
    maxSpeed,
    mode: idealServer.primaryTransportMode,
    idealServer,
    fixCount: fixes.length,
  };
}

/** |actual − expected| / expected, 0 when both are 0. */
export function relativeError(actual: number, expected: number): number {
  if (expected === 0) return actual === 0 ? 0 : Infinity;
  return Math.abs(actual - expected) / Math.abs(expected);
}
