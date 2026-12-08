/**
 * High-concurrency hardening (audit 2026-12-05) of read paths and fan-out:
 *  - share link: per-link history cache, BigQuery caps, access count in a transaction (C3)
 *  - nearby alerts: shared Firestore cache per ~1 km cell (C5)
 *  - trip: ?since cursor + latestPointAt, ?maxPoints, running distance used at /end (E3)
 *  - crew: weak ETag / If-None-Match → 304 (E4)
 *  - org alert: fan-out out of the request, idempotent; roll-call count by aggregation (D3)
 *  - Twilio voice callback: limited per CallSid, only after the signature (D1)
 */
const mockQueries: Record<string, any>[] = [];
jest.mock("@google-cloud/bigquery", () => ({
  BigQuery: jest.fn().mockImplementation(() => ({
    query: jest.fn(async (q: Record<string, any>) => { mockQueries.push(q); return [[]]; }),
    dataset: () => ({ table: () => ({ insert: jest.fn(async () => undefined) }) }),
  })),
}));
jest.mock("firebase-admin", () => require("./helpers/fakeAdmin").fakeAdminModule);
jest.mock("firebase-admin/firestore", () => require("./helpers/fakeAdmin").fakeFirestoreSubmodule);

import express from "express";
import request from "supertest";
import {
  resetFakeAdmin, seed, readDoc, listDocs, ts, tokenFor, queryLog, sentMessages,
} from "./helpers/fakeAdmin";
import { __resetMemoryRateLimits, RATE_LIMITS } from "../middleware/rateLimit";
import { __clearShareHistoryCache, SHARE_QUERY_TIMEOUT_MS } from "../services/evidence";
import { cachedNearbyAlerts, clearNearbyMemoryCache, NEARBY_CACHE_MS } from "../services/nearbyAlerts";
import { clearGdacsCache } from "../services/nearbyAlerts";
import { downsample, parseMaxPoints, parseSince } from "../routes/trip";
import { advanceTrack, emptyTrack } from "../services/tripTrack";
import { weakEtag, etagMatches } from "../routes/crew";
import { fanOutOrgAlert, rollCallConfirmedCount, rollCallId } from "../services/orgAlerts";

const app = express();
app.use(express.json());
app.use(express.urlencoded({ extended: false }));
app.use("/v1/evidence", require("../routes/evidence").default);
app.use("/v1/trip", require("../routes/trip").default);
app.use("/v1/crew", require("../routes/crew").default);
app.use("/v1/org", require("../routes/organization").default);
app.use("/v1", require("../routes/voice").default);

const as = (uid: string) => ({
  get: (p: string, headers: Record<string, string> = {}) => {
    let r = request(app).get(p).set("Authorization", `Bearer ${tokenFor(uid)}`);
    for (const [k, v] of Object.entries(headers)) r = r.set(k, v);
    return r;
  },
  post: (p: string, body: object = {}) => request(app).post(p).set("Authorization", `Bearer ${tokenFor(uid)}`).send(body),
});

const saved = { ...process.env };
beforeEach(() => {
  resetFakeAdmin();
  __resetMemoryRateLimits();
  __clearShareHistoryCache();
  clearNearbyMemoryCache();
  clearGdacsCache();
  mockQueries.length = 0;
  process.env = { ...saved };
});

