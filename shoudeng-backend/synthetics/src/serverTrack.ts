/**
 * Mirror of the server's track distance rule (functions/src/services/tripTrack.ts
 * advanceTrack, since c1c6a48 on 2026-12-08; iOS TrackAccumulator follows the same rule).
 * /end, the trip detail and the PDF all report this distance, not the raw sum of steps:
 *   - a fix less accurate than 50 m is left out;
 *   - a step faster than 120 m/s is a jump (three in a row: start again from there);
 *   - positions are the average of the last 5 accurate fixes within 30 s;
 *   - a step counts once longer than 2 × the two positions' accuracy, at ≥ 0.5 m/s.
 * Keep in step with tripTrack.ts when that rule changes.
 */
import { haversine } from "./geo";

const MAX_ACCURACY_M = 50;
const MIN_MOVING_SPEED = 0.5;
const IMPLAUSIBLE_SPEED = 120;
const SMOOTH_FIXES = 5;
const SMOOTH_WINDOW_MS = 30_000;
const STEP_ACCURACY_FACTOR = 2;
const JUMP_RESET = 3;

export interface TrackPointLike {
  latitude: number;
  longitude: number;
  accuracy?: number | null;
  speed?: number | null;
  timestamp: string;
}

interface Fix { latitude: number; longitude: number; accuracy: number; t: number }

const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const nonNeg = (v: unknown): v is number => finite(v) && v >= 0;

/** The server's distance (m, not rounded) for these points, taken in time order. */
export function serverTrackDistance(points: TrackPointLike[]): number {
  const sorted = points
    .filter((p) => finite(p.latitude) && finite(p.longitude) && !isNaN(Date.parse(p.timestamp)))
    .sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
  let distance = 0;
  let window: Fix[] = [];
  let anchor: Fix | null = null;
  let lastFix: Fix | null = null;
  let jumps = 0;
  for (const p of sorted) {
    const t = Date.parse(p.timestamp);
    const acc = nonNeg(p.accuracy) ? p.accuracy : 0;
    if (acc > MAX_ACCURACY_M) continue;
    const fix: Fix = { latitude: p.latitude, longitude: p.longitude, accuracy: acc, t };
    if (lastFix) {
      const dt = (t - lastFix.t) / 1000;
      if (dt <= 0) continue;
      const d = haversine(lastFix.latitude, lastFix.longitude, fix.latitude, fix.longitude);
      if (d / dt > IMPLAUSIBLE_SPEED) {
        jumps++;
        if (jumps < JUMP_RESET) continue;
        window = [];
        anchor = null;
      }
    }
    jumps = 0;
    lastFix = fix;
    window.push(fix);
    window = window.filter((f) => t - f.t <= SMOOTH_WINDOW_MS).slice(-SMOOTH_FIXES);
    const n = window.length;
    const here: Fix = {
      latitude: window.reduce((a, f) => a + f.latitude, 0) / n,
      longitude: window.reduce((a, f) => a + f.longitude, 0) / n,
      accuracy: window.reduce((a, f) => a + f.accuracy, 0) / n / Math.sqrt(n),
      t,
    };
    if (!anchor) { anchor = here; continue; }
    const dt = (t - anchor.t) / 1000;
    if (dt <= 0) continue;
    const d = haversine(anchor.latitude, anchor.longitude, here.latitude, here.longitude);
    if (d < STEP_ACCURACY_FACTOR * (anchor.accuracy + here.accuracy)) continue;
    const v = nonNeg(p.speed) ? p.speed : d / dt;
    if (v < MIN_MOVING_SPEED || d / dt > IMPLAUSIBLE_SPEED) { anchor = here; continue; }
    distance += d;
    anchor = here;
  }
  return distance;
}
