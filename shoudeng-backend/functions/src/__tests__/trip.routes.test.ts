/**
 * Manual trips (Live Track) on the real router and an in-memory Firestore:
 * start, points (idempotent, windowed, capped), end (transactional, one track
 * definition), stop-during-upload races, cancel, the server's 12.5 h close, list
 * (overlapping a day), detail and GPX export, and who may see what.
 *
 * Mom is looked after by Sarah (sees location), Lily (location hidden from her) and
 * Kevin (link revoked); Mallory is a stranger. Mom lives in Shanghai, Sarah in Toronto.
 */
jest.mock("firebase-admin", () => require("./helpers/fakeAdmin").fakeAdminModule);
jest.mock("firebase-admin/firestore", () => require("./helpers/fakeAdmin").fakeFirestoreSubmodule);
/** Every push: recipient, data and text */
const mockPushes: { to: string; data: Record<string, string>; body?: string }[] = [];
jest.mock("../services/push", () => ({
  ...jest.requireActual("../services/push"),
  sendPushToUser: jest.fn(async (to: string, msg: any) => {
    mockPushes.push({ to, data: msg.data ?? {}, body: msg.notification?.body });
    return { successCount: 1, failureCount: 0, allFailed: false, deviceCount: 1 };
  }),
}));

import express from "express";
import request from "supertest";
import { XMLValidator, XMLParser } from "fast-xml-parser";
import { resetFakeAdmin, seed, readDoc, listDocs, tokenFor, ts, fakeDb, queryLog } from "./helpers/fakeAdmin";
import { runTripAutoClose, AUTO_CLOSE_AFTER_MS, POINT_PAGE } from "../services/tripFinalize";
import { runTripLateCheck } from "../services/tripShare";
import { __resetMemoryRateLimits } from "../middleware/rateLimit";
import { etaText } from "../services/watchPush";

const app = express();
app.use(express.json({ limit: "1mb" }));
app.use("/v1/trip", require("../routes/trip").default);

const auth = (uid: string) => `Bearer ${tokenFor(uid)}`;
const as = (uid: string) => ({
  get: (p: string) => request(app).get(p).set("Authorization", auth(uid)),
  post: (p: string, body: object = {}) => request(app).post(p).set("Authorization", auth(uid)).send(body),
  delete: (p: string) => request(app).delete(p).set("Authorization", auth(uid)),
});

const MIN = 60_000;
const HOUR = 60 * MIN;

/** An hour ago, fixed for the test (a retried batch must carry the same times) */
let BASE = Date.now() - HOUR;
/** A walk east from (31.23, 121.47): one fix / 10 s, ~9.5 m apart, from `t0` */
function walk(n: number, from = 0, t0 = BASE, extra: Record<string, unknown> = {}) {
  return Array.from({ length: n }, (_, k) => {
    const i = from + k;
    return { latitude: 31.23, longitude: 121.47 + i * 0.0001, accuracy: 5, speed: 1.0, altitude: 10,
      timestamp: new Date(t0 + i * 10_000).toISOString(), ...extra };
  });
}

beforeEach(() => {
  resetFakeAdmin();
  __resetMemoryRateLimits();
  BASE = Date.now() - HOUR;
  seed("users/mom", { displayName: "秀兰", locale: "zh-Hans", timeZone: "Asia/Shanghai",
    autoTrips: { enabled: true, shareWithGuardians: true } });
  seed("users/sarah", { displayName: "Sarah", locale: "en", timeZone: "America/Toronto" });
  seed("users/lily", { displayName: "Lily", locale: "en", timeZone: "Asia/Shanghai" });
  seed("guardian_links/sarah_mom", { guardianId: "sarah", protectedPersonId: "mom", status: "active", permissions: { canSeeLocation: true } });
  seed("guardian_links/lily_mom", { guardianId: "lily", protectedPersonId: "mom", status: "active", permissions: { canSeeLocation: false } });
  seed("guardian_links/kevin_mom", { guardianId: "kevin", protectedPersonId: "mom", status: "revoked" });
});

