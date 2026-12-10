/**
 * Scheduled safety checks on the due-at model (services/dueAt.ts, audit 2026-12-05 B1–B4, B7, B8):
 *  - only due documents are read, paged, under a time budget, one failure never stops the rest;
 *  - claim-then-send through an outbox: overlapping runs never send twice for a window,
 *    a run that dies between claim and send is finished by a later run, a recipient
 *    already told is not told again;
 *  - check-in reminders once per LOCAL day; silent-alarm windows handled exactly once;
 *  - falls / safety timers: no cap, recovery of claims whose SOS was never recorded;
 *  - streaming Merkle root = the old level-by-level root; retention sweep budget + expireAt.
 */
jest.mock("firebase-admin", () => require("./helpers/fakeAdmin").fakeAdminModule);
jest.mock("firebase-admin/firestore", () => require("./helpers/fakeAdmin").fakeFirestoreSubmodule);

const mockStreamRows: Record<string, unknown>[] = [];
const mockStreamQueries: { query: string; params: Record<string, unknown> }[] = [];
jest.mock("@google-cloud/bigquery", () => ({
  BigQuery: jest.fn().mockImplementation(() => ({
    query: jest.fn(async () => [[]]),
    createQueryJob: jest.fn(async () => [{ getQueryResults: async () => [[]] }]),
    createQueryStream: jest.fn((opts: { query: string; params: Record<string, unknown> }) => {
      mockStreamQueries.push(opts);
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      return require("stream").Readable.from(mockStreamRows.map((r) => ({ ...r })));
    }),
    dataset: () => ({ table: () => ({ insert: jest.fn(async () => undefined) }) }),
  })),
}));

/** Every push the jobs send: { to, label }. `pushHook` can hold or fail a send. */
const mockPushes: { to: string; label: string; data?: Record<string, unknown> }[] = [];
let mockPushHook: ((to: string, label: string) => Promise<void> | void) | undefined;
jest.mock("../services/push", () => ({
  ...jest.requireActual("../services/push"),
  sendPushToUser: jest.fn(async (to: string, msg: { data?: Record<string, unknown> }, label: string) => {
    if (mockPushHook) await mockPushHook(to, label);
    mockPushes.push({ to, label, data: msg.data });
    return { successCount: 1, failureCount: 0, allFailed: false };
  }),
}));

import * as crypto from "crypto";
import express from "express";
import request from "supertest";
import { resetFakeAdmin, seed, readDoc, listDocs, tokenFor, ts, queryLog } from "./helpers/fakeAdmin";
import {
  forEachDue, startBudget, nextSilentEvents, zonedTimeToUtc, nextCheckinRepeatAt, backfillDueFields,
  heartbeatDueFields, OUTBOX_MAX_ATTEMPTS,
} from "../services/dueAt";
import { mapLimit } from "../services/concurrency";
import { runHeartbeatCheck, claimHeartbeatAlert, deliverHeartbeatAlert, checkUser } from "../scheduled/heartbeatCheck";
import { runCheckinOverdue, claimCheckinReminder } from "../scheduled/checkinOverdue";
import { runSilentAlarmCheck, closeWindow } from "../scheduled/silentAlarmCheck";
import { escalateExpiredHomeTimers } from "../scheduled/homeTimerCheck";
import { escalateUnansweredFalls, SERVER_GRACE_MS } from "../services/safetyEvents";
import { escalateExpiredSafetyTimers, SAFETY_TIMER_GRACE_MS } from "../services/safetyTimer";
import { checkOverdueShifts, checkStillOk } from "../services/crew";
import { MerkleAccumulator, computeDailyMerkleRoot } from "../services/bigquery";
import { sweepExpired, retentionFields, __clearRetentionCacheForTests, RETENTION_CURSORS, RETENTION_CACHE_MS } from "../services/accountData";
import {
  RETENTION_RECOMPUTE, requestRetentionRecompute, continueRetentionRecompute, continuePendingRetentionRecomputes,
} from "../services/retentionRecompute";
import { applyTransaction } from "../services/payment";

const NOW = new Date("2026-12-05T12:00:00Z");
const at = (min: number) => new Date(NOW.getTime() + min * 60_000);
const sent = (label?: string) => mockPushes.filter((p) => !label || p.label === label);
const sentTo = (to: string, label?: string) => sent(label).filter((p) => p.to === to).length;
/** Let pending promises run until `cond` holds */
const until = async (cond: () => boolean) => {
  for (let i = 0; i < 500 && !cond(); i++) await new Promise((r) => setImmediate(r));
  expect(cond()).toBe(true);
};

function watched(uid: string, guardians: string[], user: Record<string, unknown> = {}) {
  seed(`users/${uid}`, { displayName: uid.toUpperCase(), createdAt: ts("2026-01-01T00:00:00Z"), ...user });
  for (const g of guardians) {
    seed(`users/${g}`, { displayName: g, locale: "en" });
    seed(`guardian_links/${g}_${uid}`, { guardianId: g, protectedPersonId: uid, status: "active" });
  }
}

beforeEach(() => {
  resetFakeAdmin();
  __clearRetentionCacheForTests();
  mockPushes.length = 0;
  mockPushHook = undefined;
  mockStreamRows.length = 0;
  mockStreamQueries.length = 0;
});

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

describe("forEachDue: paged, budgeted, per-document failures", () => {
  const seedDue = (n: number) => {
    for (let i = 0; i < n; i++) seed(`things/t${String(i).padStart(3, "0")}`, { dueAt: ts(at(-100 + i)) });
  };
  const due = () => require("firebase-admin").firestore().collection("things").where("dueAt", "<=", ts(NOW)).orderBy("dueAt");

  it("walks every page (no cap), and a failing doc neither stops the run nor is lost", async () => {
    seedDue(23);
    const handled: string[] = [];
    const stats = await forEachDue("T", due(), async (doc) => {
      if (doc.id === "t005") throw new Error("boom");
      handled.push(doc.id);
      return "ok";
    }, { budget: startBudget(60_000), pageSize: 5, concurrency: 3 });
    expect(handled).toHaveLength(22);
    expect(stats).toMatchObject({ ok: 22, error: 1, read: 23 });
  });

  it("stops starting work when the budget is spent; the rest is due next run", async () => {
    seedDue(10);
    let clock = 0;
    const budget = startBudget(1_000, () => clock);
    const handled: string[] = [];
    const stats = await forEachDue("T", due(), async (doc) => {
      handled.push(doc.id);
      clock += 400;
      return "ok";
    }, { budget, pageSize: 2, concurrency: 1 });
    expect(handled).toEqual(["t000", "t001", "t002"]);
    expect(stats.stoppedEarly).toBe(1);
  });

  it("mapLimit never runs more than the cap at once", async () => {
    let running = 0;
    let peak = 0;
    await mapLimit([...Array(40).keys()], 10, async () => {
      running++;
      peak = Math.max(peak, running);
      await new Promise((r) => setImmediate(r));
      running--;
    });
    expect(peak).toBe(10);
  });
});