// ---------------------------------------------------------------------------
describe("GET /v1/evidence/share/:token", () => {
  const share = (token: string, extra: object = {}) => seed(`evidence_shares/${token}`, {
    protectedPersonId: "mom", createdBy: "mom", expiresAt: ts(Date.now() + 3600_000), accessCount: 0, maxAccess: 10, ...extra,
  });
  const open = (token: string) => request(app).get(`/v1/evidence/share/${token}`).set("Accept", "application/json");

  beforeEach(() => seed("users/mom", { displayName: "Mom" }));

  it("history queries are capped and cached per link; live position read every time", async () => {
    share("tok1");
    expect((await open("tok1")).status).toBe(200);
    expect(mockQueries).toHaveLength(2); // locations + heartbeats
    for (const q of mockQueries) {
      expect(q.jobTimeoutMs).toBe(SHARE_QUERY_TIMEOUT_MS);
      expect(Number(q.maximumBytesBilled)).toBeGreaterThan(0);
    }
    seed("user_telemetry/mom", { latitude: 30.1, longitude: 104.1, locationTimestamp: ts(Date.now()) });
    const again = await open("tok1");
    expect(again.body.latest.latitude).toBe(30.1);
    expect(mockQueries).toHaveLength(2); // cached
    expect(readDoc("evidence_shares/tok1")!.accessCount).toBe(2);
  });

  it("counts opens in a transaction: the last allowed views can't be over-shot", async () => {
    share("tok2", { maxAccess: 3 });
    const results = await Promise.all(Array.from({ length: 6 }, () => open("tok2")));
    expect(results.filter((r) => r.status === 200)).toHaveLength(3);
    expect(results.filter((r) => r.status === 410)).toHaveLength(3);
    expect(readDoc("evidence_shares/tok2")!.accessCount).toBe(3);
  });

  it("an expired link is refused", async () => {
    share("tok3", { expiresAt: ts(Date.now() - 1000) });
    expect((await open("tok3")).status).toBe(410);
  });
});

// ---------------------------------------------------------------------------
describe("nearby alerts: shared cache", () => {
  const fetchFn = jest.fn(async (_url: string) => ({ ok: true, status: 200, json: async () => ({ features: [] }) }));
  beforeEach(() => fetchFn.mockClear());

  it("a miss on one instance fills Firestore; another instance reads it without upstream calls", async () => {
    const now = Date.now();
    const a = await cachedNearbyAlerts(51.51, -0.13, 30, { fetchFn: fetchFn as any }, now);
    const upstream = fetchFn.mock.calls.length;
    expect(upstream).toBeGreaterThan(0);
    const stored = listDocs("nearby_cache");
    expect(stored).toHaveLength(1);
    expect(stored[0].id).toBe("51.51,-0.13,30");
    expect(stored[0].data.expiresAt.toMillis()).toBe(now + NEARBY_CACHE_MS);

    clearNearbyMemoryCache(); // "another instance"
    const b = await cachedNearbyAlerts(51.51, -0.13, 30, { fetchFn: fetchFn as any }, now + 60_000);
    expect(fetchFn.mock.calls.length).toBe(upstream);
    expect(b).toEqual(a);

    // Expired: asked again
    clearNearbyMemoryCache();
    clearGdacsCache();
    await cachedNearbyAlerts(51.51, -0.13, 30, { fetchFn: fetchFn as any }, now + NEARBY_CACHE_MS + 1);
    expect(fetchFn.mock.calls.length).toBeGreaterThan(upstream);
  });

  it("concurrent misses on one instance share one lookup", async () => {
    await Promise.all([1, 2, 3].map(() => cachedNearbyAlerts(40.71, -74.01, 10, { fetchFn: fetchFn as any })));
    const once = fetchFn.mock.calls.length;
    clearNearbyMemoryCache();
    resetFakeAdmin();
    clearGdacsCache();
    fetchFn.mockClear();
    await cachedNearbyAlerts(40.71, -74.01, 10, { fetchFn: fetchFn as any });
    expect(fetchFn.mock.calls.length).toBe(once);
  });
});

