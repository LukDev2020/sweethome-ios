/**
 * API correctness and security (pre-launch audit 2026-12-04, package P3):
 *  - timeline: a guardian the person hid their location from sees no place names;
 *    a bad personId answers instead of hanging
 *  - location report / heartbeat: the fix keeps the phone's time, and a replayed
 *    older fix never overwrites a newer one
 *  - claim materials: a guardian can export the person's records (not their own)
 *  - insurance verify: no person id in the answer, report ids not derived from uids
 *  - safe-zone save: only your own zone
 *  - org roll call: counted once per member
 *  - Live Track points: unusable points are not stored; /end never yields NaN;
 *    /list from/to
 *
 * Mom is looked after by Sarah (may see location) and Lily (location hidden);
 * Mallory is a stranger.
 */
jest.mock("firebase-admin", () => require("./helpers/fakeAdmin").fakeAdminModule);
jest.mock("firebase-admin/firestore", () => require("./helpers/fakeAdmin").fakeFirestoreSubmodule);
jest.mock("@google-cloud/bigquery", () => ({
  BigQuery: jest.fn().mockImplementation(() => ({
    query: jest.fn(async () => [[]]),
    dataset: () => ({ table: () => ({ insert: jest.fn(async () => undefined) }) }),
  })),
}));
jest.mock("../services/bigquery", () => ({
  ...jest.requireActual("../services/bigquery"),
  insertHeartbeat: jest.fn(async () => undefined),
  insertLocationReport: jest.fn(async () => undefined),
  insertCheckin: jest.fn(async () => undefined),
  insertConsentAudit: jest.fn(async () => undefined),
}));
jest.mock("../services/geocoding", () => ({ reverseGeocode: jest.fn(async () => null) }));
// The plan gate is tested elsewhere (payment tests); here every caller may export
jest.mock("../middleware/subscription", () => ({
  requireFeature: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));

import express from "express";
import request from "supertest";
import { resetFakeAdmin, seed, readDoc, listDocs, tokenFor, ts } from "./helpers/fakeAdmin";
import { fixTime } from "../routes/telemetry";
import { cleanTripPoint } from "../routes/trip";
import { withoutPlaces } from "../services/timelinePrivacy";

const app = express();
app.use(express.json());
app.use("/v1/timeline", require("../routes/timeline").default);
app.use("/v1/insurance", require("../routes/insurance").default);
app.use("/v1/safe-zone", require("../routes/safezone").default);
app.use("/v1/org", require("../routes/organization").default);
app.use("/v1/trip", require("../routes/trip").default);
app.use("/v1", require("../routes/telemetry").default);

const as = (uid: string) => ({
  get: (p: string) => request(app).get(p).set("Authorization", `Bearer ${tokenFor(uid)}`),
  post: (p: string, body: object = {}) =>
    request(app).post(p).set("Authorization", `Bearer ${tokenFor(uid)}`).send(body),
});

const MIN = 60_000;
const HOUR = 60 * MIN;

function family() {
  seed("users/mom", { displayName: "Mom", role: "protected" });
  seed("users/sarah", { displayName: "Sarah", role: "guardian" });
  seed("users/lily", { displayName: "Lily", role: "guardian" });
  seed("users/mallory", { displayName: "Mallory", role: "guardian" });
  seed("guardian_links/sarah_mom", {
    guardianId: "sarah", protectedPersonId: "mom", status: "active", permissions: { canSeeLocation: true },
  });
  seed("guardian_links/lily_mom", {
    guardianId: "lily", protectedPersonId: "mom", status: "active", permissions: { canSeeLocation: false },
  });
}

beforeEach(() => {
  resetFakeAdmin();
  family();
});

// ---------------------------------------------------------------------------
describe("GET /v1/timeline?personId=", () => {
  beforeEach(() => {
    const at = (m: number) => ts(Date.now() - m * MIN);
    seed("timeline_entries/a", { userId: "mom", type: "arrivalReport", description: "已安全到达「Toronto General Hospital」", detail: null, timestamp: at(1) });
    seed("timeline_entries/b", { userId: "mom", type: "homeTimerExpired", description: "回家计时器已超时", detail: "12 Elm St", timestamp: at(2) });
    seed("timeline_entries/c", { userId: "mom", type: "itineraryAdded", description: "添加了航班：Toronto → Shanghai", detail: "AC025", timestamp: at(3) });
    seed("timeline_entries/d", { userId: "mom", type: "sosTriggered", description: "SOS triggered (button)", detail: null, timestamp: at(4) });
    seed("timeline_entries/e", { userId: "mom", type: "homeTimerSet", description: "设置了回家计时：去Mike家", detail: "2026-12-04T20:00:00.000Z", timestamp: at(5) });
  });

  test("a guardian who may see location gets the places", async () => {
    const res = await as("sarah").get("/v1/timeline?personId=mom");
    expect(res.status).toBe(200);
    const byId = Object.fromEntries(res.body.entries.map((e: any) => [e.id, e]));
    expect(byId.a.description).toContain("Toronto General Hospital");
    expect(byId.b.detail).toBe("12 Elm St");
    expect(byId.c.detail).toBe("AC025");
  });

  test("a guardian the location is hidden from sees the events without places", async () => {
    const res = await as("lily").get("/v1/timeline?personId=mom");
    expect(res.status).toBe(200);
    expect(res.body.entries).toHaveLength(5);
    const text = JSON.stringify(res.body);
    for (const place of ["Toronto General", "12 Elm St", "Shanghai", "AC025", "Mike"]) {
      expect(text).not.toContain(place);
    }
    const byId = Object.fromEntries(res.body.entries.map((e: any) => [e.id, e]));
    expect(byId.a).toMatchObject({ type: "arrivalReport", description: "已安全到达", detail: null });
    expect(byId.d.description).toBe("SOS triggered (button)");
    // the deadline is not a place: kept
    expect(byId.e.detail).toBe("2026-12-04T20:00:00.000Z");
  });

  test("the person always sees their own places", async () => {
    const res = await as("mom").get("/v1/timeline");
    expect(JSON.stringify(res.body)).toContain("Toronto General Hospital");
  });

  test("a personId Firestore can't use as a document id is refused, not left hanging", async () => {
    const res = await as("sarah").get(`/v1/timeline?personId=${encodeURIComponent("mom/x")}`);
    expect(res.status).toBe(403);
  });

  test("strangers are refused", async () => {
    expect((await as("mallory").get("/v1/timeline?personId=mom")).status).toBe(403);
  });

  test("withoutPlaces leaves other entry types alone", () => {
    const e = { type: "checkIn", description: "报平安", detail: null };
    expect(withoutPlaces(e)).toBe(e);
  });
});

// ---------------------------------------------------------------------------
describe("location report / heartbeat timestamps", () => {
  const report = (minutesAgo: number, lat = 43.65, extra: object = {}) => ({
    userId: "mom", latitude: lat, longitude: -79.38, accuracy: 10,
    timestamp: new Date(Date.now() - minutesAgo * MIN).toISOString(), ...extra,
  });
  const telemetry = () => readDoc("user_telemetry/mom")!;
  const resetTelemetry = () => seed("user_telemetry/mom", {});

  test("a late report keeps the time the fix was taken", async () => {
    const res = await as("mom").post("/v1/location/report", report(40));
    expect(res.status).toBe(200);
    const age = Date.now() - telemetry().locationTimestamp.toMillis();
    expect(age).toBeGreaterThan(39 * MIN);
    expect(age).toBeLessThan(41 * MIN);
  });

  test("a replayed older fix does not overwrite a newer one", async () => {
    await as("mom").post("/v1/location/report", report(1, 43.70));
    const res = await as("mom").post("/v1/location/report", report(30, 43.10));
    expect(res.status).toBe(200);
    expect(res.body.stale).toBe(true);
    expect(telemetry().latitude).toBe(43.70);
    expect(Date.now() - telemetry().locationTimestamp.toMillis()).toBeLessThan(2 * MIN);
  });

  test("a replayed older fix does not move an open SOS", async () => {
    seed("sos_events/s1", {
      protectedPersonId: "mom", escalationState: "initiated", triggeredAt: ts(Date.now() - 5 * MIN), resolvedAt: null,
      latitude: 43.60, longitude: -79.38, trail: [],
    });
    await as("mom").post("/v1/location/report", report(1, 43.70));
    expect(readDoc("sos_events/s1")!.latitude).toBe(43.70);
    await as("mom").post("/v1/location/report", report(30, 43.10));
    expect(readDoc("sos_events/s1")!.latitude).toBe(43.70);
    // even when user_telemetry has no fix to compare with
    resetTelemetry();
    await as("mom").post("/v1/location/report", report(30, 43.10));
    expect(readDoc("sos_events/s1")!.latitude).toBe(43.70);
  });

  test("a clock running ahead is clamped to now", async () => {
    await as("mom").post("/v1/location/report", report(-120));
    expect(telemetry().locationTimestamp.toMillis()).toBeLessThanOrEqual(Date.now());
  });

  test("no timestamp = arrival time; out-of-range coordinates are refused", async () => {
    await as("mom").post("/v1/location/report", { userId: "mom", latitude: 43.6, longitude: -79.4 });
    expect(Date.now() - telemetry().locationTimestamp.toMillis()).toBeLessThan(MIN);
    expect((await as("mom").post("/v1/location/report", { userId: "mom", latitude: 123, longitude: 0 })).status).toBe(400);
    expect((await as("mom").post("/v1/location/report", { userId: "mom", latitude: "43", longitude: 0 })).status).toBe(400);
  });

  test("heartbeat: its position is only a fallback until the first report; battery and lastHeartbeat always", async () => {
    await as("mom").post("/v1/heartbeat", {
      userId: "mom", timestamp: new Date().toISOString(), latitude: 43.50, longitude: -79.38,
    });
    expect(telemetry().latitude).toBe(43.50);
    expect(telemetry().fixAt).toBeUndefined();

    await as("mom").post("/v1/location/report", report(1, 43.70));
    const res = await as("mom").post("/v1/heartbeat", {
      userId: "mom", timestamp: new Date().toISOString(),
      latitude: 43.10, longitude: -79.38, accuracy: 5, batteryLevel: 0.42,
    });
    expect(res.status).toBe(200);
    expect(telemetry()).toMatchObject({ latitude: 43.70, batteryLevel: 0.42 });
    expect(Date.now() - telemetry().lastHeartbeat.toMillis()).toBeLessThan(MIN);
  });

  test("heartbeat at T, then the report for the same fix (taken at T-1s) during an SOS: both move", async () => {
    seed("sos_events/s1", {
      protectedPersonId: "mom", escalationState: "initiated", triggeredAt: ts(Date.now() - 5 * MIN), resolvedAt: null,
      latitude: 43.60, longitude: -79.38, trail: [],
    });
    await as("mom").post("/v1/location/report", report(2, 43.61));
    const t = Date.now();
    await as("mom").post("/v1/heartbeat", {
      userId: "mom", timestamp: new Date(t).toISOString(), latitude: 43.65, longitude: -79.38, batteryLevel: 0.5,
    });
    const res = await as("mom").post("/v1/location/report", {
      userId: "mom", latitude: 43.65, longitude: -79.38, accuracy: 10, timestamp: new Date(t - 1000).toISOString(),
    });
    expect(res.status).toBe(200);
    expect(res.body.stale).toBeUndefined();
    expect(telemetry().latitude).toBe(43.65);
    const sos = readDoc("sos_events/s1")!;
    expect(sos.latitude).toBe(43.65);
    expect(sos.trail.map((p: any) => p.latitude)).toEqual([43.61, 43.65]);
  });

  test("a phone whose clock runs behind the server is not locked out by values stored before fixAt", async () => {
    // written by the previous release with server time
    seed("user_telemetry/mom", { latitude: 43.0, longitude: -79.0, locationTimestamp: ts(Date.now()) });
    seed("sos_events/s1", {
      protectedPersonId: "mom", escalationState: "initiated", triggeredAt: ts(Date.now() - 5 * MIN), resolvedAt: null,
      latitude: 43.0, longitude: -79.0, locationUpdatedAt: ts(Date.now()),
      trail: [{ latitude: 43.0, longitude: -79.0, at: new Date().toISOString() }],
    });
    const res = await as("mom").post("/v1/location/report", report(10, 43.2)); // clock 10 min behind
    expect(res.body.stale).toBeUndefined();
    expect(telemetry().latitude).toBe(43.2);
    expect(readDoc("sos_events/s1")!.latitude).toBe(43.2);
    // and the next fix from the same phone keeps following
    await as("mom").post("/v1/location/report", report(9, 43.3));
    expect(telemetry().latitude).toBe(43.3);
    expect(readDoc("sos_events/s1")!.latitude).toBe(43.3);
  });

  test("a report a few seconds older than the stored one (clock correction) is still applied", async () => {
    await as("mom").post("/v1/location/report", report(1, 43.70));
    const res = await as("mom").post("/v1/location/report", report(1.5, 43.71));
    expect(res.body.stale).toBeUndefined();
    expect(telemetry().latitude).toBe(43.71);
    // fixAt never moves back
    expect(Date.now() - telemetry().fixAt.toMillis()).toBeLessThan(1.2 * MIN);
  });

  test("batch: the newest point becomes the position, unless a newer fix exists", async () => {
    await as("mom").post("/v1/location/batch", { reports: [report(50, 43.1), report(10, 43.2), report(30, 43.3)] });
    expect(telemetry().latitude).toBe(43.2);
    await as("mom").post("/v1/location/report", report(1, 43.9));
    await as("mom").post("/v1/location/batch", { reports: [report(5, 43.4)] });
    expect(telemetry().latitude).toBe(43.9);
  });

  test("fixTime", () => {
    const now = Date.parse("2026-12-04T12:00:00Z");
    expect(fixTime("2026-12-04T11:00:00Z", now).toISOString()).toBe("2026-12-04T11:00:00.000Z");
    expect(fixTime("2026-12-04T13:00:00Z", now).getTime()).toBe(now);
    expect(fixTime("garbage", now).getTime()).toBe(now);
    expect(fixTime(undefined, now).getTime()).toBe(now);
    expect(fixTime({}, now).getTime()).toBe(now);
  });
});

// ---------------------------------------------------------------------------
describe("POST /v1/insurance/claim-materials", () => {
  const incident = Date.now() - 2 * HOUR;
  beforeEach(() => {
    seed("sos_events/s1", {
      protectedPersonId: "mom", triggeredAt: ts(incident), triggerMethod: "button", latitude: 43.65, longitude: -79.38,
    });
    seed("sos_events/s2", {
      protectedPersonId: "sarah", triggeredAt: ts(incident), triggerMethod: "button", latitude: 1, longitude: 1,
    });
    seed("timeline_entries/t1", {
      userId: "mom", type: "arrivalReport", description: "已安全到达「Toronto General Hospital」", timestamp: ts(incident + MIN),
    });
    seed("medical_cards/mom", { bloodType: "O+" });
  });
  const body = (extra: object = {}) => ({ incidentDate: new Date(incident).toISOString(), windowHours: 24, ...extra });

  test("a guardian exports the person's records, not their own", async () => {
    // The medical card needs the person's health permission (T3, healthPermissions.test.ts)
    seed("guardian_links/sarah_mom", {
      guardianId: "sarah", protectedPersonId: "mom", status: "active", permissions: { canSeeLocation: true, canSeeHealth: true },
    });
    const res = await as("sarah").post("/v1/insurance/claim-materials", body({ protectedPersonId: "mom" }));
    expect(res.status).toBe(200);
    expect(res.body.personName).toBe("Mom");
    expect(res.body.sosEvents).toHaveLength(1);
    expect(res.body.sosEvents[0].latitude).toBe(43.65);
    expect(res.body.medicalSnapshot.bloodType).toBe("O+");
    const meta = listDocs("claim_material_exports")[0].data;
    expect(meta).toMatchObject({ userId: "sarah", protectedPersonId: "mom" });
  });

  test("without protectedPersonId it is the caller's own export (unchanged)", async () => {
    const res = await as("mom").post("/v1/insurance/claim-materials", body());
    expect(res.status).toBe(200);
    expect(res.body.personName).toBe("Mom");
    expect(listDocs("claim_material_exports")[0].data.protectedPersonId).toBeUndefined();
  });

  test("a guardian without protectedPersonId gets their own records under their own name (what app builds up to 1.1 (71) send)", async () => {
    // Not refused: a guardian may also have their own SOS/check-ins, and refusing
    // would break every released build. The app has to send protectedPersonId
    // (iOS ClaimMaterialRequest, package P6); personName says whose export it is.
    const res = await as("sarah").post("/v1/insurance/claim-materials", body());
    expect(res.status).toBe(200);
    expect(res.body.personName).toBe("Sarah");
    expect(res.body.sosEvents).toEqual([expect.objectContaining({ latitude: 1 })]);
  });

  test("a guardian the location is hidden from gets no coordinates or places", async () => {
    const res = await as("lily").post("/v1/insurance/claim-materials", body({ protectedPersonId: "mom", includeLocation: true }));
    expect(res.status).toBe(200);
    expect(res.body.sosEvents[0].latitude).toBeNull();
    expect(JSON.stringify(res.body)).not.toContain("Toronto General");
  });

  test("strangers and bad input are refused", async () => {
    expect((await as("mallory").post("/v1/insurance/claim-materials", body({ protectedPersonId: "mom" }))).status).toBe(403);
    expect((await as("sarah").post("/v1/insurance/claim-materials", body({ protectedPersonId: "mom/x" }))).status).toBe(403);
    expect((await as("sarah").post("/v1/insurance/claim-materials", { incidentDate: "not a date" })).status).toBe(400);
    expect((await as("sarah").post("/v1/insurance/claim-materials", body({ windowHours: 10_000 }))).status).toBe(400);
  });
});

describe("insurance claim report + verify", () => {
  test("the report id is not derived from the uid, and verify does not reveal whose it is", async () => {
    const made = await as("mom").post("/v1/insurance/claim-report", { incidentDate: new Date().toISOString() });
    expect(made.status).toBe(200);
    expect(made.body.reportId).toMatch(/^RPT-[0-9A-F]{8}-\d+$/);
    expect(made.body.reportId).not.toContain("mom");
    const res = await as("mallory").get(`/v1/insurance/verify/${made.body.reportId}`);
    expect(res.status).toBe(200);
    expect(res.body.verified).toBe(true);
    expect(res.body.protectedPersonId).toBeUndefined();
    expect(JSON.stringify(res.body)).not.toContain("mom");
  });
});

// ---------------------------------------------------------------------------
describe("POST /v1/safe-zone/save", () => {
  const zone = { name: "Home", latitude: 43.65, longitude: -79.38, radius: 150 };

  test("create, then update your own zone", async () => {
    const created = await as("mom").post("/v1/safe-zone/save", zone);
    expect(created.status).toBe(200);
    const id = created.body.id;
    const updated = await as("mom").post("/v1/safe-zone/save", { ...zone, id, name: "New home" });
    expect(updated.status).toBe(200);
    expect(readDoc(`safe_zones/${id}`)).toMatchObject({ userId: "mom", name: "New home" });
    expect(readDoc(`safe_zones/${id}`)!.createdAt).toBeTruthy();
  });

  test("someone else's zone id can't be moved or taken over", async () => {
    const id = (await as("mom").post("/v1/safe-zone/save", zone)).body.id;
    const res = await as("mallory").post("/v1/safe-zone/save", { ...zone, id, latitude: 10, longitude: 10 });
    expect(res.status).toBe(404);
    expect(readDoc(`safe_zones/${id}`)).toMatchObject({ userId: "mom", latitude: 43.65 });
  });

  test("name and id are checked", async () => {
    expect((await as("mom").post("/v1/safe-zone/save", { ...zone, name: 42 })).status).toBe(400);
    expect((await as("mom").post("/v1/safe-zone/save", { ...zone, name: "x".repeat(101) })).status).toBe(400);
    expect((await as("mom").post("/v1/safe-zone/save", { ...zone, id: "a/b" })).status).toBe(400);
  });
});

// ---------------------------------------------------------------------------
describe("POST /v1/org/roll-call/respond", () => {
  beforeEach(() => {
    seed("org_alerts/al1", { orgId: "o1", confirmedCount: 0, sentCount: 2 });
    seed("org_roll_calls/r1", { alertId: "al1", userId: "mom", status: "pending" });
  });

  test("a member is counted once however often they answer", async () => {
    const first = await as("mom").post("/v1/org/roll-call/respond", { alertId: "al1" });
    const second = await as("mom").post("/v1/org/roll-call/respond", { alertId: "al1" });
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(second.body.alreadyConfirmed).toBe(true);
    // The alert document is no longer written per answer; the total is counted
    expect(readDoc("org_alerts/al1")!.confirmedCount).toBe(0);
    const { rollCallConfirmedCount } = require("../services/orgAlerts");
    expect(await rollCallConfirmedCount("al1")).toBe(1);
    expect(readDoc("org_roll_calls/r1")!.status).toBe("confirmed");
  });

  test("non-members and bad ids", async () => {
    expect((await as("mallory").post("/v1/org/roll-call/respond", { alertId: "al1" })).status).toBe(404);
    expect((await as("mom").post("/v1/org/roll-call/respond", { alertId: { x: 1 } })).status).toBe(400);
  });
});

// ---------------------------------------------------------------------------
describe("Live Track points", () => {
  beforeEach(() => {
    seed("trips/t1", {
      userId: "mom", source: "manual", status: "recording", startTime: ts(Date.now() - HOUR),
      endTime: null, pointCount: 0, segments: [],
    });
  });

  test("unusable points are skipped and counted; times are stored as ISO", async () => {
    const at = new Date(Date.now() - 30 * 60_000);
    at.setUTCMilliseconds(0);
    const res = await as("mom").post("/v1/trip/t1/points", {
      points: [
        { latitude: 43.65, longitude: -79.38, accuracy: 5, speed: 1.2, timestamp: at.toISOString().replace(".000Z", "Z") },
        { latitude: "43.6", longitude: -79.38 },
        { latitude: 95, longitude: -79.38 },
        { latitude: 43.66, longitude: -79.38, timestamp: "yesterday-ish" },
        { latitude: 43.66, longitude: -79.39, speed: -1, activityType: "walking" },
      ],
    });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ added: 2, rejected: 3 });
    const pts = listDocs("trips/t1/points").map((p) => p.data);
    expect(pts).toHaveLength(2);
    expect(pts[0].timestamp).toBe(at.toISOString());
    expect(pts[1].speed).toBeNull();
    expect(readDoc("trips/t1")!.pointCount).toBe(2);
  });

  test("a batch with no usable point is refused", async () => {
    const res = await as("mom").post("/v1/trip/t1/points", { points: [{ latitude: null, longitude: 1 }] });
    expect(res.status).toBe(400);
    expect(listDocs("trips/t1/points")).toHaveLength(0);
  });

  test("/end ignores points stored before validation (no NaN distance)", async () => {
    seed("trips/t1/points/p1", { latitude: 43.65, longitude: -79.38, timestamp: "2026-12-04T09:00:00.000Z" });
    seed("trips/t1/points/p2", { latitude: "bad", longitude: null, timestamp: "2026-12-04T09:00:30.000Z" });
    seed("trips/t1/points/p3", { latitude: 43.66, longitude: -79.38, timestamp: "2026-12-04T09:01:00.000Z" });
    const res = await as("mom").post("/v1/trip/t1/end");
    expect(res.status).toBe(200);
    expect(Number.isFinite(res.body.totalDistanceMeters)).toBe(true);
    expect(res.body.totalDistanceMeters).toBeGreaterThan(1000);
    expect(res.body.pointCount).toBe(2);
    expect(readDoc("trips/t1")!.totalDistanceMeters).toBe(res.body.totalDistanceMeters);
  });

  test("cleanTripPoint", () => {
    const now = "2026-12-04T12:00:00.000Z";
    expect(cleanTripPoint({ latitude: 1, longitude: 2 }, now)).toMatchObject({ timestamp: now, accuracy: 0, altitude: null });
    expect(cleanTripPoint({ latitude: 1, longitude: 200 }, now)).toBeNull();
    expect(cleanTripPoint(null, now)).toBeNull();
    // Activities are mapped to the shared vocabulary; anything else is "unknown"
    expect(cleanTripPoint({ latitude: 1, longitude: 2, activityType: "x".repeat(100) }, now)!.activityType).toBe("unknown");
    expect(cleanTripPoint({ latitude: 1, longitude: 2, activityType: "Automotive!!" }, now)!.activityType).toBe("unknown");
    expect(cleanTripPoint({ latitude: 1, longitude: 2, activityType: "飞行" }, now)!.activityType).toBe("unknown");
    expect(cleanTripPoint({ latitude: 1, longitude: 2, activityType: "Driving" }, now)!.activityType).toBe("automotive");
    expect(cleanTripPoint({ latitude: 1, longitude: 2 }, now)!.activityType).toBeNull();
  });
});

