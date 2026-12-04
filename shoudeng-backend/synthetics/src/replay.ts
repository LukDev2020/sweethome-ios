/**
 * GPS replay: GPX → device-rate fixes → batches, the way the iPhone uploads them.
 *
 * Mirrors ShouDeng/Services/Location/TripRecordingService.swift:
 *  - a flush starts when the buffer reaches 30 points (bufferFlushSize) and on a
 *    repeating 30 s timer from the start of recording (uploadIntervalSec);
 *  - a flush sends everything buffered, oldest first, at most 100 points per POST
 *    (maxPointsPerRequest); a failed batch goes back to the front and ends that flush;
 *  - stopping flushes what is left, then calls /end.
 *  - TripPoint JSON as the app's JSONEncoder (.iso8601, nil optionals omitted):
 *    latitude, longitude, accuracy, altitude?, speed?, timestamp "YYYY-MM-DDTHH:MM:SSZ",
 *    activityType? (the app sends nil today, so it is omitted unless asked for).
 */
import { LatLng, distance, lerp, offsetMeters } from "./geo";
import { Trace, TracePoint, TRACE_EPOCH_MS } from "./traces";

// ---------------------------------------------------------------------------
// GPX parsing
// ---------------------------------------------------------------------------

/** Parse GPX 1.0/1.1 <trk>/<trkseg>/<trkpt> (lat, lon, optional <ele>, optional <time>). */
export function parseGpx(xml: string): Trace {
  const name = matchText(xml, /<trk>[\s\S]*?<name>([\s\S]*?)<\/name>/) ?? matchText(xml, /<name>([\s\S]*?)<\/name>/) ?? "trace";
  const description = matchText(xml, /<desc>([\s\S]*?)<\/desc>/) ?? "";
  const segments: TracePoint[][] = [];
  let t0: number | null = null;
  const segRe = /<trkseg>([\s\S]*?)<\/trkseg>/g;
  let seg: RegExpExecArray | null;
  while ((seg = segRe.exec(xml))) {
    const points: TracePoint[] = [];
    const ptRe = /<trkpt\b([^>]*?)(?:\/>|>([\s\S]*?)<\/trkpt>)/g;
    let m: RegExpExecArray | null;
    while ((m = ptRe.exec(seg[1]))) {
      const attrs = m[1];
      const body = m[2] ?? "";
      const lat = Number(attr(attrs, "lat"));
      const lon = Number(attr(attrs, "lon"));
      if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) {
        throw new Error(`GPX: bad trkpt coordinates "${attrs.trim()}"`);
      }
      const eleText = matchText(body, /<ele>([^<]*)<\/ele>/);
      const ele = eleText != null && Number.isFinite(Number(eleText)) ? Number(eleText) : null;
      const timeText = matchText(body, /<time>([^<]*)<\/time>/);
      let t = NaN;
      if (timeText != null) {
        const ms = Date.parse(timeText);
        if (!Number.isFinite(ms)) throw new Error(`GPX: bad <time> "${timeText}"`);
        if (t0 == null) t0 = ms;
        t = ms - t0;
      }
      points.push({ latitude: lat, longitude: lon, ele, t });
    }
    if (points.length) segments.push(points);
  }
  if (!segments.length) throw new Error("GPX: no <trkseg> with <trkpt>");
  const untimed = segments.flat().some((p) => !Number.isFinite(p.t));
  if (untimed) throw new Error("GPX: every <trkpt> needs a <time> (the replay uses it as the speed profile)");
  for (const p of segments.flat()) {
    if (p.t < 0) throw new Error("GPX: <time> goes backwards");
  }
  return { name: unescapeXml(name), description: unescapeXml(description), segments };
}

function attr(attrs: string, key: string): string | undefined {
  const m = new RegExp(`\\b${key}\\s*=\\s*["']([^"']*)["']`).exec(attrs);
  return m?.[1];
}

function matchText(s: string, re: RegExp): string | undefined {
  const m = re.exec(s);
  return m ? m[1].trim() : undefined;
}

function unescapeXml(s: string): string {
  return s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
}

