/**
 * Device tokens (T5): one doc per physical APNs token, owned by whoever registered
 * it last; several devices per user; DELETE on sign-out removes only the caller's.
 *
 * Real routes (routes/device.ts) and real push fan-out (services/push.ts) over the
 * in-memory Firestore; APNs is the recording fake transport from helpers/fakeAdmin.
 */
jest.mock("firebase-admin", () => require("./helpers/fakeAdmin").fakeAdminModule);
jest.mock("firebase-admin/firestore", () => require("./helpers/fakeAdmin").fakeFirestoreSubmodule);
jest.mock("@google-cloud/bigquery", () => ({
  BigQuery: jest.fn().mockImplementation(() => ({
    query: jest.fn(async () => [[]]),
    dataset: () => ({ table: () => ({ insert: jest.fn(async () => undefined) }) }),
  })),
}));

import request from "supertest";
import {
  resetFakeAdmin, seed, readDoc, listDocs, tokenFor, sentMessages, failingTokens, ts,
} from "./helpers/fakeAdmin";
import { sendPushToUser, deviceTokenDocId } from "../services/push";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { app } = require("../app");

const IPHONE = "a".repeat(64);
const IPAD = "b".repeat(64);
const as = (uid: string) => ({ Authorization: `Bearer ${tokenFor(uid)}` });
const register = (uid: string, token: string, environment = "production") =>
  request(app).post("/v1/device/token").set(as(uid)).send({ token, platform: "ios", environment });
const unregister = (uid: string, body: Record<string, unknown>) =>
  request(app).delete("/v1/device/token").set(as(uid)).send(body);
const msg = { notification: { title: "SOS", body: "Mom needs help" } };
const tokensOf = (uid: string) =>
  listDocs("device_tokens").filter((d) => d.data.userId === uid).map((d) => d.data.token).sort();

beforeEach(() => {
  resetFakeAdmin();
  jest.spyOn(console, "log").mockImplementation(() => undefined);
  jest.spyOn(console, "warn").mockImplementation(() => undefined);
  jest.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => jest.restoreAllMocks());

describe("POST /v1/device/token", () => {
  it("stores one doc per token, keyed by sha256(token)", async () => {
    const res = await register("sarah", IPHONE, "development");
    expect(res.status).toBe(200);
    expect(deviceTokenDocId(IPHONE)).toMatch(/^[0-9a-f]{64}$/);
    expect(readDoc(`device_tokens/${deviceTokenDocId(IPHONE)}`)).toMatchObject({
      userId: "sarah", token: IPHONE, platform: "ios", environment: "development",
    });
    expect(listDocs("device_tokens")).toHaveLength(1);
  });

  it("a guardian's iPhone and iPad both keep their registration, and both get the SOS", async () => {
    await register("sarah", IPHONE);
    await register("sarah", IPAD);
    expect(tokensOf("sarah")).toEqual([IPHONE, IPAD]);

    const r = await sendPushToUser("sarah", msg, "SOS");
    expect(r).toEqual({ successCount: 2, failureCount: 0, allFailed: false, deviceCount: 2 });
    expect(sentMessages.map((m) => m.token).sort()).toEqual([IPHONE, IPAD]);
  });

  it("registering again on the same phone updates the one doc", async () => {
    await register("sarah", IPHONE, "development");
    await register("sarah", IPHONE, "production");
    expect(listDocs("device_tokens")).toHaveLength(1);
    expect(readDoc(`device_tokens/${deviceTokenDocId(IPHONE)}`)).toMatchObject({ environment: "production" });
  });

  it("the same phone signed into another account moves to it: the old account's pushes stop", async () => {
    await register("mom", IPHONE);
    await register("kevin", IPHONE);

    expect(listDocs("device_tokens")).toHaveLength(1);
    expect(readDoc(`device_tokens/${deviceTokenDocId(IPHONE)}`)).toMatchObject({ userId: "kevin" });

    const toMom = await sendPushToUser("mom", msg, "SOS");
    expect(toMom.allFailed).toBe(true);
    expect(sentMessages).toHaveLength(0);
    await sendPushToUser("kevin", msg, "SOS");
    expect(sentMessages.map((m) => m.token)).toEqual([IPHONE]);
  });

  it("a legacy `${uid}_${platform}` doc of the same token is removed (same or another account)", async () => {
    seed("device_tokens/mom_ios", { userId: "mom", token: IPHONE, platform: "ios", environment: "production" });
    seed("device_tokens/sarah_ios", { userId: "sarah", token: IPHONE, platform: "ios", environment: "production" });
    await register("sarah", IPHONE);

    expect(readDoc("device_tokens/mom_ios")).toBeUndefined();
    expect(readDoc("device_tokens/sarah_ios")).toBeUndefined();
    expect(listDocs("device_tokens").map((d) => d.id)).toEqual([deviceTokenDocId(IPHONE)]);
  });

  it("a legacy doc of another device of the same user stays (the iPad that hasn't opened the app since)", async () => {
    seed("device_tokens/sarah_ios", { userId: "sarah", token: IPAD, platform: "ios", environment: "production" });
    await register("sarah", IPHONE);
    expect(tokensOf("sarah")).toEqual([IPHONE, IPAD]);
    await sendPushToUser("sarah", msg, "SOS");
    expect(sentMessages.map((m) => m.token).sort()).toEqual([IPHONE, IPAD]);
  });

  it("still refuses a value that can't be an APNs token", async () => {
    const res = await register("sarah", "abc/../../3/device/x");
    expect(res.status).toBe(400);
    expect(listDocs("device_tokens")).toHaveLength(0);
  });
});

describe("DELETE /v1/device/token (sign-out)", () => {
  it("removes the caller's registration of this phone; their other devices keep getting pushes", async () => {
    await register("sarah", IPHONE);
    await register("sarah", IPAD);
    const res = await unregister("sarah", { token: IPHONE });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, removed: 1 });
    expect(tokensOf("sarah")).toEqual([IPAD]);

    await sendPushToUser("sarah", msg, "SOS");
    expect(sentMessages.map((m) => m.token)).toEqual([IPAD]);
  });

  it("never removes a token registered to someone else", async () => {
    await register("kevin", IPHONE);
    const res = await unregister("mom", { token: IPHONE });
    expect(res.status).toBe(200);
    expect(res.body.removed).toBe(0);
    expect(readDoc(`device_tokens/${deviceTokenDocId(IPHONE)}`)).toMatchObject({ userId: "kevin" });
  });

  it("removes a legacy doc of the caller holding that token", async () => {
    seed("device_tokens/sarah_ios", { userId: "sarah", token: IPHONE, platform: "ios" });
    const res = await unregister("sarah", { token: IPHONE });
    expect(res.body.removed).toBe(1);
    expect(readDoc("device_tokens/sarah_ios")).toBeUndefined();
  });

  it("is idempotent, and needs a token", async () => {
    expect((await unregister("sarah", { token: IPHONE })).body).toEqual({ success: true, removed: 0 });
    expect((await unregister("sarah", {})).status).toBe(400);
    expect((await unregister("sarah", { token: "x/../y" })).status).toBe(400);
  });

  it("a late sign-out (signedOutAt) never removes a registration made after it", async () => {
    const signedOutAt = new Date(Date.now() - 60_000).toISOString();
    // Signed out a minute ago; the DELETE is slow. Meanwhile the same account signs
    // in again on this phone and registers.
    await register("sarah", IPHONE);
    const res = await unregister("sarah", { token: IPHONE, signedOutAt });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, removed: 0 });
    expect(tokensOf("sarah")).toEqual([IPHONE]);
  });

  it("with signedOutAt, removes the registrations from before the sign-out (legacy docs included)", async () => {
    seed(`device_tokens/${deviceTokenDocId(IPHONE)}`, { userId: "sarah", token: IPHONE, platform: "ios", updatedAt: ts(Date.now() - 3600_000) });
    seed("device_tokens/sarah_ios", { userId: "sarah", token: IPHONE, platform: "ios" }); // no updatedAt: old
    const res = await unregister("sarah", { token: IPHONE, signedOutAt: new Date().toISOString() });
    expect(res.body).toEqual({ success: true, removed: 2 });
    expect(tokensOf("sarah")).toEqual([]);
  });

  it("refuses a signedOutAt that is not a date; null or absent = remove all (older apps)", async () => {
    await register("sarah", IPHONE);
    expect((await unregister("sarah", { token: IPHONE, signedOutAt: "yesterday" })).status).toBe(400);
    expect((await unregister("sarah", { token: IPHONE, signedOutAt: 12 })).status).toBe(400);
    expect(tokensOf("sarah")).toEqual([IPHONE]);
    expect((await unregister("sarah", { token: IPHONE, signedOutAt: null })).body.removed).toBe(1);
  });

  it("requires sign-in", async () => {
    const res = await request(app).delete("/v1/device/token").send({ token: IPHONE });
    expect(res.status).toBe(401);
  });
});

