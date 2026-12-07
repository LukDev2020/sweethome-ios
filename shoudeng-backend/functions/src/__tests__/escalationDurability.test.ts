/**
 * SOS escalation under load and failure (concurrency audit 2026-12-05, A2/B5/B6/C1/D4/E6):
 *  - step lease with a random token; per-target claims; exponential backoff
 *  - Cloud Task per step (schedule), wake-ups, inline fallback when Cloud Tasks is down
 *  - the crew alert as a durable step (backstop)
 *  - paged backstop (no fixed cap)
 *  - Twilio: client options, transient vs permanent errors, Messaging Service, call cancel
 *  - bounded escalation log, parallel fan-out with one read per guardian
 *
 * Real sms / twilio modules with a fake Twilio client; real APNs payloads (fake transport).
 */
jest.mock("firebase-admin", () => require("./helpers/fakeAdmin").fakeAdminModule);
jest.mock("firebase-admin/firestore", () => require("./helpers/fakeAdmin").fakeFirestoreSubmodule);
jest.mock("@google-cloud/bigquery", () => ({
  BigQuery: jest.fn().mockImplementation(() => ({
    query: jest.fn(async () => [[]]),
    dataset: () => ({ table: () => ({ insert: jest.fn(async () => undefined) }) }),
  })),
}));
const mockTwilioFactory = jest.fn();
jest.mock("twilio", () => (...args: unknown[]) => mockTwilioFactory(...args));

import express from "express";
import request from "supertest";
import { resetFakeAdmin, seed, readDoc, listDocs, sentMessages, ts, tokenFor, queryLog } from "./helpers/fakeAdmin";
import * as fcm from "../services/fcm";
import * as crew from "../services/crew";
import {
  advanceEscalation, advanceDueEscalations, acknowledgeSOS, initialEscalationFields, runDueSteps, startEscalation,
  enqueueEscalationTasks, ESCALATION_PLAN, LEASE_MS, MAX_STEP_ATTEMPTS, stepBackoffMs,
} from "../services/escalation";
import { __setTaskEnqueuerForTests, QueueName, EnqueueOptions } from "../services/taskDispatch";
import { handleSosSmsTask, handleSosCallTask, SosSmsTask, SosCallTask } from "../services/escalationDelivery";
import { appendLog, ESCALATION_LOG_MAX } from "../services/escalationStore";
import { __setSmsClientForTests, sendSOSSms } from "../services/sms";
import { __setTwilioClientForTests, cancelActiveCalls } from "../services/twilio";
import { classifyTwilioError, TransientSendError, TWILIO_CLIENT_OPTIONS } from "../services/twilioErrors";
import { pLimit } from "../services/concurrency";
import { __resetConfigReportsForTests } from "../config/params";

// 2026-10-30 03:00 UTC = 11:00 in Chengdu
const T0 = new Date("2026-10-30T03:00:00Z");
const at = (sec: number) => new Date(T0.getTime() + sec * 1000);
const sos = (id = "sos1") => readDoc(`sos_events/${id}`)!;

const TWILIO_ENV = { TWILIO_ACCOUNT_SID: "AC-test", TWILIO_AUTH_TOKEN: "token-test", TWILIO_FROM_NUMBER: "+15550001111" };

function twilioError(status: number, code: number) {
  return Object.assign(new Error(`Twilio ${code}: The 'To' number +1555 is not valid`), { status, code });
}

/** A fake Twilio client: messages.create / calls.create / calls(sid).update */
interface FakeTwilio {
  messages: { create: jest.Mock<Promise<{ sid: string }>, [Record<string, unknown>]> };
  callCreate: jest.Mock<Promise<{ sid: string }>, [Record<string, unknown>]>;
  updates: { sid: string; body: unknown }[];
  calls: unknown;
}

