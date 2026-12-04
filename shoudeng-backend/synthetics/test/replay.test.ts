import * as fs from "fs";
import * as path from "path";
import { distance, outOfChina, pathLength } from "../src/geo";
import {
  parseGpx, resample, stamp, iso8601Seconds, replayTrip, virtualClock, TripUploader, mulberry32,
  BUFFER_FLUSH_SIZE, MAX_POINTS_PER_REQUEST, UPLOAD_INTERVAL_MS, TripPointJson, Fix, traceDurationMs,
} from "../src/replay";
import { ROUTES, buildTrace, traceToGpx, Trace } from "../src/traces";
import { serverTripSummary, reportStats, reportStatsProblems, traceExpectations, relativeError } from "../src/expected";

const TRACES = path.join(__dirname, "..", "traces");
const load = (f: string) => parseGpx(fs.readFileSync(path.join(TRACES, f), "utf8"));

describe("traces/*.gpx", () => {
  it("are exactly what src/traces.ts generates (regenerate with npm run traces)", () => {
    for (const def of ROUTES) {
      expect(fs.readFileSync(path.join(TRACES, def.file), "utf8")).toBe(traceToGpx(buildTrace(def)));
    }
    const files = fs.readdirSync(TRACES).filter((f) => f.endsWith(".gpx")).sort();
    expect(files).toEqual(ROUTES.map((r) => r.file).sort());
  });

  it("cover the five cities of the design, each inside its city", () => {
    const box: Record<string, [number, number, number, number]> = {
      shanghai: [31.15, 31.30, 121.38, 121.55],
      toronto: [43.60, 43.70, -79.50, -79.35],
      montreal: [45.49, 45.52, -73.57, -73.54],
      paris: [48.84, 48.87, 2.33, 2.38],
      tokyo: [35.65, 35.70, 139.69, 139.71],
    };
    expect(new Set(ROUTES.map((r) => r.city))).toEqual(new Set(Object.keys(box)));
    for (const def of ROUTES) {
      const [la0, la1, lo0, lo1] = box[def.city];
      for (const p of load(def.file).segments.flat()) {
        expect(p.latitude).toBeGreaterThan(la0);
        expect(p.latitude).toBeLessThan(la1);
        expect(p.longitude).toBeGreaterThan(lo0);
        expect(p.longitude).toBeLessThan(lo1);
      }
      // Shanghai traces are inside the GCJ-02 area: they must be WGS-84 already
      if (def.city === "shanghai") expect(outOfChina(def.start.latitude, def.start.longitude)).toBe(false);
    }
  });

  it("have the speed profiles of design §7", () => {
    const e = (f: string) => traceExpectations(load(f));
    expect(e("shanghai-walk-jingan-peoples-square.gpx").maxSpeed).toBeCloseTo(1.3, 1);
    expect(e("shanghai-ebike-jingan-loop.gpx").maxSpeed).toBeCloseTo(5, 1);
    expect(e("toronto-bike-union-highpark.gpx").maxSpeed).toBeCloseTo(5, 1);
    expect(e("tokyo-train-shibuya-shinjuku.gpx").maxSpeed).toBeCloseTo(12, 1);
    const drive = e("shanghai-drive-xuhui-lujiazui.gpx");
    expect(drive.maxSpeed).toBeLessThanOrEqual(16.01);
    expect(drive.lengthMeters).toBeGreaterThan(7000);
    expect(e("shanghai-walk-jingan-peoples-square.gpx").mode).toBe("walking");
    expect(e("montreal-walk-oldport.gpx").mode).toBe("walking");
    expect(e("paris-walk-marais.gpx").mode).toBe("walking");
    expect(e("toronto-bike-union-highpark.gpx").mode).toBe("cycling");
  });

  it("the drive has its tunnel as a second <trkseg> 90 s later", () => {
    const t = load("shanghai-drive-xuhui-lujiazui.gpx");
    expect(t.segments.length).toBe(2);
    const a = t.segments[0][t.segments[0].length - 1];
    const b = t.segments[1][0];
    expect(b.t - a.t).toBe(90_000);
    expect(distance(a, b)).toBeGreaterThan(800); // under the Huangpu
  });
});