/** A recording trip of Mom's that started `ago` ms ago */
async function startTrip(ago = HOUR, body: object = {}) {
  const res = await as("mom").post("/v1/trip/start", body);
  expect(res.status).toBe(201);
  const id = res.body.tripId as string;
  seed(`trips/${id}`, { ...readDoc(`trips/${id}`), startTime: ts(Date.now() - ago) });
  return id;
}

// ---------------------------------------------------------------------------
describe("POST /start", () => {
  it("creates a recording trip with empty running totals", async () => {
    const res = await as("mom").post("/v1/trip/start");
    expect(res.status).toBe(201);
    expect(typeof res.body.startTime).toBe("string");
    expect(readDoc(`trips/${res.body.tripId}`)).toMatchObject({
      userId: "mom", source: "manual", status: "recording", pointCount: 0, totalDistanceMeters: 0,
      endTime: null, track: { v: 2, distanceMeters: 0, usable: 0, dirty: false },
    });
  });

  it("a next-stop mode is stored in the shared vocabulary (walk/bike/drive still accepted)", async () => {
    const res = await as("mom").post("/v1/trip/start", { destination: { name: "Park" }, mode: "bike" });
    expect(readDoc(`trips/${res.body.tripId}`)!.mode).toBe("cycling");
    expect((await as("mom").post("/v1/trip/start", { destination: { name: "Park" }, mode: "fly" })).status).toBe(400);
  });
});

// ---------------------------------------------------------------------------
describe("POST /:id/points", () => {
  it("rejects a missing or empty array, an unknown trip and someone else's", async () => {
    const id = await startTrip();
    expect((await as("mom").post(`/v1/trip/${id}/points`, {})).status).toBe(400);
    expect((await as("mom").post(`/v1/trip/${id}/points`, { points: [] })).status).toBe(400);
    expect((await as("mom").post("/v1/trip/nope/points", { points: walk(1) })).status).toBe(404);
    expect((await as("sarah").post(`/v1/trip/${id}/points`, { points: walk(1) })).status).toBe(404);
  });

  it("more than 100 points: 413 with a clear error, nothing stored", async () => {
    const id = await startTrip();
    const res = await as("mom").post(`/v1/trip/${id}/points`, { points: walk(150) });
    expect(res.status).toBe(413);
    expect(res.body).toMatchObject({ max: 100, received: 150 });
    expect(listDocs(`trips/${id}/points`)).toHaveLength(0);
  });

  it("a retried batch is stored once; pointCount and seq stay right", async () => {
    const id = await startTrip();
    expect((await as("mom").post(`/v1/trip/${id}/points`, { points: walk(30, 0) })).body).toMatchObject({ added: 30 });
    expect((await as("mom").post(`/v1/trip/${id}/points`, { points: walk(30, 30) })).body).toMatchObject({ added: 30 });
    const retry = await as("mom").post(`/v1/trip/${id}/points`, { points: walk(30, 30) });
    expect(retry.status).toBe(200);
    expect(retry.body).toEqual({ success: true, added: 0, duplicates: 30 });
    // Half old, half new
    expect((await as("mom").post(`/v1/trip/${id}/points`, { points: walk(20, 50) })).body).toEqual({ success: true, added: 10, duplicates: 10 });
    const pts = listDocs(`trips/${id}/points`).map((d) => d.data);
    expect(pts).toHaveLength(70);
    expect(new Set(pts.map((p) => p.timestamp)).size).toBe(70);
    expect(pts.map((p) => p.seq).sort((a, b) => a - b)).toEqual(Array.from({ length: 70 }, (_, i) => i + 1));
    expect(readDoc(`trips/${id}`)!.pointCount).toBe(70);
    const end = await as("mom").post(`/v1/trip/${id}/end`);
    expect(end.body.pointCount).toBe(70);
  });

  it("points outside the trip's 12 h window are rejected and counted", async () => {
    const id = await startTrip(HOUR);
    const tooLate = walk(2, 0, Date.now() + 12 * HOUR);
    const res = await as("mom").post(`/v1/trip/${id}/points`, { points: [...walk(2), ...tooLate, { latitude: 99, longitude: 0 }] });
    expect(res.body).toEqual({ success: true, added: 2, rejected: 3 });
    expect((await as("mom").post(`/v1/trip/${id}/points`, { points: tooLate })).status).toBe(400);
  });

  it("a cancelled trip takes nothing (409)", async () => {
    const id = await startTrip();
    await as("mom").post(`/v1/trip/${id}/cancel`);
    const res = await as("mom").post(`/v1/trip/${id}/points`, { points: walk(2) });
    expect(res.status).toBe(409);
    expect(res.body.status).toBe("cancelled");
  });

  it("activities are stored in the shared vocabulary", async () => {
    const id = await startTrip();
    await as("mom").post(`/v1/trip/${id}/points`, { points: [
      ...walk(1, 0, undefined, { activityType: "Automotive!!" }), ...walk(1, 1, undefined, { activityType: "driving" }),
      ...walk(1, 2, undefined, { activityType: "飞行" }), ...walk(1, 3)] });
    expect(listDocs(`trips/${id}/points`).map((d) => d.data.activityType).sort()).toEqual(["automotive", "unknown", "unknown", null].sort());
  });
});