function fakeTwilio(): FakeTwilio {
  let n = 0;
  const client: FakeTwilio = {
    messages: { create: jest.fn(async (_m: Record<string, unknown>) => ({ sid: "SM1" })) },
    callCreate: jest.fn(async (_c: Record<string, unknown>) => ({ sid: `CA${++n}` })),
    updates: [],
    calls: undefined,
  };
  const calls = Object.assign(
    (sid: string) => ({ update: async (body: unknown) => { client.updates.push({ sid, body }); return {}; } }),
    { create: (c: Record<string, unknown>) => client.callCreate(c) },
  );
  client.calls = calls;
  return client;
}

function seedFamily(opts: { app?: boolean; sosId?: string; nextAt?: Date } = {}) {
  seed("users/mom", { displayName: "Mom", role: "protected", timeZone: "Asia/Shanghai", locale: "en" });
  for (const g of ["sarah", "kevin", "lucy"]) {
    seed(`users/${g}`, { displayName: g, role: "guardian", locale: "en", phone: `+1416555010${g.length}` });
    seed(`guardian_links/${g}_mom`, { guardianId: g, protectedPersonId: "mom", status: "active" });
    if (opts.app !== false) seed(`device_tokens/t_${g}`, { userId: g, token: `tok-${g}` });
  }
  const id = opts.sosId ?? "sos1";
  seed(`sos_events/${id}`, {
    protectedPersonId: "mom", triggeredAt: ts(T0), resolvedAt: null, acknowledgedBy: null,
    batteryLevel: 0.5, latitude: 30.65, longitude: 104.06,
    ...initialEscalationFields(ts(opts.nextAt ?? T0) as any),
  });
}

let twilio: ReturnType<typeof fakeTwilio>;
const enqueued: { queue: QueueName; data: Record<string, unknown>; opts: EnqueueOptions }[] = [];
const recordTasks = () => __setTaskEnqueuerForTests(async (queue, data, opts) => {
  enqueued.push({ queue, data, opts });
  return "enqueued";
});

beforeEach(() => {
  resetFakeAdmin();
  jest.restoreAllMocks();
  mockTwilioFactory.mockReset();
  enqueued.length = 0;
  __setTaskEnqueuerForTests(null);
  __resetConfigReportsForTests();
  Object.assign(process.env, TWILIO_ENV);
  delete process.env.TWILIO_MESSAGING_SERVICE_SID;
  process.env.PUBLIC_API_BASE_URL = "https://us-central1-test.cloudfunctions.net/api";
  twilio = fakeTwilio();
  __setSmsClientForTests(twilio);
  __setTwilioClientForTests(twilio);
  jest.spyOn(console, "log").mockImplementation(() => undefined);
  jest.spyOn(console, "warn").mockImplementation(() => undefined);
  jest.spyOn(console, "error").mockImplementation(() => undefined);
});

afterAll(() => {
  __setTaskEnqueuerForTests(null);
  __setSmsClientForTests(null);
  __setTwilioClientForTests(null);
  for (const k of Object.keys(TWILIO_ENV)) delete process.env[k];
});

// ---------------------------------------------------------------------------