describe("parseGpx", () => {
  const gpx = `<?xml version="1.0"?><gpx version="1.1"><trk><name>t &amp; u</name>
    <trkseg>
      <trkpt lat="31.0" lon="121.0"><ele>10</ele><time>2026-01-01T00:00:00Z</time></trkpt>
      <trkpt lon="121.001" lat="31.001"><ele>14.5</ele><time>2026-01-01T00:00:10Z</time></trkpt>
    </trkseg>
    <trkseg><trkpt lat='31.002' lon='121.002'><time>2026-01-01T00:01:00Z</time></trkpt></trkseg>
  </trk></gpx>`;

  it("reads segments, attribute order either way, elevation and times", () => {
    const t = parseGpx(gpx);
    expect(t.name).toBe("t & u");
    expect(t.segments.map((s) => s.length)).toEqual([2, 1]);
    expect(t.segments[0][1]).toEqual({ latitude: 31.001, longitude: 121.001, ele: 14.5, t: 10_000 });
    expect(t.segments[1][0]).toMatchObject({ ele: null, t: 60_000 });
    expect(traceDurationMs(t)).toBe(60_000);
  });

  it("rejects bad input", () => {
    expect(() => parseGpx("<gpx></gpx>")).toThrow(/no <trkseg>/);
    expect(() => parseGpx(`<trkseg><trkpt lat="91" lon="0"><time>2026-01-01T00:00:00Z</time></trkpt></trkseg>`)).toThrow(/bad trkpt/);
    expect(() => parseGpx(`<trkseg><trkpt lat="1" lon="0"></trkpt></trkseg>`)).toThrow(/needs a <time>/);
    expect(() => parseGpx(`<trkseg><trkpt lat="1" lon="0"><time>2026-01-01T00:00:10Z</time></trkpt><trkpt lat="1" lon="0"><time>2026-01-01T00:00:00Z</time></trkpt></trkseg>`)).toThrow(/backwards/);
  });
});

describe("resample (device fixes)", () => {
  const walk = load("shanghai-walk-jingan-peoples-square.gpx");

  it("1 Hz, iOS TripPoint JSON: whole-second UTC timestamps, nil optionals omitted", () => {
    const fixes = resample(walk, { seed: 3 });
    const pts = stamp(fixes, Date.UTC(2026, 11, 4, 9, 0, 0));
    expect(pts[0].timestamp).toBe("2026-12-04T09:00:00Z");
    expect(pts.every((p) => /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(p.timestamp))).toBe(true);
    // No altitude in this GPX → no "altitude" key at all; the app sends no activityType
    expect(Object.keys(pts[5]).sort()).toEqual(["accuracy", "latitude", "longitude", "speed", "timestamp"]);
    const steps = fixes.slice(1).map((f, i) => f.offsetMs - fixes[i].offsetMs);
    expect(Math.min(...steps)).toBe(1000);
    for (const p of pts) {
      expect(p.accuracy).toBeGreaterThanOrEqual(5);
      expect(p.accuracy).toBeLessThanOrEqual(15);
    }
  });

  it("is reproducible from the seed and different across seeds", () => {
    expect(resample(walk, { seed: 9 })).toEqual(resample(walk, { seed: 9 }));
    expect(resample(walk, { seed: 9 })).not.toEqual(resample(walk, { seed: 10 }));
  });

  it("drops about 2 % of fixes", () => {
    const all = resample(walk, { seed: 5, dropRate: 0 }).length;
    const kept = resample(walk, { seed: 5 }).length;
    const rate = 1 - kept / all;
    expect(rate).toBeGreaterThan(0.01);
    expect(rate).toBeLessThan(0.035);
  });

  it("noise has standard deviation ≈ accuracy / 2 and is correlated fix to fix", () => {
    const clean = resample(walk, { noise: "none", dropRate: 0, speedJitter: 0 });
    const noisy = resample(walk, { seed: 11, dropRate: 0, speedJitter: 0, accuracyM: 10 });
    expect(noisy.length).toBe(clean.length);
    const err = noisy.map((f, i) => distance(f.point, clean[i].point));
    const rms = Math.sqrt(err.reduce((a, b) => a + b * b, 0) / err.length);
    // 2-D radial RMS of two N(0, 5 m) axes is 5·√2 ≈ 7.1 m; AR(1) over ~40 min wanders
    expect(rms).toBeGreaterThan(3);
    expect(rms).toBeLessThan(12);
    const steps = noisy.slice(1).map((f, i) => Math.abs(err[i + 1] - err[i]));
    expect(steps.reduce((a, b) => a + b, 0) / steps.length).toBeLessThan(1.5); // smooth, not white
  });

  it("speed jitter stays within ±10 % and the duration stays close to the trace", () => {
    const fixes = resample(walk, { seed: 2, noise: "none", dropRate: 0 });
    for (const f of fixes) {
      if (f.point.speed! > 0) {
        // ±10 % around the leg speed (GPX legs are 1.2–1.3 m/s after 6-decimal rounding)
        expect(f.point.speed!).toBeGreaterThanOrEqual(1.2 * 0.9 * 0.97);
        expect(f.point.speed!).toBeLessThanOrEqual(1.3 * 1.1 * 1.03);
      }
    }
    const dur = fixes[fixes.length - 1].offsetMs;
    expect(relativeError(dur, traceDurationMs(walk))).toBeLessThan(0.1);
  });

  it("noise-free replay retraces the GPX (length within 0.5 %)", () => {
    const fixes = resample(walk, { noise: "none", dropRate: 0, speedJitter: 0 });
    expect(relativeError(pathLength(fixes.map((f) => f.point)), pathLength(walk.segments.flat()))).toBeLessThan(0.005);
  });

  it("emits no fixes in a GPS gap and reports stops as speed 0", () => {
    const t: Trace = {
      name: "gap", description: "",
      segments: [
        [{ latitude: 31, longitude: 121, t: 0, ele: 5 }, { latitude: 31.001, longitude: 121, t: 100_000, ele: 9 }, { latitude: 31.001, longitude: 121, t: 120_000, ele: 9 }],
        [{ latitude: 31.002, longitude: 121, t: 180_000, ele: null }, { latitude: 31.003, longitude: 121, t: 280_000, ele: null }],
      ],
    };
    const fixes = resample(t, { noise: "none", dropRate: 0, speedJitter: 0 });
    const inGap = fixes.filter((f) => f.offsetMs > 120_000 && f.offsetMs < 180_000);
    expect(inGap).toEqual([]);
    const stopped = fixes.filter((f) => f.offsetMs > 100_000 && f.offsetMs < 120_000);
    expect(stopped.every((f) => f.point.speed === 0)).toBe(true);
    // altitude interpolated where both ends have one, omitted where not
    expect(fixes.find((f) => f.offsetMs === 50_000)!.point.altitude).toBeCloseTo(7, 1);
    expect(fixes.find((f) => f.offsetMs === 200_000)!.point.altitude).toBeUndefined();
  });
});

