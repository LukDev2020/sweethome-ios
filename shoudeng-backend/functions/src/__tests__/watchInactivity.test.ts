/**
 * Inactivity alerts + next stop (docs/design/inactivity-next-stop-api.md):
 *  - repeated offline alerts (+30 min, +4 h, +12 h, then every 24 h), stopped by an ack;
 *  - POST /v1/guardian/watch/:id/ack (guardians only) and the watch block of the list;
 *  - the inactivity state machine L1 → L2 → L3 on a fake clock (sleep window, SOS,
 *    rider on shift, ask-first 0, real activity only, "contacting", turned off);
 *  - activity from heartbeats, check-ins and moves;
 *  - shared trips: started / arrived / late (once), privacy, the crew's "on my way".
 */
jest.mock("firebase-admin", () => require("./helpers/fakeAdmin").fakeAdminModule);
jest.mock("firebase-admin/firestore", () => require("./helpers/fakeAdmin").fakeFirestoreSubmodule);
jest.mock("@google-cloud/bigquery", () => ({
  BigQuery: jest.fn().mockImplementation(() => ({
    query: jest.fn(async () => [[]]),
    dataset: () => ({ table: () => ({ insert: jest.fn(async () => undefined) }) }),
  })),
}));
jest.mock("../services/geocoding", () => ({
  ...jest.requireActual("../services/geocoding"),
  reverseGeocode: jest.fn(async () => null),
  countryCodeAt: jest.fn(() => null),
}));

/** Every alert push: recipient, label, data, text and aps */
const mockPushes: { to: string; label: string; data: Record<string, string>; title?: string; body?: string; aps: any }[] = [];
jest.mock("../services/push", () => ({
  ...jest.requireActual("../services/push"),
  sendPushToUser: jest.fn(async (to: string, msg: any, label: string) => {
    mockPushes.push({ to, label, data: msg.data ?? {}, title: msg.notification?.title, body: msg.notification?.body, aps: msg.aps });
    return { successCount: 1, failureCount: 0, allFailed: false, deviceCount: 1 };
  }),
}));

import express from "express";
import request from "supertest";
import { resetFakeAdmin, seed, readDoc, tokenFor, ts, sentMessages } from "./helpers/fakeAdmin";
import { runHeartbeatCheck } from "../scheduled/heartbeatCheck";
import { runInactivityCheck, planInactivity } from "../scheduled/inactivityCheck";
import { runTripLateCheck } from "../services/tripShare";
import {
  activityFields, addAwakeMs, offlineLevelFor, offlineLevelOffsetMs, guardianWatchSettingsOf, DEFAULT_GUARDIAN_WATCH,
} from "../services/watch";

const M = 60_000;
const H = 60 * M;

const app = express();
app.use(express.json());
app.use("/v1/guardian", require("../routes/guardian").default);
app.use("/v1/protected", require("../routes/protected").default);
app.use("/v1/trip", require("../routes/trip").default);
app.use("/v1/crew", require("../routes/crew").default);
app.use("/v1/device", require("../routes/device").default);
app.use("/v1/user", require("../routes/user").default);
app.use("/v1", require("../routes/telemetry").default);

const as = (uid: string) => ({
  get: (p: string) => request(app).get(p).set("Authorization", `Bearer ${tokenFor(uid)}`),
  post: (p: string, body: object = {}) => request(app).post(p).set("Authorization", `Bearer ${tokenFor(uid)}`).send(body),
  put: (p: string, body: object = {}) => request(app).put(p).set("Authorization", `Bearer ${tokenFor(uid)}`).send(body),
});

const pushes = (type?: string, to?: string) => mockPushes.filter((p) => (!type || p.data.type === type) && (!to || p.to === to));
const liveActivity = () => sentMessages.filter((m) => m.headers["apns-push-type"] === "liveactivity");

/** Mom (秀兰) is looked after by Sarah (思雅, Chinese) and Tom (English) */
function family(mom: Record<string, unknown> = {}) {
  seed("users/mom", { displayName: "秀兰", locale: "zh-Hans", timeZone: "UTC", ...mom });
  seed("users/sarah", { displayName: "思雅", locale: "zh-Hans", timeZone: "UTC" });
  seed("users/tom", { displayName: "Tom", locale: "en", timeZone: "UTC" });
  seed("guardian_links/sarah_mom", { guardianId: "sarah", protectedPersonId: "mom", status: "active" });
  seed("guardian_links/tom_mom", { guardianId: "tom", protectedPersonId: "mom", status: "active" });
}

beforeEach(() => {
  resetFakeAdmin();
  mockPushes.length = 0;
});

// ---------------------------------------------------------------------------
// Offline: repeated levels, stopped by an acknowledgement
// ---------------------------------------------------------------------------