describe("step lease (random token)", () => {
  it("a claim stores a token and pushes escalationNextAt past the lease (out of the backstop query)", async () => {
    seedFamily();
    let during: Record<string, any> | undefined;
    jest.spyOn(fcm, "sendSOSAlert").mockImplementation(async () => {
      during = sos();
      return { successCount: 1, failureCount: 0, allFailed: false, deviceCount: 1 };
    });
    await advanceEscalation("sos1", at(0));
    expect(typeof during!.escalationLeaseToken).toBe("string");
    expect(during!.escalationLeaseToken.length).toBeGreaterThanOrEqual(32);
    expect(during!.escalationNextAt.toMillis()).toBe(at(0).getTime() + LEASE_MS);
    // Released on commit
    expect(sos().escalationLeaseToken).toBeNull();
    expect(sos().escalationLeaseUntil).toBeNull();
  });

  it("while a step runs, the backstop does not pick the SOS up again", async () => {
    seedFamily();
    let backstopRan = -1;
    jest.spyOn(fcm, "sendSOSAlert").mockImplementation(async () => {
      if (backstopRan < 0) backstopRan = await advanceDueEscalations(at(1));
      return { successCount: 1, failureCount: 0, allFailed: false, deviceCount: 1 };
    });
    await advanceEscalation("sos1", at(0));
    expect(backstopRan).toBe(0);
  });

  it("a runner whose lease was taken over commits nothing and claims no further target", async () => {
    seedFamily();
    jest.spyOn(fcm, "sendSOSAlert").mockImplementation(async () => {
      // Another runner took the step over (our lease expired while we were slow)
      const { fakeDb } = require("./helpers/fakeAdmin");
      await fakeDb.collection("sos_events").doc("sos1").update({ escalationLeaseToken: "someone-else" });
      return { successCount: 1, failureCount: 0, allFailed: false, deviceCount: 1 };
    });
    const r = await advanceEscalation("sos1", at(0));
    expect(r.ran).toBeNull();
    // Not advanced by the stale runner; the new owner's token is untouched
    expect(sos().escalationNextStep).toBe("hop1");
    expect(sos().escalationLeaseToken).toBe("someone-else");
  });

  it("an expired lease is taken over; a fresh one blocks", async () => {
    seedFamily();
    seed("sos_events/sos1", { ...sos(), escalationLeaseToken: "dead", escalationLeaseUntil: ts(at(-1)) });
    expect((await advanceEscalation("sos1", at(0))).ran).toBe("hop1");
    seed("sos_events/sos1", { ...sos(), escalationLeaseToken: "live", escalationLeaseUntil: ts(at(100)), escalationNextAt: ts(at(30)) });
    const r = await advanceEscalation("sos1", at(30));
    expect(r.ran).toBeNull();
    expect(r.nextAt).toBe(at(100).getTime());
  });
});

describe("per-target claims", () => {
  it("each target is pending while being sent, then sent; the lease is renewed per target", async () => {
    seedFamily();
    const seen: Record<string, unknown>[] = [];
    jest.spyOn(fcm, "sendSOSAlert").mockImplementation(async (gid: string) => {
      const d = sos();
      seen.push({ gid, status: d.escalationSent[`hop1:${gid}`], pending: d.escalationPending?.[`hop1:${gid}`], lease: d.escalationLeaseUntil.toMillis() });
      return { successCount: 1, failureCount: 0, allFailed: false, deviceCount: 1 };
    });
    // No duty schedules: everyone is on duty at hop1
    await advanceEscalation("sos1", at(0));
    expect(seen.map((s) => s.status)).toEqual(["pending", "pending", "pending"]);
    expect(seen.every((s) => s.pending === at(0).getTime() && s.lease === at(0).getTime() + LEASE_MS)).toBe(true);
    expect(sos().escalationSent).toMatchObject({ "hop1:sarah": "sent", "hop1:kevin": "sent", "hop1:lucy": "sent" });
    expect(sos().escalationPending ?? {}).toEqual({});
  });

  it("a target left pending by a dead runner is sent again; a fresh claim of another runner is waited for", async () => {
    seedFamily();
    // Stale (60 s old): taken again
    seed("sos_events/sos1", { ...sos(), escalationSent: { "hop1:sarah": "pending" }, escalationPending: { "hop1:sarah": at(-60).getTime() } });
    await advanceEscalation("sos1", at(0));
    expect(sentMessages.map((m) => m.token).sort()).toEqual(["tok-kevin", "tok-lucy", "tok-sarah"]);

    resetFakeAdmin();
    seedFamily();
    // Fresh (2 s old): someone else is sending it — the step retries later instead of skipping it
    seed("sos_events/sos1", { ...sos(), escalationSent: { "hop1:sarah": "pending" }, escalationPending: { "hop1:sarah": at(-2).getTime() } });
    const r = await advanceEscalation("sos1", at(0));
    expect(r.ran).toBeNull();
    expect(r.nextAt).toBe(at(0).getTime() + stepBackoffMs(1));
    expect(sentMessages.map((m) => m.token).sort()).toEqual(["tok-kevin", "tok-lucy"]);
    // …and once the claim is stale, the retry sends it
    const retry = await advanceEscalation("sos1", at(60));
    expect(retry.ran).toBe("hop1");
    expect(sentMessages.map((m) => m.token).sort()).toEqual(["tok-kevin", "tok-lucy", "tok-sarah"]);
  });
});