// ---------------------------------------------------------------------------
describe("POST /:id/end", () => {
  it("totals from the points: distance, duration first → last point, mode", async () => {
    const id = await startTrip(2 * HOUR);
    // 72 points over 710 s, all sent in one batch at the end
    const pts = walk(72, 0, Date.now() - 90 * MIN);
    await as("mom").post(`/v1/trip/${id}/points`, { points: pts });
    const end = await as("mom").post(`/v1/trip/${id}/end`);
    expect(end.status).toBe(200);
    expect(end.body).toMatchObject({ tripId: id, pointCount: 72, durationSeconds: 710, primaryTransportMode: "walking", transportMode: "walking" });
    expect(end.body.totalDistanceMeters).toBeGreaterThan(640);
    expect(end.body.totalDistanceMeters).toBeLessThan(690);
    expect(readDoc(`trips/${id}`)).toMatchObject({ status: "completed", durationSeconds: 710, primaryTransportMode: "walking" });
  });

  it("a city drive at ~45 km/h is driving (automotive), standing still is stationary", async () => {
    const drive = await startTrip();
    await as("mom").post(`/v1/trip/${drive}/points`, { points: Array.from({ length: 60 }, (_, i) => ({
      latitude: 31.23, longitude: 121.47 + i * 0.00131, accuracy: 5, speed: 12.5, timestamp: new Date(Date.now() - HOUR + i * 10_000).toISOString() })) });
    const d = await as("mom").post(`/v1/trip/${drive}/end`);
    expect(d.body.primaryTransportMode).toBe("driving");
    expect(readDoc(`trips/${drive}`)!.primaryTransportMode).toBe("automotive");

    const still = await startTrip();
    await as("mom").post(`/v1/trip/${still}/points`, { points: Array.from({ length: 30 }, (_, i) => ({
      latitude: 31.23 + (i % 3) * 0.00005, longitude: 121.47, accuracy: 10, speed: 0, timestamp: new Date(Date.now() - HOUR + i * 10_000).toISOString() })) });
    const s = await as("mom").post(`/v1/trip/${still}/end`);
    expect(s.body).toMatchObject({ totalDistanceMeters: 0, primaryTransportMode: "stationary" });

    const empty = await startTrip(10 * MIN);
    const e = await as("mom").post(`/v1/trip/${empty}/end`);
    expect(e.body.primaryTransportMode).toBeNull();
    expect(e.body.durationSeconds).toBeGreaterThanOrEqual(599);
  });

  it("ending twice answers the same totals (a retried request)", async () => {
    const id = await startTrip();
    await as("mom").post(`/v1/trip/${id}/points`, { points: walk(10) });
    const first = await as("mom").post(`/v1/trip/${id}/end`);
    const again = await as("mom").post(`/v1/trip/${id}/end`);
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ ...first.body, alreadyEnded: true });
  });

  it("unknown, someone else's, cancelled", async () => {
    const id = await startTrip();
    expect((await as("mom").post("/v1/trip/nope/end")).status).toBe(404);
    expect((await as("sarah").post(`/v1/trip/${id}/end`)).status).toBe(404);
    await as("mom").post(`/v1/trip/${id}/cancel`);
    expect((await as("mom").post(`/v1/trip/${id}/end`)).status).toBe(409);
  });

  it("stop during an upload: whichever lands first, the totals match the points stored", async () => {
    for (let k = 0; k < 6; k++) {
      const id = await startTrip();
      await as("mom").post(`/v1/trip/${id}/points`, { points: walk(30, 0) });
      const [p, e] = await Promise.all([
        as("mom").post(`/v1/trip/${id}/points`, { points: walk(100, 30) }),
        as("mom").post(`/v1/trip/${id}/end`),
      ]);
      expect(p.status).toBe(200);
      expect(e.status).toBe(200);
      const trip = readDoc(`trips/${id}`)!;
      const stored = listDocs(`trips/${id}/points`).length;
      expect(stored).toBe(130);
      expect(trip.status).toBe("completed");
      // Summed again over all 130 if the batch landed after the end
      expect(trip.track.usable).toBe(130);
      expect(trip.totalDistanceMeters).toBeGreaterThan(1150);
      expect(trip.durationSeconds).toBe(1290);
    }
  });

  it("five /end at once: one closes the trip (and clears the guardians' card once), the rest answer its totals", async () => {
    const id = await startTrip(HOUR, { destination: { name: "Park" }, shareWithGuardians: true });
    await as("mom").post(`/v1/trip/${id}/points`, { points: walk(20) });
    const share = require("../services/tripShare");
    const closed = jest.spyOn(share, "afterTripClosed");
    const all = await Promise.all(Array.from({ length: 5 }, () => as("mom").post(`/v1/trip/${id}/end`)));
    expect(all.map((r) => r.status)).toEqual([200, 200, 200, 200, 200]);
    expect(all.filter((r) => r.body.alreadyEnded).length).toBe(4);
    expect(new Set(all.map((r) => r.body.totalDistanceMeters)).size).toBe(1);
    expect(closed).toHaveBeenCalledTimes(1);
    closed.mockRestore();
  });

  it("transaction contention: 503 with Retry-After (the phone keeps the points and retries)", async () => {
    const id = await startTrip();
    const spy = jest.spyOn(fakeDb, "runTransaction").mockRejectedValueOnce(
      Object.assign(new Error("10 ABORTED: Too much contention on these documents"), { code: 10 }));
    const res = await as("mom").post(`/v1/trip/${id}/points`, { points: walk(5) });
    expect(res.status).toBe(503);
    expect(res.headers["retry-after"]).toBe("2");
    expect(res.body.retryable).toBe(true);
    spy.mockRestore();
    expect((await as("mom").post(`/v1/trip/${id}/points`, { points: walk(5) })).body).toMatchObject({ added: 5 });
  });

  it("a late batch for an ended trip is taken (its own time span) and the totals summed again", async () => {
    const id = await startTrip();
    await as("mom").post(`/v1/trip/${id}/points`, { points: walk(30, 0) });
    const end = await as("mom").post(`/v1/trip/${id}/end`);
    const late = await as("mom").post(`/v1/trip/${id}/points`, { points: walk(30, 30) });
    expect(late.body).toMatchObject({ added: 30 });
    const trip = readDoc(`trips/${id}`)!;
    expect(trip.totalDistanceMeters).toBeGreaterThan(end.body.totalDistanceMeters * 1.8);
    expect(trip.durationSeconds).toBe(590);
    // More than 12 h after its first point: rejected
    const after = await as("mom").post(`/v1/trip/${id}/points`, { points: walk(2, 0, BASE + 13 * HOUR) });
    expect(after.status).toBe(400);
  });

  it("the window follows the phone's clock (a phone 2 h behind still records)", async () => {
    const id = await startTrip(10 * MIN);
    const res = await as("mom").post(`/v1/trip/${id}/points`, { points: walk(10, 0, Date.now() - 2 * HOUR - 10 * MIN) });
    expect(res.body).toMatchObject({ added: 10 });
    expect(readDoc(`trips/${id}`)!.firstPointAt).toBe(walk(1, 0, Date.now() - 2 * HOUR - 10 * MIN)[0].timestamp.slice(0, 16) + readDoc(`trips/${id}`)!.firstPointAt.slice(16));
  });
});

