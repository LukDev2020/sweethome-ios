/**
 * Fixes for what the route probes (src/__tests__/probe/) found, 2026-12-10:
 *  F1  PUT /v1/duty-schedule with `slots` not a list answered 500 (now 400)
 *  F2  POST /v1/auth/signup with a bad idToken answered 500 (now 401, like login)
 *  F3  a user doc with only a few fields — a merge write that landed after the
 *      account was deleted, while its access token was still valid — answered
 *      500 on GET /me and counted as an account at sign-in and refresh
 *
 * Real Express app on the in-memory Firestore.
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
jest.mock("../middleware/subscription", () => ({
  requireFeature: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));

import request from "supertest";
import jwt from "jsonwebtoken";
import { resetFakeAdmin, seed, readDoc, listDocs, tokenFor, validTokens, ts } from "./helpers/fakeAdmin";
import { __resetMemoryRateLimits } from "../middleware/rateLimit";
import { isAccountDoc } from "../services/identity";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { app } = require("../app");

const JWT_SECRET = "shoudeng-dev-jwt-secret-do-not-use-in-prod";
const as = (uid: string) => ({
  get: (p: string) => request(app).get(p).set("Authorization", `Bearer ${tokenFor(uid)}`),
  post: (p: string, body: object = {}) => request(app).post(p).set("Authorization", `Bearer ${tokenFor(uid)}`).send(body),
  put: (p: string, body: object = {}) => request(app).put(p).set("Authorization", `Bearer ${tokenFor(uid)}`).send(body),
});
const phoneToken = (uid: string) => {
  const token = `phone-token-${uid}`;
  validTokens.set(token, { uid, phone_number: "+14165550123", firebase: { sign_in_provider: "phone" } });
  return token;
};

beforeEach(() => {
  resetFakeAdmin();
  __resetMemoryRateLimits();
  validTokens.clear();
  seed("users/mom", { displayName: "Mom", role: "protected", createdAt: ts(Date.parse("2026-11-01T00:00:00Z")) });
  seed("users/sarah", { displayName: "Sarah", role: "guardian" });
  seed("guardian_links/sarah_mom", {
    guardianId: "sarah", protectedPersonId: "mom", status: "active", permissions: { canSeeLocation: true },
  });
  // What a merge write leaves behind after the account was deleted
  seed("users/ghost", { termsVersion: "v1", crewId: "c1" });
});

describe("F1: duty schedule slots must be a list of objects", () => {
  it.each([
    ["a number", -1],
    ["true", true],
    ["an object", { startHour: 9, endHour: 17 }],
    ["a string", "9-17"],
  ])("slots as %s → 400", async (_name, slots) => {
    const res = await as("mom").put("/v1/duty-schedule", { guardianId: "sarah", slots });
    expect(res.status).toBe(400);
  });

  it("slot entries and dayOfWeek must have the right shape", async () => {
    expect((await as("mom").put("/v1/duty-schedule", { guardianId: "sarah", slots: [null] })).status).toBe(400);
    expect((await as("mom").put("/v1/duty-schedule", { guardianId: "sarah", slots: [[9, 17]] })).status).toBe(400);
    expect((await as("mom").put("/v1/duty-schedule",
      { guardianId: "sarah", slots: [{ startHour: 9, endHour: 17, dayOfWeek: 3 }] })).status).toBe(400);
    expect((await as("mom").put("/v1/duty-schedule",
      { guardianId: { $gt: "" }, slots: [{ startHour: 9, endHour: 17 }] })).status).toBe(400);
    expect((await as("mom").put("/v1/duty-schedule",
      { guardianId: "sarah", slots: Array.from({ length: 51 }, () => ({ startHour: 9, endHour: 17 })) })).status).toBe(400);
  });

  it("a good schedule still saves", async () => {
    const res = await as("mom").put("/v1/duty-schedule",
      { guardianId: "sarah", slots: [{ startHour: 22, endHour: 6, dayOfWeek: [1, 2] }, { startHour: 9, endHour: 17 }] });
    expect(res.status).toBe(200);
    expect(listDocs("duty_schedules")).toHaveLength(2 + 7);
  });
});

describe("F2: sign-up with a bad idToken is 401, not 500", () => {
  it.each([["empty", ""], ["0", 0], ["null", null]])("signupToken %s and a bad idToken → 401", async (_n, signupToken) => {
    const res = await request(app).post("/v1/auth/signup")
      .send({ idToken: "not-a-real-token", signupToken, displayName: "Wei", role: "protected" });
    expect(res.status).toBe(401);
  });

  it("a good idToken still signs up", async () => {
    const res = await request(app).post("/v1/auth/signup")
      .send({ idToken: phoneToken("wei"), displayName: "Wei", role: "protected", countryCode: "CA" });
    expect(res.status).toBe(201);
    expect(readDoc("users/wei")).toMatchObject({ displayName: "Wei", role: "protected" });
  });
});

describe("F3: a doc with only a few fields is not an account", () => {
  it("isAccountDoc needs a role and a name", () => {
    const snap = (data?: Record<string, unknown>) => ({ exists: !!data, data: () => data });
    expect(isAccountDoc(snap({ displayName: "Mom", role: "protected" }))).toBe(true);
    expect(isAccountDoc(snap({ termsVersion: "v1" }))).toBe(false);
    expect(isAccountDoc(snap({ displayName: "Mom" }))).toBe(false);
    expect(isAccountDoc(snap(undefined))).toBe(false);
    expect(isAccountDoc(null)).toBe(false);
  });

  it("GET /me: 404 for the leftover doc, never 500", async () => {
    const res = await as("ghost").get("/v1/user/me");
    expect(res.status).toBe(404);
  });

  it("GET /me: an account missing a field still answers every field the app decodes", async () => {
    const res = await as("sarah").get("/v1/user/me");
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      id: "sarah", displayName: "Sarah", role: "guardian", avatarInitial: "S",
      timeZone: "UTC", countryCode: "US", cityName: "", createdAt: "1970-01-01T00:00:00.000Z",
    });
    expect((await as("mom").get("/v1/user/me")).body.createdAt).toBe("2026-11-01T00:00:00.000Z");
  });

  it("consent from a deleted account's token doesn't bring the doc back", async () => {
    const records = [{ item: "terms.accept", copyVersion: "v2", action: "granted",
      at: "2026-12-10T10:00:00Z", appVersion: "1.1.0", locale: "en_CA", deviceId: "D1" }];
    expect((await as("gone").post("/v1/user/consent", { records })).status).toBe(404);
    expect((await as("gone").post("/v1/user/consent", { type: "cross_border_transfer", version: "v1" })).status).toBe(404);
    expect(readDoc("users/gone")).toBeUndefined();
    // A real account still records both
    expect((await as("mom").post("/v1/user/consent", { records })).status).toBe(200);
    expect((await as("mom").post("/v1/user/consent", { type: "cross_border_transfer", version: "v1" })).status).toBe(200);
    expect(readDoc("users/mom")).toMatchObject({ displayName: "Mom", dataTransferConsentVersion: "v1" });
  });

  it("refresh refuses the leftover doc", async () => {
    const refreshToken = jwt.sign({ uid: "ghost", type: "refresh" }, JWT_SECRET, { expiresIn: "30d" });
    expect((await request(app).post("/v1/auth/refresh").send({ refreshToken })).status).toBe(401);
  });

  it("phone sign-in: no account → sign up, which replaces the leftover doc", async () => {
    const token = phoneToken("ghost");
    expect((await request(app).post("/v1/auth/login").send({ idToken: token })).status).toBe(404);
    const created = await request(app).post("/v1/auth/signup")
      .send({ idToken: token, displayName: "Back", role: "guardian", countryCode: "CA" });
    expect(created.status).toBe(201);
    const doc = readDoc("users/ghost")!;
    expect(doc).toMatchObject({ displayName: "Back", role: "guardian" });
    expect(doc.crewId).toBeUndefined();
    expect((await as("ghost").get("/v1/user/me")).status).toBe(200);
  });
});