// ---------------------------------------------------------------------------
describe("trip: Live Track polling and running distance", () => {
  const p = (lat: number, at: string, speed = 1.4) => ({ latitude: lat, longitude: 104, timestamp: at, speed });

  async function startTrip(uid = "mom") {
    seed(`users/${uid}`, { displayName: "Mom" });
    const res = await as(uid).post("/v1/trip/start");
    expect(res.status).toBe(201);
    return res.body.tripId as string;
  }

  it("?since returns only newer points plus latestPointAt; without it, everything as before", async () => {
    const id = await startTrip();
    await as("mom").post(`/v1/trip/${id}/points`, { points: [p(30.0, "2026-12-05T10:00:00Z"), p(30.001, "2026-12-05T10:00:15Z")] });
    const full = await as("mom").get(`/v1/trip/${id}`);
    expect(full.body.points).toHaveLength(2);
    expect(full.body.latestPointAt).toBe("2026-12-05T10:00:15.000Z");
    expect(full.body.trip.id).toBe(id);
    expect(full.body.segments).toEqual([]);

    await as("mom").post(`/v1/trip/${id}/points`, { points: [p(30.002, "2026-12-05T10:00:30Z")] });
    // ?since overlaps by 2 minutes (a late batch can be older than what the viewer
    // has): the points already seen come again, the client dedupes by time
    const delta = await as("mom").get(`/v1/trip/${id}?since=${encodeURIComponent(full.body.latestPointAt)}`);
    expect(delta.status).toBe(200);
    expect(delta.body.points.map((x: any) => x.latitude)).toEqual([30.0, 30.001, 30.002]);
    expect(delta.body.latestPointAt).toBe("2026-12-05T10:00:30.000Z");

    await as("mom").post(`/v1/trip/${id}/points`, { points: [p(30.01, "2026-12-05T10:05:00Z")] });
    const later = await as("mom").get(`/v1/trip/${id}?since=${encodeURIComponent(delta.body.latestPointAt)}`);
    expect(later.body.points.map((x: any) => x.latitude)).toEqual([30.0, 30.001, 30.002, 30.01]);
    expect(later.body.latestPointAt).toBe("2026-12-05T10:05:00.000Z");
    // Points older than since − 2 min are not sent again
    const past = await as("mom").get(`/v1/trip/${id}?since=${encodeURIComponent(later.body.latestPointAt)}`);
    expect(past.body.points.map((x: any) => x.latitude)).toEqual([30.01]);
    // Nothing newer: the cursor stays
    const none = await as("mom").get(`/v1/trip/${id}?since=2026-12-05T10:08:00.000Z`);
    expect(none.body.points).toEqual([]);
    expect(none.body.latestPointAt).toBe("2026-12-05T10:08:00.000Z");

    expect((await as("mom").get(`/v1/trip/${id}?since=yesterday`)).status).toBe(400);
  });

  it("?sinceSeq: exact write-order cursor, a late (older) batch is never skipped", async () => {
    const id = await startTrip();
    await as("mom").post(`/v1/trip/${id}/points`, { points: [p(30.001, "2026-12-05T10:00:15Z"), p(30.0, "2026-12-05T10:00:00Z")] });
    const full = await as("mom").get(`/v1/trip/${id}`);
    expect(full.body.points.map((x: any) => [x.latitude, x.seq])).toEqual([[30.0, 1], [30.001, 2]]);
    expect(full.body.latestSeq).toBe(2);

    // A live point, then a batch the phone held offline (10 minutes older)
    await as("mom").post(`/v1/trip/${id}/points`, { points: [p(30.03, "2026-12-05T10:20:00Z")] });
    const live = await as("mom").get(`/v1/trip/${id}?sinceSeq=2`);
    expect(live.body.points.map((x: any) => x.latitude)).toEqual([30.03]);
    expect(live.body.latestSeq).toBe(3);
    expect(live.body.latestPointAt).toBe("2026-12-05T10:20:00.000Z");
    await as("mom").post(`/v1/trip/${id}/points`, { points: [p(30.02, "2026-12-05T10:10:00Z"), p(30.01, "2026-12-05T10:05:00Z")] });
    const late = await as("mom").get(`/v1/trip/${id}?sinceSeq=3`);
    expect(late.body.points.map((x: any) => [x.latitude, x.seq])).toEqual([[30.01, 4], [30.02, 5]]); // time order
    expect(late.body.latestSeq).toBe(5);
    // (?since with the newest time would have missed them: they are 10 minutes older)
    const byTime = await as("mom").get(`/v1/trip/${id}?since=${encodeURIComponent(live.body.latestPointAt)}`);
    expect(byTime.body.points.map((x: any) => x.latitude)).toEqual([30.03]);

    const none = await as("mom").get(`/v1/trip/${id}?sinceSeq=5`);
    expect(none.body).toMatchObject({ points: [], latestSeq: 5 });
    expect(readDoc(`trips/${id}`)!.pointCount).toBe(5);
    expect((await as("mom").get(`/v1/trip/${id}?sinceSeq=-1`)).status).toBe(400);
    expect((await as("mom").get(`/v1/trip/${id}?sinceSeq=abc`)).status).toBe(400);
  });

  it("two uploads at once: distinct seq numbers, every point counted", async () => {
    const id = await startTrip();
    await Promise.all([
      as("mom").post(`/v1/trip/${id}/points`, { points: [p(30.0, "2026-12-05T10:00:00Z"), p(30.001, "2026-12-05T10:00:10Z")] }),
      as("mom").post(`/v1/trip/${id}/points`, { points: [p(30.002, "2026-12-05T10:00:20Z")] }),
      as("mom").post(`/v1/trip/${id}/points`, { points: [p(30.003, "2026-12-05T10:00:30Z")] }),
    ]);
    const seqs = listDocs(`trips/${id}/points`).map((d) => d.data.seq).sort((a, b) => a - b);
    expect(seqs).toEqual([1, 2, 3, 4]);
    expect(readDoc(`trips/${id}`)!.pointCount).toBe(4);
  });

  it("a trip recording before seq existed: a full read answers pointCount as the cursor", async () => {
    seed("trips/old", { userId: "mom", source: "manual", status: "recording", startTime: ts(Date.now() - 60_000), pointCount: 2 });
    seed("trips/old/points/a", { latitude: 30, longitude: 104, timestamp: "2026-12-05T10:00:00.000Z" });
    seed("trips/old/points/b", { latitude: 30.001, longitude: 104, timestamp: "2026-12-05T10:00:10.000Z" });
    const full = await as("mom").get("/v1/trip/old");
    expect(full.body.latestSeq).toBe(2);
    await as("mom").post("/v1/trip/old/points", { points: [p(30.002, "2026-12-05T10:00:20Z")] });
    const delta = await as("mom").get("/v1/trip/old?sinceSeq=2");
    expect(delta.body.points.map((x: any) => [x.latitude, x.seq])).toEqual([[30.002, 3]]);
  });

  it("?maxPoints thins the detail and the GPX, keeping first and last", async () => {
    const id = await startTrip();
    const pts = Array.from({ length: 50 }, (_, i) => p(30 + i * 0.001, new Date(Date.UTC(2026, 11, 5, 10, 0, i)).toISOString()));
    await as("mom").post(`/v1/trip/${id}/points`, { points: pts });
    const thin = await as("mom").get(`/v1/trip/${id}?maxPoints=10`);
    expect(thin.body.points).toHaveLength(10);
    expect(thin.body.points[0].latitude).toBe(30);
    expect(thin.body.points[9].latitude).toBeCloseTo(30.049);
    expect(thin.body.latestPointAt).toBe(pts[49].timestamp);
    const gpx = await as("mom").get(`/v1/trip/${id}/export?maxPoints=5`);
    expect((gpx.text.match(/<trkpt/g) ?? []).length).toBe(5);
    expect(((await as("mom").get(`/v1/trip/${id}/export`)).text.match(/<trkpt/g) ?? []).length).toBe(50);
    expect((await as("mom").get(`/v1/trip/${id}?maxPoints=1`)).status).toBe(400);
  });

  it("/end uses the running distance without reading the points again", async () => {
    const id = await startTrip();
    await as("mom").post(`/v1/trip/${id}/points`, { points: [p(30.0, "2026-12-05T10:00:00Z"), p(30.01, "2026-12-05T10:01:00Z")] });
    await as("mom").post(`/v1/trip/${id}/points`, { points: [p(30.02, "2026-12-05T10:02:00Z")] });
    expect(readDoc(`trips/${id}`)!.track.dirty).toBe(false);
    queryLog.length = 0;
    const end = await as("mom").post(`/v1/trip/${id}/end`);
    expect(end.status).toBe(200);
    expect(queryLog.filter((c) => c.endsWith("/points"))).toHaveLength(0);
    expect(end.body.pointCount).toBe(3);
    expect(end.body.totalDistanceMeters).toBeGreaterThan(2200);
    expect(end.body.totalDistanceMeters).toBeLessThan(2250);
  });

  it("points that arrive out of order: summed from the points at /end, same answer", async () => {
    const id = await startTrip();
    await as("mom").post(`/v1/trip/${id}/points`, { points: [p(30.02, "2026-12-05T10:02:00Z")] });
    await as("mom").post(`/v1/trip/${id}/points`, { points: [p(30.0, "2026-12-05T10:00:00Z"), p(30.01, "2026-12-05T10:01:00Z")] });
    expect(readDoc(`trips/${id}`)!.track.dirty).toBe(true);
    queryLog.length = 0;
    const end = await as("mom").post(`/v1/trip/${id}/end`);
    expect(queryLog.filter((c) => c.endsWith("/points"))).toHaveLength(1);
    expect(end.body.pointCount).toBe(3);
    expect(end.body.totalDistanceMeters).toBeGreaterThan(2200);
    expect(end.body.totalDistanceMeters).toBeLessThan(2250);
  });

  it("a trip started before running totals existed is summed as before", async () => {
    seed("trips/old", { userId: "mom", source: "manual", status: "recording", startTime: ts(Date.now() - 60_000), pointCount: 0 });
    await as("mom").post("/v1/trip/old/points", { points: [p(30.0, "2026-12-05T10:00:00Z"), p(30.01, "2026-12-05T10:01:00Z")] });
    expect(readDoc("trips/old")!.track).toBeUndefined();
    const end = await as("mom").post("/v1/trip/old/end");
    expect(end.body.pointCount).toBe(2);
    expect(end.body.totalDistanceMeters).toBeGreaterThan(1100);
  });

  it("helpers", () => {
    const line = (n: number) => Array.from({ length: n }, (_, i) => ({ latitude: 30, longitude: 104 + i * 0.001 }));
    expect(downsample(line(3), 5)).toEqual(line(3));
    expect(downsample(line(9), 3)).toHaveLength(3);
    expect(downsample(line(9), 3)[0]).toEqual(line(9)[0]);
    expect(downsample(line(9), 3)[2]).toEqual(line(9)[8]);
    expect(parseMaxPoints(undefined)).toBeUndefined();
    expect(parseMaxPoints("500")).toBe(500);
    expect(parseMaxPoints("1")).toBe(false);
    expect(parseMaxPoints("abc")).toBe(false);
    expect(parseSince(undefined)).toBeUndefined();
    expect(parseSince("2026-12-05T10:00:00Z")).toBe("2026-12-05T10:00:00.000Z");
    expect(parseSince("nope")).toBe(false);
    expect(advanceTrack(undefined, [])).toEqual(emptyTrack());
    const r = advanceTrack(emptyTrack(), [p(30, "2026-12-05T10:00:01.000Z"), p(30.001, "2026-12-05T10:00:00.000Z")]);
    expect(r.usable).toBe(2);
    expect(r.lastFix!.latitude).toBe(30); // sorted by time
  });
});