describe("upload cadence (TripRecordingService flushBuffer)", () => {
  const fixesEvery = (n: number, stepMs: number): Fix[] =>
    Array.from({ length: n }, (_, i) => ({ offsetMs: i * stepMs, point: { latitude: 31 + i * 1e-5, longitude: 121, accuracy: 8, speed: 1.3 } }));

  it("1 Hz: a POST every 30 points (~30 s), the rest at the end", async () => {
    const batches: TripPointJson[][] = [];
    const res = await replayTrip({
      fixes: fixesEvery(100, 1000),
      clock: virtualClock(Date.UTC(2026, 11, 4, 9)),
      sink: async (p) => { batches.push(p); return { ok: true }; },
    });
    expect(batches.map((b) => b.length)).toEqual([30, 30, 30, 10]);
    expect(res.flushes.map((f) => f.reason)).toEqual(["size", "size", "size", "final"]);
    expect(res.flushes.map((f) => f.atMs)).toEqual([29_000, 59_000, 89_000, 99_000]);
    expect(res.sent).toBe(100);
    expect(res.sentPoints[0].timestamp).toBe("2026-12-04T09:00:00Z");
  });

  it("slow fixes (every 4 s): the 30 s timer flushes before 30 points pile up", async () => {
    const batches: number[] = [];
    const res = await replayTrip({
      fixes: fixesEvery(20, 4000),
      clock: virtualClock(0),
      sink: async (p) => { batches.push(p.length); return { ok: true }; },
    });
    expect(res.flushes.filter((f) => f.reason === "timer").map((f) => f.atMs)).toEqual([UPLOAD_INTERVAL_MS, 2 * UPLOAD_INTERVAL_MS]);
    expect(batches).toEqual([8, 7, 5]);
  });

  it("a backlog goes out oldest first, at most 100 per POST", async () => {
    let fail = true;
    const sizes: number[] = [];
    const up = new TripUploader(async (p) => {
      sizes.push(p.length);
      return { ok: !fail };
    }, virtualClock(0), 0);
    const pts = stamp(fixesEvery(250, 1000), 0);
    pts.forEach((p) => up.add(p));
    await up.flush("timer");
    expect(up.buffered).toBe(250); // the failed batch went back to the front
    fail = false;
    await up.flush("timer");
    expect(sizes).toEqual([MAX_POINTS_PER_REQUEST, 100, 100, 50]);
    expect(up.sentPoints.map((p) => p.timestamp)).toEqual(pts.map((p) => p.timestamp));
  });

  it("a failing server leaves the points buffered (reported as unsent), never lost silently", async () => {
    const res = await replayTrip({
      fixes: fixesEvery(45, 1000),
      clock: virtualClock(0),
      sink: async () => ({ ok: false, status: 503 }),
    });
    expect(res.sent).toBe(0);
    expect(res.unsent).toBe(45);
    expect(res.flushes.every((f) => !f.ok && f.status === 503)).toBe(true);
  });

  it("a sink that throws counts as a failed batch", async () => {
    const res = await replayTrip({ fixes: fixesEvery(5, 1000), clock: virtualClock(0), sink: async () => { throw new Error("ECONNRESET"); } });
    expect(res.unsent).toBe(5);
  });

  it("onFlush sees each flush once, in order", async () => {
    const seen: number[] = [];
    await replayTrip({
      fixes: fixesEvery(65, 1000), clock: virtualClock(0),
      sink: async () => ({ ok: true }),
      onFlush: (f) => { seen.push(f.size); },
    });
    expect(seen).toEqual([BUFFER_FLUSH_SIZE, BUFFER_FLUSH_SIZE, 5]);
  });
});

