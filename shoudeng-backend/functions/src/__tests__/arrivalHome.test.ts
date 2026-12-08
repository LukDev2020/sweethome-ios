/**
 * "Tell my family when I get home": the phone posts an arrival report with
 * kind "home". Each guardian gets "got home safely" in their own language (not the
 * place name typed in the sender's language); a tapped report is unchanged.
 */
jest.mock("firebase-admin", () => require("./helpers/fakeAdmin").fakeAdminModule);
jest.mock("firebase-admin/firestore", () => require("./helpers/fakeAdmin").fakeFirestoreSubmodule);
jest.mock("@google-cloud/bigquery", () => ({
  BigQuery: jest.fn().mockImplementation(() => ({
    query: jest.fn(async () => [[]]),
    createQueryJob: jest.fn(async () => [{ getQueryResults: async () => [[]] }]),
    dataset: () => ({ table: () => ({ insert: jest.fn(async () => undefined) }) }),
  })),
}));

import express from "express";
import request from "supertest";
import { resetFakeAdmin, seed, listDocs, readDoc, tokenFor, sentMessages, failingTokens, ts } from "./helpers/fakeAdmin";
import { __resetMemoryRateLimits } from "../middleware/rateLimit";

const app = express();
app.use(express.json());
app.use("/v1/arrival-report", require("../routes/arrival").default);
app.use("/v1/timeline", require("../routes/timeline").default);
app.use("/v1/safe-zone", require("../routes/safezone").default);
app.use("/v1/safe-zones", require("../routes/safezone").default);

const auth = (uid: string) => ({ Authorization: `Bearer ${tokenFor(uid)}` });
const post = (uid: string, body: object) =>
  request(app).post("/v1/arrival-report").set(auth(uid)).send(body);
const reports = () => listDocs("arrival_reports").map((d) => d.data);
const alertTo = (token: string) => sentMessages.filter((m) => m.token === token).map((m) => m.payload.aps.alert);

beforeEach(() => {
  resetFakeAdmin();
  __resetMemoryRateLimits();
  sentMessages.length = 0;
  seed("users/mom", { displayName: "秀兰", role: "protected", locale: "zh-Hans" });
  seed("users/kevin", { displayName: "Kevin", role: "guardian", locale: "en" });
  seed("users/sarah", { displayName: "Sarah", role: "guardian", locale: "fr" });
  seed("guardian_links/kevin_mom", { guardianId: "kevin", protectedPersonId: "mom", status: "active" });
  seed("guardian_links/sarah_mom", { guardianId: "sarah", protectedPersonId: "mom", status: "active" });
  seed("device_tokens/t-kevin", { userId: "kevin", token: "tok-kevin", environment: "production" });
  seed("device_tokens/t-sarah", { userId: "sarah", token: "tok-sarah", environment: "production" });
});

describe("arrival report: kind home", () => {
  it("words the push in each guardian's language, without the sender's place name", async () => {
    const res = await post("mom", { kind: "home", placeName: "家", latitude: 30.65, longitude: 104.06 });
    expect(res.status).toBe(201);
    expect(alertTo("tok-kevin")).toEqual([expect.objectContaining({ title: "Home safe", body: "秀兰 got home safely" })]);
    expect(alertTo("tok-sarah")[0].body).toContain("bien rentré");
    expect(alertTo("tok-kevin")[0].body).not.toContain("家");
    expect(sentMessages.every((m) => m.payload.kind === "home")).toBe(true);
    const timeline = listDocs("timeline_entries").map((d) => d.data);
    expect(timeline).toEqual([expect.objectContaining({ type: "arrivalReport", kind: "home", userId: "mom" })]);
  });

  it("recent reports leave out the sender's word for home, keep a tapped place", async () => {
    expect((await post("mom", { kind: "home", placeName: "家", clientId: "h1" })).status).toBe(201);
    expect((await post("mom", { placeName: "Library" })).status).toBe(201);
    const res = await request(app).get("/v1/arrival-report/recent").set(auth("kevin"));
    expect(res.status).toBe(200);
    const home = res.body.find((r: { kind?: string }) => r.kind === "home");
    expect(home).toEqual(expect.objectContaining({ userId: "mom", placeName: null }));
    expect(res.body.find((r: { kind?: string }) => !r.kind)).toEqual(expect.objectContaining({ placeName: "Library" }));
  });

  it("a tapped report keeps the place name and the arrival wording", async () => {
    expect((await post("mom", { placeName: "Library" })).status).toBe(201);
    expect(alertTo("tok-kevin")).toEqual([expect.objectContaining({ title: "Arrived", body: "秀兰 arrived safely at Library" })]);
    expect(sentMessages.some((m) => m.payload.kind === "home")).toBe(false);
  });

  it("a place name that is not text is ignored, a long one is cut", async () => {
    expect((await post("mom", { placeName: { evil: true } })).status).toBe(201);
    expect(alertTo("tok-kevin")[0].body).toBe("秀兰 arrived safely");
    sentMessages.length = 0;
    expect((await post("mom", { placeName: "x".repeat(500) })).status).toBe(201);
    expect(alertTo("tok-kevin")[0].body.length).toBeLessThan(140);
  });
});

