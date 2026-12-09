/**
 * Load-test findings (gt-perf, 2026-12-08):
 *  P4  /sos/resolve: check and close in one transaction; only the winner writes the
 *      timeline entry and pushes; every other resolve gets 200 alreadyResolved.
 *      Same for a duress end racing a typed-code end.
 *  P5  Firestore rate limits are check-then-increment; the SOS limit counts only a
 *      NEW SOS (joining the open one never counts; the first always passes).
 *  P7  The guardian dashboard reads the open SOS from user_telemetry.activeSosId.
 *  P8  checkHeartbeatMissing step budgets come from the time left in the run.
 *  +   Firestore ABORTED answers a retryable 503 + Retry-After.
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
jest.mock("../services/sms", () => ({
  ...jest.requireActual("../services/sms"),
  sendSOSSms: jest.fn(async () => true),
  hasAppInstalled: async () => true,
}));
jest.mock("../services/twilio", () => ({
  ...jest.requireActual("../services/twilio"),
  initiateVoiceCall: jest.fn(async () => null),
  placeVoiceCall: jest.fn(async () => ({ callSid: null, outcome: "not_placed", token: null })),
  cancelActiveCalls: jest.fn(async () => undefined),
}));

import request from "supertest";
import * as admin from "firebase-admin";
import { resetFakeAdmin, seed, readDoc, listDocs, sentMessages, tokenFor, ts } from "./helpers/fakeAdmin";
import { __resetMemoryRateLimits, RATE_LIMITS, rateLimitDocId } from "../middleware/rateLimit";
import { isContention } from "../services/contention";
import { openSOSDocOf } from "../routes/guardian";
import { newerPressJoined } from "../routes/sos";
import { stepBudgetMs, runHeartbeatSteps, RUN_DEADLINE_MS } from "../scheduled/heartbeatCheck";
import { runTtlCleanup } from "../scheduled/ttlCleanup";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { app } = require("../app");
const db = admin.firestore();
const auth = (uid: string) => ({ Authorization: `Bearer ${tokenFor(uid)}` });
const pushTo = (token: string) => sentMessages.filter((m) => m.token === token);
const aborted = () => Object.assign(new Error("10 ABORTED: Transaction lock timeout."), { code: 10 });

function seedFamily() {
  seed("users/mom", { displayName: "Mom", role: "protected", locale: "en", timeZone: "Asia/Shanghai", trialExempt: true });
  seed("users/sarah", { displayName: "Sarah", role: "guardian", locale: "en" });
  seed("users/kevin", { displayName: "Kevin", role: "guardian", locale: "en" });
  seed("guardian_links/sarah_mom", { guardianId: "sarah", protectedPersonId: "mom", status: "active", permissions: {} });
  seed("guardian_links/kevin_mom", { guardianId: "kevin", protectedPersonId: "mom", status: "active", permissions: {} });
  seed("device_tokens/t_mom", { userId: "mom", token: "tok-mom" });
  seed("device_tokens/t_sarah", { userId: "sarah", token: "tok-sarah" });
  seed("device_tokens/t_kevin", { userId: "kevin", token: "tok-kevin" });
  seed("user_telemetry/mom", { lastHeartbeat: ts(new Date()) });
}

beforeEach(() => {
  resetFakeAdmin();
  __resetMemoryRateLimits();
  sentMessages.length = 0;
  jest.restoreAllMocks();
  seedFamily();
});

const trigger = (body: Record<string, unknown> = {}) =>
  request(app).post("/v1/sos/trigger").set(auth("mom")).send({ protectedPersonId: "mom", triggerMethod: "longPress", ...body });
const resolve = (uid: string, sosEventId: string, resolution: string, endedVia?: string) =>
  request(app).post("/v1/sos/resolve").set(auth(uid)).send({ sosEventId, resolution, ...(endedVia ? { endedVia } : {}) });
const resolvedEntries = () => listDocs("timeline_entries").filter((e) => e.data.type === "sosResolved");

// ---------------------------------------------------------------------------
// P4
// ---------------------------------------------------------------------------

describe("P4: /sos/resolve is one transaction, idempotent", () => {
  it("the person twice + a guardian at once: one winner, one entry, pushes that match the winner", async () => {
    for (let trial = 0; trial < 5; trial++) {
      resetFakeAdmin();
      seedFamily();
      const id = (await trigger()).body.sosEventId as string;
      sentMessages.length = 0;
      const answers = await Promise.all([
        resolve("mom", id, "protectedCancelled", "biometric"),
        resolve("mom", id, "protectedCancelled", "biometric"),
        resolve("sarah", id, "guardianConfirmedSafe"),
      ]);
      expect(answers.map((a) => a.status)).toEqual([200, 200, 200]);
      expect(answers.filter((a) => a.body.alreadyResolved === true)).toHaveLength(2);
      expect(resolvedEntries()).toHaveLength(1);

      const sos = readDoc(`sos_events/${id}`)!;
      if (sos.resolvedBy === "mom") {
        // The person won: each guardian is told once, the person nothing
        expect(pushTo("tok-sarah").map((m) => m.payload.action)).toEqual(["sos_resolved_by_person"]);
        expect(pushTo("tok-kevin").map((m) => m.payload.action)).toEqual(["sos_resolved_by_person"]);
        expect(pushTo("tok-mom")).toHaveLength(0);
      } else {
        expect(sos.resolvedBy).toBe("sarah");
        expect(pushTo("tok-mom").map((m) => m.payload.action)).toEqual(["sos_resolved"]);
        expect(pushTo("tok-sarah").filter((m) => m.payload.action === "sos_resolved_by_person")).toHaveLength(0);
      }
      // The losers' answer carries the stored resolution
      for (const a of answers.filter((x) => x.body.alreadyResolved)) expect(a.body.resolution).toBe(sos.resolution);
    }
  });

  it("a resolve of an already closed SOS: 200 alreadyResolved, nothing written or sent", async () => {
    const id = (await trigger()).body.sosEventId as string;
    expect((await resolve("sarah", id, "guardianConfirmedSafe")).status).toBe(200);
    sentMessages.length = 0;
    const again = await resolve("kevin", id, "guardianConfirmedSafe");
    expect(again.status).toBe(200);
    expect(again.body).toEqual({ success: true, sosEventId: id, alreadyResolved: true, resolution: "guardianConfirmedSafe" });
    expect(resolvedEntries()).toHaveLength(1);
    expect(sentMessages).toHaveLength(0);
    expect(readDoc(`sos_events/${id}`)!.resolvedBy).toBe("sarah");
  });

  it("someone with no link still gets 403 for a closed SOS (no answer leaks)", async () => {
    seed("users/eve", { displayName: "Eve", role: "guardian" });
    const id = (await trigger()).body.sosEventId as string;
    await resolve("sarah", id, "guardianConfirmedSafe");
    expect((await resolve("eve", id, "guardianConfirmedSafe")).status).toBe(403);
  });

  it("duress end racing a typed-code end: never both closed and a coercion alert; one entry", async () => {
    for (let trial = 0; trial < 5; trial++) {
      resetFakeAdmin();
      seedFamily();
      const id = (await trigger()).body.sosEventId as string;
      sentMessages.length = 0;
      const answers = await Promise.all([
        resolve("mom", id, "protectedCancelled", "duress"),
        resolve("mom", id, "protectedCancelled", "safeCode"),
      ]);
      expect(answers.map((a) => a.status)).toEqual([200, 200]);
      const sos = readDoc(`sos_events/${id}`)!;
      const coercion = pushTo("tok-sarah").filter((m) => m.payload.action === "sos_alert");
      if (sos.resolvedAt) {
        // The typed code won: the duress "end" came too late, nobody is alerted
        expect(sos.duressCancelled).not.toBe(true);
        expect(coercion).toHaveLength(0);
      } else {
        // Duress won: still open for the guardians, the typed end kept it open
        expect(sos.duressCancelled).toBe(true);
        expect(coercion).toHaveLength(1);
      }
      expect(resolvedEntries()).toHaveLength(1);
    }
  });

  it("a duress end after a guardian closed it: 200 (looks like any end), no alert", async () => {
    const id = (await trigger()).body.sosEventId as string;
    await resolve("sarah", id, "guardianConfirmedSafe");
    sentMessages.length = 0;
    const r = await resolve("mom", id, "protectedCancelled", "duress");
    expect(r.status).toBe(200);
    expect(r.body.success).toBe(true);
    expect(sentMessages).toHaveLength(0);
    expect(readDoc(`sos_events/${id}`)!.duressCancelled).toBeUndefined();
  });

  it("the winner clears user_telemetry.activeSosId", async () => {
    const id = (await trigger()).body.sosEventId as string;
    expect(readDoc("user_telemetry/mom")!.activeSosId).toBe(id);
    await resolve("sarah", id, "guardianConfirmedSafe");
    expect(readDoc("user_telemetry/mom")!.activeSosId).toBeNull();
  });

  it("contention (ABORTED) answers 503 + Retry-After, nothing closed", async () => {
    const id = (await trigger()).body.sosEventId as string;
    jest.spyOn(console, "warn").mockImplementation(() => undefined);
    jest.spyOn(db, "runTransaction").mockRejectedValueOnce(aborted());
    const r = await resolve("sarah", id, "guardianConfirmedSafe");
    expect(r.status).toBe(503);
    expect(r.headers["retry-after"]).toBe("2");
    expect(r.body.code).toBe("contention");
    expect(readDoc(`sos_events/${id}`)!.resolvedAt).toBeNull();
  });

  it("a new press that joined while the cancel was on its way keeps the SOS open", async () => {
    const id = (await trigger({ clientSOSId: "first-press-01" })).body.sosEventId as string;
    // The phone cancelled the first press, then pressed again: the new press joined
    // before the cancel arrived
    expect((await trigger({ clientSOSId: "second-press-02" })).body.sosEventId).toBe(id);
    sentMessages.length = 0;
    const byClientId = await resolve("mom", "first-press-01", "protectedCancelled", "biometric");
    expect(byClientId.status).toBe(200);
    expect(byClientId.body.keptOpenForNewPress).toBe(true);
    expect(readDoc(`sos_events/${id}`)!.resolvedAt).toBeNull();
    expect(resolvedEntries()).toHaveLength(0);
    expect(sentMessages).toHaveLength(0);
    // Cancelling the newest press closes it
    expect((await resolve("mom", "second-press-02", "protectedCancelled", "biometric")).body.keptOpenForNewPress).toBeUndefined();
    expect(readDoc(`sos_events/${id}`)!.resolvedAt).not.toBeNull();
  });

  it("a press and a cancel (server id) at once: the press is never lost", async () => {
    for (let trial = 0; trial < 10; trial++) {
      resetFakeAdmin();
      seedFamily();
      const id = (await trigger({ clientSOSId: "first-press-01" })).body.sosEventId as string;
      const [, press] = await Promise.all([
        resolve("mom", id, "protectedCancelled", "biometric"),
        trigger({ clientSOSId: "second-press-02" }),
      ]);
      expect([200, 201]).toContain(press.status);
      const open = listDocs("sos_events").filter((d) => d.data.resolvedAt === null);
      expect(open).toHaveLength(1);
    }
  });

  it("newerPressJoined: by id order, else by join time", () => {
    const at = (ms: number) => ({ toMillis: () => ms });
    expect(newerPressJoined({ clientSOSIds: ["a", "b"] }, "a", 0)).toBe(true);
    expect(newerPressJoined({ clientSOSIds: ["a", "b"] }, "b", 0)).toBe(false);
    expect(newerPressJoined({ clientSOSIds: ["a"], lastJoinAt: at(10_000) }, null, 10_500)).toBe(true);
    expect(newerPressJoined({ clientSOSIds: ["a"], lastJoinAt: at(10_000) }, null, 60_000)).toBe(false);
    expect(newerPressJoined({}, null, 0)).toBe(false);
  });

  it("isContention: ABORTED by code or message only", () => {
    expect(isContention(aborted())).toBe(true);
    expect(isContention({ code: "aborted" })).toBe(true);
    expect(isContention(new Error("10 ABORTED: Too much contention"))).toBe(true);
    expect(isContention(new Error("3 INVALID_ARGUMENT: Transaction is invalid or closed."))).toBe(true);
    expect(isContention(new Error("3 INVALID_ARGUMENT: bad field"))).toBe(false);
    expect(isContention(new Error("boom"))).toBe(false);
    expect(isContention({ code: 14 })).toBe(false);
    expect(isContention(null)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// P5
// ---------------------------------------------------------------------------

describe("P5: the SOS limit counts only a new SOS", () => {
  const bucket = () => readDoc(`rate_limits/${rateLimitDocId(RATE_LIMITS.sosTrigger, "uid:mom")}`);

  it("60 presses at once: one SOS, every press answered (none rate-limited), counted once", async () => {
    const answers = await Promise.all(Array.from({ length: 60 }, (_, i) =>
      trigger({ clientSOSId: `press-${String(i).padStart(4, "0")}` })));
    const statuses = answers.map((a) => a.status);
    expect(statuses.filter((s) => s === 429)).toHaveLength(0);
    expect(statuses.filter((s) => s === 201)).toHaveLength(1);
    expect(statuses.every((s) => s === 200 || s === 201 || s === 503)).toBe(true);
    expect(listDocs("sos_events")).toHaveLength(1);
    expect(bucket()!.count).toBe(1);
  });

  it("joining the open SOS never counts, even with the bucket full", async () => {
    const id = (await trigger()).body.sosEventId as string;
    seed(`rate_limits/${rateLimitDocId(RATE_LIMITS.sosTrigger, "uid:mom")}`, { count: 999 });
    const again = await trigger({ clientSOSId: "another-press-1" });
    expect(again.status).toBe(200);
    expect(again.body.sosEventId).toBe(id);
  });

  // Safety invariant R4 (docs/safety-test-plan.md): a real emergency is never refused.
  it("a new SOS past the limit is still created (201), only marked triggerLimited", async () => {
    seed(`rate_limits/${rateLimitDocId(RATE_LIMITS.sosTrigger, "uid:mom")}`, { count: RATE_LIMITS.sosTrigger.maxRequests });
    const r = await trigger();
    expect(r.status).toBe(201);
    const docs = listDocs("sos_events");
    expect(docs).toHaveLength(1);
    expect(r.body.sosEventId).toBeTruthy();
    expect(readDoc(`sos_events/${r.body.sosEventId}`)!.triggerLimited).toBe(true);
    expect(bucket()!.count).toBe(RATE_LIMITS.sosTrigger.maxRequests);
  });

  it("the 21st SOS of an hour (20 trigger→cancel loops first) still goes through", async () => {
    for (let i = 0; i < RATE_LIMITS.sosTrigger.maxRequests; i++) {
      const id = (await trigger()).body.sosEventId as string;
      expect(readDoc(`sos_events/${id}`)!.triggerLimited).toBeUndefined();
      await resolve("mom", id, "protectedCancelled", "biometric");
    }
    const r = await trigger();
    expect(r.status).toBe(201);
    expect(readDoc(`sos_events/${r.body.sosEventId}`)!.triggerLimited).toBe(true);
    expect(readDoc(`sos_events/${r.body.sosEventId}`)!.resolvedAt).toBeNull();
  });

  it("trigger → resolve loops: each new SOS counts once, up to the limit", async () => {
    for (let i = 0; i < 3; i++) {
      const id = (await trigger()).body.sosEventId as string;
      await resolve("mom", id, "protectedCancelled", "biometric");
    }
    expect(bucket()!.count).toBe(3);
  });

  it("invite creation: a burst of 60 lets exactly 20 through, the first included", async () => {
    seed("users/sarah", { displayName: "Sarah", role: "guardian", locale: "en", trialExempt: true });
    const answers = await Promise.all(Array.from({ length: 60 }, () =>
      request(app).post("/v1/invite/create").set(auth("sarah")).send({ role: "guardian" })));
    const limited = answers.filter((a) => a.status === 429).length;
    expect(limited).toBe(40);
    expect(readDoc(`rate_limits/${rateLimitDocId(RATE_LIMITS.inviteCreate, "uid:sarah")}`)!.count).toBe(20);
  });
});

// ---------------------------------------------------------------------------
// P7
// ---------------------------------------------------------------------------

describe("P7: the dashboard's open SOS uses user_telemetry.activeSosId when it names one", () => {
  it("null is not trusted on its own: an open SOS is still found by the query", async () => {
    expect(await openSOSDocOf("mom", { activeSosId: null })).toBeNull();
    seed("sos_events/s9", { protectedPersonId: "mom", resolvedAt: null, triggeredAt: ts(new Date()) });
    expect((await openSOSDocOf("mom", { activeSosId: null }))!.id).toBe("s9");
  });

  it("an id: read by id; a closed one (or a missing field) falls back to the query", async () => {
    seed("sos_events/s1", { protectedPersonId: "mom", resolvedAt: null, triggeredAt: ts(new Date()) });
    seed("sos_events/s0", { protectedPersonId: "mom", resolvedAt: ts(new Date()), triggeredAt: ts(new Date(Date.now() - 60_000)) });
    expect((await openSOSDocOf("mom", { activeSosId: "s1" }))!.id).toBe("s1");
    expect((await openSOSDocOf("mom", { activeSosId: "s0" }))!.id).toBe("s1");
    expect((await openSOSDocOf("mom", {}))!.id).toBe("s1");
    expect((await openSOSDocOf("mom", null))!.id).toBe("s1");
    // Another person's SOS id never counts
    seed("sos_events/x", { protectedPersonId: "dad", resolvedAt: null });
    expect((await openSOSDocOf("mom", { activeSosId: "x" }))!.id).toBe("s1");
  });

  it("the feed shows a new SOS and drops it once resolved", async () => {
    const id = (await trigger()).body.sosEventId as string;
    let feed = await request(app).get("/v1/guardian/protected-persons").set(auth("sarah"));
    expect(feed.body[0].activeSOS.sosEventId ?? feed.body[0].activeSOS.id).toBe(id);
    await resolve("sarah", id, "guardianConfirmedSafe");
    feed = await request(app).get("/v1/guardian/protected-persons").set(auth("sarah"));
    expect(feed.body[0].activeSOS).toBeNull();
  });

  it("the daily stale-SOS close clears activeSosId too", async () => {
    const old = ts(new Date(Date.now() - 48 * 3600_000));
    seed("sos_events/stale", { protectedPersonId: "mom", resolvedAt: null, triggeredAt: old });
    seed("user_telemetry/mom", { activeSosId: "stale", activeSosVerifiedAt: old });
    jest.spyOn(console, "log").mockImplementation(() => undefined);
    await runTtlCleanup();
    expect(readDoc("sos_events/stale")!.resolvedBy).toBe("system");
    expect(readDoc("user_telemetry/mom")!.activeSosId).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// P8
// ---------------------------------------------------------------------------

describe("P8: checkHeartbeatMissing step budgets come from the time left", () => {
  it("stepBudgetMs: capped, minus the reserve, 0 when too little is left", () => {
    expect(stepBudgetMs(0, 0, 200_000, 50_000)).toBe(200_000);
    expect(stepBudgetMs(0, 100_000, 200_000, 50_000)).toBe(RUN_DEADLINE_MS - 150_000);
    expect(stepBudgetMs(0, RUN_DEADLINE_MS - 1_000, 50_000, 0)).toBe(0);
  });

  it("a slow heartbeat step leaves the later steps only what remains; never past the deadline", async () => {
    let now = 1_000_000;
    const clock = () => now;
    const used: Record<string, number> = {};
    const r = await runHeartbeatSteps({
      clock,
      // Each step uses its whole budget
      heartbeat: async (b) => { used.heartbeat = b.deadlineMs - now; now = b.deadlineMs + 15_000; },
      tripLate: async (b) => { used.trip = b.deadlineMs - now; now = b.deadlineMs; },
      advisories: async (ms) => { used.adv = ms; now += ms; },
    });
    expect(r.heartbeatMs).toBe(200_000);
    expect(r.tripLateMs).toBe(RUN_DEADLINE_MS - 215_000 - 10_000);
    expect(r.advisoriesMs).toBe(10_000);
    expect(now - 1_000_000).toBeLessThanOrEqual(RUN_DEADLINE_MS);
  });

  it("with no time left the later steps are skipped, not given a floor", async () => {
    let now = 0;
    const trip = jest.fn(async () => undefined);
    const adv = jest.fn(async () => undefined);
    jest.spyOn(console, "warn").mockImplementation(() => undefined);
    const r = await runHeartbeatSteps({
      clock: () => now,
      heartbeat: async () => { now = RUN_DEADLINE_MS + 5_000; },
      tripLate: trip,
      advisories: adv,
    });
    expect(r).toEqual({ heartbeatMs: 200_000, tripLateMs: 0, advisoriesMs: 0 });
    expect(trip).not.toHaveBeenCalled();
    expect(adv).not.toHaveBeenCalled();
  });
});