// ---------------------------------------------------------------------------
describe("POST /:id/cancel", () => {
  it("only a recording trip; an ended one is deleted instead", async () => {
    const id = await startTrip();
    expect((await as("mom").post(`/v1/trip/${id}/cancel`)).status).toBe(200);
    expect(readDoc(`trips/${id}`)!.status).toBe("cancelled");
    expect((await as("mom").post(`/v1/trip/${id}/cancel`)).status).toBe(200);

    const done = await startTrip();
    await as("mom").post(`/v1/trip/${done}/end`);
    expect((await as("mom").post(`/v1/trip/${done}/cancel`)).status).toBe(409);
    expect(readDoc(`trips/${done}`)!.status).toBe("completed");
    expect((await as("sarah").post(`/v1/trip/${done}/cancel`)).status).toBe(404);
  });
});

// ---------------------------------------------------------------------------
describe("server close after 12.5 h", () => {
  it("closes trips left recording, with their totals; fresh ones stay; the guardians' card drops it", async () => {
    const t0 = Date.now() - 13 * HOUR;
    const old = await startTrip(0, { destination: { name: "Park" }, shareWithGuardians: true });
    await as("mom").post(`/v1/trip/${old}/points`, { points: walk(20, 0, t0) });
    // …and then nothing more from the phone for 13 h
    seed(`trips/${old}`, { ...readDoc(`trips/${old}`), startTime: ts(t0) });
    const fresh = await startTrip(HOUR);
    expect(readDoc("user_telemetry/mom")!.activeTrip.tripId).toBe(old);

    const stats = await runTripAutoClose();
    expect(stats).toMatchObject({ ended: 1 });
    const t = readDoc(`trips/${old}`)!;
    expect(t).toMatchObject({ status: "completed", closedBy: "server", durationSeconds: 190 });
    expect(t.endTime.toMillis()).toBe(Date.parse(walk(1, 19, t0)[0].timestamp));
    expect(t.totalDistanceMeters).toBeGreaterThan(150);
    expect(readDoc(`trips/${fresh}`)!.status).toBe("recording");
    expect(readDoc("user_telemetry/mom")!.activeTrip).toBeNull();
    expect(AUTO_CLOSE_AFTER_MS).toBe(12.5 * HOUR);
  });

  it("the late check takes a deadline and closes stale trips with the time left", async () => {
    const t0 = Date.now() - 14 * HOUR;
    const id = await startTrip(0);
    await as("mom").post(`/v1/trip/${id}/points`, { points: walk(5, 0, t0) });
    seed(`trips/${id}`, { ...readDoc(`trips/${id}`), startTime: ts(t0) });
    // No time left: nothing done
    const none = await runTripLateCheck(new Date(), { deadlineMs: Date.now() - 1 });
    expect(readDoc(`trips/${id}`)!.status).toBe("recording");
    expect(none.autoClose_ended ?? 0).toBe(0);
    const stats = await runTripLateCheck(new Date(), { deadlineMs: Date.now() + 30_000 });
    expect(stats.autoClose_ended).toBe(1);
    expect(readDoc(`trips/${id}`)!.status).toBe("completed");
  });

  it("an upload to a trip left recording past 12.5 h closes it, with that batch counted", async () => {
    const t0 = Date.now() - 20 * HOUR;
    const id = await startTrip(20 * HOUR);
    const res = await as("mom").post(`/v1/trip/${id}/points`, { points: walk(30, 0, t0) });
    expect(res.body).toMatchObject({ added: 30 });
    expect(readDoc(`trips/${id}`)).toMatchObject({ status: "completed", closedBy: "server", durationSeconds: 290 });
  });
});