describe("dead tokens with the new ids", () => {
  it("410 Unregistered prunes only the dead device's doc", async () => {
    await register("sarah", IPHONE);
    await register("sarah", IPAD);
    failingTokens.add(IPAD);

    const r = await sendPushToUser("sarah", msg, "SOS");
    expect(r).toEqual({ successCount: 1, failureCount: 1, allFailed: false, deviceCount: 2 });
    expect(readDoc(`device_tokens/${deviceTokenDocId(IPAD)}`)).toBeUndefined();
    expect(readDoc(`device_tokens/${deviceTokenDocId(IPHONE)}`)).toBeDefined();
  });

  it("a token registered again while Apple answered is kept", async () => {
    const id = deviceTokenDocId(IPHONE);
    seed(`device_tokens/${id}`, { userId: "sarah", token: IPHONE, environment: "production", updatedAt: ts("2026-12-01T00:00:00Z") });
    failingTokens.add(IPHONE);
    // The read happens before Apple answers; simulate the re-registration in between
    const { __setApnsTransportForTests } = require("../services/apns");
    __setApnsTransportForTests(async () => {
      seed(`device_tokens/${id}`, { userId: "kevin", token: IPHONE, environment: "production", updatedAt: ts("2026-12-04T00:00:00Z") });
      return { status: 410, headers: {}, body: JSON.stringify({ reason: "Unregistered" }) };
    });
    await sendPushToUser("sarah", msg, "SOS");
    expect(readDoc(`device_tokens/${id}`)).toMatchObject({ userId: "kevin" });
  });

  it("an old app's token that is registered twice (legacy + new doc) is pushed once", async () => {
    seed("device_tokens/sarah_ios", { userId: "sarah", token: IPHONE, platform: "ios" });
    seed(`device_tokens/${deviceTokenDocId(IPHONE)}`, { userId: "sarah", token: IPHONE, platform: "ios" });
    const r = await sendPushToUser("sarah", msg, "SOS");
    expect(r.successCount).toBe(1);
    expect(sentMessages).toHaveLength(1);
  });
});
