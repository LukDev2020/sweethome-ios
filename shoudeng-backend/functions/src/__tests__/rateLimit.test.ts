import { Request, Response } from "express";

jest.mock("firebase-admin", () => require("./helpers/fakeAdmin").fakeAdminModule);
jest.mock("firebase-admin/firestore", () => require("./helpers/fakeAdmin").fakeFirestoreSubmodule);

import * as fs from "fs";
import * as path from "path";
import { fakeDb, resetFakeAdmin, readDoc, listDocs } from "./helpers/fakeAdmin";
import {
  createRateLimiter, RATE_LIMITS, rateLimitDocId, defaultRateLimitKey, cleanupRateLimits, __resetMemoryRateLimits,
} from "../middleware/rateLimit";

function buildReq(overrides: Partial<Request> = {}): Request {
  return {
    uid: "test-user",
    ip: "127.0.0.1",
    headers: {},
    ...overrides,
  } as unknown as Request;
}

function buildRes(): Response & { headers: Record<string, string> } {
  const res: any = { headers: {} };
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  res.set = jest.fn((k: string, v: string) => { res.headers[k] = v; return res; });
  return res;
}

async function hit(limiter: ReturnType<typeof createRateLimiter>, req = buildReq()) {
  const res = buildRes();
  const next = jest.fn();
  await limiter(req, res, next);
  return { res, next };
}

beforeEach(() => {
  resetFakeAdmin();
  __resetMemoryRateLimits();
  jest.restoreAllMocks();
});

describe("createRateLimiter (Firestore store)", () => {
  it("allows requests under the limit and counts them", async () => {
    const limiter = createRateLimiter({ name: "test", windowMs: 60_000, maxRequests: 5 });
    const { res, next } = await hit(limiter);
    expect(next).toHaveBeenCalled();
    expect(res.status).not.toHaveBeenCalledWith(429);
    expect(res.headers["X-RateLimit-Limit"]).toBe("5");
    expect(res.headers["X-RateLimit-Remaining"]).toBe("4");
    const docs = listDocs("rate_limits");
    expect(docs).toHaveLength(1);
    expect(docs[0].id).toBe(rateLimitDocId({ name: "test", windowMs: 60_000, maxRequests: 5 }, "uid:test-user"));
    expect(docs[0].data.count).toBe(1);
    // TTL field: the end of the window
    expect(docs[0].data.expiresAt.toMillis()).toBe((Math.floor(Date.now() / 60_000) + 1) * 60_000);
  });

  it("checks, then counts, in one transaction; a rejected request is not counted", async () => {
    const spy = jest.spyOn(fakeDb, "runTransaction");
    const limiter = createRateLimiter({ name: "test", windowMs: 60_000, maxRequests: 2 });
    await hit(limiter);
    await hit(limiter);
    const third = await hit(limiter);
    expect(spy).toHaveBeenCalledTimes(3);
    expect(third.res.status).toHaveBeenCalledWith(429);
    expect(listDocs("rate_limits")[0].data.count).toBe(2);
  });

  it("when the transaction can't get through (contention), counts by increment + read instead", async () => {
    const aborted = Object.assign(new Error("10 ABORTED: Transaction lock timeout."), { code: 10 });
    jest.spyOn(fakeDb, "runTransaction").mockRejectedValue(aborted);
    jest.spyOn(console, "warn").mockImplementation(() => undefined);
    const limiter = createRateLimiter({ name: "test", windowMs: 60_000, maxRequests: 2 });
    const results = [await hit(limiter), await hit(limiter), await hit(limiter)];
    expect(results.map((r) => r.next.mock.calls.length)).toEqual([1, 1, 0]);
    expect(listDocs("rate_limits")[0].data.count).toBe(3);
  });

  it("returns 429 with Retry-After (seconds left in the window) once the limit is passed", async () => {
    const limiter = createRateLimiter({ name: "test", windowMs: 60_000, maxRequests: 2 });
    await hit(limiter);
    await hit(limiter);
    const { res, next } = await hit(limiter);
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(429);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ error: "Too many requests", retryAfter: expect.any(Number) }));
    const retryAfter = Number(res.headers["Retry-After"]);
    expect(retryAfter).toBeGreaterThanOrEqual(1);
    expect(retryAfter).toBeLessThanOrEqual(60);
  });

  it("a burst of parallel requests lets exactly the limit through, the first included", async () => {
    const limiter = createRateLimiter({ name: "test", windowMs: 60_000, maxRequests: 3 });
    const results = await Promise.all(Array.from({ length: 8 }, () => hit(limiter)));
    // Check-then-increment: exactly the limit gets through (a burst can't reject
    // everyone, the first included), and the rejected ones aren't counted
    expect(results.filter((r) => r.next.mock.calls.length > 0).length).toBe(3);
    expect(results[0].next).toHaveBeenCalled();
    expect(listDocs("rate_limits")[0].data.count).toBe(3);
  });

  it("keys by user when signed in, by IP otherwise", async () => {
    expect(defaultRateLimitKey(buildReq())).toBe("uid:test-user");
    expect(defaultRateLimitKey(buildReq({ uid: undefined }))).toBe("ip:127.0.0.1");
    const limiter = createRateLimiter({ name: "test", windowMs: 60_000, maxRequests: 1 });
    expect((await hit(limiter, buildReq({ uid: "a" }))).next).toHaveBeenCalled();
    // Same IP, another user: own bucket
    expect((await hit(limiter, buildReq({ uid: "b" }))).next).toHaveBeenCalled();
    expect((await hit(limiter, buildReq({ uid: "a" }))).next).not.toHaveBeenCalled();
  });

  it("fails open when Firestore throws", async () => {
    jest.spyOn(fakeDb, "collection").mockImplementationOnce(() => { throw new Error("Firestore unavailable"); });
    jest.spyOn(console, "error").mockImplementation(() => undefined);
    const limiter = createRateLimiter({ name: "test", windowMs: 60_000, maxRequests: 5 });
    const { next } = await hit(limiter);
    expect(next).toHaveBeenCalled();
  });

  it("fail-closed limits reject with 503 and Retry-After when the store fails", async () => {
    jest.spyOn(fakeDb, "collection").mockImplementationOnce(() => { throw new Error("firestore down"); });
    jest.spyOn(console, "error").mockImplementation(() => undefined);
    const { res, next } = await hit(createRateLimiter(RATE_LIMITS.sms));
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(503);
    expect(res.headers["Retry-After"]).toBe("5");
  });
});

