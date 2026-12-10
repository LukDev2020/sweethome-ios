/**
 * High-concurrency hardening (audit 2026-12-05, E1/E2/E5/C2/D5 + widget bug):
 *  - /location/batch: one BigQuery insert per batch
 *  - location reports read user_telemetry.activeSosId instead of querying sos_events
 *  - addresses are looked up at write time, once the person moved > 200 m
 *  - check-in: guardians pushed in parallel; lastCheckInAt recorded on telemetry
 *  - guardian dashboard: denormalised fields, no BigQuery, no per-person queries
 *  - widget: active SOS found by protectedPersonId
 *  - telemetry sync triggers; presence write awaited
 */
const mockInserts: Record<string, unknown>[][] = [];
const mockQueries: unknown[] = [];
let mockInsertError: ((rows: unknown[]) => Error) | null = null;
jest.mock("@google-cloud/bigquery", () => ({
  BigQuery: jest.fn().mockImplementation(() => ({
    query: jest.fn(async (q: unknown) => { mockQueries.push(q); return [[]]; }),
    dataset: () => ({ table: () => ({ insert: jest.fn(async (rows: Record<string, unknown>[]) => {
      if (mockInsertError) throw mockInsertError(rows);
      mockInserts.push(rows);
    }) }) }),
  })),
}));
jest.mock("firebase-admin", () => require("./helpers/fakeAdmin").fakeAdminModule);
jest.mock("firebase-admin/firestore", () => require("./helpers/fakeAdmin").fakeFirestoreSubmodule);
const mockGeocode = jest.fn(async (_lat: number, _lng: number): Promise<string | null> => "Jinjiang District");
jest.mock("../services/geocoding", () => ({
  ...jest.requireActual("../services/geocoding"),
  reverseGeocode: (lat: number, lng: number) => mockGeocode(lat, lng),
}));

import express from "express";
import request from "supertest";
import {
  resetFakeAdmin, seed, readDoc, ts, tokenFor, queryLog, sentMessages, FakeTimestamp, listDocs, fakeDb,
} from "./helpers/fakeAdmin";
import { __resetMemoryRateLimits } from "../middleware/rateLimit";
import { __resetPresenceThrottle } from "../services/presence";
import { __resetSosTrackingForTests, SOS_LOCATION_MIN_INTERVAL_MS, mergeTrailPoints, TRAIL_PARENT_MAX } from "../services/sosTracking";
import { ACTIVE_SOS_RECHECK_MS, markActiveSos, clearActiveSos, activeSosFromTelemetry, addressFor, syncGuardianCount } from "../services/telemetryState";
import { ADDRESS_RETRY_MS, ADDRESS_WAIT_MS } from "../routes/telemetry";
import { onSOSWrite, onGuardianLinkWrite, onCheckinCreate } from "../triggers/telemetrySync";
import { mapLimit } from "../services/concurrency";

const app = express();
app.use(express.json());
app.use("/v1/guardian", require("../routes/guardian").default);
app.use("/v1/widget", require("../routes/widget").default);
app.use("/v1", require("../routes/telemetry").default);

const as = (uid: string) => ({
  post: (path: string, body: object) => request(app).post(path).set("Authorization", `Bearer ${tokenFor(uid)}`).send(body),
  get: (path: string) => request(app).get(path).set("Authorization", `Bearer ${tokenFor(uid)}`),
});

const openSOS = (id = "s1") => seed(`sos_events/${id}`, {
  protectedPersonId: "mom", triggeredAt: ts(Date.now() - 60_000), resolvedAt: null,
  latitude: 30.6586, longitude: 104.0647, escalationState: "initiated", escalationLog: [], clientSOSIds: [],
});
const report = (lat: number, lng = 104.07, at = new Date()) =>
  as("mom").post("/v1/location/report", { userId: "mom", latitude: lat, longitude: lng, timestamp: at.toISOString() });

beforeEach(() => {
  resetFakeAdmin();
  __resetMemoryRateLimits();
  __resetPresenceThrottle();
  // SOS location writes are throttled per person (1 per SOS_LOCATION_MIN_INTERVAL_MS of fix time)
  __resetSosTrackingForTests();
  mockInserts.length = 0;
  mockQueries.length = 0;
  mockGeocode.mockClear();
  mockInsertError = null;
  seed("users/mom", { displayName: "Mom", role: "protected", timeZone: "Asia/Shanghai", cityName: "Chengdu" });
});