describe("arrival report: retries, late sends, pauses", () => {
  it("the same clientId sent twice pushes once and answers the first result", async () => {
    const first = await post("mom", { kind: "home", clientId: "A1B2-c3" });
    expect(first.status).toBe(201);
    expect(first.body).toEqual({ success: true, reportId: "mom_A1B2-c3", guardians: 2, notified: 2 });
    const again = await post("mom", { kind: "home", clientId: "A1B2-c3" });
    expect(again.status).toBe(200);
    expect(again.body).toEqual(expect.objectContaining({ duplicate: true, reportId: "mom_A1B2-c3", guardians: 2, notified: 2 }));
    expect(sentMessages).toHaveLength(2);
    expect(reports()).toHaveLength(1);
    expect(listDocs("timeline_entries")).toHaveLength(1);
  });

  it("rejects a clientId or arrivedAt it can't use", async () => {
    expect((await post("mom", { kind: "home", clientId: "a/b" })).status).toBe(400);
    expect((await post("mom", { kind: "home", clientId: "x".repeat(65) })).status).toBe(400);
    expect((await post("mom", { kind: "home", clientId: 7 })).status).toBe(400);
    expect((await post("mom", { kind: "home", arrivedAt: "yesterday-ish" })).status).toBe(400);
    expect((await post("mom", { kind: "home", arrivedAt: 12345 })).status).toBe(400);
    expect(sentMessages).toHaveLength(0);
    expect(reports()).toHaveLength(0);
  });

  it("a home arrival while location sharing is paused is neither kept nor sent", async () => {
    seed("user_telemetry/mom", { trackingPaused: true, trackingPausedUntil: ts(Date.now() + 60 * 60 * 1000) });
    const res = await post("mom", { kind: "home", clientId: "p1" });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, reportId: "mom_p1", guardians: 0, notified: 0, skipped: "paused" });
    expect(reports()).toHaveLength(0);
    expect(listDocs("timeline_entries")).toHaveLength(0);
    expect(sentMessages).toHaveLength(0);
  });

  it("a pause that has run out holds nothing", async () => {
    seed("user_telemetry/mom", { trackingPaused: true, trackingPausedUntil: ts(Date.now() - 1000) });
    const res = await post("mom", { kind: "home" });
    expect(res.status).toBe(201);
    expect(res.body.notified).toBe(2);
  });

  it("an arrival sent over an hour late is kept with its own time, without a push", async () => {
    const at = new Date(Date.now() - 2 * 60 * 60 * 1000);
    const res = await post("mom", { kind: "home", clientId: "late", arrivedAt: at.toISOString() });
    expect(res.status).toBe(201);
    expect(res.body).toEqual(expect.objectContaining({ guardians: 2, notified: 0, skipped: "stale" }));
    expect(sentMessages).toHaveLength(0);
    expect(reports()[0].timestamp.toMillis()).toBe(at.getTime());
    expect(listDocs("timeline_entries")[0].data.timestamp.toMillis()).toBe(at.getTime());
    // and a retry of it says the same
    expect((await post("mom", { kind: "home", clientId: "late", arrivedAt: at.toISOString() })).body)
      .toEqual(expect.objectContaining({ duplicate: true, notified: 0, skipped: "stale" }));
  });

  it("arrivedAt is clamped: never in the future, at most a day back", async () => {
    const before = Date.now();
    await post("mom", { kind: "home", clientId: "f", arrivedAt: new Date(before + 3600e3).toISOString() });
    expect(reports()[0].timestamp.toMillis()).toBeLessThanOrEqual(Date.now());
    expect(reports()[0].timestamp.toMillis()).toBeGreaterThanOrEqual(before - 1000);
    await post("mom", { clientId: "old", arrivedAt: new Date(before - 5 * 86400e3).toISOString() });
    const old = readDoc("arrival_reports/mom_old")!;
    expect(before - old.timestamp.toMillis()).toBeGreaterThanOrEqual(24 * 3600e3 - 1000);
    expect(before - old.timestamp.toMillis()).toBeLessThanOrEqual(24 * 3600e3 + 5000);
  });

  it("a recent arrival is pushed", async () => {
    const res = await post("mom", { kind: "home", arrivedAt: new Date(Date.now() - 5 * 60e3).toISOString() });
    expect(res.status).toBe(201);
    expect(res.body.notified).toBe(2);
    expect(res.body.skipped).toBeUndefined();
  });
});