describe("expected values", () => {
  it("serverTripSummary orders by timestamp string like Firestore and rounds like /end", () => {
    const pts = [
      { latitude: 31.002, longitude: 121, timestamp: "2026-12-04T09:00:02Z", speed: 2 },
      { latitude: 31.000, longitude: 121, timestamp: "2026-12-04T09:00:00Z", speed: 1 },
      { latitude: 31.001, longitude: 121, timestamp: "2026-12-04T09:00:01Z", speed: null },
    ];
    const s = serverTripSummary(pts);
    expect(s.pointCount).toBe(3);
    expect(s.totalDistanceMeters).toBe(Math.round(2 * 111.19493)); // 0.002° of latitude
    expect(s.averageReportedSpeed).toBe(1.5);
    expect(s.primaryTransportMode).toBe("walking");
  });

  it("reportStats mirrors TripStats: moving time, max speed, climb with 3 m hysteresis", () => {
    const pts = [
      { latitude: 31.0000, longitude: 121, accuracy: 5, altitude: 10, speed: 1.4, timestamp: "2026-12-04T09:00:00Z" },
      { latitude: 31.0001, longitude: 121, accuracy: 7, altitude: 11, speed: 1.4, timestamp: "2026-12-04T09:00:10Z" },
      { latitude: 31.0001, longitude: 121, accuracy: 9, altitude: 14, speed: 0, timestamp: "2026-12-04T09:00:20Z" },
      { latitude: 31.0002, longitude: 121, accuracy: 6, altitude: 9, speed: 1.0, timestamp: "2026-12-04T09:00:30Z" },
      // a GPS jump (~1.1 km in 1 s) is skipped entirely
      { latitude: 31.0102, longitude: 121, accuracy: 50, altitude: 9, speed: 1.0, timestamp: "2026-12-04T09:00:31Z" },
    ];
    const s = reportStats(pts);
    expect(s.durationSeconds).toBe(31);
    expect(s.distanceMeters).toBeCloseTo(2 * 11.119, 2);
    expect(s.movingSeconds).toBe(20);
    expect(s.maxSpeed).toBe(1.4);
    expect(s.elevationGain).toBe(4);
    expect(s.elevationLoss).toBe(5);
    expect(s.typicalAccuracy).toBe(7);
    expect(reportStatsProblems(s)).toEqual([]);
    expect(reportStatsProblems({ ...s, averageSpeed: NaN, maxSpeed: -1 })).toEqual(["averageSpeed is not finite (NaN)", "maxSpeed is negative (-1)"]);
  });

  it("traceExpectations: noise-free replay through the server formula ≈ the GPX length", () => {
    for (const def of ROUTES) {
      const e = traceExpectations(buildTrace(def));
      expect(relativeError(e.idealServer.totalDistanceMeters, e.lengthMeters)).toBeLessThan(0.01);
      expect(e.fixCount).toBeGreaterThan(100);
    }
  });

  it("noisy replay: the server's distance for the points sent is what the calculator predicts", () => {
    const walk = load("paris-walk-marais.gpx");
    const pts = stamp(resample(walk, { seed: 1 }), Date.UTC(2026, 11, 4));
    const e = traceExpectations(walk);
    const s = serverTripSummary(pts);
    // Correlated noise adds a few percent to a walk; the bound keeps the replay honest
    expect(relativeError(s.totalDistanceMeters, e.lengthMeters)).toBeLessThan(0.12);
    expect(s.primaryTransportMode).toBe("walking");
  });

  it("mulberry32 is uniform enough", () => {
    const r = mulberry32(123);
    const xs = Array.from({ length: 10_000 }, r);
    const mean = xs.reduce((a, b) => a + b, 0) / xs.length;
    expect(mean).toBeGreaterThan(0.48);
    expect(mean).toBeLessThan(0.52);
    expect(iso8601Seconds(Date.UTC(2026, 0, 1, 0, 0, 1, 999))).toBe("2026-01-01T00:00:01Z");
  });
});