describe("createRateLimiter (memory store)", () => {
  it("counts per instance without touching Firestore", async () => {
    const spy = jest.spyOn(fakeDb, "collection");
    const limiter = createRateLimiter({ name: "mem", windowMs: 60_000, maxRequests: 2, store: "memory" });
    expect((await hit(limiter)).next).toHaveBeenCalled();
    expect((await hit(limiter)).next).toHaveBeenCalled();
    const third = await hit(limiter);
    expect(third.next).not.toHaveBeenCalled();
    expect(third.res.status).toHaveBeenCalledWith(429);
    expect(Number(third.res.headers["Retry-After"])).toBeGreaterThanOrEqual(1);
    expect(spy).not.toHaveBeenCalled();
    expect(listDocs("rate_limits")).toHaveLength(0);
  });

  it("a new window starts a new count", async () => {
    const now = jest.spyOn(Date, "now").mockReturnValue(1_000_000_000_000);
    const limiter = createRateLimiter({ name: "mem", windowMs: 60_000, maxRequests: 1, store: "memory" });
    expect((await hit(limiter)).next).toHaveBeenCalled();
    expect((await hit(limiter)).next).not.toHaveBeenCalled();
    now.mockReturnValue(1_000_000_000_000 + 60_000);
    expect((await hit(limiter)).next).toHaveBeenCalled();
  });

  it("telemetry, sign-in, refresh and Twilio callbacks are counted in memory", () => {
    for (const c of [RATE_LIMITS.telemetry, RATE_LIMITS.auth, RATE_LIMITS.authRefresh, RATE_LIMITS.webhook]) {
      expect(c.store).toBe("memory");
    }
    // Secrets and money stay shared across instances
    for (const c of [RATE_LIMITS.invite, RATE_LIMITS.inviteIp, RATE_LIMITS.crewJoin, RATE_LIMITS.sms, RATE_LIMITS.voiceCall, RATE_LIMITS.sosTrigger]) {
      expect((c as { store?: string }).store ?? "firestore").toBe("firestore");
    }
  });
});

describe("RATE_LIMITS presets", () => {
  it("sign-in is generous for carrier NAT; refresh higher still and never fail-closed", () => {
    expect(RATE_LIMITS.auth.maxRequests).toBeGreaterThanOrEqual(30);
    expect(RATE_LIMITS.authRefresh.maxRequests).toBeGreaterThanOrEqual(300);
    expect((RATE_LIMITS.authRefresh as { failClosed?: boolean }).failClosed).toBeFalsy();
  });

  it("sms preset allows 3 requests per 10 minutes and fails closed", () => {
    expect(RATE_LIMITS.sms).toMatchObject({ windowMs: 600_000, maxRequests: 3, failClosed: true });
  });

  it("SOS trigger has its own bucket that allows a second emergency in the same hour", () => {
    expect(RATE_LIMITS.sosTrigger.maxRequests).toBeGreaterThanOrEqual(10);
    expect(RATE_LIMITS.voiceCall.name).not.toBe(RATE_LIMITS.sosTrigger.name);
  });

  it("general preset allows 100 requests per minute", () => {
    expect(RATE_LIMITS.general).toMatchObject({ windowMs: 60_000, maxRequests: 100 });
  });

  it("publicShare preset allows 20 requests per hour", () => {
    expect(RATE_LIMITS.publicShare).toMatchObject({ windowMs: 3_600_000, maxRequests: 20 });
  });

  it("telemetry preset allows 120 requests per minute", () => {
    expect(RATE_LIMITS.telemetry).toMatchObject({ windowMs: 60_000, maxRequests: 120 });
  });

  it("every preset has a unique bucket name", () => {
    const names = Object.values(RATE_LIMITS).map((c) => c.name);
    expect(new Set(names).size).toBe(names.length);
  });
});

describe("rate_limits clean-up is Firestore TTL", () => {
  it("the collection has a TTL policy on expiresAt (and no index on it)", () => {
    const file = path.resolve(__dirname, "../../../firestore.indexes.json");
    const overrides = JSON.parse(fs.readFileSync(file, "utf8")).fieldOverrides as any[];
    const o = overrides.find((x) => x.collectionGroup === "rate_limits" && x.fieldPath === "expiresAt");
    expect(o).toMatchObject({ ttl: true, indexes: [] });
  });

  it("the daily job's step is a harmless no-op", async () => {
    await createRateLimiter({ name: "test", windowMs: 1, maxRequests: 5 })(buildReq(), buildRes(), jest.fn());
    expect(await cleanupRateLimits()).toBe(0);
    expect(readDoc(`rate_limits/${listDocs("rate_limits")[0].id}`)).toBeDefined();
  });
});