describe("a step that throws", () => {
  it("is retried with exponential backoff, its targets given back, then skipped after MAX_STEP_ATTEMPTS", async () => {
    seedFamily();
    jest.spyOn(fcm, "sendSOSAlert").mockRejectedValue(new Error("APNs exploded"));
    let t = 0;
    const waits: number[] = [];
    for (let i = 1; i < MAX_STEP_ATTEMPTS; i++) {
      const r = await advanceEscalation("sos1", at(t));
      expect(r.ran).toBeNull();
      expect(sos().escalationAttempts).toBe(i);
      expect(sos().escalationSent["hop1:sarah"]).toBeUndefined(); // given back
      waits.push(r.nextAt! - at(t).getTime());
      t = (r.nextAt! - T0.getTime()) / 1000;
    }
    expect(waits).toEqual([5_000, 10_000, 20_000, 40_000]);
    // Last attempt: give up on hop1, the chain goes on (crew next)
    const r = await advanceEscalation("sos1", at(t));
    expect(r.nextStep).toBe("crew");
    expect(sos().escalationAttempts).toBe(0);
    expect(sos().escalationLog.some((e: { hop: string; step: string }) => e.hop === "step_failed" && e.step === "hop1")).toBe(true);
  });

  it("a failing SOS no longer blocks the backstop: its next time moves forward", async () => {
    seedFamily({ sosId: "bad" });
    seedFamily({ sosId: "good" });
    jest.spyOn(fcm, "sendSOSAlert").mockImplementation(async (_g: string, _n: string, sosId: string) => {
      if (sosId === "bad") throw new Error("boom");
      return { successCount: 1, failureCount: 0, allFailed: false, deviceCount: 1 };
    });
    await advanceDueEscalations(at(0));
    expect(sos("good").escalationState).toBe("hop1_notified");
    expect(sos("bad").escalationNextAt.toMillis()).toBeGreaterThan(at(0).getTime());
  });
});