// ---------------------------------------------------------------------------
// Heartbeat missing
// ---------------------------------------------------------------------------

describe("heartbeat missing (heartbeatAlertDueAt)", () => {
  const silent = (uid: string, sinceMin: number) =>
    seed(`user_telemetry/${uid}`, { lastHeartbeat: ts(at(-sinceMin)), heartbeatAlertDueAt: ts(at(-sinceMin + 30)) });

  it("reads only due people; never alerts for someone who never sent a heartbeat", async () => {
    watched("mom", ["sarah"]);
    watched("dad", ["sarah"]);
    watched("gran", ["sarah"]);
    silent("mom", 45);
    seed("user_telemetry/dad", { lastHeartbeat: ts(at(-5)), heartbeatAlertDueAt: ts(at(25)) });
    seed("user_telemetry/gran", { heartbeatAlertDueAt: ts(at(-1)) });   // due field, but never seen
    const stats = await runHeartbeatCheck(NOW);
    expect(sent("heartbeat alert").map((p) => p.to)).toEqual(["sarah"]);
    expect(stats).toMatchObject({ armed: 1, never_seen: 1, delivery_sent: 1 });
    // Told at level 1; the next level (4 h of silence) is armed
    expect(readDoc("user_telemetry/mom")).toMatchObject({ heartbeatAlertLevel: 1, heartbeatOutbox: null });
    expect(readDoc("user_telemetry/mom")!.heartbeatAlertDueAt.toMillis()).toBe(at(-45).getTime() + 4 * 3_600_000 + 1);
    // Not even read: no per-person scan of guardian links / users
    expect(queryLog.filter((c) => c === "user_telemetry")).toHaveLength(2);
  });

  it("once per silent period; a new heartbeat starts a new period", async () => {
    watched("mom", ["sarah"]);
    silent("mom", 45);
    await runHeartbeatCheck(NOW);
    await runHeartbeatCheck(at(5));
    expect(sentTo("sarah", "heartbeat alert")).toBe(1);
    seed("user_telemetry/mom", { ...readDoc("user_telemetry/mom"), lastHeartbeat: ts(at(10)), ...heartbeatDueFields(at(10)) });
    await runHeartbeatCheck(at(35));
    expect(sentTo("sarah", "heartbeat alert")).toBe(1);   // only 25 min silent
    await runHeartbeatCheck(at(45));
    expect(sentTo("sarah", "heartbeat alert")).toBe(2);
  });

  it("overlapping runs: the second run never sends while the first is sending", async () => {
    watched("mom", ["sarah"]);
    silent("mom", 45);
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let entered = 0;
    mockPushHook = async () => { entered++; await gate; };
    const first = runHeartbeatCheck(NOW);
    await until(() => entered === 1);
    mockPushHook = undefined;
    await runHeartbeatCheck(at(1));
    await runHeartbeatCheck(at(2));
    release();
    await first;
    expect(sentTo("sarah", "heartbeat alert")).toBe(1);
  });

  it("a crash between claim and send: a later run sends it, once", async () => {
    watched("mom", ["sarah"]);
    silent("mom", 45);
    expect(await claimHeartbeatAlert("mom", NOW)).toBe("armed");   // …and the instance dies here
    expect(sent()).toHaveLength(0);
    const stats = await runHeartbeatCheck(at(5));
    expect(stats.recovered_sent).toBe(1);
    await runHeartbeatCheck(at(10));
    expect(sentTo("sarah", "heartbeat alert")).toBe(1);
  });

  it("a crash mid-send: after the lease, only those not yet told are told", async () => {
    watched("mom", ["sarah", "tom"]);
    silent("mom", 45);
    mockPushHook = async (to) => { if (to === "tom") await new Promise(() => undefined); };   // dies while sending to tom
    void runHeartbeatCheck(NOW);
    await until(() => sentTo("sarah") === 1);
    mockPushHook = undefined;
    await runHeartbeatCheck(at(2));   // lease still held: nothing
    expect(sentTo("tom")).toBe(0);
    await runHeartbeatCheck(at(6));   // lease ran out
    expect(sentTo("sarah", "heartbeat alert")).toBe(1);
    expect(sentTo("tom", "heartbeat alert")).toBe(1);
    expect(readDoc("user_telemetry/mom")!.heartbeatOutbox).toBeNull();
  });

  it("a failed send is retried after the lease; a recipient that keeps failing is given up after max attempts", async () => {
    watched("mom", ["sarah", "tom"]);
    silent("mom", 45);
    mockPushHook = (to) => { if (to === "tom") throw new Error("APNs down"); };
    await runHeartbeatCheck(NOW);
    for (let i = 1; i <= OUTBOX_MAX_ATTEMPTS + 1; i++) await runHeartbeatCheck(at(i * 6));
    expect(sentTo("sarah")).toBe(1);
    expect(readDoc("user_telemetry/mom")!.heartbeatOutbox).toBeNull();
  });

  it("the phone came back before anyone was told: the alert is dropped", async () => {
    watched("mom", ["sarah"]);
    silent("mom", 45);
    await claimHeartbeatAlert("mom", NOW);
    seed("user_telemetry/mom", { ...readDoc("user_telemetry/mom"), lastHeartbeat: ts(at(1)) });
    expect((await deliverHeartbeatAlert("mom", at(2))).status).toBe("dropped");
    expect(sent()).toHaveLength(0);
  });

  it("someone nobody watches: no push, nothing left behind", async () => {
    seed("users/solo", { displayName: "Solo" });
    silent("solo", 45);
    expect(await checkUser("solo", "Solo", NOW)).toBe(true);
    expect(sent()).toHaveLength(0);
    expect(readDoc("user_telemetry/solo")).toMatchObject({ heartbeatOutbox: null });
  });
});