describe("repeated offline alerts", () => {
  it("levels: 30 min, 4 h, 12 h, then every 24 h", () => {
    expect([1, 2, 3, 4, 5].map((l) => offlineLevelOffsetMs(l) / H)).toEqual([0.5, 4, 12, 36, 60]);
    expect(offlineLevelFor(30 * M)).toBe(0);
    expect(offlineLevelFor(31 * M)).toBe(1);
    expect(offlineLevelFor(4 * H + 1)).toBe(2);
    expect(offlineLevelFor(12 * H + 1)).toBe(3);
    expect(offlineLevelFor(36 * H)).toBe(3);
    expect(offlineLevelFor(36 * H + 1)).toBe(4);
    expect(offlineLevelFor(61 * H)).toBe(5);
  });

  it("tells every guardian again at each level, in their language, with no place", async () => {
    family();
    const last = Date.now() - 45 * M;
    seed("user_telemetry/mom", { lastHeartbeat: ts(last), heartbeatAlertDueAt: ts(last + 30 * M + 1), latitude: 31.2, longitude: 121.4 });
    const run = (afterLastMs: number) => runHeartbeatCheck(new Date(last + afterLastMs));

    await run(45 * M);
    expect(pushes("device_offline").map((p) => `${p.to}:${p.data.level}`).sort()).toEqual(["sarah:1", "tom:1"]);
    await run(2 * H);
    await run(3 * H);
    expect(pushes("device_offline")).toHaveLength(2);

    await run(4 * H + M);
    const l2 = pushes("device_offline", "sarah").find((p) => p.data.level === "2")!;
    expect(l2.body).toBe("秀兰的手机已经 4 小时没有连线（可能关机、没电、没网、开了飞行模式，或应用被强制退出、关闭了后台 App 刷新）");
    expect(l2.data).toMatchObject({ type: "device_offline", action: "device_offline", protectedId: "mom", hours: "4",
      offlineSince: new Date(last).toISOString() });
    expect(JSON.stringify(l2)).not.toMatch(/31\.2|121\.4/);
    expect(pushes("device_offline", "tom").find((p) => p.data.level === "2")!.body).toContain("has not connected for 4 hours");

    await run(12 * H + M);
    await run(36 * H + M);
    await run(60 * H + M);
    expect(pushes("device_offline", "sarah").map((p) => p.data.level)).toEqual(["1", "2", "3", "4", "5"]);
    expect(pushes("device_offline", "sarah")[3].body).toContain("36 小时");
  });

  it("a guardian's \"contacting\" stops further levels; a new silence starts over", async () => {
    family();
    const last = Date.now() - 5 * H;
    seed("user_telemetry/mom", { lastHeartbeat: ts(last), heartbeatAlertDueAt: ts(last + 30 * M + 1) });
    await runHeartbeatCheck(new Date());
    expect(pushes("device_offline")).toHaveLength(2);   // straight to level 2 (5 h silent)

    const res = await as("sarah").post("/v1/guardian/watch/mom/ack", { kind: "offline", action: "contacting" });
    expect(res.status).toBe(200);
    expect(res.body.attention).toMatchObject({ kind: "offline", action: "contacting", byName: "思雅" });
    expect(res.body.offlineSince).toBe(new Date(last).toISOString());
    // Tom hears who took it on; Sarah is not told about her own tap
    const ack = pushes("attention_ack");
    expect(ack.map((p) => p.to)).toEqual(["tom"]);
    expect(ack[0].data).toMatchObject({ type: "attention_ack", action: "attention_ack", protectedId: "mom", kind: "offline", ackAction: "contacting" });
    expect(ack[0].body).toBe("思雅 is contacting 秀兰");
    expect(readDoc("user_telemetry/mom")!.attentionByKind.offline).toMatchObject({ by: "sarah", period: new Date(last).toISOString() });

    const stats = await runHeartbeatCheck(new Date(last + 13 * H));
    expect(stats.acknowledged).toBe(1);
    expect(pushes("device_offline")).toHaveLength(2);

    // The phone comes back and goes silent again: a new period, alerts start over
    const again = Date.now();
    seed("user_telemetry/mom", { ...readDoc("user_telemetry/mom"), lastHeartbeat: ts(again), heartbeatAlertDueAt: ts(again + 30 * M + 1) });
    await runHeartbeatCheck(new Date(again + 31 * M));
    expect(pushes("device_offline").filter((p) => p.data.level === "1")).toHaveLength(2);
  });

  it("deviceOffline pref: off stops them; unset follows checkinOverdue", async () => {
    family();
    seed("users/sarah", { displayName: "思雅", locale: "zh-Hans", notificationPrefs: { checkinOverdue: false } });
    seed("users/tom", { displayName: "Tom", locale: "en", notificationPrefs: { checkinOverdue: false, deviceOffline: true } });
    const last = Date.now() - 45 * M;
    seed("user_telemetry/mom", { lastHeartbeat: ts(last), heartbeatAlertDueAt: ts(last + 30 * M + 1) });
    await runHeartbeatCheck(new Date());
    expect(pushes("device_offline").map((p) => p.to)).toEqual(["tom"]);

    const res = await as("tom").put("/v1/user/notification-preferences", { deviceOffline: false, inactivity: false, bogus: true });
    expect(res.status).toBe(200);
    expect(readDoc("users/tom")!.notificationPrefs).toEqual({ checkinOverdue: false, deviceOffline: false, inactivity: false });
  });
});

// ---------------------------------------------------------------------------
// Acknowledgement: guardians only
// ---------------------------------------------------------------------------