describe("Cloud Tasks", () => {
  it("onSOSCreated enqueues one task per step at triggeredAt + offset and runs hop1 + crew now", async () => {
    seedFamily();
    recordTasks();
    await startEscalation("sos1", T0.getTime(), () => at(1));
    const steps = enqueued.filter((e) => e.queue === "runEscalationStep");
    expect(steps.every((e) => String(e.opts.id).startsWith("step|"))).toBe(true); // nothing moved: no wake-up
    const offsets = [...new Set(ESCALATION_PLAN.map((p) => p.offsetMs))];
    expect(steps.map((e) => e.opts.scheduleTime!.getTime() - T0.getTime()).sort((a, b) => a - b)).toEqual(offsets);
    expect(new Set(steps.map((e) => e.opts.id)).size).toBe(offsets.length);
    expect(steps.every((e) => e.data.sosId === "sos1")).toBe(true);
    // hop1 + crew already ran inline; hop2 waits for its task
    expect(sos().escalationSent).toMatchObject({ "crew:alert": "sent" });
    expect(sos().escalationNextStep).toBe("hop2");
  });

  it("re-enqueueing the same SOS uses the same ids (Cloud Tasks de-duplicates them)", async () => {
    recordTasks();
    await enqueueEscalationTasks("sosX", T0.getTime());
    await enqueueEscalationTasks("sosX", T0.getTime());
    const ids = enqueued.map((e) => e.opts.id);
    expect(new Set(ids).size).toBe(ids.length / 2);
  });

  it("a step that moved (backoff) gets its own wake-up task", async () => {
    seedFamily();
    recordTasks();
    jest.spyOn(fcm, "sendSOSAlert").mockRejectedValueOnce(new Error("flaky"));
    await runDueSteps("sos1", { clock: () => at(0) });
    const wakes = enqueued.filter((e) => e.queue === "runEscalationStep" && String(e.opts.id).startsWith("wake|"));
    expect(wakes.map((e) => e.opts.scheduleTime!.getTime())).toEqual([at(0).getTime() + stepBackoffMs(1)]);
  });

  it("texts and calls go to their own queues, one task per target", async () => {
    seedFamily({ app: false });
    recordTasks();
    await runDueSteps("sos1", { clock: () => at(0) });
    const sms = enqueued.filter((e) => e.queue === "sendSosSms").map((e) => e.data as unknown as SosSmsTask);
    expect(sms.map((t) => t.guardianId).sort()).toEqual(["kevin", "lucy", "sarah"]);
    expect(sms.every((t) => t.kind === "fallback" && t.hop === 1)).toBe(true);
    expect(sos().escalationSent).toMatchObject({ "hop1:sarah": "queued", "hop1:kevin": "queued", "hop1:lucy": "queued" });
    expect(twilio.messages.create).not.toHaveBeenCalled(); // sent by the task, not the step
    await runDueSteps("sos1", { clock: () => at(30) });
    await runDueSteps("sos1", { clock: () => at(90) });
    const calls = enqueued.filter((e) => e.queue === "placeSosCall").map((e) => e.data as unknown as SosCallTask);
    expect(calls.map((t) => `${t.round}:${t.guardianId}`).sort()).toEqual(["1:kevin", "1:lucy", "1:sarah"]);
  });

  it("when Cloud Tasks refuses the enqueue, the text is sent inline (never lost)", async () => {
    seedFamily({ app: false });
    __setTaskEnqueuerForTests(async (queue) => {
      if (queue === "runEscalationStep") return "enqueued";
      throw new Error("PERMISSION_DENIED: cloudtasks.tasks.create");
    });
    await runDueSteps("sos1", { clock: () => at(0) });
    expect(twilio.messages.create).toHaveBeenCalledTimes(3);
    expect(sos().escalationSent).toMatchObject({ "hop1:sarah": "sent", "hop1:kevin": "sent", "hop1:lucy": "sent" });
  });
});

describe("crew alert is a durable step", () => {
  it("the backstop alerts the crew when the trigger died after hop1, exactly once", async () => {
    seedFamily();
    const alert = jest.spyOn(crew, "alertCrewOfSOS").mockResolvedValue(2);
    await advanceEscalation("sos1", at(0)); // hop1, then the instance died
    expect(alert).not.toHaveBeenCalled();
    await advanceDueEscalations(at(60));
    expect(alert).toHaveBeenCalledTimes(1);
    expect(alert.mock.calls[0][0]).toBe("sos1");
    await advanceDueEscalations(at(120));
    await advanceDueEscalations(at(600));
    expect(alert).toHaveBeenCalledTimes(1);
  });

  it("a rider with no guardians still gets the crew alert after the emergency contacts", async () => {
    seed("users/mom", { displayName: "Mom", role: "protected" });
    seed("sos_events/sos1", { protectedPersonId: "mom", triggeredAt: ts(T0), resolvedAt: null, ...initialEscalationFields(ts(T0) as any) });
    const alert = jest.spyOn(crew, "alertCrewOfSOS").mockResolvedValue(1);
    await runDueSteps("sos1", { clock: () => at(0) });
    expect(alert).toHaveBeenCalledTimes(1);
    expect(sos()).toMatchObject({ escalationState: "no_guardians", escalationNextStep: null, noGuardians: true });
  });
});