/** Trace duration in ms (first to last point, gaps included). */
export function traceDurationMs(trace: Trace): number {
  const all = trace.segments.flat();
  return all[all.length - 1].t - all[0].t;
}

// ---------------------------------------------------------------------------
// Seeded randomness (reproducible runs: the seed goes into the result line)
// ---------------------------------------------------------------------------

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function gaussian(rand: () => number): () => number {
  return () => {
    let u = 0;
    while (u === 0) u = rand();
    const v = rand();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  };
}

// ---------------------------------------------------------------------------
// Resampling to device fixes
// ---------------------------------------------------------------------------

/** What the app sends for one fix (TripRecord.swift TripPoint, JSONEncoder .iso8601). */
export interface TripPointJson {
  latitude: number;
  longitude: number;
  accuracy: number;
  altitude?: number;
  speed?: number;
  timestamp: string;
  activityType?: string;
}

export interface ReplayOptions {
  /** Fixes per second (CoreLocation best-for-navigation ≈ 1 Hz). Default 1. */
  rateHz?: number;
  /** Mean horizontal accuracy the phone reports, metres (5–15). Default 8. */
  accuracyM?: number;
  /**
   * Position noise. "ar1" = Gaussian with standard deviation accuracy/2, correlated
   * from fix to fix (ρ = 0.995 at 1 Hz) like CoreLocation's filtered output; "none" =
   * exactly on the trace. Default "ar1".
   */
  noise?: "ar1" | "none";
  /** Fraction of fixes dropped (0–1). Default 0.02. */
  dropRate?: number;
  /** Speed jitter (±fraction, slowly varying). Default 0.10. */
  speedJitter?: number;
  /** Seed for noise / drops / jitter. Default 1. */
  seed?: number;
  /** Include activityType (the app sends none today). */
  activityType?: string;
}

/** A fix plus when (ms from the replay start) the phone produced it. */
export interface Fix {
  offsetMs: number;
  point: Omit<TripPointJson, "timestamp">;
}

/**
 * Resample a trace at the device rate. Positions follow the trace's own timing,
 * time-warped by a slowly varying ±jitter (so the run is not perfectly regular);
 * stretches between <trkseg>s produce no fixes (tunnel).
 */