describe("POST /v1/guardian/watch/:id/ack", () => {
  it("only an active guardian may acknowledge; bad bodies are refused", async () => {
    family();
    seed("users/eve", { displayName: "Eve" });
    seed("guardian_links/ex_mom", { guardianId: "ex", protectedPersonId: "mom", status: "revoked" });
    seed("user_telemetry/mom", { lastHeartbeat: ts(Date.now() - 2 * H) });
    for (const uid of ["eve", "ex", "mom"]) {
      expect((await as(uid).post("/v1/guardian/watch/mom/ack", { kind: "offline", action: "safe" })).status).toBe(403);
    }
    expect((await as("sarah").post("/v1/guardian/watch/mom/ack", { kind: "everything", action: "safe" })).status).toBe(400);
    expect((await as("sarah").post("/v1/guardian/watch/mom/ack", { kind: "offline", action: "ignore" })).status).toBe(400);
    expect(readDoc("user_telemetry/mom")!.attention).toBeUndefined();
    expect(mockPushes).toHaveLength(0);
    expect((await as("eve").put("/v1/guardian/watch/mom/settings", { thresholdHours: 6 })).status).toBe(403);
    expect((await as("eve").get("/v1/guardian/watch/mom")).status).toBe(403);
  });

  it("\"safe\" on inactivity ends the episode, counts as activity and ends the lock-screen alerts", async () => {
    family();
    seed("live_activity_tokens/la1", { userId: "tom", kind: "guardianAlert", token: "aaaa", environment: "production" });
    seed("user_telemetry/mom", {
      lastHeartbeat: ts(Date.now()), activityReportedAt: ts(Date.now() - 48 * H),
      inactivity: { state: "alerted", episode: "ep1", since: "ep1", told: { sarah: 1 }, l2At: 1, l3At: null },
    });
    const res = await as("sarah").post("/v1/guardian/watch/mom/ack", { kind: "inactivity", action: "safe" });
    expect(res.status).toBe(200);
    const tel = readDoc("user_telemetry/mom")!;
    expect(tel.inactivity.state).toBe("ok");
    expect(tel.inactivitySafeAt).toBeDefined();
    expect(tel.attentionByKind.inactivity).toMatchObject({ action: "safe", period: "ep1" });
    expect(res.body.attention).toMatchObject({ kind: "inactivity", action: "safe", byName: "思雅" });
    expect(res.body.inactivity.state).toBe("ok");
    expect(pushes("attention_ack", "tom")[0].body).toBe("思雅 confirmed 秀兰 is safe");
    expect(liveActivity().map((m) => m.payload.aps.event)).toEqual(["end"]);
  });
});

// ---------------------------------------------------------------------------
// The watch block in the guardian's list
// ---------------------------------------------------------------------------