describe("GET /v1/trip/list from/to", () => {
  beforeEach(() => {
    for (let i = 0; i < 60; i++) {
      seed(`trips/new${i}`, {
        userId: "mom", source: "manual", status: "completed",
        startTime: ts(Date.now() - i * MIN), endTime: ts(Date.now() - i * MIN + 30_000),
      });
    }
    seed("trips/old", {
      userId: "mom", source: "manual", status: "completed",
      startTime: ts(Date.now() - 5 * 24 * HOUR), endTime: ts(Date.now() - 5 * 24 * HOUR + HOUR),
    });
  });

  test("an older day is reachable past the newest 50 trips", async () => {
    const all = await as("mom").get("/v1/trip/list");
    expect(all.body.trips).toHaveLength(50);
    expect(all.body.trips.map((t: any) => t.id)).not.toContain("old");

    const from = new Date(Date.now() - 6 * 24 * HOUR).toISOString();
    const to = new Date(Date.now() - 4 * 24 * HOUR).toISOString();
    const day = await as("mom").get(`/v1/trip/list?from=${from}&to=${to}`);
    expect(day.status).toBe(200);
    expect(day.body.trips.map((t: any) => t.id)).toEqual(["old"]);
  });

  test("a guardian gets the same range; bad ranges are refused", async () => {
    const from = new Date(Date.now() - 6 * 24 * HOUR).toISOString();
    expect((await as("sarah").get(`/v1/trip/list?userId=mom&from=${from}`)).body.trips).toHaveLength(50);
    expect((await as("mom").get("/v1/trip/list?from=nope")).status).toBe(400);
    const now = new Date().toISOString();
    expect((await as("mom").get(`/v1/trip/list?from=${now}&to=${from}`)).status).toBe(400);
  });
});