describe("paged backstop", () => {
  it("advances every due SOS a page at a time (no limit(50) starvation)", async () => {
    seed("users/mom", { displayName: "Mom", role: "protected" });
    const n = 27;
    for (let i = 0; i < n; i++) {
      seed(`sos_events/s${i}`, {
        protectedPersonId: "mom", triggeredAt: ts(T0), resolvedAt: null,
        ...initialEscalationFields(ts(at(-n + i)) as any), // distinct due times
      });
    }
    queryLog.length = 0;
    const ran = await advanceDueEscalations({ now: at(0), pageSize: 10 });
    expect(ran).toBe(n * 2); // hop1 + crew each
    for (let i = 0; i < n; i++) expect(sos(`s${i}`).escalationState).toBe("no_guardians");
    // 10 + 10 + 7: three pages
    expect(queryLog.filter((c) => c === "sos_events").length).toBeGreaterThanOrEqual(3);
  });

  it("stops starting pages when the time budget is spent", async () => {
    seed("users/mom", { displayName: "Mom", role: "protected" });
    seed("sos_events/s0", { protectedPersonId: "mom", triggeredAt: ts(T0), resolvedAt: null, ...initialEscalationFields(ts(T0) as any) });
    expect(await advanceDueEscalations({ now: at(0), budgetMs: -1 })).toBe(0);
    expect(sos("s0").escalationNextStep).toBe("hop1");
  });
});