describe("watch status in GET /v1/guardian/protected-persons", () => {
  const watchOf = async (uid: string) =>
    (await as(uid).get("/v1/guardian/protected-persons")).body.find((p: any) => p.personId === "mom").watch;

  it("has the contract's shape; activity times only with the person's consent", async () => {
    family();
    const now = Date.now();
    seed("user_telemetry/mom", {
      lastHeartbeat: ts(now - 2 * H), lastActiveAt: ts(now - M), activitySource: "steps", lastRealActiveAt: ts(now - M),
    });
    const w = await watchOf("sarah");
    const midnight = Date.parse(new Date(now).toISOString().slice(0, 10) + "T00:00:00Z");
    expect(w).toEqual({
      lastHeartbeatAt: new Date(now - 2 * H).toISOString(),
      offlineSince: new Date(now - 2 * H).toISOString(),
      activeToday: now - M >= midnight,
      longInactive: false,
      inactivity: { state: "ok", since: null },
      attention: null,
      settings: { enabled: true, thresholdHours: 12, askFirstMinutes: 30, realActivityOnly: false },
      activeTrip: null,
    });
    expect("lastActiveAt" in w).toBe(false);
    expect("activitySource" in w).toBe(false);

    const put = await as("mom").put("/v1/protected/inactivity-settings", { shareActivityDetail: true, sleepStart: "22:30" });
    expect(put.body).toEqual({ enabled: true, sleepStart: "22:30", sleepEnd: "07:00", shareActivityDetail: true });
    expect((await as("mom").get("/v1/protected/inactivity-settings")).body.shareActivityDetail).toBe(true);
    expect((await as("mom").put("/v1/protected/inactivity-settings", { sleepEnd: "7am" })).status).toBe(400);
    const shared = await watchOf("sarah");
    expect(shared.lastActiveAt).toBe(new Date(now - M).toISOString());
    expect(shared.activitySource).toBe("steps");
  });

  it("guardian settings: saved per guardian, validated, returned", async () => {
    family();
    const res = await as("sarah").put("/v1/guardian/watch/mom/settings", { thresholdHours: 24, askFirstMinutes: 0, realActivityOnly: true });
    expect(res.status).toBe(200);
    expect(res.body.settings).toEqual({ enabled: true, thresholdHours: 24, askFirstMinutes: 0, realActivityOnly: true });
    expect((await watchOf("tom")).settings).toEqual(DEFAULT_GUARDIAN_WATCH);
    for (const bad of [{ thresholdHours: 5 }, { askFirstMinutes: 45 }, { enabled: "yes" }]) {
      expect((await as("sarah").put("/v1/guardian/watch/mom/settings", bad)).status).toBe(400);
    }
    expect(guardianWatchSettingsOf(readDoc("guardian_links/sarah_mom")).thresholdHours).toBe(24);
  });

  it("turned off by the person: state off, with their name", async () => {
    family({ inactivitySettings: { enabled: false } });
    expect((await watchOf("sarah")).inactivity).toEqual({ state: "off", since: null, turnedOffBy: "秀兰" });
  });

  it("a shared trip: coordinates only while location is shared and not paused", async () => {
    family();
    seed("guardian_links/tom_mom", { guardianId: "tom", protectedPersonId: "mom", status: "active", permissions: { canSeeLocation: false } });
    const now = Date.now();
    seed("user_telemetry/mom", {
      lastHeartbeat: ts(now),
      activeTrip: { tripId: "t1", destination: { name: "超市", address: null, latitude: 31.2, longitude: 121.4 },
        eta: ts(now + H), mode: "walk", startedAt: ts(now - 10 * M), arrivedAt: null },
    });
    const trip = (await watchOf("sarah")).activeTrip;
    expect(trip).toEqual({ tripId: "t1", destinationName: "超市", eta: new Date(now + H).toISOString(),
      startedAt: new Date(now - 10 * M).toISOString(), mode: "walk", arrivedAt: null, timeZone: "UTC", latitude: 31.2, longitude: 121.4 });
    // Location hidden from Tom: no coordinates and no place name (as the arrival push)
    const forTom = (await watchOf("tom")).activeTrip;
    expect(forTom).not.toHaveProperty("latitude");
    expect(forTom).toMatchObject({ tripId: "t1", destinationName: null, eta: new Date(now + H).toISOString() });
    // Paused: the place name stays (the trip was shared), coordinates go
    seed("user_telemetry/mom", { ...readDoc("user_telemetry/mom"), trackingPaused: true, trackingPausedUntil: ts(now + H) });
    const paused = (await watchOf("sarah")).activeTrip;
    expect(paused.destinationName).toBe("超市");
    expect(paused).not.toHaveProperty("latitude");
    expect(paused).not.toHaveProperty("longitude");
  });

  it("a shared trip left recording past 12.5 h is not shown", async () => {
    family();
    const now = Date.now();
    seed("user_telemetry/mom", {
      lastHeartbeat: ts(now),
      activeTrip: { tripId: "t1", destination: { name: "超市", address: null, latitude: 31.2, longitude: 121.4 },
        eta: ts(now - 20 * H), mode: "walking", startedAt: ts(now - 13 * H), arrivedAt: null },
    });
    expect((await watchOf("sarah")).activeTrip).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Activity sources
// ---------------------------------------------------------------------------

describe("activity from heartbeats, check-ins and moves", () => {
  it("heartbeat: lastActiveAt = max(stored, min(sent, now)); real sources also set lastRealActiveAt", async () => {
    family();
    const t = (ms: number) => new Date(ms).toISOString();
    const now = Date.now();
    await as("mom").post("/v1/heartbeat", { userId: "mom", timestamp: t(now), lastActiveAt: t(now + 3 * H), activitySource: "steps" });
    let tel = readDoc("user_telemetry/mom")!;
    expect(tel.lastActiveAt.toMillis()).toBeLessThanOrEqual(Date.now());
    expect(tel.lastActiveAt.toMillis()).toBeGreaterThanOrEqual(now);
    expect(tel).toMatchObject({ activitySource: "steps" });
    expect(tel.lastRealActiveAt.toMillis()).toBe(tel.lastActiveAt.toMillis());
    expect(tel.activityReportedAt).toBeDefined();
    expect(tel.inactivityDueAt).toBeDefined();   // the inactivity check now looks at her
    const before = tel.lastActiveAt.toMillis();
    // An older time never moves it back; an app tap is not real activity
    await as("mom").post("/v1/heartbeat", { userId: "mom", timestamp: t(now), lastActiveAt: t(now - H), activitySource: "app" });
    expect(readDoc("user_telemetry/mom")!.lastActiveAt.toMillis()).toBe(before);
    // Old apps: no fields, nothing changes
    await as("mom").post("/v1/heartbeat", { userId: "mom", timestamp: t(Date.now()) });
    tel = readDoc("user_telemetry/mom")!;
    expect(tel.lastActiveAt.toMillis()).toBe(before);
  });

  it("a check-in is activity of source \"checkin\", which real-activity-only guardians ignore", async () => {
    family();
    const real = Date.now() - 10 * H;
    seed("user_telemetry/mom", { lastRealActiveAt: ts(real), lastActiveAt: ts(real), activitySource: "steps", activityReportedAt: ts(real - H) });
    expect((await as("mom").post("/v1/checkin", { userId: "mom" })).status).toBe(200);
    const tel = readDoc("user_telemetry/mom")!;
    expect(tel.activitySource).toBe("checkin");
    expect(tel.lastActiveAt.toMillis()).toBeGreaterThan(real);
    expect(tel.lastRealActiveAt.toMillis()).toBe(real);
  });

  it("a location report 200 m from the last counted place is a \"move\"", async () => {
    family();
    const report = (lat: number) => as("mom").post("/v1/location/report", {
      userId: "mom", latitude: lat, longitude: 121.4, accuracy: 10, timestamp: new Date().toISOString(),
    });
    await report(31.2);
    expect(readDoc("user_telemetry/mom")).toMatchObject({ activityAnchorLat: 31.2 });
    expect(readDoc("user_telemetry/mom")!.lastActiveAt).toBeUndefined();
    await report(31.2005);   // ~55 m
    expect(readDoc("user_telemetry/mom")!.lastActiveAt).toBeUndefined();
    await report(31.203);    // ~330 m
    expect(readDoc("user_telemetry/mom")).toMatchObject({ activitySource: "move", activityAnchorLat: 31.203 });
    expect(readDoc("user_telemetry/mom")!.lastRealActiveAt).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// Inactivity state machine (fake clock)
// ---------------------------------------------------------------------------

describe("inactivity: L1 → L2 → L3", () => {
  // Mom last moved at 08:00 UTC; her sleep time is 23:00–07:00 (default)
  const T0 = Date.parse("2026-12-05T08:00:00Z");
  const at = (h: number, m = 0) => new Date(T0 + h * H + m * M);
  const run = (d: Date) => runInactivityCheck(d);
  /** The phone is online at `d` (a heartbeat 5 minutes before) */
  const online = (d: Date) => seed("user_telemetry/mom", { ...readDoc("user_telemetry/mom"), lastHeartbeat: ts(d.getTime() - 5 * M) });

  function setup(mom: Record<string, unknown> = {}, tel: Record<string, unknown> = {}) {
    family(mom);
    seed("user_telemetry/mom", {
      activityReportedAt: ts(T0 - 24 * H), lastActiveAt: ts(T0), lastRealActiveAt: ts(T0), activitySource: "steps",
      lastHeartbeat: ts(T0), inactivityDueAt: ts(T0), ...tel,
    });
  }

  it("asks Mom at the threshold, tells each guardian after their wait, then everyone 6 h later", async () => {
    setup();
    // Tom waits 24 h
    seed("guardian_links/tom_mom", { guardianId: "tom", protectedPersonId: "mom", status: "active", watchSettings: { thresholdHours: 24 } });
    seed("live_activity_tokens/la-sarah", { userId: "sarah", kind: "guardianAlert", token: "beef01", environment: "production" });

    expect((await run(at(11, 45))).not_due).toBe(1);
    expect(mockPushes).toHaveLength(0);
    expect(readDoc("user_telemetry/mom")!.inactivityDueAt.toMillis()).toBe(at(12).getTime());

    // L1 at 20:00: Mom is asked
    online(at(12));
    expect((await run(at(12))).armed).toBe(1);
    const ask = pushes("inactivity_check");
    expect(ask.map((p) => p.to)).toEqual(["mom"]);
    expect(ask[0].aps).toMatchObject({ category: "INACTIVITY_CHECK", "interruption-level": "time-sensitive" });
    expect(pushes("inactivity_alert")).toHaveLength(0);

    await run(at(12, 15));
    expect(mockPushes).toHaveLength(1);

    // L2 at 20:30 for Sarah (30 min wait), with her lock-screen alert
    online(at(12, 30));
    await run(at(12, 30));
    const l2 = pushes("inactivity_alert");
    expect(l2.map((p) => p.to)).toEqual(["sarah"]);
    expect(l2[0].data).toMatchObject({ type: "inactivity_alert", protectedId: "mom", level: "2", phoneOnline: "true", hours: "12" });
    expect(l2[0].body).toBe("秀兰已经 12 小时没有活动迹象（手机在线）");
    expect(l2[0].aps).toMatchObject({ category: "INACTIVITY_ALERT", "interruption-level": "time-sensitive" });
    const la = liveActivity();
    expect(la).toHaveLength(1);
    expect(la[0].headers["apns-topic"]).toMatch(/\.push-type\.liveactivity$/);
    expect(la[0].payload.aps).toMatchObject({
      event: "start", "attributes-type": "GuardianAlertAttributes", attributes: { protectedId: "mom", protectedName: "秀兰" },
      "content-state": { kind: "inactivity", level: 2 },
    });

    // The list: Sarah sees "alerted", Tom (not due yet) sees Mom being asked
    const list = async (uid: string) => (await as(uid).get("/v1/guardian/protected-persons")).body[0].watch;
    expect((await list("sarah")).inactivity.state).toBe("alerted");
    expect((await list("sarah")).longInactive).toBe(true);
    expect((await list("tom")).inactivity.state).toBe("asking");

    // L3 six hours after L2: everyone
    await run(at(18, 29));
    expect(pushes("inactivity_alert")).toHaveLength(1);
    online(at(18, 30));
    await run(at(18, 30));
    const l3 = pushes("inactivity_alert").filter((p) => p.data.level === "3");
    expect(l3.map((p) => p.to).sort()).toEqual(["sarah", "tom"]);
    expect(l3.find((p) => p.to === "tom")!.title).toBe("Please contact 秀兰 soon");
    expect(readDoc("user_telemetry/mom")!.inactivity.state).toBe("escalated");
    await run(at(30));
    expect(pushes("inactivity_alert")).toHaveLength(3);

    // Fresh activity: the episode ends and the lock-screen alerts end
    const tel = readDoc("user_telemetry/mom")!;
    seed("user_telemetry/mom", { ...tel, ...activityFields(tel, at(31), "steps", at(31).getTime()) });
    expect(readDoc("user_telemetry/mom")!.inactivityDueAt.toMillis()).toBe(at(31).getTime());
    expect((await run(at(31))).armed).toBe(1);
    expect(readDoc("user_telemetry/mom")!.inactivity.state).toBe("ok");
    expect(liveActivity().map((m) => m.payload.aps.event)).toEqual(["start", "start", "end"]);
  });

  it("says when the phone is offline too", async () => {
    setup({}, { lastHeartbeat: ts(T0 + 2 * H) });
    seed("guardian_links/sarah_mom", { guardianId: "sarah", protectedPersonId: "mom", status: "active", watchSettings: { askFirstMinutes: 0 } });
    await run(at(12));
    expect(pushes("inactivity_alert", "sarah")[0].body).toBe("秀兰已经 12 小时没有活动迹象，手机也已经 10 小时没有连线");
    expect(pushes("inactivity_alert", "sarah")[0].data.phoneOnline).toBe("false");
  });

  it("askFirstMinutes 0 for every due guardian: no question, the family is told at once", async () => {
    setup();
    seed("guardian_links/sarah_mom", { guardianId: "sarah", protectedPersonId: "mom", status: "active", watchSettings: { askFirstMinutes: 0 } });
    seed("guardian_links/tom_mom", { guardianId: "tom", protectedPersonId: "mom", status: "active", watchSettings: { askFirstMinutes: 0 } });
    online(at(12));
    await run(at(12));
    expect(pushes("inactivity_check")).toHaveLength(0);
    expect(pushes("inactivity_alert").map((p) => p.to).sort()).toEqual(["sarah", "tom"]);
  });

  it("the threshold skips the sleep window (in the person's time zone)", () => {
    const tz = "Asia/Shanghai";   // UTC+8
    // Last activity 18:00 local; 6 waking hours: 18–23 (5 h), sleep, 07:00 + 1 h = 08:00 next day
    const start = Date.parse("2026-12-05T10:00:00Z");
    expect(new Date(addAwakeMs(start, 6 * H, "23:00", "07:00", tz)).toISOString()).toBe("2026-12-06T00:00:00.000Z");
    // Activity during the night counts from 07:00
    const night = Date.parse("2026-12-05T18:00:00Z");   // 02:00 local
    expect(new Date(addAwakeMs(night, 2 * H, "23:00", "07:00", tz)).toISOString()).toBe("2026-12-06T01:00:00.000Z");
    // A daytime nap window (13:00–14:00) and no window at all
    expect(addAwakeMs(start, 6 * H, "13:00", "14:00", "UTC")).toBe(start + 7 * H);
    expect(addAwakeMs(start, 6 * H, "00:00", "00:00", tz)).toBe(start + 6 * H);
  });

  it("the sleep window delays the question in the job too", async () => {
    // Last move at 18:00 UTC: 12 waking hours end at 14:00 the next day, not 06:00
    setup({}, { lastActiveAt: ts(T0 + 10 * H), lastRealActiveAt: ts(T0 + 10 * H) });
    online(at(22));
    await run(at(22));   // 06:00 next day: asleep
    expect(mockPushes).toHaveLength(0);
    expect(readDoc("user_telemetry/mom")!.inactivityDueAt.toMillis()).toBe(Date.parse("2026-12-06T14:00:00Z"));
    online(at(30));
    await run(at(30));
    expect(pushes("inactivity_check")).toHaveLength(1);
  });

  it("nothing while an SOS is open, while the rider is on shift, or when the person turned it off", async () => {
    setup();
    seed("sos_events/s1", { protectedPersonId: "mom", resolvedAt: null, triggeredAt: ts(at(11)) });
    expect((await run(at(13))).sos_active).toBe(1);
    expect(readDoc("user_telemetry/mom")!.inactivityDueAt.toMillis()).toBe(at(13, 15).getTime());
    seed("sos_events/s1", { protectedPersonId: "mom", resolvedAt: ts(at(13, 10)), triggeredAt: ts(at(11)) });

    seed("users/mom", { ...readDoc("users/mom"), riderOnShift: true });
    expect((await run(at(13, 15))).on_shift).toBe(1);

    seed("users/mom", { ...readDoc("users/mom"), riderOnShift: false, inactivitySettings: { enabled: false } });
    expect((await run(at(13, 45))).off).toBe(1);
    expect(readDoc("user_telemetry/mom")!.inactivityDueAt).toBeNull();
    expect(mockPushes).toHaveLength(0);
  });

  it("a phone that never reported activity (older app) is never judged", async () => {
    setup({}, { activityReportedAt: undefined });
    expect((await run(at(40))).not_reporting).toBe(1);
    expect(mockPushes).toHaveLength(0);
  });

  it("real activity only: a check-in does not reset that guardian's clock", async () => {
    // Steps at 08:00, a check-in at 18:00
    setup({}, { lastActiveAt: ts(T0 + 10 * H), activitySource: "checkin" });
    seed("guardian_links/tom_mom", { guardianId: "tom", protectedPersonId: "mom", status: "active",
      watchSettings: { realActivityOnly: true, askFirstMinutes: 0 } });
    online(at(12));
    await run(at(12));
    expect(pushes("inactivity_alert").map((p) => p.to)).toEqual(["tom"]);
    expect(pushes("inactivity_check")).toHaveLength(0);   // the only due guardian wants no question
  });

  it("\"contacting\" stops L3", async () => {
    setup();
    online(at(12, 30));
    await run(at(12));
    await run(at(12, 30));
    expect(pushes("inactivity_alert")).toHaveLength(2);
    const tel = readDoc("user_telemetry/mom")!;
    seed("user_telemetry/mom", { ...tel, attentionByKind: { inactivity: { action: "contacting", period: tel.inactivity.episode } } });
    expect((await run(at(18, 30))).contacting).toBe(1);
    expect(pushes("inactivity_alert")).toHaveLength(2);
  });

  it("overlapping runs claim each step once", async () => {
    setup();
    online(at(12));
    await Promise.all([run(at(12)), run(at(12)), run(at(12))]);
    expect(pushes("inactivity_check")).toHaveLength(1);
  });

  it("plan: nobody to tell → idle; nothing is due → the earliest due time", () => {
    const tel = { activityReportedAt: ts(T0 - H), lastActiveAt: ts(T0) };
    const ctx = { personId: "mom", person: { timeZone: "UTC" }, guardians: [], sosActive: false, onShift: false };
    expect(planInactivity(tel, ctx, at(20).getTime()).outcome).toBe("no_guardians");
    const one = { ...ctx, guardians: [{ id: "sarah", settings: { ...DEFAULT_GUARDIAN_WATCH, thresholdHours: 6 }, prefOn: true }] };
    const plan = planInactivity(tel, one, at(1).getTime());
    expect(plan.outcome).toBe("not_due");
    expect(plan.writes.inactivityDueAt.toMillis()).toBe(at(6).getTime());
    // A guardian who turned "no activity" notifications off is not counted
    expect(planInactivity(tel, { ...ctx, guardians: [{ ...one.guardians[0], prefOn: false }] }, at(20).getTime()).outcome).toBe("no_guardians");
  });
});

// ---------------------------------------------------------------------------
// Next stop: shared trips
// ---------------------------------------------------------------------------

describe("next stop (shared trips)", () => {
  const start = (uid: string, body: object) => as(uid).post("/v1/trip/start", body);
  const hhmmUtc = (ms: number) => new Date(ms).toISOString().slice(11, 16);

  it("started → guardians told with the ETA; arrived → told once; no coordinates in pushes", async () => {
    family();
    const eta = Date.now() + 40 * M;
    const res = await start("mom", {
      destination: { name: "超市", address: "南京路 1 号", latitude: 31.2, longitude: 121.4 },
      eta: new Date(eta).toISOString(), mode: "walk", shareWithGuardians: true,
    });
    expect(res.status).toBe(201);
    expect(res.body.guardiansNotified).toBe(2);
    const started = pushes("trip_started", "sarah")[0];
    expect(started.body).toBe(`秀兰出发去 超市，预计 ${hhmmUtc(eta)} 到`);
    expect(started.data).toMatchObject({ type: "trip_started", protectedId: "mom", tripId: res.body.tripId, destinationName: "超市" });
    expect(JSON.stringify(pushes())).not.toMatch(/31\.2|121\.4|南京路/);
    // Stored in the shared vocabulary; the card still answers walk/bike/drive
    expect(readDoc("user_telemetry/mom")!.activeTrip).toMatchObject({ tripId: res.body.tripId, mode: "walking" });
    expect(readDoc(`trips/${res.body.tripId}`)).toMatchObject({ shareWithGuardians: true, lateAlerted: false });

    const arrived = await as("mom").post(`/v1/trip/${res.body.tripId}/arrived`);
    expect(arrived.body).toMatchObject({ success: true, alreadyArrived: false, guardiansNotified: 2 });
    expect(pushes("trip_arrived", "sarah")[0].body).toBe("秀兰已到达 超市");
    expect(pushes("trip_arrived", "tom")[0].body).toBe("秀兰 arrived at 超市");
    expect((await as("mom").post(`/v1/trip/${res.body.tripId}/arrived`)).body.alreadyArrived).toBe(true);
    expect(pushes("trip_arrived")).toHaveLength(2);
    // Still recording; someone else's trip is not theirs to mark
    expect(readDoc(`trips/${res.body.tripId}`)!.status).toBe("recording");
    expect((await as("sarah").post(`/v1/trip/${res.body.tripId}/arrived`)).status).toBe(404);

    await as("mom").post(`/v1/trip/${res.body.tripId}/end`);
    expect(readDoc("user_telemetry/mom")!.activeTrip).toBeNull();

    // History and the report keep where she went (name/address, never coordinates)
    const detail = (await as("mom").get(`/v1/trip/${res.body.tripId}`)).body.trip;
    expect(detail.destination).toEqual({ name: "超市", address: "南京路 1 号" });
    expect(detail.eta).toBe(new Date(eta).toISOString());
    expect(typeof detail.arrivedAt).toBe("string");
    const listed = (await as("mom").get("/v1/trip/list")).body.trips.find((t: any) => t.id === res.body.tripId);
    expect(listed.destination.name).toBe("超市");
    expect(JSON.stringify(listed)).not.toMatch(/31\.2|121\.4/);
  });

  it("late: told once, 20 min after the ETA; not after arriving or ending", async () => {
    family();
    const eta = Date.now() - 30 * M;
    const late = await start("mom", { destination: { name: "医院" }, eta: new Date(eta).toISOString(), shareWithGuardians: true });
    const arrivedTrip = await start("mom", { destination: { name: "公园" }, eta: new Date(eta).toISOString(), shareWithGuardians: true });
    await as("mom").post(`/v1/trip/${arrivedTrip.body.tripId}/arrived`);
    const ended = await start("mom", { destination: { name: "银行" }, eta: new Date(eta).toISOString(), shareWithGuardians: true });
    await as("mom").post(`/v1/trip/${ended.body.tripId}/end`);
    const notYet = await start("mom", { destination: { name: "学校" }, eta: new Date(Date.now() + H).toISOString(), shareWithGuardians: true });

    await runTripLateCheck(new Date());
    await runTripLateCheck(new Date(Date.now() + M));
    const lates = pushes("trip_late");
    expect(lates.map((p) => p.to).sort()).toEqual(["sarah", "tom"]);
    expect(lates.every((p) => p.data.tripId === late.body.tripId)).toBe(true);
    expect(pushes("trip_late", "sarah")[0].body).toBe(`秀兰预计 ${hhmmUtc(eta)} 到 医院，现在还没到`);
    expect(readDoc(`trips/${late.body.tripId}`)!.lateAlerted).toBe(true);
    expect(readDoc(`trips/${notYet.body.tripId}`)!.lateCheckAt.toMillis()).toBe(Date.parse(readDoc(`trips/${notYet.body.tripId}`)!.eta.toDate().toISOString()) + 20 * M);

    // Guardians can acknowledge "late"
    const ack = await as("tom").post("/v1/guardian/watch/mom/ack", { kind: "late", action: "contacting" });
    expect(ack.status).toBe(200);
    expect(pushes("attention_ack", "sarah")[0].body).toBe("Tom正在联系秀兰");
  });

  it("old clients and bad fields", async () => {
    family();
    const plain = await start("mom", {});
    expect(plain.status).toBe(201);
    expect(plain.body).not.toHaveProperty("guardiansNotified");
    expect(readDoc(`trips/${plain.body.tripId}`)).not.toHaveProperty("destination");
    expect(mockPushes).toHaveLength(0);
    expect((await start("mom", { destination: { name: "X" }, mode: "fly" })).status).toBe(400);
    expect((await start("mom", { shareWithGuardians: true })).status).toBe(400);
    expect((await start("mom", { destination: { name: "X", latitude: 99, longitude: 0 } })).status).toBe(400);
    expect((await start("mom", { destination: { name: "X" }, eta: "soon" })).status).toBe(400);
  });

  it("shareWithCrew: an \"on my way\" note crew mates see, only while on shift", async () => {
    family({ crewId: "c1", riderOnShift: true });
    seed("users/wei", { displayName: "Wei", crewId: "c1" });
    seed("crews/c1", { name: "Night riders", memberIds: ["mom", "wei"], ownerId: "mom" });
    const eta = Date.now() + 25 * M;
    const res = await start("mom", { destination: { name: "仓库", latitude: 31, longitude: 121 }, eta: new Date(eta).toISOString(),
      mode: "bike", shareWithCrew: true });
    expect(res.body.sharedWithCrew).toBe(true);
    const crew = (await as("wei").get("/v1/crew/alerts")).body;
    expect(crew.alerts).toEqual([]);
    expect(crew.departs).toEqual([expect.objectContaining({
      kind: "depart", riderId: "mom", riderName: "秀兰", destinationName: "仓库", eta: new Date(eta).toISOString(), mode: "bike",
    })]);
    expect(JSON.stringify(crew.departs)).not.toMatch(/latitude/);
    // Guardians were not part of it
    expect(pushes("trip_started")).toHaveLength(0);
    // Ending the trip removes the note
    await as("mom").post(`/v1/trip/${res.body.tripId}/end`);
    expect((await as("wei").get("/v1/crew/alerts")).body.departs).toEqual([]);

    // Off shift: nothing for the crew
    seed("users/mom", { ...readDoc("users/mom"), riderOnShift: false });
    const off = await start("mom", { destination: { name: "仓库" }, shareWithCrew: true });
    expect(off.body.sharedWithCrew).toBe(false);
    expect((await as("wei").get("/v1/crew/alerts")).body.departs).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Live Activity token
// ---------------------------------------------------------------------------

describe("POST /v1/device/live-activity-token", () => {
  it("registers a guardianAlert push-to-start token; refuses other kinds and bad tokens", async () => {
    expect((await as("sarah").post("/v1/device/live-activity-token", { kind: "guardianAlert", token: "abc123" })).status).toBe(200);
    expect((await as("sarah").post("/v1/device/live-activity-token", { kind: "lockScreen", token: "abc123" })).status).toBe(400);
    expect((await as("sarah").post("/v1/device/live-activity-token", { kind: "guardianAlert", token: "a/b" })).status).toBe(400);
    const { listDocs } = require("./helpers/fakeAdmin");
    expect(listDocs("live_activity_tokens").map((d: any) => d.data)).toEqual([
      expect.objectContaining({ userId: "sarah", kind: "guardianAlert", token: "abc123", environment: "production" }),
    ]);
  });
});