// ---------------------------------------------------------------------------
// Write paths: heartbeat / check-in / arrival / silent schedule keep the due-at fields
// ---------------------------------------------------------------------------

describe("write paths keep the due-at fields", () => {
  const app = express();
  app.use(express.json());
  app.use("/v1", require("../routes/telemetry").default);
  app.use("/v1/arrival-report", require("../routes/arrival").default);
  app.use("/v1/silent-alarm", require("../routes/silentAlarm").default);
  const post = (uid: string, p: string, body: object) =>
    request(app).post(p).set("Authorization", `Bearer ${tokenFor(uid)}`).send(body);

  it("a heartbeat arms the alert 30 min out, and a first check-in deadline 8 h out", async () => {
    watched("mom", ["sarah"]);
    const before = Date.now();
    expect((await post("mom", "/v1/heartbeat", { userId: "mom", timestamp: new Date().toISOString() })).status).toBe(200);
    const tel = readDoc("user_telemetry/mom")!;
    expect(tel.heartbeatAlertDueAt.toMillis() - before).toBeGreaterThanOrEqual(30 * 60_000);
    expect(tel.heartbeatAlertDueAt.toMillis() - before).toBeLessThan(31 * 60_000);
    expect(tel.checkinOverdueAt.toMillis() - before).toBeGreaterThanOrEqual(8 * 3600_000);
    // A later heartbeat never moves an existing check-in deadline
    seed("user_telemetry/mom", { ...tel, checkinOverdueAt: ts(at(-1)) });
    await post("mom", "/v1/heartbeat", { userId: "mom", timestamp: new Date().toISOString() });
    expect(readDoc("user_telemetry/mom")!.checkinOverdueAt.toMillis()).toBe(at(-1).getTime());
  });

  it("a check-in moves the deadline and stamps expireAt by plan (free 30 d; paid check-ins kept)", async () => {
    watched("mom", ["sarah"]);
    const before = Date.now();
    expect((await post("mom", "/v1/checkin", { userId: "mom", note: "ok" })).status).toBe(200);
    const tel = readDoc("user_telemetry/mom")!;
    expect(tel.checkinOverdueAt.toMillis() - tel.lastCheckInAt.toMillis()).toBe(8 * 3600_000);
    expect(tel.lastCheckInAt.toMillis()).toBeGreaterThanOrEqual(before);
    const [checkin] = listDocs("checkins");
    expect(checkin.data.expireAt.toMillis() - checkin.data.timestamp.toMillis()).toBe(30 * 86400_000);
    const timeline = listDocs("timeline_entries").find((d) => d.data.type === "checkIn")!;
    expect(timeline.data.expireAt).toBeDefined();

    // The guardian pays (family plan): check-in history is kept, no expireAt
    __clearRetentionCacheForTests();
    seed("subscriptions/sarah", { userId: "sarah", planId: "family", status: "active", currentPeriodEnd: ts(new Date(Date.now() + 30 * 86400_000)) });
    expect(await retentionFields("mom", "checkin")).toEqual({});
    expect(Object.keys(await retentionFields("mom", "location"))).toEqual(["expireAt"]);
  });

  it("an arrival report counts as a check-in", async () => {
    watched("mom", ["sarah"]);
    expect((await post("mom", "/v1/arrival-report", { placeName: "Home" })).status).toBe(201);
    expect(readDoc("user_telemetry/mom")!.checkinOverdueAt).toBeDefined();
    expect(listDocs("arrival_reports")[0].data.expireAt).toBeDefined();
  });

  it("saving a silent alarm schedule arms its next prompt and window close", async () => {
    seed("users/mom", { displayName: "Mom", timeZone: "UTC" });
    const r = await post("mom", "/v1/silent-alarm/schedule", { enabled: true, times: [{ hour: 9, minute: 0 }], windowMinutes: 30, timeZone: "UTC" });
    expect(r.status).toBe(200);
    const s = readDoc("silent_alarm_schedules/mom")!;
    expect(s.nextWindowCloseAt.toMillis() - s.nextPromptAt.toMillis()).toBe(30 * 60_000);
    expect(new Date(s.nextPromptAt.toMillis()).toISOString().slice(11, 16)).toBe("09:00");
    await post("mom", "/v1/silent-alarm/schedule", { enabled: false });
    expect(readDoc("silent_alarm_schedules/mom")).toMatchObject({ nextWindowCloseAt: null, nextPromptAt: null });
  });
});

// ---------------------------------------------------------------------------
// Check-in overdue
// ---------------------------------------------------------------------------