describe("Twilio errors", () => {
  it("classifies transient vs permanent", () => {
    expect(classifyTwilioError(twilioError(400, 21211))).toBe("permanent"); // invalid number
    expect(classifyTwilioError(twilioError(400, 21610))).toBe("permanent"); // unsubscribed
    expect(classifyTwilioError(twilioError(401, 20003))).toBe("permanent");
    expect(classifyTwilioError(twilioError(429, 20429))).toBe("transient");
    expect(classifyTwilioError(twilioError(400, 21611))).toBe("transient"); // queue full
    expect(classifyTwilioError(twilioError(503, 20503))).toBe("transient");
    expect(classifyTwilioError(Object.assign(new Error("socket"), { code: "ETIMEDOUT" }))).toBe("transient");
    expect(classifyTwilioError(new Error("no response"))).toBe("transient");
  });

  it("clients retry 429s with a 10 s timeout", async () => {
    __setSmsClientForTests(null);
    mockTwilioFactory.mockReturnValue(twilio);
    seed("users/g1", { phone: "+14165550101", locale: "en" });
    expect(await sendSOSSms("g1", "Mom", "sos1")).toBe(true);
    expect(mockTwilioFactory).toHaveBeenCalledWith("AC-test", "token-test", { autoRetry: true, maxRetries: 3, timeout: 10_000 });
    expect(TWILIO_CLIENT_OPTIONS).toEqual({ autoRetry: true, maxRetries: 3, timeout: 10_000 });
  });

  it("uses the Messaging Service when TWILIO_MESSAGING_SERVICE_SID is set", async () => {
    process.env.TWILIO_MESSAGING_SERVICE_SID = "MG123";
    seed("users/g1", { phone: "+14165550101", locale: "en" });
    expect(await sendSOSSms("g1", "Mom", "sos1")).toBe(true);
    expect(twilio.messages.create.mock.calls[0][0]).toMatchObject({ messagingServiceSid: "MG123", to: "+14165550101" });
    expect(twilio.messages.create.mock.calls[0][0]).not.toHaveProperty("from");
  });

  function queuedSmsFor(gid: string): SosSmsTask {
    seedFamily({ app: false });
    seed("sos_events/sos1", { ...sos(), escalationSent: { [`hop2:${gid}`]: "queued" } });
    return { sosId: "sos1", key: `hop2:${gid}`, kind: "fallback", hop: 2, guardianId: gid, failChannel: "sms_failed", at: T0.getTime() };
  }
  const usage = () => readDoc("sos_usage/mom_2026-10");

  it("SMS: a transient failure is thrown for the queue to retry; the target stays queued and the SMS is given back", async () => {
    const task = queuedSmsFor("sarah");
    twilio.messages.create.mockRejectedValueOnce(twilioError(503, 20503));
    await expect(handleSosSmsTask(task, { final: false })).rejects.toBeInstanceOf(TransientSendError);
    expect(sos().escalationSent["hop2:sarah"]).toBe("queued");
    expect(usage()?.smsCount ?? 0).toBe(0);
    // The retry succeeds
    await handleSosSmsTask(task, { final: false });
    expect(sos().escalationSent["hop2:sarah"]).toBe("sent");
    expect(sos().escalationSms).toEqual({ sarah: true });
    expect(usage()?.smsCount).toBe(1);
    // A duplicate delivery of the same task does nothing
    await handleSosSmsTask(task, { final: false });
    expect(twilio.messages.create).toHaveBeenCalledTimes(2);
  });

  it("SMS: a permanent failure (invalid number) is recorded as failed, not retried", async () => {
    const task = queuedSmsFor("kevin");
    twilio.messages.create.mockRejectedValueOnce(twilioError(400, 21211));
    await handleSosSmsTask(task, { final: false });
    expect(sos().escalationSent["hop2:kevin"]).toBe("failed");
    expect(sos().escalationLog.map((e: { channel: string }) => e.channel)).toEqual(["sms_failed"]);
    expect(usage()?.smsCount ?? 0).toBe(0);
    // Never logs the error text (it carries the phone number)
    const logged = JSON.stringify((console.error as jest.Mock).mock.calls);
    expect(logged).not.toContain("+1555");
  });

  it("SMS: the last attempt records a transient failure as failed instead of throwing", async () => {
    const task = queuedSmsFor("lucy");
    twilio.messages.create.mockRejectedValueOnce(twilioError(429, 20429));
    await handleSosSmsTask(task, { final: true });
    expect(sos().escalationSent["hop2:lucy"]).toBe("failed");
  });

  function queuedCall(gid: string): SosCallTask {
    seedFamily();
    seed("sos_events/sos1", { ...sos(), escalationSent: { [`voice1:${gid}`]: "queued" } });
    return { sosId: "sos1", key: `voice1:${gid}`, guardianId: gid, round: 1, isLastRound: false, at: at(90).getTime() };
  }

  it("calls: Twilio busy → thrown for retry, the reserved minute given back", async () => {
    const task = queuedCall("sarah");
    twilio.callCreate.mockRejectedValueOnce(twilioError(429, 20429));
    await expect(handleSosCallTask(task, { final: false })).rejects.toBeInstanceOf(TransientSendError);
    expect(usage()?.voiceMinutes ?? 0).toBe(0);
    expect(sos().escalationSent["voice1:sarah"]).toBe("queued");
    await handleSosCallTask(task, { final: false });
    expect(sos().escalationLog.map((e: { channel: string }) => e.channel)).toEqual(["voice"]);
    const sid = sos().escalationLog[0].callSid;
    expect(listDocs("voice_calls").find((d) => d.data.callSid === sid)?.data)
      .toMatchObject({ sosEventId: "sos1", guardianId: "sarah", status: "queued" });
  });

  it("calls: a permanent failure falls back to a push reminder", async () => {
    const task = queuedCall("kevin");
    twilio.callCreate.mockRejectedValueOnce(twilioError(400, 21211));
    await handleSosCallTask(task, { final: false });
    expect(sos().escalationLog.map((e: { channel: string }) => e.channel)).toEqual(["push_voice_unavailable"]);
    expect(sentMessages.map((m) => m.token)).toEqual(["tok-kevin"]);
    expect(usage()?.voiceMinutes ?? 0).toBe(0);
  });
});