export function resample(trace: Trace, opts: ReplayOptions = {}): Fix[] {
  const rateHz = opts.rateHz ?? 1;
  const stepMs = 1000 / rateHz;
  const acc0 = opts.accuracyM ?? 8;
  const noiseKind = opts.noise ?? "ar1";
  const dropRate = opts.dropRate ?? 0.02;
  const jitterMax = opts.speedJitter ?? 0.1;
  const rand = mulberry32(opts.seed ?? 1);
  const gauss = gaussian(rand);
  // Drops draw from their own stream: the same seed gives the same path with or without them
  const dropRand = mulberry32(((opts.seed ?? 1) ^ 0x9e3779b9) >>> 0);

  const segs = trace.segments;
  const endT = segs[segs.length - 1][segs[segs.length - 1].length - 1].t;
  const startT = segs[0][0].t;

  // AR(1) processes: noise north/east (metres), accuracy wobble, speed jitter
  const rhoNoise = Math.pow(0.995, 1 / rateHz);
  const rhoSlow = Math.pow(0.98, 1 / rateHz);
  let nN = 0, nE = 0, accW = 0, jit = 0;
  const sigma = acc0 / 2;
  if (noiseKind === "ar1") {
    nN = gauss() * sigma;
    nE = gauss() * sigma;
  }

  const fixes: Fix[] = [];
  let traceT = startT; // position along the trace's own clock
  let deviceMs = 0; // the phone's clock since recording started
  let segIdx = 0;
  let ptIdx = 0;

  while (traceT <= endT) {
    // Locate traceT: inside a segment (interpolate) or in a gap (no fix)
    while (segIdx < segs.length && traceT > segs[segIdx][segs[segIdx].length - 1].t) {
      segIdx++;
      ptIdx = 0;
    }
    if (segIdx >= segs.length) break;
    const seg = segs[segIdx];
    const inGap = traceT < seg[0].t;

    if (noiseKind === "ar1") {
      const k = Math.sqrt(1 - rhoNoise * rhoNoise) * sigma;
      nN = rhoNoise * nN + k * gauss();
      nE = rhoNoise * nE + k * gauss();
    }
    accW = rhoSlow * accW + Math.sqrt(1 - rhoSlow * rhoSlow) * gauss();
    jit = rhoSlow * jit + Math.sqrt(1 - rhoSlow * rhoSlow) * gauss();
    const jitter = Math.max(-jitterMax, Math.min(jitterMax, jit * jitterMax / 2));

    let legSpeed = 0;
    if (!inGap) {
      while (ptIdx < seg.length - 2 && traceT > seg[ptIdx + 1].t) ptIdx++;
      const a = seg[ptIdx];
      const b = seg[Math.min(ptIdx + 1, seg.length - 1)];
      const span = b.t - a.t;
      const f = span > 0 ? Math.min(1, Math.max(0, (traceT - a.t) / span)) : 0;
      let pos: LatLng = lerp(a, b, f);
      legSpeed = span > 0 ? distance(a, b) / (span / 1000) : 0;
      const dropped = dropRate > 0 && dropRand() < dropRate;
      if (!dropped) {
        if (noiseKind === "ar1") pos = offsetMeters(pos, nN, nE);
        const accuracy = Math.min(15, Math.max(5, acc0 + accW * 2));
        const altitude = a.ele != null && b.ele != null ? a.ele + (b.ele - a.ele) * f : undefined;
        const speed = legSpeed > 0 ? legSpeed * (1 + jitter) : 0;
        const point: Fix["point"] = {
          latitude: round(pos.latitude, 7),
          longitude: round(pos.longitude, 7),
          accuracy: round(accuracy, 1),
          ...(altitude != null ? { altitude: round(altitude, 1) } : {}),
          speed: round(speed, 2),
          ...(opts.activityType ? { activityType: opts.activityType } : {}),
        };
        fixes.push({ offsetMs: deviceMs, point });
      }
    }
    // Moving: the trace clock runs (1 + jitter) as fast as the phone's; stopped or in
    // a tunnel it runs at the phone's rate
    traceT += stepMs * (legSpeed > 0 ? 1 + jitter : 1);
    deviceMs += stepMs;
  }
  return fixes;
}

const round = (n: number, d: number) => Math.round(n * 10 ** d) / 10 ** d;

/** "2026-12-04T09:00:01Z" like Swift's .iso8601 (whole seconds, UTC). */
export function iso8601Seconds(ms: number): string {
  return new Date(Math.floor(ms / 1000) * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
}

/** Stamp fixes with wall-clock times starting at `startMs`. */
export function stamp(fixes: Fix[], startMs: number): TripPointJson[] {
  return fixes.map((f) => ({ ...f.point, timestamp: iso8601Seconds(startMs + f.offsetMs) }));
}

// ---------------------------------------------------------------------------
// Batching (TripRecordingService flushBuffer)
// ---------------------------------------------------------------------------

export const BUFFER_FLUSH_SIZE = 30;
export const UPLOAD_INTERVAL_MS = 30_000;
export const MAX_POINTS_PER_REQUEST = 100;

export interface BatchResult {
  ok: boolean;
  status?: number;
  latencyMs?: number;
}

/** Where a batch goes (the API client in a journey, a fake in tests). */
export type BatchSink = (points: TripPointJson[]) => Promise<BatchResult>;

export interface Clock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

export const realClock: Clock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms))),
};

/** Runs `speedup`× faster than real time (CLI `--speedup`, local / emulator only). */
export function acceleratedClock(speedup: number, base: Clock = realClock): Clock {
  const t0 = base.now();
  return {
    now: () => t0 + (base.now() - t0) * speedup,
    sleep: (ms) => base.sleep(ms / speedup),
  };
}

/** A clock that only moves when slept on (tests). */
export function virtualClock(startMs = TRACE_EPOCH_MS): Clock & { advance(ms: number): void } {
  let t = startMs;
  return {
    now: () => t,
    sleep: async (ms) => { t += Math.max(0, ms); },
    advance: (ms) => { t += ms; },
  };
}