describe("arrival report: check-ins and counts", () => {
  it("a home arrival is not a check-in; a tapped report is", async () => {
    await post("mom", { kind: "home" });
    expect(listDocs("checkins")).toHaveLength(0);
    expect(readDoc("user_telemetry/mom")?.lastCheckInAt).toBeUndefined();
    await post("mom", { placeName: "Library" });
    expect(listDocs("checkins")).toHaveLength(1);
    expect(readDoc("user_telemetry/mom")?.lastCheckInAt).toBeDefined();
  });

  it("counts guardians and those whose phone got the push", async () => {
    seed("device_tokens/t-sarah", { userId: "nobody", token: "tok-old", environment: "production" });
    const res = await post("mom", { kind: "home" });
    expect(res.body).toEqual(expect.objectContaining({ guardians: 2, notified: 1 }));
    expect(readDoc(`arrival_reports/${res.body.reportId}`)).toEqual(expect.objectContaining({ guardians: 2, notified: 1 }));
  });

  it("a guardian whose every device fails is not counted", async () => {
    failingTokens.add("tok-kevin");
    const res = await post("mom", { placeName: "Library" });
    expect(res.status).toBe(201);
    expect(res.body).toEqual(expect.objectContaining({ guardians: 2, notified: 1 }));
  });

  it("nobody to tell: 0 guardians, 0 notified", async () => {
    seed("users/lonely", { displayName: "L", role: "protected", locale: "en" });
    const res = await post("lonely", { kind: "home" });
    expect(res.status).toBe(201);
    expect(res.body).toEqual(expect.objectContaining({ success: true, guardians: 0, notified: 0 }));
  });

  it("one home push per person in 10 minutes; the report is still kept", async () => {
    expect((await post("mom", { kind: "home", clientId: "one" })).body.notified).toBe(2);
    const second = await post("mom", { kind: "home", clientId: "two" });
    expect(second.status).toBe(201);
    expect(second.body).toEqual(expect.objectContaining({ guardians: 2, notified: 2 }));
    expect(sentMessages).toHaveLength(2);
    expect(reports()).toHaveLength(2);
  });

  it("after 10 minutes a new home arrival is pushed again", async () => {
    seed("user_telemetry/mom", { lastHomeArrivalPushAt: ts(Date.now() - 11 * 60e3), lastHomeArrivalNotified: 2 });
    expect((await post("mom", { kind: "home" })).body.notified).toBe(2);
    expect(sentMessages).toHaveLength(2);
  });

  it("tapped reports are not held by the home window", async () => {
    seed("user_telemetry/mom", { lastHomeArrivalPushAt: ts(Date.now() - 60e3) });
    await post("mom", { placeName: "Library" });
    await post("mom", { placeName: "Park" });
    expect(sentMessages).toHaveLength(4);
  });
});

describe("arrival report: push content and privacy", () => {
  it("carries person_id, a sound and a thread per person", async () => {
    await post("mom", { kind: "home", clientId: "abc" });
    for (const m of sentMessages) {
      expect(m.payload).toEqual(expect.objectContaining({
        action: "arrival_report", reportId: "mom_abc", person_id: "mom", kind: "home",
      }));
      expect(m.payload.aps).toEqual(expect.objectContaining({ "sound": "default", "thread-id": "arrival-mom" }));
    }
  });

  it("a guardian the person hid their location from gets the arrival without the place", async () => {
    seed("guardian_links/sarah_mom", {
      guardianId: "sarah", protectedPersonId: "mom", status: "active", permissions: { canSeeLocation: false },
    });
    seed("users/sarah", { displayName: "Sarah", role: "guardian", locale: "en" });
    await post("mom", { placeName: "Library" });
    expect(alertTo("tok-kevin")[0].body).toBe("秀兰 arrived safely at Library");
    expect(alertTo("tok-sarah")[0].body).toBe("秀兰 arrived safely");
  });

  it("stores only real coordinates", async () => {
    await post("mom", { clientId: "c1", latitude: "30.6", longitude: { x: 1 } });
    await post("mom", { clientId: "c2", latitude: 0, longitude: 0 });
    await post("mom", { clientId: "c3", latitude: 95, longitude: 10 });
    expect(readDoc("arrival_reports/mom_c1")).toEqual(expect.objectContaining({ latitude: null, longitude: null }));
    expect(readDoc("arrival_reports/mom_c2")).toEqual(expect.objectContaining({ latitude: 0, longitude: 0 }));
    expect(readDoc("arrival_reports/mom_c3")).toEqual(expect.objectContaining({ latitude: null, longitude: null }));
  });
});

