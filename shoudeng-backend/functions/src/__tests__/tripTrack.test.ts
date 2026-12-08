/**
 * services/tripTrack.ts: the one definition of a track (distance, moving time,
 * duration, mode), the transport vocabulary, Douglas-Peucker thinning and GPX 1.1.
 * The same cases run on iOS (ShouDengTests/TripTrackTests.swift).
 */
import { XMLValidator, XMLParser } from "fast-xml-parser";
import {
  normalizeTransportMode, legacyPrimaryMode, legacyTripMode, trackTotals, trackMode, trackDurationSeconds, advanceTrack,
  emptyTrack, downsample, buildGpx, xmlText, gpxSegments, localDateOf, zoneAbbreviation, zonesDiffer, TrackPoint,
} from "../services/tripTrack";
import { haversine } from "../services/autoTrips";

/** Seeded noise (the same track every run) */
function rng(seed: number) {
  return () => {
    seed |= 0; seed = seed + 0x6D2B79F5 | 0;
    let t = Math.imul(seed ^ seed >>> 15, 1 | seed);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}
const K = 111_320 * Math.cos(31.23 * Math.PI / 180);
const T0 = Date.parse("2026-12-08T02:00:00Z");

/** A straight walk / drive east, one fix every `dt` s, with σ metres of noise per axis */
function track(o: { meters: number; speed: number; dt: number; sigma: number; accuracy: number; reportSpeed: boolean; seed?: number; seconds?: number }): TrackPoint[] {
  const r = rng(o.seed ?? 1);
  const g = () => Math.sqrt(-2 * Math.log(r() + 1e-12)) * Math.cos(2 * Math.PI * r());
  const n = o.speed > 0 ? Math.round(o.meters / o.speed / o.dt) + 1 : Math.round((o.seconds ?? 1800) / o.dt) + 1;
  return Array.from({ length: n }, (_, i) => ({
    latitude: 31.23 + g() * o.sigma / 110_540,
    longitude: 121.47 + (o.speed * o.dt * i + g() * o.sigma) / K,
    accuracy: o.accuracy,
    speed: o.reportSpeed ? o.speed : null,
    timestamp: new Date(T0 + i * o.dt * 1000).toISOString(),
  }));
}

function rawDistance(pts: TrackPoint[]) {
  let d = 0;
  for (let i = 1; i < pts.length; i++) d += haversine(pts[i - 1].latitude, pts[i - 1].longitude, pts[i].latitude, pts[i].longitude);
  return d;
}

describe("transport vocabulary", () => {
  it("maps every word the apps sent to one enum; junk is unknown", () => {
    expect(normalizeTransportMode("walk")).toBe("walking");
    expect(normalizeTransportMode("bike")).toBe("cycling");
    expect(normalizeTransportMode("drive")).toBe("automotive");
    expect(normalizeTransportMode("driving")).toBe("automotive");
    expect(normalizeTransportMode(" Automotive ")).toBe("automotive");
    expect(normalizeTransportMode("Automotive!!")).toBe("unknown");
    expect(normalizeTransportMode("飞行")).toBe("unknown");
    expect(normalizeTransportMode(42)).toBe("unknown");
    expect(normalizeTransportMode(undefined)).toBeNull();
    expect(normalizeTransportMode(null)).toBeNull();
  });

  it("answers older apps in the words they know", () => {
    expect(legacyPrimaryMode("automotive")).toBe("driving");
    expect(legacyPrimaryMode("driving")).toBe("driving");
    expect(legacyPrimaryMode("cycling")).toBe("cycling");
    expect(legacyPrimaryMode("stationary")).toBe("stationary");
    expect(legacyPrimaryMode("unknown")).toBeNull();
    expect(legacyPrimaryMode(null)).toBeNull();
    expect(legacyTripMode("walking")).toBe("walk");
    expect(legacyTripMode("walk")).toBe("walk");
    expect(legacyTripMode("cycling")).toBe("bike");
    expect(legacyTripMode("automotive")).toBe("drive");
    expect(legacyTripMode("stationary")).toBeNull();
  });
});

describe("distance: GPS wander and jumps", () => {
  it("a 1 km walk with σ = 10 m noise (1 fix/s): about 1 km (the raw sum is many times that)", () => {
    const pts = track({ meters: 1000, speed: 1.4, dt: 1, sigma: 10, accuracy: 10, reportSpeed: true });
    expect(rawDistance(pts)).toBeGreaterThan(5000);
    const s = trackTotals(pts);
    expect(s.distanceMeters).toBeGreaterThan(900);
    expect(s.distanceMeters).toBeLessThan(1150);
    expect(trackMode(s)).toBe("walking");
  });

  it("the same walk, one fix every 10 s and no speed from the phone", () => {
    const pts = track({ meters: 1000, speed: 1.4, dt: 10, sigma: 10, accuracy: 10, reportSpeed: false });
    expect(rawDistance(pts)).toBeGreaterThan(1400);
    const s = trackTotals(pts);
    expect(s.distanceMeters).toBeGreaterThan(900);
    expect(s.distanceMeters).toBeLessThan(1100);
  });

  it("standing still for 30 minutes: (almost) nothing", () => {
    const still = track({ meters: 0, speed: 0, dt: 12, sigma: 10, accuracy: 10, reportSpeed: false, seconds: 1800 });
    expect(rawDistance(still)).toBeGreaterThan(2000);
    expect(trackTotals(still).distanceMeters).toBeLessThan(50);
    expect(trackMode(trackTotals(still))).toBe("stationary");
    // The phone says speed 0
    const zero = track({ meters: 0, speed: 0, dt: 1, sigma: 10, accuracy: 10, reportSpeed: true, seconds: 1800 });
    expect(trackTotals(zero).distanceMeters).toBe(0);
  });

  it("fixes worse than 50 m are left out; a single GPS jump is skipped", () => {
    const pts = track({ meters: 500, speed: 1.4, dt: 5, sigma: 0, accuracy: 5, reportSpeed: true });
    const clean = trackTotals(pts).distanceMeters;
    expect(clean).toBeGreaterThan(470);
    const noisy = pts.map((p, i) => i === 40 ? { ...p, latitude: p.latitude + 0.05 } : i % 7 === 0 ? { ...p, accuracy: 200, latitude: p.latitude + 0.01 } : p);
    expect(Math.abs(trackTotals(noisy).distanceMeters - clean)).toBeLessThan(30);
  });

  it("the phone really moved (three far fixes in a row): starts again there, nothing counted for the jump", () => {
    const a = track({ meters: 200, speed: 1.4, dt: 5, sigma: 0, accuracy: 5, reportSpeed: true });
    const last = Date.parse(a[a.length - 1].timestamp);
    const b = track({ meters: 200, speed: 1.4, dt: 5, sigma: 0, accuracy: 5, reportSpeed: true }).map((p, i) => ({
      ...p, latitude: p.latitude + 1, timestamp: new Date(last + (i + 1) * 5000).toISOString() }));
    const s = trackTotals([...a, ...b]);
    expect(s.distanceMeters).toBeGreaterThan(330);
    expect(s.distanceMeters).toBeLessThan(420);
  });

  it("a city drive at 45 km/h is automotive, a 20 km/h ride cycling (mode from distance ÷ moving time)", () => {
    const drive = trackTotals(track({ meters: 5000, speed: 12.5, dt: 2, sigma: 5, accuracy: 5, reportSpeed: false }));
    expect(drive.distanceMeters).toBeGreaterThan(4800);
    expect(trackMode(drive)).toBe("automotive");
    const ride = trackTotals(track({ meters: 3000, speed: 5.5, dt: 2, sigma: 5, accuracy: 5, reportSpeed: true }));
    expect(trackMode(ride)).toBe("cycling");
    // A walk without any speed values is walking, not stationary
    expect(trackMode(trackTotals(track({ meters: 800, speed: 1.3, dt: 10, sigma: 3, accuracy: 5, reportSpeed: false })))).toBe("walking");
  });

  it("the activity most points reported wins; no points: no mode", () => {
    const pts = track({ meters: 800, speed: 1.3, dt: 10, sigma: 3, accuracy: 5, reportSpeed: false })
      .map((p) => ({ ...p, activityType: "running" }));
    expect(trackMode(trackTotals(pts))).toBe("running");
    expect(trackMode(emptyTrack())).toBeNull();
    expect(trackMode(trackTotals(pts.slice(0, 1).map((p) => ({ ...p, activityType: null }))))).toBeNull();
  });

  it("duration is first → last point, whatever the upload time", () => {
    const pts = track({ meters: 1000, speed: 1.4, dt: 10, sigma: 0, accuracy: 5, reportSpeed: true });
    const s = trackTotals(pts);
    expect(trackDurationSeconds(s)).toBe((pts.length - 1) * 10);
  });

  it("batches in time order give the same totals as one pass; an older batch marks them dirty", () => {
    const pts = track({ meters: 1000, speed: 1.4, dt: 5, sigma: 8, accuracy: 8, reportSpeed: true });
    let s = emptyTrack();
    for (let i = 0; i < pts.length; i += 30) s = advanceTrack(s, pts.slice(i, i + 30));
    expect(s.distanceMeters).toBeCloseTo(trackTotals(pts).distanceMeters, 6);
    expect(s.dirty).toBe(false);
    expect(advanceTrack(s, pts.slice(0, 3)).dirty).toBe(true);
  });
});

describe("downsample (Douglas-Peucker)", () => {
  it("keeps a detour that evenly spaced picks cut off", () => {
    const w = Array.from({ length: 400 }, (_, i) => ({ latitude: 31.23, longitude: 121.47 + i * 0.0001, i }));
    for (let k = 195; k <= 205; k++) w[k] = { ...w[k], latitude: 31.23 + (6 - Math.abs(200 - k)) * 0.003 };
    const thin = downsample(w, 20);
    expect(thin).toHaveLength(20);
    expect(thin[0]).toBe(w[0]);
    expect(thin[19]).toBe(w[399]);
    expect(Math.max(...thin.map((p) => p.latitude))).toBeCloseTo(31.248, 6);
    // Order kept
    expect(thin.map((p) => p.i)).toEqual([...thin.map((p) => p.i)].sort((a, b) => a - b));
  });

  it("short lists come back as they are", () => {
    const l = [{ latitude: 1, longitude: 1 }, { latitude: 1, longitude: 2 }];
    expect(downsample(l, 5)).toBe(l);
  });
});

describe("GPX 1.1", () => {
  const P = (i: number, extra: Partial<TrackPoint> = {}) => ({
    latitude: 31.23, longitude: 121.47 + i * 0.0001, accuracy: 5, speed: 1.2, altitude: 4,
    timestamp: new Date(T0 + i * 10_000).toISOString(), ...extra,
  });

  function parse(xml: string) {
    expect(XMLValidator.validate(xml)).toBe(true);
    // XML 1.0 forbids these even escaped; the validator above doesn't check them
    // eslint-disable-next-line no-control-regex
    expect(xml).not.toMatch(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/);
    return new XMLParser({ ignoreAttributes: false, isArray: (n) => ["trk", "trkseg", "trkpt", "wpt"].includes(n) }).parse(xml);
  }

  it("is well-formed, in the GPX 1.1 namespace, speed in a namespaced extension", () => {
    const xml = buildGpx({ name: "Trip", tracks: [{ name: "Trip", points: [P(0), P(1), P(2)] }] });
    const doc = parse(xml);
    expect(doc.gpx["@_xmlns"]).toBe("http://www.topografix.com/GPX/1/1");
    expect(doc.gpx["@_version"]).toBe("1.1");
    expect(doc.gpx["@_creator"]).toBe("Beaconify");
    expect(doc.gpx["@_xmlns:gpxtpx"]).toBe("http://www.garmin.com/xmlschemas/TrackPointExtension/v2");
    const pt = doc.gpx.trk[0].trkseg[0].trkpt[0];
    expect(pt.speed).toBeUndefined();
    expect(pt.extensions["gpxtpx:TrackPointExtension"]["gpxtpx:speed"]).toBe(1.2);
    expect(xml).not.toMatch(/<speed>/);
  });

  it("names are escaped and control characters dropped", () => {
    const evil = "Joe's <b>&</b> \"Bar\"]]></name><wpt lat=\"0\" lon=\"0\"/>\u0001\u000b￾";
    const xml = buildGpx({ name: evil, waypoints: [{ latitude: 1, longitude: 2, name: evil, desc: evil }],
      tracks: [{ name: evil, points: [P(0)] }] });
    const doc = parse(xml);
    expect(doc.gpx.wpt).toHaveLength(1);
    expect(doc.gpx.wpt[0].name).toBe("Joe's <b>&</b> \"Bar\"]]></name><wpt lat=\"0\" lon=\"0\"/>");
    expect(xmlText("a\u0000b\uD800c")).toBe("abc");
  });

  it("a new segment after a gap of more than 5 minutes or a jump", () => {
    const pts = [P(0), P(1), P(2), P(40), P(41), { ...P(42), latitude: 32.5 }, { ...P(43), latitude: 32.5 }];
    expect(gpxSegments(pts).map((s) => s.length)).toEqual([3, 2, 2]);
    const doc = parse(buildGpx({ tracks: [{ name: "x", points: pts }] }));
    expect(doc.gpx.trk[0].trkseg).toHaveLength(3);
    // A ride and the walk after it are separate segments too
    expect(gpxSegments([P(0, { activityType: "automotive" }), P(1, { activityType: "walking" })])).toHaveLength(2);
  });

  it("dates and zone labels where the person is", () => {
    const at = new Date("2026-12-08T17:00:00Z");
    expect(localDateOf(at, "Asia/Shanghai")).toBe("2026-12-09");
    expect(localDateOf(at, "America/Toronto")).toBe("2026-12-08");
    expect(localDateOf(at, "Nowhere/Land")).toBe("2026-12-08");
    expect(zoneAbbreviation(at, "Asia/Shanghai")).toBe("GMT+8");
    expect(zoneAbbreviation(at, "America/Toronto")).toBe("EST");
    expect(zonesDiffer(at, "Asia/Shanghai", "America/Toronto")).toBe(true);
    expect(zonesDiffer(at, "Asia/Shanghai", "Asia/Chongqing")).toBe(false);
  });
});