describe("cancel calls on acknowledge / resolve", () => {
  function seedCalls() {
    seed("voice_calls/CAq", { sosEventId: "sos1", guardianId: "sarah", status: "queued" });
    seed("voice_calls/CAr", { sosEventId: "sos1", guardianId: "kevin", status: "ringing" });
    seed("voice_calls/CAi", { sosEventId: "sos1", guardianId: "lucy", status: "in-progress" }); // answered: left alone
    seed("voice_calls/CAc", { sosEventId: "sos1", guardianId: "lucy", status: "completed" });
    seed("voice_calls/CAo", { sosEventId: "other", guardianId: "lucy", status: "ringing" });
  }

  it("acknowledging cancels the queued and ringing calls of that SOS only", async () => {
    seedFamily();
    seedCalls();
    await acknowledgeSOS("sos1", "lucy", "voice");
    expect(twilio.updates.map((u) => u.sid).sort()).toEqual(["CAq", "CAr"]);
    expect(twilio.updates.every((u) => (u.body as { status: string }).status === "canceled")).toBe(true);
    expect(readDoc("voice_calls/CAq")!.status).toBe("canceled");
    expect(readDoc("voice_calls/CAi")!.status).toBe("in-progress");
    expect(readDoc("voice_calls/CAo")!.status).toBe("ringing");
  });

  it("resolving (or the person cancelling) cancels them too", async () => {
    seedFamily();
    seedCalls();
    const app = express();
    app.use(express.json());
    app.use("/v1/sos", require("../routes/sos").default);
    const res = await request(app).post("/v1/sos/resolve").set("Authorization", `Bearer ${tokenFor("mom")}`)
      .send({ sosEventId: "sos1", resolution: "protectedCancelled" });
    expect(res.status).toBe(200);
    expect(twilio.updates.map((u) => u.sid).sort()).toEqual(["CAq", "CAr"]);
  });

  it("a call placed just as the SOS was acknowledged is hung up at once", async () => {
    seedFamily();
    seed("sos_events/sos1", { ...sos(), escalationSent: { "voice1:sarah": "queued" } });
    twilio.callCreate.mockImplementationOnce(async () => {
      await acknowledgeSOS("sos1", "kevin", "app");
      return { sid: "CA-late" };
    });
    await handleSosCallTask({ sosId: "sos1", key: "voice1:sarah", guardianId: "sarah", round: 1, isLastRound: false, at: at(90).getTime() });
    expect(twilio.updates.map((u) => u.sid)).toContain("CA-late");
  });

  it("cancelActiveCalls never throws (Twilio refuses a call that already ended)", async () => {
    seedCalls();
    twilio.calls = Object.assign(() => ({ update: async () => { throw twilioError(400, 21220); } }), { create: twilio.callCreate });
    __setTwilioClientForTests(twilio);
    expect(await cancelActiveCalls("sos1")).toBe(0);
  });
});

describe("fan-out", () => {
  it("one device lookup per guardian (no separate has-app query) and pushes in parallel", async () => {
    seedFamily();
    seed("sos_events/sos1", { ...sos(), escalationNextStep: "hop2", escalationNextAt: ts(at(30)) });
    queryLog.length = 0;
    await advanceEscalation("sos1", at(30));
    expect(queryLog.filter((c) => c === "device_tokens")).toHaveLength(3);
    expect(sentMessages.map((m) => m.token).sort()).toEqual(["tok-kevin", "tok-lucy", "tok-sarah"]);
  });

  it("pLimit never runs more than n at once and keeps order", async () => {
    const limit = pLimit(5);
    let active = 0;
    let peak = 0;
    const out = await Promise.all(Array.from({ length: 12 }, (_, i) => limit(async () => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 2));
      active--;
      return i;
    })));
    expect(peak).toBe(5);
    expect(out).toEqual(Array.from({ length: 12 }, (_, i) => i));
  });
});

describe("escalation log stays bounded", () => {
  it("past ESCALATION_LOG_MAX entries go to the escalation_log subcollection", async () => {
    seed("sos_events/sos1", { protectedPersonId: "mom", escalationLog: [] });
    await appendLog("sos1", { hop: 3, targetId: "g" }, ESCALATION_LOG_MAX - 1);
    await appendLog("sos1", { hop: 3, targetId: "g2" }, ESCALATION_LOG_MAX);
    expect(sos().escalationLog).toHaveLength(1);
    expect(sos().escalationLogOverflow).toBe(1);
    expect(listDocs("sos_events/sos1/escalation_log").map((d) => d.data.targetId)).toEqual(["g2"]);
  });
});