// ---------------------------------------------------------------------------
describe("GET /v1/crew: ETag", () => {
  beforeEach(() => {
    seed("users/kai", { displayName: "Kai", crewId: "c1", riderOnShift: true });
    seed("users/wei", { displayName: "Wei", crewId: "c1", riderOnShift: true });
    seed("crews/c1", { name: "Night crew", ownerId: "kai", memberIds: ["kai", "wei"], inviteCode: "ABCDEF" });
    seed("user_telemetry/kai", { latitude: -37.81, longitude: 144.96, locationTimestamp: ts("2026-12-05T10:00:00Z") });
    seed("user_telemetry/wei", { latitude: -37.812, longitude: 144.962, locationTimestamp: ts("2026-12-05T10:00:00Z") });
  });

  it("answers 304 while nothing changed, 200 with a new tag once it did", async () => {
    const first = await as("kai").get("/v1/crew");
    expect(first.status).toBe(200);
    const etag = first.headers.etag;
    expect(etag).toMatch(/^W\/"/);
    expect(etag).toBe(weakEtag(first.body));
    expect(first.body.crew.members).toHaveLength(2);

    const same = await as("kai").get("/v1/crew", { "If-None-Match": etag });
    expect(same.status).toBe(304);
    expect(same.text).toBe("");

    seed("user_telemetry/wei", { latitude: -37.813, longitude: 144.962, locationTimestamp: ts("2026-12-05T10:00:20Z") });
    const moved = await as("kai").get("/v1/crew", { "If-None-Match": etag });
    expect(moved.status).toBe(200);
    expect(moved.headers.etag).not.toBe(etag);
  });

  it("If-None-Match parsing", () => {
    expect(etagMatches(undefined, 'W/"a"')).toBe(false);
    expect(etagMatches('"a"', 'W/"a"')).toBe(true);
    expect(etagMatches('W/"x", W/"a"', 'W/"a"')).toBe(true);
    expect(etagMatches("*", 'W/"a"')).toBe(true);
    expect(etagMatches('W/"b"', 'W/"a"')).toBe(false);
  });

  it("reads every position in one batched read (no read per member)", async () => {
    const { fakeDb } = require("./helpers/fakeAdmin");
    const getAll = jest.spyOn(fakeDb, "getAll");
    await as("kai").get("/v1/crew");
    const telemetryReads = getAll.mock.calls.filter((args: any[]) => args.some((r: any) => r.path.startsWith("user_telemetry/")));
    expect(telemetryReads).toHaveLength(1);
    getAll.mockRestore();
  });
});

// ---------------------------------------------------------------------------
describe("organization alerts", () => {
  beforeEach(() => {
    seed("organizations/o1", { name: "Acme", adminIds: ["boss"] });
    for (const id of ["a", "b", "c"]) {
      seed(`org_members/o1_${id}`, { orgId: "o1", userId: id, displayName: id.toUpperCase(), countryCode: "FR" });
      seed(`device_tokens/${id}`, { userId: id, token: `tok-${id}` });
    }
    seed("org_members/o1_r", { orgId: "o1", userId: "r", role: "rider" }); // partner rider: never contacted
    seed("device_tokens/r", { userId: "r", token: "tok-r" });
  });

  it("the request only writes the alert; the trigger pushes everyone once, idempotently", async () => {
    const res = await as("boss").post("/v1/org/alert", { orgId: "o1", title: "Evacuate", body: "Leave the building", severity: "critical" });
    expect(res.status).toBe(200);
    // Exactly who the fan-out will push (the partner rider is left out): shipped apps show "%d members notified"
    expect(res.body).toMatchObject({ success: true, queued: true, sentCount: 3 });
    expect(sentMessages).toHaveLength(0);
    const alertId = res.body.alertId as string;
    expect(readDoc(`org_alerts/${alertId}`)).toMatchObject({ fanoutStatus: "pending", sentCount: 0, targetCount: 3 });
    // Before the fan-out ran, the admin's roll call already shows who it goes to
    const early = await as("boss").get(`/v1/org/roll-call/${alertId}`);
    expect(early.body).toMatchObject({ totalMembers: 3, confirmed: 0, noResponse: 3, targetCount: 3, entries: [] });

    expect(await fanOutOrgAlert(alertId)).toEqual({ targets: 3, sent: 3 });
    expect(sentMessages.map((m) => m.token).sort()).toEqual(["tok-a", "tok-b", "tok-c"]);
    expect(readDoc(`org_alerts/${alertId}`)).toMatchObject({ fanoutStatus: "done", sentCount: 3, targetCount: 3 });
    expect(readDoc(`org_roll_calls/${rollCallId(alertId, "a")}`)).toMatchObject({ status: "pending", pushStatus: "sent", alertId });

    // A repeated event does nothing
    expect(await fanOutOrgAlert(alertId)).toBeNull();
    expect(sentMessages).toHaveLength(3);
  });

  it("sentCount = the fan-out's own selection: sender and other countries left out", async () => {
    seed("organizations/o1", { name: "Acme", adminIds: ["boss", "a"] });
    seed("users/a", { countryCode: "FR" });
    seed("users/b", { countryCode: "FR" });
    seed("users/c", { countryCode: "GB" });
    const res = await as("a").post("/v1/org/alert", { orgId: "o1", title: "Strike", body: "Stay home", countryCode: "FR" });
    expect(res.body.sentCount).toBe(1); // b only: a sent it, c is in GB, r is a partner rider
    expect(await fanOutOrgAlert(res.body.alertId)).toEqual({ targets: 1, sent: 1 });
    expect(sentMessages.map((m) => m.token)).toEqual(["tok-b"]);
  });

  it("a run that stopped mid-way resumes: no second roll-call entry, no reset answer, only unfinished pushes", async () => {
    seed("org_alerts/al1", { orgId: "o1", title: "T", body: "B", sentBy: "boss", sentAt: ts(Date.now()), sentCount: 1, fanoutStatus: "pending" });
    // a: answered already; b: entry made but the push never finished
    seed(`org_roll_calls/${rollCallId("al1", "a")}`, { alertId: "al1", orgId: "o1", userId: "a", status: "confirmed", pushStatus: "sent" });
    seed(`org_roll_calls/${rollCallId("al1", "b")}`, { alertId: "al1", orgId: "o1", userId: "b", status: "pending", pushStatus: "pending" });
    await fanOutOrgAlert("al1");
    expect(sentMessages.map((m) => m.token).sort()).toEqual(["tok-b", "tok-c"]);
    expect(readDoc(`org_roll_calls/${rollCallId("al1", "a")}`)!.status).toBe("confirmed");
    expect(listDocs("org_roll_calls").filter((d) => d.data.alertId === "al1")).toHaveLength(3);
    expect(readDoc("org_alerts/al1")!.sentCount).toBe(3);
  });

  it("roll-call answers don't touch the alert document; the count is an aggregation", async () => {
    seed("org_alerts/al2", { orgId: "o1", title: "T", body: "B", sentBy: "boss", sentAt: ts(Date.now()), sentCount: 0, fanoutStatus: "pending" });
    await fanOutOrgAlert("al2");
    const before = readDoc("org_alerts/al2");
    for (const id of ["a", "b"]) {
      expect((await as(id).post("/v1/org/roll-call/respond", { alertId: "al2" })).status).toBe(200);
    }
    expect(readDoc("org_alerts/al2")).toEqual(before);
    expect(await rollCallConfirmedCount("al2")).toBe(2);
    const status = await as("boss").get("/v1/org/roll-call/al2");
    expect(status.body).toMatchObject({ totalMembers: 3, confirmed: 2, noResponse: 1 });
  });
});

// ---------------------------------------------------------------------------
describe("Twilio voice callback limit", () => {
  const callback = (sid: string) => request(app).post("/v1/voice-callback").type("form").send({ CallSid: sid, Digits: "9" });

  it("unsigned requests are refused without using anyone's bucket", async () => {
    delete process.env.FUNCTIONS_EMULATOR;
    for (let i = 0; i < 5; i++) expect((await callback("CA1")).status).toBe(403);
    expect(listDocs("rate_limits")).toHaveLength(0);
  });

  it("signed requests are counted per call, not per Twilio address", async () => {
    process.env.FUNCTIONS_EMULATOR = "true"; // signatures accepted
    const limit = RATE_LIMITS.webhook.maxRequests;
    for (let i = 0; i < limit; i++) expect((await callback("CA1")).status).toBe(200);
    const over = await callback("CA1");
    expect(over.status).toBe(429);
    expect(Number(over.headers["retry-after"])).toBeGreaterThanOrEqual(1);
    // Another guardian's call from the same Twilio address is unaffected
    expect((await callback("CA2")).status).toBe(200);
  });
});