// ---------------------------------------------------------------------------
describe("GET /list", () => {
  it("own trips with the person's zone; older apps' mode words; cancelled left out", async () => {
    seed("trips/a", { userId: "mom", source: "manual", status: "completed", startTime: ts(Date.now() - 3 * HOUR),
      endTime: ts(Date.now() - 2 * HOUR), primaryTransportMode: "automotive", totalDistanceMeters: 9000, pointCount: 50, durationSeconds: 3600 });
    seed("trips/b", { userId: "mom", source: "manual", status: "cancelled", startTime: ts(Date.now() - HOUR) });
    const res = await as("mom").get("/v1/trip/list");
    expect(res.status).toBe(200);
    expect(res.body.trips).toHaveLength(1);
    expect(res.body.trips[0]).toMatchObject({ id: "a", primaryTransportMode: "driving", transportMode: "automotive", timeZone: "Asia/Shanghai" });
  });

  it("a trip crossing midnight is in both days (overlap, not start)", async () => {
    // 23:00 → 03:00 Shanghai = 15:00Z → 19:00Z
    seed("trips/night", { userId: "mom", source: "manual", status: "completed",
      startTime: ts("2026-12-02T15:00:00Z"), endTime: ts("2026-12-02T19:00:00Z") });
    seed("trips/edge", { userId: "mom", source: "manual", status: "completed",
      startTime: ts("2026-12-02T14:00:00Z"), endTime: ts("2026-12-02T16:00:00Z") });
    const day = (d: string) => as("mom").get(`/v1/trip/list?from=${d}T00:00:00%2B08:00&to=${d}T23:59:59.999%2B08:00`);
    const dec2 = (await day("2026-12-02")).body.trips.map((t: any) => t.id).sort();
    const dec3 = (await day("2026-12-03")).body.trips.map((t: any) => t.id).sort();
    expect(dec2).toEqual(["edge", "night"]);
    expect(dec3).toEqual(["night"]);
    // A trip that ended exactly when the window starts belongs to the day before
    const at = (await as("mom").get("/v1/trip/list?from=2026-12-02T16:00:00Z&to=2026-12-02T17:00:00Z")).body.trips.map((t: any) => t.id);
    expect(at).toEqual(["night"]);
    expect((await as("mom").get("/v1/trip/list?from=2026-12-02T16:00:00Z&to=2026-12-02T16:00:00Z")).status).toBe(400);
  });

  it("guardians: only with an active link that shows location, not while paused", async () => {
    seed("trips/a", { userId: "mom", source: "manual", status: "completed", startTime: ts(Date.now() - 3 * HOUR), endTime: ts(Date.now() - 2 * HOUR) });
    expect((await as("sarah").get("/v1/trip/list?userId=mom")).status).toBe(200);
    expect((await as("lily").get("/v1/trip/list?userId=mom")).status).toBe(403);
    expect((await as("kevin").get("/v1/trip/list?userId=mom")).status).toBe(403);
    expect((await as("mallory").get("/v1/trip/list?userId=mom")).status).toBe(403);
    seed("user_telemetry/mom", { trackingPaused: true, trackingPausedUntil: ts(Date.now() + HOUR) });
    expect((await as("sarah").get("/v1/trip/list?userId=mom")).status).toBe(403);
    // An expired pause no longer counts
    seed("user_telemetry/mom", { trackingPaused: true, trackingPausedUntil: ts(Date.now() - MIN) });
    expect((await as("sarah").get("/v1/trip/list?userId=mom")).status).toBe(200);
  });
});