export interface FlushRecord {
  /** ms from the replay start */
  atMs: number;
  reason: "size" | "timer" | "final";
  size: number;
  ok: boolean;
  status?: number;
  latencyMs?: number;
  /** timestamp of the newest point in the batch */
  lastTimestamp: string;
}

export interface ReplayResult {
  startedAtMs: number;
  endedAtMs: number;
  produced: number;
  /** points the server accepted (sum of successful batches) */
  sent: number;
  /** still buffered after the final flush failed */
  unsent: number;
  flushes: FlushRecord[];
  /** every point accepted by the server, in send order */
  sentPoints: TripPointJson[];
}

/**
 * Upload buffered points like the app: everything buffered, oldest first, ≤ 100 per
 * request; a failed batch goes back to the front and ends this flush.
 */
export class TripUploader {
  private buffer: TripPointJson[] = [];
  readonly flushes: FlushRecord[] = [];
  readonly sentPoints: TripPointJson[] = [];
  private flushing = false;

  constructor(private sink: BatchSink, private clock: Clock, private startedAtMs: number) {}

  get buffered(): number {
    return this.buffer.length;
  }

  add(p: TripPointJson): boolean {
    this.buffer.push(p);
    return this.buffer.length >= BUFFER_FLUSH_SIZE;
  }

  async flush(reason: FlushRecord["reason"]): Promise<void> {
    if (this.flushing) return;
    this.flushing = true;
    try {
      while (this.buffer.length) {
        const batch = this.buffer.slice(0, MAX_POINTS_PER_REQUEST);
        this.buffer = this.buffer.slice(batch.length);
        const at = this.clock.now();
        let r: BatchResult;
        try {
          r = await this.sink(batch);
        } catch {
          r = { ok: false };
        }
        this.flushes.push({
          atMs: at - this.startedAtMs,
          reason,
          size: batch.length,
          ok: r.ok,
          status: r.status,
          latencyMs: r.latencyMs,
          lastTimestamp: batch[batch.length - 1].timestamp,
        });
        if (!r.ok) {
          this.buffer = batch.concat(this.buffer);
          return;
        }
        this.sentPoints.push(...batch);
      }
    } finally {
      this.flushing = false;
    }
  }
}

export interface ReplayRun {
  fixes: Fix[];
  sink: BatchSink;
  clock?: Clock;
  /** Called after every flush (a journey polls as the guardian here). */
  onFlush?: (f: FlushRecord) => Promise<void> | void;
}

/**
 * Feed fixes at their device times; flush at 30 buffered points and on the 30 s
 * timer; a final flush at the end (stopRecording). Returns what was sent.
 */
export async function replayTrip(run: ReplayRun): Promise<ReplayResult> {
  const clock = run.clock ?? realClock;
  const startedAtMs = clock.now();
  const up = new TripUploader(run.sink, clock, startedAtMs);
  const points = stamp(run.fixes, startedAtMs);
  let nextTimer = UPLOAD_INTERVAL_MS;
  let seen = 0;

  const report = async () => {
    while (seen < up.flushes.length) {
      const f = up.flushes[seen++];
      if (run.onFlush) await run.onFlush(f);
    }
  };

  for (let i = 0; i < run.fixes.length; i++) {
    const due = run.fixes[i].offsetMs;
    // Timer ticks that fall before this fix
    while (nextTimer <= due) {
      await sleepUntil(clock, startedAtMs + nextTimer);
      await up.flush("timer");
      await report();
      nextTimer += UPLOAD_INTERVAL_MS;
    }
    await sleepUntil(clock, startedAtMs + due);
    if (up.add(points[i])) {
      await up.flush("size");
      await report();
    }
  }
  await up.flush("final");
  await report();

  return {
    startedAtMs,
    endedAtMs: clock.now(),
    produced: points.length,
    sent: up.sentPoints.length,
    unsent: up.buffered,
    flushes: up.flushes,
    sentPoints: up.sentPoints,
  };
}

async function sleepUntil(clock: Clock, at: number): Promise<void> {
  const d = at - clock.now();
  if (d > 0) await clock.sleep(d);
}

/** Convenience for docs / dry runs: the epoch the GPX times are written against. */
export { TRACE_EPOCH_MS };