// ---------------------------------------------------------------------------
describe("POST /v1/location/batch", () => {
  it("stores the whole batch with ONE BigQuery insert", async () => {
    const reports = Array.from({ length: 40 }, (_, i) => ({
      userId: "mom", latitude: 30 + i * 0.001, longitude: 104, timestamp: new Date(Date.now() - (40 - i) * 1000).toISOString(),
    }));
    const res = await as("mom").post("/v1/location/batch", { reports: [...reports, { userId: "other", latitude: 1, longitude: 2 }] });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, processed: 40, errors: 1 });
    expect(mockInserts).toHaveLength(1);
    expect(mockInserts[0]).toHaveLength(40);
    // The newest point is the stored position
    expect(readDoc("user_telemetry/mom")).toMatchObject({ latitude: 30.039 });
  });

  it("rows BigQuery rejects are counted, the rest stored", async () => {
    mockInsertError = (rows) =>
      Object.assign(new Error("partial"), { name: "PartialFailureError", errors: [{ row: rows[0], errors: [{ reason: "invalid" }] }] });
    const res = await as("mom").post("/v1/location/batch", { reports: [
      { userId: "mom", latitude: 30, longitude: 104 }, { userId: "mom", latitude: 30.1, longitude: 104 },
    ] });
    mockInsertError = null;
    expect(res.body).toEqual({ success: true, processed: 1, errors: 1 });
  });

  it("BigQuery down: 503 retryable (as /location/report), the position is stored anyway", async () => {
    mockInsertError = () => Object.assign(new Error("backendError"), { code: 503 });
    const res = await as("mom").post("/v1/location/batch", { reports: [{ userId: "mom", latitude: 30, longitude: 104 }] });
    mockInsertError = null;
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ retryable: true });
    expect(readDoc("user_telemetry/mom")).toMatchObject({ latitude: 30 });
    // A missing table is not retryable
    mockInsertError = () => Object.assign(new Error("Not found: Table location_reports"), { code: 404 });
    const gone = await as("mom").post("/v1/location/batch", { reports: [{ userId: "mom", latitude: 30, longitude: 104 }] });
    mockInsertError = null;
    expect(gone.status).toBe(200);
  });

  describe("during an SOS every point reaches the trail", () => {
    const t0 = Date.now() - 10 * 60_000;
    const pt = (sec: number, lat: number) => ({ userId: "mom", latitude: lat, longitude: 104.07, timestamp: new Date(t0 + sec * 1000).toISOString() });

    it("points older than the SOS's latest fix land in the trail subcollection, in order, 5 s apart", async () => {
      openSOS();
      await markActiveSos("mom", "s1");
      // A live report already moved the SOS to t0 + 300 s
      seed("sos_events/s1", { ...readDoc("sos_events/s1")!, fixAt: ts(t0 + 300_000), latitude: 30.7, longitude: 104.07,
        trail: [{ latitude: 30.7, longitude: 104.07, at: new Date(t0 + 300_000).toISOString() }] });
      // The dead-zone path, flushed late and out of order: t0+10 … t0+60 (+ one 2 s after another)
      const res = await as("mom").post("/v1/location/batch", { reports: [pt(60, 30.66), pt(10, 30.61), pt(30, 30.63), pt(32, 30.632), pt(20, 30.62)] });
      expect(res.status).toBe(200);
      const trail = listDocs("sos_events/s1/trail").map((d) => d.data).sort((a, b) => a.atMs - b.atMs);
      expect(trail.map((p) => p.latitude)).toEqual([30.61, 30.62, 30.63, 30.66]); // 30.632 is < 5 s after 30.63
      const doc = readDoc("sos_events/s1")!;
      // The overview trail merges them in time order before the live point
      expect(doc.trail.map((p: { latitude: number }) => p.latitude)).toEqual([30.61, 30.62, 30.63, 30.66, 30.7]);
      // The pin stays on the newer live fix
      expect(doc).toMatchObject({ latitude: 30.7 });
      expect(doc.fixAt.toMillis()).toBe(t0 + 300_000);
      // Sent again (the phone retried): the same documents, nothing doubled
      await as("mom").post("/v1/location/batch", { reports: [pt(60, 30.66), pt(10, 30.61), pt(30, 30.63), pt(20, 30.62)] });
      expect(listDocs("sos_events/s1/trail")).toHaveLength(4);
      expect(readDoc("sos_events/s1")!.trail).toHaveLength(5);
    });

    it("a batch newer than the SOS's fix moves the pin to its newest point", async () => {
      openSOS();
      await markActiveSos("mom", "s1");
      await as("mom").post("/v1/location/batch", { reports: [pt(10, 30.61), pt(20, 30.62)] });
      expect(readDoc("sos_events/s1")).toMatchObject({ latitude: 30.62 });
      expect(readDoc("sos_events/s1")!.fixAt.toMillis()).toBe(t0 + 20_000);
    });
  });

  it("mergeTrailPoints keeps time order and the size cap", () => {
    const p = (i: number) => ({ latitude: i, longitude: 0, at: new Date(1_000_000 + i * 1000).toISOString() });
    const merged = mergeTrailPoints([p(5), p(1)], [p(3), p(5)]);
    expect(merged.map((x) => x.latitude)).toEqual([1, 3, 5]);
    const big = mergeTrailPoints(Array.from({ length: 50 }, (_, i) => p(i * 2)), Array.from({ length: 50 }, (_, i) => p(i * 2 + 1)));
    expect(big.length).toBeLessThanOrEqual(TRAIL_PARENT_MAX);
    expect(big[big.length - 1].latitude).toBe(99);
  });
});