// ---------------------------------------------------------------------------
describe("GET /:id and /:id/export: who may read", () => {
  it("owner and Sarah; not Lily, Kevin or a stranger; nobody else while paused; a cancelled trip only the owner", async () => {
    const id = await startTrip();
    await as("mom").post(`/v1/trip/${id}/points`, { points: walk(10) });
    for (const [uid, status] of [["mom", 200], ["sarah", 200], ["lily", 403], ["kevin", 403], ["mallory", 403]] as const) {
      expect([(await as(uid).get(`/v1/trip/${id}`)).status, (await as(uid).get(`/v1/trip/${id}/export`)).status]).toEqual([status, status]);
    }
    const detail = await as("sarah").get(`/v1/trip/${id}`);
    expect(detail.body.trip.timeZone).toBe("Asia/Shanghai");

    seed("user_telemetry/mom", { trackingPaused: true, trackingPausedUntil: ts(Date.now() + HOUR) });
    expect((await as("sarah").get(`/v1/trip/${id}`)).status).toBe(403);
    expect((await as("sarah").get(`/v1/trip/${id}/export`)).status).toBe(403);
    expect((await as("mom").get(`/v1/trip/${id}`)).status).toBe(200);
    seed("user_telemetry/mom", { trackingPaused: false, trackingPausedUntil: null });

    await as("mom").post(`/v1/trip/${id}/cancel`);
    expect((await as("sarah").get(`/v1/trip/${id}`)).status).toBe(403);
    expect((await as("sarah").get(`/v1/trip/${id}/export`)).status).toBe(403);
    expect((await as("mom").get(`/v1/trip/${id}`)).status).toBe(200);
  });

  it("?maxPoints keeps a detour (Douglas-Peucker)", async () => {
    const id = await startTrip(2 * HOUR);
    const w = walk(400, 0, Date.now() - 2 * HOUR);
    for (let k = 195; k <= 205; k++) w[k] = { ...w[k], latitude: 31.23 + (6 - Math.abs(200 - k)) * 0.003 };
    for (let i = 0; i < 400; i += 100) await as("mom").post(`/v1/trip/${id}/points`, { points: w.slice(i, i + 100) });
    const thin = (await as("mom").get(`/v1/trip/${id}?maxPoints=20`)).body.points;
    expect(thin).toHaveLength(20);
    expect(Math.max(...thin.map((p: any) => p.latitude))).toBeCloseTo(31.248, 6);
  });
});