describe("check-in overdue (checkinOverdueAt, local day)", () => {
  const LA = "America/Los_Angeles";

  it("lastCheckInAt that lags the check-ins (its write failed) never causes a false reminder", async () => {
    watched("mom", ["sarah"]);
    // Telemetry still says 9 h ago; the check-in an hour ago is stored but its state write failed
    seed("user_telemetry/mom", { lastHeartbeat: ts(NOW), lastCheckInAt: ts(new Date(NOW.getTime() - 9 * 3600_000)), checkinOverdueAt: ts(new Date(NOW.getTime() - 3600_000)) });
    seed("checkins/c-recent", { userId: "mom", timestamp: ts(new Date(NOW.getTime() - 3600_000)) });
    expect(await claimCheckinReminder("mom", NOW)).toBe("not_due");
    const tel = readDoc("user_telemetry/mom")!;
    expect(tel.lastCheckInAt.toMillis()).toBe(NOW.getTime() - 3600_000);   // caught up
    expect(tel.checkinOverdueAt.toMillis()).toBe(NOW.getTime() - 3600_000 + 8 * 3600_000 + 1);
    await runCheckinOverdue(NOW);
    expect(sentTo("sarah", "check-in reminder")).toBe(0);
  });

  it("one reminder per LOCAL day, whatever the UTC date says", async () => {
    // 12:00 in Los Angeles on Dec 5; last check-in 9 h before
    const noonLA = new Date("2026-12-05T20:00:00Z");
    watched("mom", ["sarah"], { timeZone: LA });
    seed("user_telemetry/mom", { lastHeartbeat: ts(noonLA), lastCheckInAt: ts(new Date(noonLA.getTime() - 9 * 3600_000)), checkinOverdueAt: ts(new Date(noonLA.getTime() - 3600_000)) });
    await runCheckinOverdue(noonLA);
    expect(sentTo("sarah", "check-in reminder")).toBe(1);
    const tel = readDoc("user_telemetry/mom")!;
    expect(tel.checkinAlertedFor).toBe("2026-12-05");
    // Next one no earlier than 08:00 LA on Dec 6 (16:00 UTC)
    expect(new Date(tel.checkinOverdueAt.toMillis()).toISOString()).toBe("2026-12-06T16:00:00.000Z");

    // Dec 6 01:00 UTC is still Dec 5 in LA: the old UTC "today" would have reminded again
    const nextUtcDay = new Date("2026-12-06T01:00:00Z");
    await runCheckinOverdue(nextUtcDay);
    expect(await claimCheckinReminder("mom", nextUtcDay)).toBe("already");
    expect(sentTo("sarah", "check-in reminder")).toBe(1);

    await runCheckinOverdue(new Date("2026-12-06T16:05:00Z"));
    expect(sentTo("sarah", "check-in reminder")).toBe(2);
    expect(listDocs("timeline_entries").map((d) => d.id).sort()).toEqual([
      "missedCheckIn_mom_2026-12-05", "missedCheckIn_mom_2026-12-06",
    ]);
  });

  it("not overdue yet: the deadline moves to last check-in + 8 h, nobody is told", async () => {
    watched("mom", ["sarah"]);
    seed("checkins/c1", { userId: "mom", timestamp: ts(at(-120)) });
    seed("user_telemetry/mom", { checkinOverdueAt: ts(at(-1)) });   // armed by a heartbeat, check-in older
    const stats = await runCheckinOverdue(NOW);
    expect(stats.not_due).toBe(1);
    expect(sent()).toHaveLength(0);
    expect(readDoc("user_telemetry/mom")!.checkinOverdueAt.toMillis()).toBe(at(-120 + 8 * 60).getTime() + 1);
  });

  it("the timeline entry is written after the reminders; a crash before sending is recovered once", async () => {
    watched("mom", ["sarah"]);
    seed("user_telemetry/mom", { lastHeartbeat: ts(NOW), lastCheckInAt: ts(at(-600)), checkinOverdueAt: ts(at(-1)) });
    expect(await claimCheckinReminder("mom", NOW)).toBe("armed");   // dies here
    expect(listDocs("timeline_entries")).toHaveLength(0);
    await runCheckinOverdue(at(15));
    await runCheckinOverdue(at(30));
    expect(sentTo("sarah", "check-in reminder")).toBe(1);
    expect(listDocs("timeline_entries").map((d) => d.data.type)).toEqual(["missedCheckIn"]);
  });

  it("checked in meanwhile: the pending reminder is dropped", async () => {
    watched("mom", ["sarah"]);
    seed("user_telemetry/mom", { lastCheckInAt: ts(at(-600)), checkinOverdueAt: ts(at(-1)) });
    await claimCheckinReminder("mom", NOW);
    seed("user_telemetry/mom", { ...readDoc("user_telemetry/mom"), lastCheckInAt: ts(at(1)) });
    const stats = await runCheckinOverdue(at(15));
    expect(stats.recovered_dropped).toBe(1);
    expect(sent()).toHaveLength(0);
  });

  it("never checked in: counted from account creation; watched people with no heartbeat are counted", async () => {
    watched("mom", ["sarah"], { createdAt: ts(at(-24 * 60)) });
    seed("user_telemetry/mom", { checkinOverdueAt: ts(at(-1)) });
    const stats = await runCheckinOverdue(NOW);
    expect(sentTo("sarah", "check-in reminder")).toBe(1);
    expect(stats.neverSentHeartbeat).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Silent alarm
// ---------------------------------------------------------------------------

describe("silent alarm (nextWindowCloseAt): each window exactly once", () => {
  // 11:00 UTC check-in, 30-minute window → closes 11:30
  const schedule = (extra: object = {}) => {
    watched("mom", ["sarah"], { timeZone: "UTC" });
    seed("silent_alarm_schedules/mom", {
      enabled: true, timeZone: "UTC", times: [{ hour: 11, minute: 0 }], windowMinutes: 30,
      gracePeriodMisses: 2, consecutiveMisses: 0,
      nextPromptAt: ts("2026-12-05T11:00:00Z"), nextWindowCloseAt: ts("2026-12-05T11:30:00Z"),
      ...extra,
    });
  };
  const missesOn = () => listDocs("timeline_entries").filter((d) => d.data.type === "silent_alarm_missed");

  it("a missed window is counted once however many runs overlap it, and moves to tomorrow", async () => {
    schedule({ nextPromptAt: ts("2026-12-06T11:00:00Z") });
    const close = new Date("2026-12-05T11:31:00Z");
    await runSilentAlarmCheck(close);
    await runSilentAlarmCheck(new Date("2026-12-05T11:33:00Z"));
    expect(await closeWindow("mom", new Date("2026-12-05T11:34:00Z"))).toBe("not_due");
    expect(readDoc("silent_alarm_schedules/mom")).toMatchObject({ consecutiveMisses: 1 });
    expect(missesOn()).toHaveLength(1);
    expect(new Date(readDoc("silent_alarm_schedules/mom")!.nextWindowCloseAt.toMillis()).toISOString()).toBe("2026-12-06T11:30:00.000Z");
    expect(sent()).toHaveLength(0);
  });

  it("confirmed inside the window: no miss", async () => {
    schedule({ lastConfirmedAt: ts("2026-12-05T11:10:00Z"), consecutiveMisses: 1 });
    await runSilentAlarmCheck(new Date("2026-12-05T11:31:00Z"));
    expect(missesOn()).toHaveLength(0);
    expect(readDoc("silent_alarm_schedules/mom")!.consecutiveMisses).toBe(1);
  });

  it("the grace-th miss escalates to guardians once; a crash before sending is recovered once", async () => {
    schedule({ consecutiveMisses: 1, nextPromptAt: ts("2026-12-06T11:00:00Z") });
    expect(await closeWindow("mom", new Date("2026-12-05T11:31:00Z"))).toBe("escalated");   // dies here
    expect(readDoc("silent_alarm_schedules/mom")!.consecutiveMisses).toBe(0);
    await runSilentAlarmCheck(new Date("2026-12-05T11:36:00Z"));
    await runSilentAlarmCheck(new Date("2026-12-05T11:41:00Z"));
    expect(sentTo("sarah", "silent alarm escalation")).toBe(1);
    expect(listDocs("timeline_entries").filter((d) => d.data.type === "silent_alarm_escalated")).toHaveLength(1);
  });

  it("the prompt goes out once at the scheduled time", async () => {
    schedule();
    await runSilentAlarmCheck(new Date("2026-12-05T11:01:00Z"));
    await runSilentAlarmCheck(new Date("2026-12-05T11:06:00Z"));
    expect(sentTo("mom", "silent alarm check-in")).toBe(1);
    expect(new Date(readDoc("silent_alarm_schedules/mom")!.nextPromptAt.toMillis()).toISOString()).toBe("2026-12-06T11:00:00.000Z");
  });

  it("a window long gone (job was down) is skipped, not counted", async () => {
    schedule({ nextPromptAt: ts("2026-12-06T11:00:00Z") });
    await runSilentAlarmCheck(new Date("2026-12-05T14:00:00Z"));
    expect(missesOn()).toHaveLength(0);
    expect(new Date(readDoc("silent_alarm_schedules/mom")!.nextWindowCloseAt.toMillis()).toISOString()).toBe("2026-12-06T11:30:00.000Z");
  });

  it("next events follow the person's zone, across midnight and DST", () => {
    // Toronto: 23:45 + 30 min window closes 00:15 the next local day
    const after = zonedTimeToUtc("2026-12-05", 23, 50, "America/Toronto");
    const { promptAt, closeAt } = nextSilentEvents([{ hour: 23, minute: 45 }], 30, "America/Toronto", after);
    expect(new Date(closeAt!).toISOString()).toBe("2026-12-06T05:15:00.000Z");
    expect(new Date(promptAt!).toISOString()).toBe("2026-12-07T04:45:00.000Z");
    // US DST starts 2027-03-14: 09:00 local is 13:00 UTC after, 14:00 UTC before
    expect(new Date(zonedTimeToUtc("2027-03-13", 9, 0, "America/New_York")).toISOString()).toBe("2027-03-13T14:00:00.000Z");
    expect(new Date(zonedTimeToUtc("2027-03-14", 9, 0, "America/New_York")).toISOString()).toBe("2027-03-14T13:00:00.000Z");
    expect(new Date(nextCheckinRepeatAt(Date.parse("2026-12-05T20:00:00Z"), "Asia/Shanghai")).toISOString()).toBe("2026-12-07T00:00:00.000Z");
  });
});

// ---------------------------------------------------------------------------
// Home timers, rider shifts
// ---------------------------------------------------------------------------

describe("home timers: claims + per-guardian outbox (escalating → notified)", () => {
  const timer = () => {
    watched("mom", ["sarah", "tom"]);
    seed("home_timers/mom", { userId: "mom", status: "active", deadline: ts(at(-1)), label: "home" });
  };

  it("overlapping runs: one alert per guardian; timeline once; state notified", async () => {
    timer();
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let entered = 0;
    mockPushHook = async () => { entered++; await gate; };
    const first = escalateExpiredHomeTimers(NOW);
    await until(() => entered >= 1);
    mockPushHook = undefined;
    await escalateExpiredHomeTimers(at(1));
    release();
    await first;
    expect(sentTo("sarah", "home timer expired")).toBe(1);
    expect(sentTo("tom", "home timer expired")).toBe(1);
    expect(readDoc("home_timers/mom")).toMatchObject({ status: "escalated", escalationState: "notified", escalationOutbox: null });
    expect(listDocs("timeline_entries").filter((d) => d.data.type === "homeTimerExpired")).toHaveLength(1);
  });

  it("a crash mid-send: the guardian not yet told is told after the lease, the other is not told twice", async () => {
    timer();
    mockPushHook = async (to) => { if (to === "tom") await new Promise(() => undefined); };
    void escalateExpiredHomeTimers(NOW);
    await until(() => sentTo("sarah") === 1);
    mockPushHook = undefined;
    await escalateExpiredHomeTimers(at(1));
    expect(sentTo("tom")).toBe(0);
    await escalateExpiredHomeTimers(at(3));
    expect(sentTo("sarah")).toBe(1);
    expect(sentTo("tom")).toBe(1);
    expect(readDoc("home_timers/mom")!.escalationState).toBe("notified");
  });

  it("'I'm home' while escalating: the rest is dropped", async () => {
    timer();
    mockPushHook = () => { throw new Error("down"); };
    await escalateExpiredHomeTimers(NOW);
    mockPushHook = undefined;
    seed("home_timers/mom", { ...readDoc("home_timers/mom"), status: "dismissed" });
    await escalateExpiredHomeTimers(at(3));
    expect(sent()).toHaveLength(0);
    expect(readDoc("home_timers/mom")!.escalationOutbox).toBeNull();
  });
});

describe("rider shifts: overdue and still-OK through claims", () => {
  const shift = (extra: object = {}) => {
    watched("rider", ["sarah"]);
    seed("rider_shifts/rider", {
      crewId: null, startedAt: ts(at(-300)), plannedEnd: ts(at(-60)), checkDueAt: ts(at(-30)), overdueAlerted: false,
      watcherIds: [], stillOk: null, ...extra,
    });
  };

  it("overdue: alerted once across overlapping runs; a crash mid-send is finished later", async () => {
    shift();
    mockPushHook = async () => { await new Promise(() => undefined); };
    void checkOverdueShifts(NOW);
    await until(() => readDoc("rider_shifts/rider")!.overdueAlerted === true);
    mockPushHook = undefined;
    expect(await checkOverdueShifts(at(1))).toBe(0);
    await checkOverdueShifts(at(3));
    expect(sentTo("sarah", "shift_overdue")).toBe(1);
    await checkOverdueShifts(at(10));
    expect(sentTo("sarah", "shift_overdue")).toBe(1);
  });

  it("still OK: asked once, missed reported once", async () => {
    shift({ checkDueAt: null, stillOk: { everyMin: 60, fromHour: 0, toHour: 0, nextAt: ts(at(-1)), sentAt: null } });
    expect(await checkStillOk(NOW)).toBe(1);
    expect(await checkStillOk(at(1))).toBe(0);
    expect(sentTo("rider", "shift_still_ok")).toBe(1);
    expect(await checkStillOk(at(11))).toBe(1);
    expect(await checkStillOk(at(12))).toBe(0);
    expect(sentTo("sarah", "shift_still_ok_missed")).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Falls and safety timers
// ---------------------------------------------------------------------------

describe("falls and safety timers: no cap, recovery of claims without an SOS", () => {
  it("120 unanswered falls are all escalated in one run (was 50 a minute)", async () => {
    for (let i = 0; i < 120; i++) {
      const uid = `p${String(i).padStart(3, "0")}`;
      seed(`users/${uid}`, { displayName: uid });
      seed(`safety_events/${uid}_fall-0001-abcd`, {
        userId: uid, type: "fall", outcome: "pending", clientSOSId: `sos-${uid}-0001`,
        escalateAt: ts(new Date(Date.now() - 10 * 60_000 - i * 1000)),
      });
    }
    expect(await escalateUnansweredFalls(Date.now())).toBe(120);
    expect(listDocs("sos_events")).toHaveLength(120);
    expect(listDocs("safety_events").every((d) => d.data.sosEventId && d.data.serverClaimUntil === null)).toBe(true);
  });

  it("a fall claimed by a run that died before its SOS is finished by a later run", async () => {
    seed("users/mom", { displayName: "Mom" });
    seed("safety_events/mom_fall-0001-abcd", {
      userId: "mom", type: "fall", outcome: "escalated_by_server", clientSOSId: "sos-0001-abcd", sosEventId: null,
      escalateAt: ts(new Date(Date.now() - 5 * 60_000)), serverClaimUntil: ts(new Date(Date.now() - 1_000)),
    });
    await escalateUnansweredFalls(Date.now());
    const [sos] = listDocs("sos_events");
    expect(sos.data).toMatchObject({ protectedPersonId: "mom", triggerMethod: "fallDetection" });
    expect(readDoc("safety_events/mom_fall-0001-abcd")).toMatchObject({ sosEventId: sos.id, serverClaimUntil: null });
    await escalateUnansweredFalls(Date.now() + 10 * 60_000);
    expect(listDocs("sos_events")).toHaveLength(1);
  });

  it("…and if that SOS was in fact raised (died before recording it), it is linked, not raised again", async () => {
    seed("users/mom", { displayName: "Mom" });
    seed("sos_events/existing", { protectedPersonId: "mom", clientSOSIds: ["sos-0001-abcd"], resolvedAt: ts(new Date()) });
    seed("safety_events/mom_fall-0001-abcd", {
      userId: "mom", type: "fall", outcome: "escalated_by_server", clientSOSId: "sos-0001-abcd", sosEventId: null,
      serverClaimUntil: ts(new Date(Date.now() - 1_000)),
    });
    await escalateUnansweredFalls(Date.now());
    expect(listDocs("sos_events")).toHaveLength(1);
    expect(readDoc("safety_events/mom_fall-0001-abcd")!.sosEventId).toBe("existing");
  });

  it("a claim still within its lease is left alone", async () => {
    seed("safety_events/mom_fall-0001-abcd", {
      userId: "mom", type: "fall", outcome: "escalated_by_server", sosEventId: null,
      serverClaimUntil: ts(new Date(Date.now() + 60_000)),
    });
    await escalateUnansweredFalls(Date.now());
    expect(listDocs("sos_events")).toHaveLength(0);
  });

  it("safety timers: paged past 50 and recovered the same way", async () => {
    for (let i = 0; i < 60; i++) {
      seed(`safety_timers/t${i}`, { userId: `t${i}`, status: "active", deadline: ts(new Date(Date.now() - SAFETY_TIMER_GRACE_MS - 60_000 - i)), clientSOSId: null });
    }
    seed("safety_timers/crashed", { userId: "crashed", status: "fired", sosEventId: null, serverClaimUntil: ts(new Date(Date.now() - 1)) });
    expect(await escalateExpiredSafetyTimers(Date.now())).toBe(60);
    expect(readDoc("safety_timers/crashed")!.sosEventId).toBeTruthy();
    expect(listDocs("sos_events")).toHaveLength(61);
  });

  it("constants unchanged", () => {
    expect(SERVER_GRACE_MS).toBe(30_000);
  });
});

// ---------------------------------------------------------------------------
// Integrity proof (streaming Merkle root)
// ---------------------------------------------------------------------------

describe("integrity proof: streaming Merkle root", () => {
  /** The previous implementation, level by level */
  function levelByLevel(leaves: string[]): string {
    if (leaves.length === 0) return "empty";
    let hashes = leaves;
    while (hashes.length > 1) {
      const next: string[] = [];
      for (let i = 0; i < hashes.length; i += 2) {
        const left = hashes[i];
        const right = i + 1 < hashes.length ? hashes[i + 1] : left;
        next.push(crypto.createHash("sha256").update(left + right).digest("hex"));
      }
      hashes = next;
    }
    return hashes[0];
  }
  const leaf = (i: number) => crypto.createHash("sha256").update(`row${i}`).digest("hex");

  it("same root as building it level by level, for every size 0…70", () => {
    for (let n = 0; n <= 70; n++) {
      const leaves = Array.from({ length: n }, (_, i) => leaf(i));
      const acc = new MerkleAccumulator();
      leaves.forEach((l) => acc.add(l));
      expect({ n, root: acc.root() }).toEqual({ n, root: levelByLevel(leaves) });
    }
  });

  it("streams the day's partition and hashes rows as they arrive", async () => {
    for (let i = 0; i < 13; i++) mockStreamRows.push({ row_hash: leaf(i) });
    const r = await computeDailyMerkleRoot("location_reports", "2026-12-04");
    expect(r).toEqual({ root: levelByLevel(mockStreamRows.map((x) => String(x.row_hash))), count: 13 });
    const q = mockStreamQueries[0];
    expect(q.params).toEqual({ date: "2026-12-04" });
    expect(q.query).toMatch(/timestamp >= TIMESTAMP\(@date\) AND timestamp < TIMESTAMP_ADD/);
    expect(q.query).toMatch(/ORDER BY timestamp ASC, row_hash ASC/);
  });
});

// ---------------------------------------------------------------------------
// Retention sweep fallback
// ---------------------------------------------------------------------------

describe("retention sweep: time budget + cursor", () => {
  it("stops at its deadline, saves a cursor, and the next run finishes", async () => {
    for (let i = 0; i < 30; i++) seed(`timeline_entries/e${i}`, { userId: "u", timestamp: ts(new Date(Date.parse("2026-01-01") + i * 1000)) });
    let clock = 0;
    const opts = {
      collection: "timeline_entries", field: "timestamp", olderThan: Date.parse("2026-06-01"),
      expired: () => true, pageSize: 5, deadlineMs: 1, clock: () => clock++,
    };
    const first = await sweepExpired(opts);
    expect(first.complete).toBe(false);
    expect(readDoc(`${RETENTION_CURSORS}/timeline_entries`)).toBeDefined();
    const second = await sweepExpired({ ...opts, deadlineMs: undefined });
    expect(second.complete).toBe(true);
    expect(listDocs("timeline_entries")).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// expireAt after a plan change (an upgrade keeps the history)
// ---------------------------------------------------------------------------

describe("plan upgrade: expireAt written under the free plan is cleared / extended", () => {
  const DAY = 86400_000;
  const base = Date.parse("2026-11-20T00:00:00Z");
  /** Docs written under the free plan: expireAt = timestamp + 30 d */
  const freeDocs = (uid: string, n = 2) => {
    for (const c of ["checkins", "arrival_reports", "timeline_entries"]) {
      for (let i = 0; i < n; i++) {
        const t = base + i * 60_000;
        seed(`${c}/${uid}_${i}`, { userId: uid, timestamp: ts(new Date(t)), expireAt: ts(new Date(t + 30 * DAY)) });
      }
    }
  };
  const withExpire = (uid: string) =>
    ["checkins", "arrival_reports", "timeline_entries"].flatMap((c) => listDocs(c))
      .filter((d) => d.data.userId === uid && d.data.expireAt !== undefined);
  const buy = (uid: string) => applyTransaction({
    userId: uid,
    transaction: {
      productId: "com.shoudeng.app.family.monthly", originalTransactionId: `otid-${uid}`,
      purchaseDate: Date.now() - 1000, expiresDate: Date.now() + 30 * DAY,
    } as never,
  });

  it("a purchase clears expireAt for the payer and the people they look after; others untouched", async () => {
    watched("mom", ["sarah"]);
    freeDocs("mom");
    freeDocs("sarah");
    freeDocs("stranger");
    expect(await retentionFields("mom", "checkin")).toHaveProperty("expireAt");   // cached as free
    await buy("sarah");
    expect(withExpire("sarah")).toHaveLength(0);
    expect(withExpire("mom")).toHaveLength(0);
    expect(withExpire("stranger")).toHaveLength(6);
    // Kept for one more pass once every instance's retention cache has expired
    const markers = listDocs(RETENTION_RECOMPUTE);
    expect(markers.map((d) => d.id).sort()).toEqual(["mom", "sarah"]);
    for (const m of markers) expect(m.data.rerunAfter.toMillis()).toBeGreaterThan(Date.now() + RETENTION_CACHE_MS);
    // The cache was refreshed: new docs of mom are kept too
    expect(await retentionFields("mom", "checkin")).toEqual({});
  });

  it("not finished inline: ttlCleanup's step continues it; re-running is a no-op", async () => {
    watched("mom", ["sarah"]);
    seed("subscriptions/sarah", { userId: "sarah", planId: "family", status: "active", currentPeriodEnd: ts(new Date(Date.now() + 30 * DAY)) });
    freeDocs("mom");
    await requestRetentionRecompute("sarah", 0);   // no time inline
    expect(withExpire("mom")).toHaveLength(6);
    expect(listDocs(RETENTION_RECOMPUTE).map((d) => d.id).sort()).toEqual(["mom", "sarah"]);
    const r = await continuePendingRetentionRecomputes(60_000);
    expect(r).toEqual({ done: 2, left: 0, waiting: 0 });
    expect(withExpire("mom")).toHaveLength(0);
    // The second pass waits for every instance's cache to expire…
    expect(await continuePendingRetentionRecomputes(60_000)).toEqual({ done: 0, left: 0, waiting: 2 });
    // …then runs once and the markers are gone
    const later = () => Date.now() + RETENTION_CACHE_MS + 120_000;
    expect(await continuePendingRetentionRecomputes(60_000, later)).toEqual({ done: 2, left: 0, waiting: 0 });
    expect(listDocs(RETENTION_RECOMPUTE)).toHaveLength(0);
    expect(await continuePendingRetentionRecomputes(60_000, later)).toEqual({ done: 0, left: 0, waiting: 0 });
  });

  it("paged, and resumes from its cursor when the budget runs out", async () => {
    seed("users/sarah", { displayName: "Sarah" });
    seed("subscriptions/sarah", { userId: "sarah", planId: "single", status: "active", currentPeriodEnd: ts(new Date(Date.now() + 30 * DAY)) });
    for (let i = 0; i < 650; i++) {
      const t = base + i * 1000;
      seed(`timeline_entries/s${i}`, { userId: "sarah", timestamp: ts(new Date(t)), expireAt: ts(new Date(t + 30 * DAY)) });
    }
    seed(`${RETENTION_RECOMPUTE}/sarah`, { userId: "sarah", requestedAt: ts(NOW), family: false });
    let calls = 0;
    const clock = () => (calls++ < 3 ? 0 : 10);   // time runs out after the first page
    expect(await continueRetentionRecompute("sarah", 5, clock)).toBe(false);
    expect(withExpire("sarah").length).toBe(350);
    expect(readDoc(`${RETENTION_RECOMPUTE}/sarah`)!.cursors.timeline_entries).toEqual(expect.any(Number));
    expect(await continueRetentionRecompute("sarah", Number.MAX_SAFE_INTEGER)).toBe(true);
    expect(withExpire("sarah")).toHaveLength(0);
  });

  it("never shortens: a person still on the free plan keeps the expireAt they have", async () => {
    seed("users/solo", { displayName: "Solo" });
    freeDocs("solo");
    await requestRetentionRecompute("solo");
    expect(withExpire("solo").map((d) => d.data.expireAt.toMillis() - d.data.timestamp.toMillis()))
      .toEqual(Array(6).fill(30 * DAY));
  });

  it("an expired or refunded subscription does not trigger it", async () => {
    watched("mom", ["sarah"]);
    freeDocs("mom");
    await applyTransaction({
      userId: "sarah",
      transaction: {
        productId: "com.shoudeng.app.family.monthly", originalTransactionId: "otid-x",
        purchaseDate: Date.now() - 40 * DAY, expiresDate: Date.now() - 10 * DAY,
      } as never,
    });
    expect(withExpire("mom")).toHaveLength(6);
    expect(listDocs(RETENTION_RECOMPUTE)).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Backfill
// ---------------------------------------------------------------------------

describe("backfill (scripts/backfill-due-at.js)", () => {
  const nowMs = NOW.getTime();

  it("arms what is missing, never alerts twice for a silence already alerted", () => {
    const last = at(-120).getTime();
    expect(backfillDueFields({ telemetry: { lastHeartbeat: ts(last) }, user: {}, latestCheckinMs: null, remindedToday: false, nowMs }))
      .toMatchObject({ notes: ["heartbeat_alert_on_next_run", "checkin_no_history"] });
    const done = backfillDueFields({
      telemetry: { lastHeartbeat: ts(last), heartbeatAlertedFor: new Date(last).toISOString() },
      user: {}, latestCheckinMs: null, remindedToday: false, nowMs,
    });
    expect(done.set.heartbeatAlertDueAt).toBeUndefined();
    expect(done.notes).toContain("heartbeat_already_alerted");
    expect(backfillDueFields({ telemetry: {}, user: {}, latestCheckinMs: null, remindedToday: false, nowMs }).notes)
      .toContain("heartbeat_never_seen");
  });

  it("check-in: from the newest check-in (else creation); reminded today → tomorrow 08:00 local", () => {
    const r = backfillDueFields({ telemetry: {}, user: { timeZone: "UTC" }, latestCheckinMs: at(-600).getTime(), remindedToday: true, nowMs });
    expect(r.set.checkinAlertedFor).toBe("2026-12-05");
    expect(new Date(r.set.checkinOverdueAt.toMillis()).toISOString()).toBe("2026-12-06T08:00:00.000Z");
    expect(r.set.lastCheckInAt.toMillis()).toBe(at(-600).getTime());
    const fresh = backfillDueFields({ telemetry: { checkinOverdueAt: ts(NOW) }, user: {}, latestCheckinMs: 1, remindedToday: false, nowMs });
    expect(fresh.set).toEqual({});   // already armed by a heartbeat / check-in: untouched
  });
});

// ---------------------------------------------------------------------------
// Deployment shape
// ---------------------------------------------------------------------------

describe("scheduled functions: gen 2, explicit timeouts, same names and schedules", () => {
  const prev = process.env.GCLOUD_PROJECT;
  beforeAll(() => { process.env.GCLOUD_PROJECT = "demo-test"; });
  afterAll(() => { if (prev === undefined) delete process.env.GCLOUD_PROJECT; else process.env.GCLOUD_PROJECT = prev; });

  const jobs: [string, string, string, number][] = [
    ["heartbeatCheck", "checkHeartbeatMissing", "every 5 minutes", 300],
    ["checkinOverdue", "checkCheckinOverdue", "every 15 minutes", 300],
    ["silentAlarmCheck", "checkSilentAlarms", "every 5 minutes", 300],
    ["homeTimerCheck", "checkHomeTimerExpiry", "every 1 minutes", 300],
    ["safetyChecks", "checkSafetyDeadlines", "every 1 minutes", 300],
    ["integrityProof", "computeIntegrityProof", "0 4 * * *", 540],
    ["ttlCleanup", "ttlCleanup", "0 3 * * *", 540],
    ["recordingsPurge", "purgeRecordings", "every 60 minutes", 300],
  ];
  for (const [file, name, schedule, timeout] of jobs) {
    it(`${name}: ${schedule}, ${timeout} s`, () => {
      const fn = require(`../scheduled/${file}`)[name];
      const ep = fn.__endpoint;
      expect(ep.platform).toBe("gcfv2");
      expect(ep.scheduleTrigger.schedule).toBe(schedule);
      expect(ep.timeoutSeconds).toBe(timeout);
      expect(ep.availableMemoryMb).toBeGreaterThanOrEqual(512);
    });
  }

  it("integrityProof and ttlCleanup keep the Shanghai time zone", () => {
    expect(require("../scheduled/integrityProof").computeIntegrityProof.__endpoint.scheduleTrigger.timeZone).toBe("Asia/Shanghai");
    expect(require("../scheduled/ttlCleanup").ttlCleanup.__endpoint.scheduleTrigger.timeZone).toBe("Asia/Shanghai");
  });

  it("every scheduled job in src/scheduled is exported from index.ts", () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const fs = require("fs");
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const path = require("path");
    const dir = path.join(__dirname, "..", "scheduled");
    const index = fs.readFileSync(path.join(__dirname, "..", "index.ts"), "utf8");
    // Added by this change; the merge adds the line to index.ts, then remove it here
    const PENDING_INDEX_EXPORTS: string[] = [];
    const missing: string[] = [];
    for (const f of fs.readdirSync(dir).filter((n: string) => n.endsWith(".ts"))) {
      const src = fs.readFileSync(path.join(dir, f), "utf8");
      for (const m of src.matchAll(/export const (\w+) = (?:onSchedule|functions)/g)) {
        if (!index.includes(`export { ${m[1]} }`) && !PENDING_INDEX_EXPORTS.includes(m[1])) missing.push(m[1]);
      }
    }
    expect(missing).toEqual([]);
  });
});