describe("timeline: kind", () => {
  it("a home arrival's entry carries kind for the person and their guardian", async () => {
    await post("mom", { kind: "home" });
    await post("mom", { placeName: "Library" });
    const own = await request(app).get("/v1/timeline").set(auth("mom"));
    expect(own.status).toBe(200);
    const home = own.body.entries.find((e: any) => e.kind === "home");
    expect(home).toEqual(expect.objectContaining({ type: "arrivalReport", kind: "home" }));
    expect(own.body.entries.filter((e: any) => e.kind === undefined)).toHaveLength(1);
    const theirs = await request(app).get("/v1/timeline?personId=mom").set(auth("kevin"));
    expect(theirs.body.entries.some((e: any) => e.kind === "home")).toBe(true);
  });
});

describe("safe-zone home", () => {
  const home = { latitude: 30.65, longitude: 104.06, radius: 200, enabled: true };
  const put = (uid: string, body: object) => request(app).put("/v1/safe-zone/home").set(auth(uid)).send(body);
  const get = (uid: string) => request(app).get("/v1/safe-zone/home").set(auth(uid));

  it("saves, reads back and deletes the home", async () => {
    expect((await get("mom")).body).toEqual({ home: null });
    const saved = await put("mom", home);
    expect(saved.status).toBe(200);
    expect(saved.body.home).toEqual(expect.objectContaining(home));
    expect(typeof saved.body.home.updatedAt).toBe("string");
    expect(readDoc("safe_zones/mom_home")).toEqual(expect.objectContaining({ userId: "mom", type: "home", isActive: true }));
    expect((await get("mom")).body.home).toEqual(expect.objectContaining(home));

    expect((await put("mom", { ...home, radius: 500, enabled: false })).status).toBe(200);
    expect((await get("mom")).body.home).toEqual(expect.objectContaining({ radius: 500, enabled: false }));

    const del = await request(app).delete("/v1/safe-zone/home").set(auth("mom"));
    expect(del.body).toEqual({ success: true });
    expect((await get("mom")).body).toEqual({ home: null });
  });

  it("checks the numbers", async () => {
    expect((await put("mom", { ...home, radius: 99 })).status).toBe(400);
    expect((await put("mom", { ...home, radius: 1001 })).status).toBe(400);
    expect((await put("mom", { ...home, radius: "200" })).status).toBe(400);
    expect((await put("mom", { ...home, latitude: 91 })).status).toBe(400);
    expect((await put("mom", { ...home, longitude: "104" })).status).toBe(400);
    expect((await put("mom", { ...home, enabled: "yes" })).status).toBe(400);
    expect(readDoc("safe_zones/mom_home")).toBeUndefined();
  });

  it("is left out of the zone list and can't be changed through /save", async () => {
    await put("mom", home);
    await request(app).post("/v1/safe-zone/save").set(auth("mom"))
      .send({ name: "Park", latitude: 30.6, longitude: 104.0, radius: 150 });
    const list = await request(app).get("/v1/safe-zones").set(auth("mom"));
    expect(list.body.map((z: any) => z.name)).toEqual(["Park"]);
    const overwrite = await request(app).post("/v1/safe-zone/save").set(auth("mom"))
      .send({ id: "mom_home", name: "X", latitude: 1, longitude: 1 });
    expect(overwrite.status).toBe(404);
    expect(readDoc("safe_zones/mom_home")).toEqual(expect.objectContaining({ type: "home", latitude: 30.65 }));
  });

  it("each person sees and deletes only their own home", async () => {
    await put("mom", home);
    expect((await get("kevin")).body).toEqual({ home: null });
    await request(app).delete("/v1/safe-zone/home").set(auth("kevin"));
    expect(readDoc("safe_zones/mom_home")).toBeDefined();
    await put("kevin", { ...home, latitude: 10 });
    expect((await get("mom")).body.home.latitude).toBe(30.65);
    expect((await get("kevin")).body.home.latitude).toBe(10);
  });

  it("someone else's zone stored under my home id is not my home", async () => {
    seed("safe_zones/mom_home", { userId: "mallory", type: "custom", name: "x", latitude: 1, longitude: 1, isActive: true });
    expect((await get("mom")).body).toEqual({ home: null });
    await put("mom", home);
    expect(readDoc("safe_zones/mom_home")).toEqual(expect.objectContaining({ userId: "mom", type: "home" }));
    expect(readDoc("safe_zones/mom_home")?.name).toBeUndefined();
  });
});