// ---------------------------------------------------------------------------
describe("reading long trips", () => {
  it("full reads are paged; ?maxPoints on an ended trip answers from the stored line without reading points", async () => {
    const id = await startTrip(5 * HOUR);
    const n = POINT_PAGE + 300;
    const pts = walk(n, 0, Date.now() - 5 * HOUR);
    for (let i = 0; i < n; i += 100) await as("mom").post(`/v1/trip/${id}/points`, { points: pts.slice(i, i + 100) });
    queryLog.length = 0;
    const full = await as("mom").get(`/v1/trip/${id}`);
    expect(full.body.points).toHaveLength(n);
    expect(queryLog.filter((c) => c.endsWith("/points"))).toHaveLength(2); // two pages
    await as("mom").post(`/v1/trip/${id}/end`);

    // First thinned view makes the line (one paged read), later ones read no points
    const first = await as("sarah").get(`/v1/trip/${id}?maxPoints=200`);
    expect(first.body.points).toHaveLength(200);
    expect(readDoc(`trips/${id}`)!.polyline).toHaveLength(1000);
    queryLog.length = 0;
    const again = await as("sarah").get(`/v1/trip/${id}?maxPoints=300`);
    expect(again.body.points).toHaveLength(300);
    expect(again.body.latestSeq).toBe(n);
    expect(again.body.latestPointAt).toBe(pts[n - 1].timestamp);
    const gpx = await as("sarah").get(`/v1/trip/${id}/export?maxPoints=50`);
    expect((gpx.text.match(/<trkpt/g) ?? []).length).toBe(50);
    expect(queryLog.filter((c) => c.endsWith("/points"))).toHaveLength(0);
    // More than the line holds: every point is read again
    expect((await as("sarah").get(`/v1/trip/${id}?maxPoints=5000`)).body.points).toHaveLength(n);
  });
});

