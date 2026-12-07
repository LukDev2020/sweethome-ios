/**
 * Privacy, data-lifecycle and validation fixes (review 2026-12-07):
 *  1. the person's own incident report / claim materials / data export show what
 *     their phone shows (duress "end", duress-answer SOS, guardians-only entries)
 *  2. hide-location: home-timer expiry push, itinerary list (and BLE separation push)
 *  4. account deletion: voice notes on others' SOS, recording plays, org alerts,
 *     retention marker, SMS log of linked numbers
 *  5. family: bad input answers 400 instead of hanging; upload types and rate limit
 *  6. medical card: validation, a guardian save keeps omitted fields, share link limit
 *  7. watch back never overwrites (or later deletes) a revoked link
 *  8. device / invite / safe-zone input checks and limits
 *  9. timeline entries carry retention (expireAt)
 * 10. apple_notifications expire by TTL
 *
 * Mom is looked after by Sarah (may see location) and Kevin (location hidden).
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
jest.mock("../services/bigquery", () => ({
  ...jest.requireActual("../services/bigquery"),
  queryLocations: jest.fn(async () => []),
  queryHeartbeats: jest.fn(async () => []),
  insertHeartbeat: jest.fn(async () => undefined),
  insertLocationReport: jest.fn(async () => undefined),
  insertCheckin: jest.fn(async () => undefined),
}));
jest.mock("../services/geocoding", () => ({ reverseGeocode: jest.fn(async () => null), countryCodeAt: jest.fn(async () => null) }));
jest.mock("../middleware/subscription", () => ({
  requireFeature: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));

import * as fs from "fs";
import * as path from "path";
import express from "express";
import request from "supertest";
import { resetFakeAdmin, seed, readDoc, listDocs, tokenFor, ts, sentMessages } from "./helpers/fakeAdmin";
import { __resetMemoryRateLimits, RATE_LIMITS } from "../middleware/rateLimit";
import { exportAccount, eraseAccount } from "../services/accountData";
import { MAX_SAFE_ZONES } from "../routes/safezone";

const app = express();
app.use(express.json({ limit: "8mb" }));
app.set("trust proxy", 1);
app.use("/v1/incident-reports", require("../routes/incidentReports").default);
app.use("/v1/insurance", require("../routes/insurance").default);
app.use("/v1/home-timer", require("../routes/homeTimer").default);
app.use("/v1/itinerary", require("../routes/itinerary").default);
app.use("/v1/family", require("../routes/family").default);
app.use("/v1/medical-card", require("../routes/medicalCard").default);
app.use("/v1/watch-back", require("../routes/watchBack").default);
app.use("/v1/device", require("../routes/device").default);
app.use("/v1/invite", require("../routes/invite").default);
app.use("/v1/safe-zone", require("../routes/safezone").default);
app.use("/v1/sos", require("../routes/voiceNote").default);
app.use("/v1", require("../routes/telemetry").default);

const as = (uid: string) => ({
  get: (p: string) => request(app).get(p).set("Authorization", `Bearer ${tokenFor(uid)}`),
  post: (p: string, body: object = {}) => request(app).post(p).set("Authorization", `Bearer ${tokenFor(uid)}`).send(body),
  put: (p: string, body: object = {}) => request(app).put(p).set("Authorization", `Bearer ${tokenFor(uid)}`).send(body),
});

const MIN = 60_000;
const T0 = Date.now() - 3 * 60 * MIN;
const iso = (ms: number) => new Date(ms).toISOString();

beforeEach(() => {
  resetFakeAdmin();
  __resetMemoryRateLimits();
  seed("users/mom", { displayName: "Mom", role: "protected", phone: "+14165550101" });
  seed("users/sarah", { displayName: "Sarah", role: "guardian" });
  seed("users/kevin", { displayName: "Kevin", role: "guardian" });
  seed("guardian_links/sarah_mom", { guardianId: "sarah", protectedPersonId: "mom", status: "active",
    permissions: { canSeeLocation: true, canSeeHealth: true } });
  seed("guardian_links/kevin_mom", { guardianId: "kevin", protectedPersonId: "mom", status: "active",
    permissions: { canSeeLocation: false } });
  seed("device_tokens/t_sarah", { userId: "sarah", token: "tok-sarah" });
  seed("device_tokens/t_kevin", { userId: "kevin", token: "tok-kevin" });
});

// ---------------------------------------------------------------------------
describe("1. the person's own reports show what their phone shows", () => {
  beforeEach(() => {
    // Ended with the duress code at T0+5 min; Sarah took it over later
    seed("sos_events/endedSOS", {
      protectedPersonId: "mom", triggeredAt: ts(T0), triggerMethod: "longPress", latitude: 43.65, longitude: -79.38,
      duressCancelled: true, duressCancelledAt: ts(T0 + 5 * MIN), resolvedAt: null, resolution: null,
      acknowledgedBy: "sarah", acknowledgedAt: ts(T0 + 10 * MIN), escalationState: "frozen",
      trail: [{ latitude: 43.651, longitude: -79.381, at: iso(T0 + 2 * MIN) }, { latitude: 43.7, longitude: -79.4, at: iso(T0 + 20 * MIN) }],
    });
    // Raised by a duress answer to "Are you safe?": never shown on her phone
    seed("sos_events/answerSOS", {
      protectedPersonId: "mom", triggeredAt: ts(T0 + 30 * MIN), triggerMethod: "duressPassword", latitude: 43.66, longitude: -79.39,
      resolvedAt: null, acknowledgedBy: null,
    });
    seed("timeline_entries/visible", { userId: "mom", type: "sosTriggered", description: "SOS triggered (longPress)", timestamp: ts(T0) });
    seed("timeline_entries/hidden", { userId: "mom", type: "sosTriggered", description: "SOS triggered (duressPassword)",
      timestamp: ts(T0 + 30 * MIN), audience: "guardians" });
  });
  const reportBody = { personId: "mom", windowStart: iso(T0 - 60 * MIN), windowEnd: iso(Date.now()) };

  it("incident report: the duress end reads as a real end; no duress-answer SOS, no guardians-only entry", async () => {
    const r = await as("mom").post("/v1/incident-reports", reportBody);
    expect(r.status).toBe(201);
    const data = JSON.parse(r.body.canonical);
    expect(data.sos).toHaveLength(1);
    expect(data.sos[0]).toMatchObject({ id: "endedSOS", acknowledgedBy: null, acknowledgedAt: null,
      resolution: "protectedCancelled", escalationState: "resolved", resolvedAt: iso(T0 + 5 * MIN) });
    expect(data.sos[0].trail).toEqual([{ latitude: 43.651, longitude: -79.381, at: iso(T0 + 2 * MIN) }]);
    expect(data.events.map((e: { description: string }) => e.description)).toEqual(["SOS triggered (longPress)"]);
    expect(r.body.canonical).not.toMatch(/duress|Sarah/);
  });

  it("incident report by a guardian keeps the truth", async () => {
    const r = await as("sarah").post("/v1/incident-reports", reportBody);
    expect(r.status).toBe(201);
    const data = JSON.parse(r.body.canonical);
    expect(data.sos.map((s: { id: string }) => s.id).sort()).toEqual(["answerSOS", "endedSOS"]);
    expect(data.sos.find((s: { id: string }) => s.id === "endedSOS").acknowledgedBy).toBe("Sarah");
    expect(data.events).toHaveLength(2);
  });

  it("claim materials: same for the person; the guardian's export keeps both SOS", async () => {
    const body = { incidentDate: iso(T0), windowHours: 24 };
    const mine = await as("mom").post("/v1/insurance/claim-materials", body);
    expect(mine.status).toBe(200);
    expect(mine.body.sosEvents).toEqual([expect.objectContaining({ triggerMethod: "longPress", resolution: "protectedCancelled" })]);
    expect(mine.body.timeline.map((e: { description: string }) => e.description)).toEqual(["SOS triggered (longPress)"]);
    expect(JSON.stringify(mine.body)).not.toMatch(/duress/);

    const theirs = await as("sarah").post("/v1/insurance/claim-materials", { ...body, protectedPersonId: "mom" });
    expect(theirs.body.sosEvents).toHaveLength(2);
    expect(theirs.body.timeline).toHaveLength(2);
  });

  it("data export leaves out the duress-answer SOS", async () => {
    const data = await exportAccount("mom");
    expect((data.sosEvents as { id: string }[]).map((s) => s.id)).toEqual(["endedSOS"]);
  });
});

// ---------------------------------------------------------------------------
describe("2. hide-location", () => {
  it("home-timer expiry: place details only to guardians who may see location", async () => {
    seed("home_timers/mom", { userId: "mom", status: "active", deadline: ts(Date.now() - MIN), latitude: 43.65, longitude: -79.38 });
    const r = await as("mom").post("/v1/home-timer/expire", { destination: "Union Station", routeNotes: "Line 1" });
    expect(r.status).toBe(200);
    const to = (token: string) => sentMessages.find((m) => m.token === token)!.payload;
    expect(to("tok-sarah")).toMatchObject({ destination: "Union Station", routeNotes: "Line 1", lastLatitude: "43.65" });
    expect(JSON.stringify(to("tok-sarah").aps.alert)).toMatch(/Union Station/);
    const kevin = to("tok-kevin");
    expect(kevin).toMatchObject({ action: "home_timer_expired", destination: "", routeNotes: "", lastLatitude: "", lastLongitude: "" });
    expect(JSON.stringify(kevin)).not.toMatch(/Union Station|Line 1|43\.65/);
  });

  it("itineraries: a guardian the location is hidden from doesn't get them", async () => {
    seed("itineraries/i1", { userId: "mom", type: "flight", carrierCode: "AC", flightNumber: "123",
      departureCity: "Toronto", arrivalCity: "Paris", departureTime: ts(Date.now() + 60 * MIN), status: "scheduled" });
    expect((await as("sarah").get("/v1/itinerary")).body).toEqual([expect.objectContaining({ arrivalCity: "Paris" })]);
    const kevin = await as("kevin").get("/v1/itinerary");
    expect(kevin.status).toBe(200);
    expect(kevin.body).toEqual([]);
  });

  it("BLE separation push: no coordinates for a guardian the location is hidden from", async () => {
    const r = await as("mom").post("/v1/device/ble-separation", { tagName: "Keys", latitude: 43.65, longitude: -79.38 });
    expect(r.status).toBe(200);
    expect(sentMessages.find((m) => m.token === "tok-sarah")!.payload.latitude).toBe("43.65");
    expect(sentMessages.find((m) => m.token === "tok-kevin")!.payload.latitude).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
describe("4. account deletion", () => {
  it("removes what they left on other people's records; keeps consent_audit", async () => {
    seed("auth_identities/phone_x", { uid: "sarah", provider: "phone", subject: "fb-uid", phone: "+14165550199" });
    seed("sms_delivery_log/s1", { to: "+14165550199", status: "delivered" });
    seed("sms_delivery_log/s2", { to: "+14165550000", status: "delivered" });
    seed("sos_events/momSOS", { protectedPersonId: "mom", triggeredAt: ts(T0) });
    seed("sos_events/momSOS/voice_notes/n1", { senderId: "sarah", transcript: "on my way", createdAt: ts(T0) });
    seed("sos_events/momSOS/voice_notes/n2", { senderId: "mom", transcript: "help", createdAt: ts(T0) });
    seed("timeline_entries/vn1", { userId: "mom", type: "voiceNote", description: "Sarah: voice message", detail: "on my way",
      senderId: "sarah", timestamp: ts(T0) });
    seed("emergency_recordings/r1", { ownerId: "mom", plays: { sarah: { name: "Sarah", count: 2 }, kevin: { name: "Kevin", count: 1 } } });
    seed("emergency_recordings/r1/access_log/a1", { uid: "sarah", name: "Sarah", at: ts(T0) });
    seed("emergency_recordings/r1/access_log/a2", { uid: "kevin", name: "Kevin", at: ts(T0) });
    seed("org_alerts/o1", { orgId: "org1", title: "Storm", sentBy: "sarah" });
    seed("retention_recompute/sarah", { userId: "sarah" });
    seed("consent_audit/c1", { userId: "sarah" });

    await eraseAccount("sarah");

    expect(readDoc("sos_events/momSOS/voice_notes/n1")).toBeUndefined();
    expect(readDoc("sos_events/momSOS/voice_notes/n2")).toBeDefined();
    expect(readDoc("timeline_entries/vn1")).toBeUndefined();
    expect(readDoc("emergency_recordings/r1/access_log/a1")).toMatchObject({ uid: null, name: null });
    expect(readDoc("emergency_recordings/r1/access_log/a2")).toMatchObject({ uid: "kevin", name: "Kevin" });
    expect(readDoc("emergency_recordings/r1")!.plays).toEqual({ sarah: { name: null, count: 2 }, kevin: { name: "Kevin", count: 1 } });
    expect(readDoc("org_alerts/o1")).toMatchObject({ title: "Storm", sentBy: null });
    expect(readDoc("retention_recompute/sarah")).toBeUndefined();
    expect(readDoc("sms_delivery_log/s1")).toBeUndefined();
    expect(readDoc("sms_delivery_log/s2")).toBeDefined();
    expect(readDoc("consent_audit/c1")).toBeDefined();
  });

  it("a voice note's timeline entry records who sent it (so it can be erased)", async () => {
    seed("sos_events/momSOS", { protectedPersonId: "mom", triggeredAt: ts(T0) });
    const r = await as("sarah").post("/v1/sos/momSOS/voice-notes", { transcript: "on my way", duration: 3 });
    expect(r.status).toBe(201);
    const [entry] = listDocs("timeline_entries").map((d) => d.data);
    expect(entry).toMatchObject({ userId: "mom", type: "voiceNote", senderId: "sarah" });
    expect(entry.expireAt).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
describe("5. family routes", () => {
  beforeEach(() => seed("family_posts/p1", { authorId: "mom", text: "hi", createdAt: ts(T0) }));

  it("non-text comments and edits answer 400 (they used to hang)", async () => {
    expect((await as("sarah").post("/v1/family/posts/p1/comments", { text: 42 })).status).toBe(400);
    expect((await as("sarah").post("/v1/family/posts/p1/comments", { text: ["x"] })).status).toBe(400);
    expect((await as("mom").put("/v1/family/posts/p1", { text: { a: 1 } })).status).toBe(400);
    expect((await as("mom").put("/v1/family/posts/p1", { text: "x".repeat(5001) })).status).toBe(400);
  });

  it("a malformed escape in our storage URL answers 400", async () => {
    const r = await as("mom").post("/v1/family/posts", {
      text: "hi", mediaURLs: ["https://storage.googleapis.com/test-bucket/family/mom/%E0%A4%A"] });
    expect(r.status).toBe(400);
  });

  it("upload: only the types the app sends; rate-limited", async () => {
    const data = Buffer.from("jpeg").toString("base64");
    expect((await as("mom").post("/v1/family/upload", { data, mimeType: "text/html" })).status).toBe(400);
    expect((await as("mom").post("/v1/family/upload", { data, mimeType: "image/svg+xml" })).status).toBe(400);
    const ok = await as("mom").post("/v1/family/upload", { data, mimeType: "image/jpeg" });
    expect(ok.status).toBe(200);
    expect(ok.body.url).toMatch(/family\/mom\/\d+\.jpg$/);
    expect((await as("mom").post("/v1/family/upload", { data })).status).toBe(200); // older apps send no type
    let last = 0;
    for (let i = 0; i < RATE_LIMITS.familyUpload.maxRequests; i++) {
      last = (await as("mom").post("/v1/family/upload", { data, mimeType: "image/jpeg" })).status;
    }
    expect(last).toBe(429);
  });
});

// ---------------------------------------------------------------------------
describe("6. medical card", () => {
  const card = { bloodType: "O+", allergies: ["penicillin"], medications: [], conditions: ["asthma"],
    medicationItems: [{ id: "m1", name: "Inhaler", storageLocation: "bag", dosage: "2 puffs", isEmergency: true }],
    insuranceProvider: "Sun Life", emergencyNote: "Diabetic", organDonor: true, weight: 60, height: 165 };

  it("rejects wrong types and sizes", async () => {
    for (const bad of [{ bloodType: 5 }, { allergies: "penicillin" }, { allergies: Array(51).fill("x") },
      { conditions: ["x".repeat(201)] }, { medicationItems: [{ id: "m1" }] }, { organDonor: "yes" },
      { weight: "60" }, { height: 9999 }, { emergencyNote: "x".repeat(1001) }]) {
      expect([bad, (await as("mom").put("/v1/medical-card", bad)).status]).toEqual([bad, 400]);
      expect([bad, (await as("sarah").put("/v1/medical-card/mom", bad)).status]).toEqual([bad, 400]);
    }
  });

  it("a guardian's save changes only the fields it sends", async () => {
    expect((await as("mom").put("/v1/medical-card", card)).status).toBe(200);
    expect((await as("sarah").put("/v1/medical-card/mom", { bloodType: "A+", emergencyNote: null })).status).toBe(200);
    expect(readDoc("medical_cards/mom")).toMatchObject({ ...card, bloodType: "A+", emergencyNote: null, lastEditedBy: "sarah" });
  });

  it("the owner's save still writes the whole card (a left-out value is cleared)", async () => {
    await as("mom").put("/v1/medical-card", card);
    await as("mom").put("/v1/medical-card", { allergies: [] });
    expect(readDoc("medical_cards/mom")).toMatchObject({ bloodType: null, allergies: [], medicationItems: [], organDonor: false });
  });

  it("the public share link is rate-limited and checks the token's form", async () => {
    expect((await request(app).get("/v1/medical-card/share/not-a-token")).status).toBe(404);
    let last = 0;
    for (let i = 0; i <= RATE_LIMITS.medicalShare.maxRequests; i++) {
      last = (await request(app).get(`/v1/medical-card/share/${"a".repeat(64)}`)).status;
    }
    expect(last).toBe(429);
  });
});

// ---------------------------------------------------------------------------
describe("7. watch back keeps a revoked link", () => {
  // Mom used to look after Sarah (mom_sarah); Sarah removed her
  const revoked = { guardianId: "mom", protectedPersonId: "sarah", status: "revoked", revokedBy: "sarah", revokedAt: ts(T0) };
  beforeEach(() => seed("guardian_links/mom_sarah", revoked));

  it("neither a request nor an offer overwrites it", async () => {
    expect((await as("mom").post("/v1/watch-back/request", { guardianId: "sarah" })).status).toBe(409);
    expect((await as("sarah").post("/v1/watch-back/offer", { personId: "mom" })).status).toBe(409);
    expect(readDoc("guardian_links/mom_sarah")).toEqual(revoked);
    // Stopping or declining finds no watch-back link and leaves it alone
    await as("sarah").post("/v1/watch-back/stop", { otherId: "mom" });
    await as("sarah").post("/v1/watch-back/respond", { personId: "mom", accept: false });
    expect(readDoc("guardian_links/mom_sarah")).toEqual(revoked);
  });
});

// ---------------------------------------------------------------------------
describe("8. device, invite and safe-zone input", () => {
  it("ble-tag: an id with a slash is refused, not a 500", async () => {
    const r = await as("mom").post("/v1/device/ble-tag", { tagId: "a/b", name: "Keys", type: "tile", action: "paired" });
    expect(r.status).toBe(400);
    const ok = await as("mom").post("/v1/device/ble-tag", { tagId: "1F2E-AA:BB", name: "Keys", type: "tile", action: "paired" });
    expect(ok.status).toBe(200);
  });

  it("ble-sightings: missing fields or a bad timestamp answer 400", async () => {
    const good = { tagId: "T1", latitude: 43.65, longitude: -79.38, rssi: -60, timestamp: iso(Date.now()) };
    expect((await as("mom").post("/v1/device/ble-sightings", { sightings: [{ ...good, tagId: undefined }] })).status).toBe(400);
    expect((await as("mom").post("/v1/device/ble-sightings", { sightings: [{ ...good, latitude: "x" }] })).status).toBe(400);
    expect((await as("mom").post("/v1/device/ble-sightings", { sightings: [{ ...good, timestamp: "yesterday" }] })).status).toBe(400);
    expect((await as("mom").post("/v1/device/ble-sightings", { sightings: [null] })).status).toBe(400);
    expect((await as("mom").post("/v1/device/ble-sightings", { sightings: [good, { ...good, rssi: undefined, timestamp: undefined }] })).status).toBe(200);
    expect(listDocs("users/mom/ble_sightings")).toHaveLength(2);
  });

  it("device token registration and BLE separation alerts are rate-limited", async () => {
    const token = "a".repeat(64);
    let last = 0;
    for (let i = 0; i <= RATE_LIMITS.deviceToken.maxRequests; i++) {
      last = (await as("mom").post("/v1/device/token", { token, platform: "ios" })).status;
    }
    expect(last).toBe(429);
    for (let i = 0; i <= RATE_LIMITS.bleSeparation.maxRequests; i++) {
      last = (await as("mom").post("/v1/device/ble-separation", { tagName: "Keys" })).status;
    }
    expect(last).toBe(429);
  });

  it("invite accept: publicKey must be a short string", async () => {
    const r = await as("kevin").post("/v1/invite/accept", { code: "ABC123", publicKey: { huge: "x" } });
    expect(r.status).toBe(400);
    expect((await as("kevin").post("/v1/invite/accept", { code: "ABC123", publicKey: "x".repeat(201) })).status).toBe(400);
  });

  it("safe zones: at most MAX_SAFE_ZONES per person; editing one still works at the cap", async () => {
    for (let i = 0; i < MAX_SAFE_ZONES; i++) seed(`safe_zones/z${i}`, { userId: "mom", name: `Z${i}`, latitude: 1, longitude: 1 });
    const zone = { name: "Gym", latitude: 43.65, longitude: -79.38, radius: 100 };
    const r = await as("mom").post("/v1/safe-zone/save", zone);
    expect(r.status).toBe(409);
    expect(r.body.code).toBe("SAFE_ZONE_LIMIT");
    expect((await as("mom").post("/v1/safe-zone/save", { ...zone, id: "z1" })).status).toBe(200);
    expect((await as("sarah").post("/v1/safe-zone/save", zone)).status).toBe(200);
  });
});

// ---------------------------------------------------------------------------
describe("9. timeline entries carry retention", () => {
  const entries = (type: string) => listDocs("timeline_entries").map((d) => d.data).filter((e) => e.type === type);

  it("location pause, home timer and BLE separation entries get expireAt", async () => {
    await as("mom").post("/v1/location/pause", { userId: "mom", paused: true });
    await as("mom").post("/v1/home-timer", { deadline: iso(Date.now() + 60 * MIN), label: "Home" });
    await as("mom").post("/v1/home-timer/dismiss", {});
    seed("home_timers/mom", { userId: "mom", status: "active", deadline: ts(Date.now() - MIN) });
    await as("mom").post("/v1/home-timer/expire", {});
    await as("mom").post("/v1/device/ble-separation", { tagName: "Keys" });
    for (const type of ["trackingPaused", "homeTimerSet", "homeTimerDismissed", "homeTimerExpired", "ble_separation"]) {
      const [e] = entries(type);
      expect({ type, expireAt: !!e?.expireAt }).toEqual({ type, expireAt: true });
    }
  });
});

// ---------------------------------------------------------------------------
describe("10. apple_notifications TTL", () => {
  it("firestore.indexes.json declares a TTL policy on apple_notifications.expireAt", () => {
    const json = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../../../firestore.indexes.json"), "utf8"));
    expect(json.fieldOverrides).toContainEqual({ collectionGroup: "apple_notifications", fieldPath: "expireAt", ttl: true, indexes: [] });
  });
});