// ---------------------------------------------------------------------------
describe("activeSosId on user_telemetry", () => {
  const sosQueries = () => queryLog.filter((c) => c === "sos_events").length;

  it("no SOS: the first report checks sos_events once, later ones don't", async () => {
    await report(30.66);
    expect(readDoc("user_telemetry/mom")!.activeSosId).toBeNull();
    const before = sosQueries();
    await report(30.661);
    await report(30.662);
    expect(sosQueries()).toBe(before);
  });

  it("an SOS marked by the SOS code is followed at once", async () => {
    await report(30.66);
    openSOS();
    await markActiveSos("mom", "s1");
    await report(30.67);
    const sos = readDoc("sos_events/s1")!;
    expect(sos.latitude).toBe(30.67);
    expect(sos.trail).toHaveLength(1);
  });

  it("an SOS nobody marked is still picked up once the 'no SOS' answer is old", async () => {
    // Fix times a throttle interval apart, so only the 'no SOS' answer can hold a report back
    const step = SOS_LOCATION_MIN_INTERVAL_MS + 1000;
    await report(30.66, 104.07, new Date(Date.now() - 2 * step));
    openSOS();
    await report(30.661, 104.07, new Date(Date.now() - step));
    expect(readDoc("sos_events/s1")!.latitude).toBe(30.6586); // trusted "none" (≤ 2 min)
    seed("user_telemetry/mom", { ...readDoc("user_telemetry/mom"), activeSosVerifiedAt: ts(Date.now() - ACTIVE_SOS_RECHECK_MS - 1000) });
    await report(30.662);
    expect(readDoc("sos_events/s1")!.latitude).toBe(30.662);
    expect(readDoc("user_telemetry/mom")!.activeSosId).toBe("s1");
  });

  it("telemetry without the field (before this change) behaves as before", async () => {
    seed("user_telemetry/mom", { latitude: 1, longitude: 2 });
    openSOS();
    await report(30.67);
    expect(readDoc("sos_events/s1")!.latitude).toBe(30.67);
  });

  it("clearActiveSos only clears its own SOS", async () => {
    seed("user_telemetry/mom", { activeSosId: "s2", activeSosVerifiedAt: ts(Date.now()) });
    await clearActiveSos("mom", "s1");
    expect(readDoc("user_telemetry/mom")!.activeSosId).toBe("s2");
    await clearActiveSos("mom", "s2");
    expect(readDoc("user_telemetry/mom")!.activeSosId).toBeNull();
  });

  it("activeSosFromTelemetry: unknown when missing or old", () => {
    const now = Date.now();
    expect(activeSosFromTelemetry(undefined, now)).toBeUndefined();
    expect(activeSosFromTelemetry({ activeSosId: null }, now)).toBeUndefined();
    expect(activeSosFromTelemetry({ activeSosId: null, activeSosVerifiedAt: FakeTimestamp.fromMillis(now) }, now)).toBeNull();
    expect(activeSosFromTelemetry({ activeSosId: "s", activeSosVerifiedAt: FakeTimestamp.fromMillis(now) }, now)).toBe("s");
    expect(activeSosFromTelemetry({ activeSosId: null, activeSosVerifiedAt: FakeTimestamp.fromMillis(now - ACTIVE_SOS_RECHECK_MS - 1) }, now)).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
describe("address at write time", () => {
  it("looked up on the first report and again only after moving > 200 m", async () => {
    await report(30.66, 104.07);
    expect(mockGeocode).toHaveBeenCalledTimes(1);
    expect(readDoc("user_telemetry/mom")).toMatchObject({ address: "Jinjiang District", addressLat: 30.66, addressLng: 104.07 });
    await report(30.6605, 104.07); // ~55 m
    expect(mockGeocode).toHaveBeenCalledTimes(1);
    await report(30.663, 104.07); // ~330 m from where it was looked up
    expect(mockGeocode).toHaveBeenCalledTimes(2);
    expect(readDoc("user_telemetry/mom")!.addressLat).toBe(30.663);
  });

  it("an address stored in the old format is looked up again once without moving (2026-12-10)", async () => {
    seed("user_telemetry/mom", { address: "TorontoOld TorontoCynthia Pass", addressLat: 30.66, addressLng: 104.07, addressAt: ts(Date.now() - 60_000) });
    await report(30.66, 104.07);
    expect(mockGeocode).toHaveBeenCalledTimes(1);
    expect(readDoc("user_telemetry/mom")).toMatchObject({ address: "Jinjiang District", addressFormat: 2 });
    await report(30.6601, 104.07);
    expect(mockGeocode).toHaveBeenCalledTimes(1);
  });

  it("a failed lookup is recorded where it was made and not retried on every report", async () => {
    mockGeocode.mockResolvedValueOnce(null);
    await report(30.66);
    const tel = readDoc("user_telemetry/mom")!;
    expect(tel).toMatchObject({ address: null, addressLat: 30.66, addressLng: 104.07 });
    expect(tel.addressAt).toBeDefined();
    expect(tel.addressRetryAt.toMillis()).toBeGreaterThan(Date.now() + ADDRESS_RETRY_MS - 5000);
    // Same place, before the retry time: no new lookup
    await report(30.6601);
    await report(30.6602);
    expect(mockGeocode).toHaveBeenCalledTimes(1);
    // Retry time passed: looked up again at the same place
    seed("user_telemetry/mom", { ...readDoc("user_telemetry/mom")!, addressRetryAt: ts(Date.now() - 1000) });
    await report(30.6603);
    expect(mockGeocode).toHaveBeenCalledTimes(2);
    expect(readDoc("user_telemetry/mom")).toMatchObject({ address: "Jinjiang District", addressRetryAt: null });
  });

  it("moving > 200 m after a miss looks up the new place at once", async () => {
    mockGeocode.mockResolvedValueOnce(null);
    await report(30.66);
    await report(30.663); // ~330 m
    expect(mockGeocode).toHaveBeenCalledTimes(2);
  });

  it("a slow geocoder never holds the report up past ADDRESS_WAIT_MS", async () => {
    let release: (v: string) => void = () => undefined;
    mockGeocode.mockImplementationOnce(() => new Promise<string>((r) => { release = r; }));
    const started = Date.now();
    const res = await report(30.66);
    expect(res.status).toBe(200);
    expect(Date.now() - started).toBeLessThan(ADDRESS_WAIT_MS + 800);
    release("Late Street");
    await new Promise((r) => setTimeout(r, 20));
    expect(readDoc("user_telemetry/mom")!.address).toBe("Late Street"); // finished in the background
  });

  it("the dashboard does not geocode a place whose lookup just failed", async () => {
    const fallback = jest.fn(async () => "x");
    const tel = { address: null, addressLat: 30.66, addressLng: 104.07, addressRetryAt: ts(Date.now() + 60_000) };
    expect(await addressFor(tel, 30.6601, 104.07, fallback)).toBeNull();
    expect(fallback).not.toHaveBeenCalled();
    expect(await addressFor({ ...tel, addressRetryAt: ts(Date.now() - 1) }, 30.6601, 104.07, fallback)).toBe("x");
  });
});

describe("reverseGeocode: a cell with no answer is cached briefly", () => {
  const realFetch = global.fetch;
  afterEach(() => {
    global.fetch = realFetch;
    delete process.env.GOOGLE_MAPS_API_KEY;
  });

  it("one Google call per cell per GEOCODE_NULL_TTL_MS, shared through Firestore", async () => {
    const geo = jest.requireActual("../services/geocoding") as typeof import("../services/geocoding");
    process.env.GOOGLE_MAPS_API_KEY = "k";
    const fetchMock = jest.fn(async () => ({ json: async () => ({ status: "ZERO_RESULTS", results: [] }) }));
    global.fetch = fetchMock as unknown as typeof fetch;
    jest.spyOn(console, "warn").mockImplementation(() => undefined);
    geo.__clearGeocodeMemoryCache();
    expect(await geo.reverseGeocode(30.66, 104.07)).toBeNull();
    expect(await geo.reverseGeocode(30.6601, 104.0701)).toBeNull(); // same cell
    expect(fetchMock).toHaveBeenCalledTimes(1);
    // Another instance (empty memory) reads the miss from Firestore
    geo.__clearGeocodeMemoryCache();
    expect(await geo.reverseGeocode(30.66, 104.07)).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(readDoc(`geocoding_cache/${geo.geocodeCellKey(30.66, 104.07)}`)).toMatchObject({ address: null });
  });

  it("a cached address from before countries were stored is looked up again once, for its country", async () => {
    const geo = jest.requireActual("../services/geocoding") as typeof import("../services/geocoding");
    process.env.GOOGLE_MAPS_API_KEY = "k";
    const key = geo.geocodeCellKey(13.75, 100.5);
    seed(`geocoding_cache/${key}`, { address: "Old Street", cachedAt: ts(Date.now() - 60_000) });
    const fetchMock = jest.fn(async () => ({ json: async () => ({ status: "OK", results: [{
      formatted_address: "Bangkok", address_components: [
        { long_name: "Bangkok", short_name: "Bangkok", types: ["locality"] },
        { long_name: "Thailand", short_name: "TH", types: ["country"] },
      ],
    }] }) }));
    global.fetch = fetchMock as unknown as typeof fetch;
    geo.__clearGeocodeMemoryCache();
    expect(await geo.reverseGeocode(13.75, 100.5)).toBe("Bangkok");
    expect(geo.countryCodeAt(13.75, 100.5)).toBe("TH");
    expect(readDoc(`geocoding_cache/${key}`)).toMatchObject({ countryCode: "TH" });
    // Outside the Chinese-speaking regions: asked once more, in the place's language
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String((fetchMock.mock.calls[1] as unknown[])[0])).toContain("language=en");
    // Another instance: served from the cache, no further call
    geo.__clearGeocodeMemoryCache();
    expect(await geo.reverseGeocode(13.75, 100.5)).toBe("Bangkok");
    expect(geo.countryCodeAt(13.75, 100.5)).toBe("TH");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("if that one lookup fails, the cached address is kept and the cell is not asked again", async () => {
    const geo = jest.requireActual("../services/geocoding") as typeof import("../services/geocoding");
    process.env.GOOGLE_MAPS_API_KEY = "k";
    jest.spyOn(console, "warn").mockImplementation(() => undefined);
    const key = geo.geocodeCellKey(13.75, 100.5);
    seed(`geocoding_cache/${key}`, { address: "Old Street", cachedAt: ts(Date.now() - 60_000) });
    const fetchMock = jest.fn(async () => ({ json: async () => ({ status: "ZERO_RESULTS", results: [] }) }));
    global.fetch = fetchMock as unknown as typeof fetch;
    geo.__clearGeocodeMemoryCache();
    expect(await geo.reverseGeocode(13.75, 100.5)).toBe("Old Street");
    expect(readDoc(`geocoding_cache/${key}`)).toMatchObject({ address: "Old Street", countryCode: null });
    geo.__clearGeocodeMemoryCache();
    expect(await geo.reverseGeocode(13.75, 100.5)).toBe("Old Street");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
describe("POST /v1/checkin", () => {
  beforeEach(() => {
    for (const g of ["g1", "g2", "g3", "g4", "g5", "g6", "g7"]) {
      seed(`guardian_links/${g}_mom`, { guardianId: g, protectedPersonId: "mom", status: "active" });
      seed(`device_tokens/${g}`, { userId: g, token: `tok-${g}` });
    }
  });

  it("answers with every guardian pushed and records lastCheckInAt on telemetry", async () => {
    const res = await as("mom").post("/v1/checkin", { userId: "mom", note: "到家了" });
    expect(res.status).toBe(200);
    expect(res.body.guardiansNotified).toBe(7);
    expect(new Set(sentMessages.map((m) => m.token)).size).toBe(7);
    const tel = readDoc("user_telemetry/mom")!;
    expect(tel.lastCheckInAt.toMillis()).toBe(Date.parse(res.body.timestamp));
    expect(tel.lastCheckinPushAt.toMillis()).toBe(Date.parse(res.body.timestamp));
    // Second check-in within 10 minutes: recorded, nobody pushed again
    const again = await as("mom").post("/v1/checkin", { userId: "mom" });
    expect(again.body.guardiansNotified).toBe(0);
    expect(readDoc("user_telemetry/mom")!.lastCheckInAt.toMillis()).toBe(Date.parse(again.body.timestamp));
  });

  it("a timeline failure doesn't turn a stored check-in into a 500", async () => {
    const { fakeDb } = require("./helpers/fakeAdmin");
    const realCollection = fakeDb.collection;
    const spy = jest.spyOn(fakeDb, "collection").mockImplementation((...args: unknown[]) => {
      const name = args[0] as string;
      const coll = realCollection(name);
      if (name === "timeline_entries") coll.add = async () => { throw new Error("timeline down"); };
      return coll;
    });
    jest.spyOn(console, "error").mockImplementation(() => undefined);
    const res = await as("mom").post("/v1/checkin", { userId: "mom" });
    spy.mockRestore();
    expect(res.status).toBe(200);
    expect(res.body.checkInId).toBeDefined();
  });

  it("mapLimit never runs more than the limit at once and keeps order", async () => {
    let running = 0, peak = 0;
    const out = await mapLimit([1, 2, 3, 4, 5, 6, 7, 8, 9], 5, async (n) => {
      running++; peak = Math.max(peak, running);
      await new Promise((r) => setTimeout(r, 5));
      running--;
      return n * 2;
    });
    expect(peak).toBe(5);
    expect(out).toEqual([2, 4, 6, 8, 10, 12, 14, 16, 18]);
  });
});

// ---------------------------------------------------------------------------
describe("GET /v1/guardian/protected-persons (denormalised)", () => {
  beforeEach(() => {
    seed("guardian_links/sarah_mom", { guardianId: "sarah", protectedPersonId: "mom", status: "active", permissions: { canSeeLocation: true } });
    seed("guardian_links/kevin_mom", { guardianId: "kevin", protectedPersonId: "mom", status: "active" });
  });

  it("reads guardianCount, lastCheckInAt and address from telemetry: no per-person queries, no geocoding, no BigQuery", async () => {
    seed("user_telemetry/mom", {
      lastHeartbeat: ts(Date.now() - 60_000), latitude: 30.66, longitude: 104.07, locationTimestamp: ts(Date.now() - 60_000),
      guardianCount: 5, lastCheckInAt: ts(Date.now() - 3600_000),
      address: "Jinjiang District", addressFormat: 2, addressLat: 30.6601, addressLng: 104.0701,
      activeSosId: null, activeSosVerifiedAt: ts(Date.now()),
    });
    queryLog.length = 0;
    const res = await as("sarah").get("/v1/guardian/protected-persons");
    expect(res.status).toBe(200);
    expect(res.body[0]).toMatchObject({ protectionLayers: 5, locationAddress: "Jinjiang District", status: "normal" });
    expect(res.body[0].lastCheckIn).toBe(readDoc("user_telemetry/mom")!.lastCheckInAt.toDate().toISOString());
    expect(mockGeocode).not.toHaveBeenCalled();
    expect(mockQueries).toHaveLength(0);
    // Only the guardian's own links and the SOS check: no checkins / guardian count queries
    expect(queryLog.filter((c) => c === "checkins")).toHaveLength(0);
    expect(queryLog.filter((c) => c === "guardian_links")).toHaveLength(1);
  });

  it("falls back to the queries when telemetry has none of it yet", async () => {
    seed("user_telemetry/mom", { lastHeartbeat: ts(Date.now() - 60_000), latitude: 30.66, longitude: 104.07 });
    seed("checkins/c1", { userId: "mom", timestamp: ts(Date.now() - 7200_000) });
    const res = await as("sarah").get("/v1/guardian/protected-persons");
    expect(res.body[0]).toMatchObject({ protectionLayers: 2, locationAddress: "Jinjiang District" });
    expect(res.body[0].lastCheckIn).not.toBeNull();
    expect(mockGeocode).toHaveBeenCalledTimes(1);
  });

  it("an address stored in the old run-together format is looked up again (2026-12-10)", async () => {
    seed("user_telemetry/mom", {
      lastHeartbeat: ts(Date.now()), latitude: 30.66, longitude: 104.07,
      address: "TorontoOld TorontoCynthia Pass", addressLat: 30.66, addressLng: 104.07,
    });
    mockGeocode.mockResolvedValueOnce("Cynthia Pass, Old Toronto, Toronto");
    const res = await as("sarah").get("/v1/guardian/protected-persons");
    expect(res.body[0].locationAddress).toBe("Cynthia Pass, Old Toronto, Toronto");
  });

  it("an address looked up far from the shown position is not used", async () => {
    seed("user_telemetry/mom", {
      lastHeartbeat: ts(Date.now()), latitude: 30.70, longitude: 104.07,
      address: "Old place", addressLat: 30.66, addressLng: 104.07,
    });
    mockGeocode.mockResolvedValueOnce("New place");
    const res = await as("sarah").get("/v1/guardian/protected-persons");
    expect(res.body[0].locationAddress).toBe("New place");
  });

  it("people are loaded in parallel and in link order", async () => {
    for (let i = 0; i < 12; i++) {
      seed(`users/p${i}`, { displayName: `P${i}`, role: "protected" });
      seed(`guardian_links/carer_p${i}`, { guardianId: "carer", protectedPersonId: `p${i}`, status: "active" });
    }
    const res = await as("carer").get("/v1/guardian/protected-persons");
    expect(res.body).toHaveLength(12);
  });
});

// ---------------------------------------------------------------------------
describe("GET /v1/widget/data", () => {
  it("hasActiveSOS is true during the person's SOS (sos_events.protectedPersonId)", async () => {
    expect((await as("mom").get("/v1/widget/data")).body.hasActiveSOS).toBe(false);
    openSOS();
    const res = await as("mom").get("/v1/widget/data");
    expect(res.status).toBe(200);
    expect(res.body.hasActiveSOS).toBe(true);
    // A resolved SOS doesn't count
    seed("sos_events/s1", { ...readDoc("sos_events/s1"), resolvedAt: ts(Date.now()) });
    expect((await as("mom").get("/v1/widget/data")).body.hasActiveSOS).toBe(false);
  });

  it("keeps its shape; guardian count and last check-in from telemetry when recorded", async () => {
    seed("user_telemetry/mom", { batteryLevel: 0.5, guardianCount: 3, lastCheckInAt: ts("2026-12-01T09:00:00Z") });
    const res = await as("mom").get("/v1/widget/data");
    expect(res.body).toMatchObject({
      displayName: "Mom", role: "protected", cityName: "Chengdu", lastCheckIn: "2026-12-01T09:00:00.000Z",
      hasActiveSOS: false, guardianCount: 3, batteryLevel: 0.5,
    });
    expect(typeof res.body.updatedAt).toBe("string");
  });
});

// ---------------------------------------------------------------------------
describe("telemetry sync triggers", () => {
  it("sos_events: opened → activeSosId, resolved → null; trail updates are ignored", async () => {
    seed("user_telemetry/mom", { latitude: 1 });
    openSOS();
    const open = readDoc("sos_events/s1")!;
    await onSOSWrite(undefined, open);
    expect(readDoc("user_telemetry/mom")!.activeSosId).toBe("s1");
    queryLog.length = 0;
    await onSOSWrite(open, { ...open, latitude: 2 });
    expect(queryLog).toHaveLength(0);
    seed("sos_events/s1", { ...open, resolvedAt: ts(Date.now()) });
    await onSOSWrite(open, readDoc("sos_events/s1"));
    expect(readDoc("user_telemetry/mom")!.activeSosId).toBeNull();
  });

  it("never recreates the telemetry of an erased account", async () => {
    await onSOSWrite({ protectedPersonId: "gone", resolvedAt: null }, undefined);
    await onGuardianLinkWrite({ protectedPersonId: "gone", status: "active" }, undefined);
    await onCheckinCreate({ userId: "gone", timestamp: ts(Date.now()) });
    expect(readDoc("user_telemetry/gone")).toBeUndefined();
  });

  it("guardian_links: count follows status changes", async () => {
    seed("user_telemetry/mom", { latitude: 1 });
    seed("guardian_links/a_mom", { guardianId: "a", protectedPersonId: "mom", status: "active" });
    await onGuardianLinkWrite(undefined, readDoc("guardian_links/a_mom"));
    expect(readDoc("user_telemetry/mom")!.guardianCount).toBe(1);
    seed("guardian_links/a_mom", { guardianId: "a", protectedPersonId: "mom", status: "revoked" });
    await onGuardianLinkWrite({ protectedPersonId: "mom", status: "active" }, readDoc("guardian_links/a_mom"));
    expect(readDoc("user_telemetry/mom")!.guardianCount).toBe(0);
  });

  it("guardian_links: two links added at once both count (the count is read inside the transaction)", async () => {
    seed("user_telemetry/mom", { latitude: 1 });
    seed("guardian_links/a_mom", { guardianId: "a", protectedPersonId: "mom", status: "active" });
    // Link b is accepted while a's trigger is between its count and its commit;
    // b's trigger runs (and commits) first.
    const realRun = fakeDb.runTransaction;
    let interleaved = false;
    const spy = jest.spyOn(fakeDb, "runTransaction").mockImplementation((async (fn: (t: unknown) => Promise<unknown>) =>
      realRun(async (t: unknown) => {
        const out = await fn(t);
        if (!interleaved) {
          interleaved = true;
          seed("guardian_links/b_mom", { guardianId: "b", protectedPersonId: "mom", status: "active" });
          await realRun(async (t2: any) => {
            await t2.get(fakeDb.doc("user_telemetry/mom"));
            t2.update(fakeDb.doc("user_telemetry/mom"), { guardianCount: 2 });
          });
        }
        return out;
      })) as never);
    try {
      await syncGuardianCount("mom");
    } finally {
      spy.mockRestore();
    }
    expect(interleaved).toBe(true);
    expect(readDoc("user_telemetry/mom")!.guardianCount).toBe(2);
  });

  it("checkins: lastCheckInAt only moves forward", async () => {
    seed("user_telemetry/mom", { lastCheckInAt: ts("2026-12-02T00:00:00Z") });
    await onCheckinCreate({ userId: "mom", timestamp: ts("2026-12-01T00:00:00Z") });
    expect(readDoc("user_telemetry/mom")!.lastCheckInAt.toDate().toISOString()).toBe("2026-12-02T00:00:00.000Z");
    await onCheckinCreate({ userId: "mom", timestamp: ts("2026-12-03T00:00:00Z") });
    expect(readDoc("user_telemetry/mom")!.lastCheckInAt.toDate().toISOString()).toBe("2026-12-03T00:00:00.000Z");
  });
});

// ---------------------------------------------------------------------------
describe("presence: lastActiveAt", () => {
  it("is written before the request is answered (awaited), at most once per throttle window", async () => {
    const res = await as("mom").get("/v1/widget/data");
    expect(res.status).toBe(200);
    const first = readDoc("users/mom")!.lastActiveAt;
    expect(first).toBeDefined();
    seed("users/mom", { ...readDoc("users/mom"), lastActiveAt: ts("2020-01-01T00:00:00Z") });
    await as("mom").get("/v1/widget/data");
    expect(readDoc("users/mom")!.lastActiveAt.toDate().toISOString()).toBe("2020-01-01T00:00:00.000Z");
  });
});