describe("GET /:id/export (GPX)", () => {
  const parse = (xml: string) => {
    expect(XMLValidator.validate(xml)).toBe(true);
    // eslint-disable-next-line no-control-regex
    expect(xml).not.toMatch(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/);
    return new XMLParser({ ignoreAttributes: false, isArray: (n) => ["trk", "trkseg", "trkpt", "wpt"].includes(n) }).parse(xml);
  };

  it("valid GPX 1.1: namespace, speed in an extension, a new segment after a gap", async () => {
    const id = await startTrip(2 * HOUR);
    const t0 = Date.now() - 2 * HOUR;
    await as("mom").post(`/v1/trip/${id}/points`, { points: [...walk(5, 0, t0), ...walk(5, 60, t0)] }); // 10 min gap
    const res = await as("mom").get(`/v1/trip/${id}/export`);
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toMatch(/application\/gpx\+xml/);
    const doc = parse(res.text);
    expect(doc.gpx["@_xmlns"]).toBe("http://www.topografix.com/GPX/1/1");
    expect(doc.gpx["@_version"]).toBe("1.1");
    expect(doc.gpx.trk[0].trkseg).toHaveLength(2);
    expect(doc.gpx.trk[0].trkseg[0].trkpt).toHaveLength(5);
    expect(doc.gpx.trk[0].trkseg[0].trkpt[0].extensions["gpxtpx:TrackPointExtension"]["gpxtpx:speed"]).toBe(1);
    expect(res.text).not.toMatch(/<speed>/);
  });

  it("the file is named with the person's local date (01:00 in Shanghai is the next day)", async () => {
    const id = await startTrip();
    seed(`trips/${id}`, { ...readDoc(`trips/${id}`), startTime: ts("2026-12-08T17:00:00Z") });
    const res = await as("mom").get(`/v1/trip/${id}/export`);
    expect(res.headers["content-disposition"]).toBe('attachment; filename="trip-2026-12-09.gpx"');
  });

  it("an automatic ride with a hostile place name stays well-formed", async () => {
    seed("trips/auto_r1", { userId: "mom", source: "auto", kind: "ride", status: "completed",
      startTime: ts("2026-12-08T04:00:00Z"), endTime: ts("2026-12-08T04:20:00Z"),
      exit: { latitude: 31.21, longitude: 121.41, accuracy: 10, time: ts("2026-12-08T04:20:00Z"), precision: "precise",
        confidence: "high", placeName: "Joe's <b>&</b> \"Bar\"]]></name><wpt lat=\"0\" lon=\"0\"/>\u0001\u000b" } });
    seed("trips/auto_r1/points/p000", { latitude: 31.2, longitude: 121.4, timestamp: "2026-12-08T04:00:00.000Z", speed: 9 });
    const res = await as("mom").get("/v1/trip/auto_r1/export");
    const doc = parse(res.text);
    expect(doc.gpx.wpt).toHaveLength(1);
    expect(doc.gpx.wpt[0].name).toBe("Got out 12:20");
    expect(doc.gpx.wpt[0].desc).toBe("Joe's <b>&</b> \"Bar\"]]></name><wpt lat=\"0\" lon=\"0\"/>");
    expect(doc.gpx.trk[0].type).toBe("automotive");
    expect(res.headers["content-disposition"]).toBe('attachment; filename="ride-2026-12-08.gpx"');
  });
});

// ---------------------------------------------------------------------------
describe("shared-trip pushes", () => {
  it("a guardian the location is hidden from gets no place; the ETA in the guardian's zone, labelled", async () => {
    mockPushes.length = 0;
    const eta = Date.now() + HOUR;
    const res = await as("mom").post("/v1/trip/start", { destination: { name: "公园 Park" }, eta: new Date(eta).toISOString(), mode: "walk", shareWithGuardians: true });
    expect(res.body.guardiansNotified).toBe(2);
    const toLily = mockPushes.find((m) => m.to === "lily")!;
    const toSarah = mockPushes.find((m) => m.to === "sarah")!;
    expect(JSON.stringify(toLily)).not.toMatch(/公园|Park/);
    expect(toLily.data.destinationName).toBeUndefined();
    expect(toLily.body).toBe(`秀兰 is on the way, expected at ${etaText(eta, "Asia/Shanghai", "Asia/Shanghai")}`);
    expect(toSarah.data.destinationName).toBe("公园 Park");
    expect(toSarah.body).toContain("公园 Park");
    expect(toSarah.body).toContain(etaText(eta, "America/Toronto", "Asia/Shanghai"));
    expect(etaText(eta, "America/Toronto", "Asia/Shanghai")).toMatch(/ EST$/);

    // Arrival: Lily is told without the place
    mockPushes.length = 0;
    await as("mom").post(`/v1/trip/${res.body.tripId}/arrived`);
    expect(mockPushes.find((m) => m.to === "lily")!.body).toBe("秀兰 arrived at their destination");
    expect(mockPushes.find((m) => m.to === "sarah")!.body).toBe("秀兰 arrived at 公园 Park");
  });

  it("etaText: the guardian's clock, the zone named when it differs from the person's", () => {
    const at = Date.parse("2026-12-08T06:20:00Z");
    expect(etaText(at, "America/Toronto", "Asia/Shanghai")).toBe("01:20 EST");
    expect(etaText(at, "Asia/Shanghai", "Asia/Shanghai")).toBe("14:20");
    expect(etaText(at, undefined, "Asia/Shanghai")).toBe("14:20");
  });
});
