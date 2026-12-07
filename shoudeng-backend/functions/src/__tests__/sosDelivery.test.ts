/**
 * SOS texts and calls that must neither be lost nor doubled (code review 2026-12-05):
 *  1. voice_calls written with its own token BEFORE dialling; the token rides in the
 *     Gather + status-callback URLs (still Twilio-signed); a create that timed out is
 *     looked up at Twilio before any retry (found = placed; can't ask = never redial);
 *     texts the same (can't ask = retry only after the same check)
 *  2. "queued" only after the enqueue (and only while pending); the queue's last
 *     attempt never throws work away; the delivery backstop hands over targets still
 *     queued (dedupe-safe task ids), then records them failed after MAX_REDISPATCH
 *  3. an SOS without guardians: a second press joins it while its contact texts are
 *     queued, and contact texts survive the system closing the SOS
 *
 * Real sms / twilio modules with a fake Twilio client (create + list), fake Firestore.
 */
jest.mock("firebase-admin", () => require("./helpers/fakeAdmin").fakeAdminModule);
jest.mock("firebase-admin/firestore", () => require("./helpers/fakeAdmin").fakeFirestoreSubmodule);
jest.mock("@google-cloud/bigquery", () => ({
  BigQuery: jest.fn().mockImplementation(() => ({
    query: jest.fn(async () => [[]]),
    dataset: () => ({ table: () => ({ insert: jest.fn(async () => undefined) }) }),
  })),
}));
jest.mock("twilio", () => () => null);

import * as crypto from "crypto";
import express from "express";
import request from "supertest";
import { resetFakeAdmin, seed, readDoc, listDocs, sentMessages, ts } from "./helpers/fakeAdmin";
import { advanceEscalation, initialEscalationFields, acknowledgeSOS } from "../services/escalation";
import { __setTaskEnqueuerForTests, QueueName, EnqueueOptions } from "../services/taskDispatch";
import {
  handleSosSmsTask, handleSosCallTask, queueSosSms, runSosSmsTask, runSosCallTask, SosSmsTask, SosCallTask,
  SMS_RETRY, CALL_RETRY,
} from "../services/escalationDelivery";
import { redispatchStaleDeliveries } from "../services/escalationDeliveryBackstop";
import { MAX_REDISPATCH, QUEUED_STALE_MS, QUEUED_RETRY_MS } from "../services/escalationStore";
import { __setSmsClientForTests } from "../services/sms";
import { __setTwilioClientForTests, placeVoiceCall, cancelActiveCalls, VOICE_TOKEN_RE } from "../services/twilio";
import { TransientSendError } from "../services/twilioErrors";
import { comparableBody } from "../services/twilioLookup";
import { createSOSEvent, isStaleSOS } from "../services/sosTrigger";
import { __resetConfigReportsForTests } from "../config/params";
import * as fairUse from "../services/fairUse";

const T0 = new Date("2026-10-30T03:00:00Z");
const at = (sec: number) => new Date(T0.getTime() + sec * 1000);
const sos = (id = "sos1") => readDoc(`sos_events/${id}`)!;
const BASE = "https://us-central1-test.cloudfunctions.net/api";
const AUTH_TOKEN = "token-test";
const TWILIO_ENV = { TWILIO_ACCOUNT_SID: "AC-test", TWILIO_AUTH_TOKEN: AUTH_TOKEN, TWILIO_FROM_NUMBER: "+15550001111" };

const timeout = () => Object.assign(new Error("socket hang up"), { code: "ETIMEDOUT" });
const busy = () => Object.assign(new Error("Service unavailable"), { status: 503, code: 20503 });

interface Created { [k: string]: unknown }

/** Fake Twilio: create, list (what Twilio "really" has), update (cancel) */
function fakeTwilio() {
  let n = 0;
  const t = {
    callsMade: [] as Created[],
    textsMade: [] as Created[],
    updates: [] as { sid: string; body: unknown }[],
    /** What calls.list / messages.list return (default: what was created) */
    callList: null as null | (() => Promise<Created[]>),
    messageList: null as null | (() => Promise<Created[]>),
    callCreate: jest.fn(async (c: Created) => {
      const sid = `CA${++n}`;
      t.callsMade.push({ ...c, sid, dateCreated: new Date(), status: "queued" });
      return { sid };
    }),
    messageCreate: jest.fn(async (m: Created) => {
      const sid = `SM${++n}`;
      t.textsMade.push({ ...m, sid, dateCreated: new Date() });
      return { sid };
    }),
    client: undefined as unknown,
  };
  const calls = Object.assign(
    (sid: string) => ({ update: async (body: unknown) => { t.updates.push({ sid, body }); return {}; } }),
    {
      create: (c: Created) => t.callCreate(c),
      list: jest.fn(async (q: Created) => {
        const all: Created[] = t.callList ? await t.callList() : t.callsMade;
        return all.filter((c) => c.to === q.to && c.from === q.from).reverse();
      }),
    },
  );
  const messages = {
    create: (m: Created) => t.messageCreate(m),
    list: jest.fn(async (q: Created) => {
      const all: Created[] = t.messageList ? await t.messageList() : t.textsMade;
      return all.filter((m) => m.to === q.to).reverse();
    }),
  };
  t.client = { calls, messages };
  return t;
}

/** A create that times out although Twilio placed it (it shows up in list) */
function timesOutButSucceeds(made: Created[], kind: "CA" | "SM") {
  return async (c: Created) => {
    made.push({ ...c, sid: `${kind}late`, dateCreated: new Date(), status: "ringing" });
    throw timeout();
  };
}

function seedFamily() {
  seed("users/mom", { displayName: "Mom", role: "protected", timeZone: "Asia/Shanghai", locale: "en" });
  for (const g of ["sarah", "kevin"]) {
    seed(`users/${g}`, { displayName: g, role: "guardian", locale: "en", phone: `+1416555010${g.length}` });
    seed(`guardian_links/${g}_mom`, { guardianId: g, protectedPersonId: "mom", status: "active" });
    seed(`device_tokens/t_${g}`, { userId: g, token: `tok-${g}` });
  }
  seed("sos_events/sos1", {
    protectedPersonId: "mom", triggeredAt: ts(T0), resolvedAt: null, acknowledgedBy: null,
    batteryLevel: 0.5, latitude: 30.65, longitude: 104.06, ...initialEscalationFields(ts(T0) as any),
  });
}

function sign(url: string, params: Record<string, string>): string {
  const data = url + Object.keys(params).sort().map((k) => k + params[k]).join("");
  return crypto.createHmac("sha1", AUTH_TOKEN).update(Buffer.from(data, "utf-8")).digest("base64");
}

let tw: ReturnType<typeof fakeTwilio>;
const enqueued: { queue: QueueName; data: Record<string, unknown>; opts: EnqueueOptions }[] = [];

beforeEach(() => {
  resetFakeAdmin();
  jest.restoreAllMocks();
  enqueued.length = 0;
  __setTaskEnqueuerForTests(null);
  __resetConfigReportsForTests();
  Object.assign(process.env, TWILIO_ENV);
  delete process.env.TWILIO_MESSAGING_SERVICE_SID;
  delete process.env.FUNCTIONS_EMULATOR;
  process.env.PUBLIC_API_BASE_URL = BASE;
  tw = fakeTwilio();
  __setSmsClientForTests(tw.client);
  __setTwilioClientForTests(tw.client);
  jest.spyOn(console, "log").mockImplementation(() => undefined);
  jest.spyOn(console, "warn").mockImplementation(() => undefined);
  jest.spyOn(console, "error").mockImplementation(() => undefined);
});

afterAll(() => {
  __setTaskEnqueuerForTests(null);
  __setSmsClientForTests(null);
  __setTwilioClientForTests(null);
  for (const k of Object.keys(TWILIO_ENV)) delete process.env[k];
  delete process.env.PUBLIC_API_BASE_URL;
});

// ---------------------------------------------------------------------------
describe("1. voice: recorded before dialling, token in every callback URL", () => {
  it("the record (with to/from and status dialling) exists before calls.create; the CallSid is added after", async () => {
    seedFamily();
    let atCreate: { id: string; data: Record<string, any> }[] = [];
    tw.callCreate.mockImplementationOnce(async (c: Created) => {
      atCreate = listDocs("voice_calls");
      tw.callsMade.push({ ...c, sid: "CA9", dateCreated: new Date() });
      return { sid: "CA9" };
    });
    const r = await placeVoiceCall("sarah", "sos1", "Mom", { round: 1, isLastRound: false });
    expect(r).toMatchObject({ callSid: "CA9", outcome: "placed" });
    expect(atCreate).toHaveLength(1);
    const token = atCreate[0].id;
    expect(token).toMatch(VOICE_TOKEN_RE);
    expect(atCreate[0].data).toMatchObject({ sosEventId: "sos1", guardianId: "sarah", status: "dialling", callSid: null, to: "+14165550105" });
    // Gather action and status callback both carry the token
    const made = tw.callsMade[0];
    expect(String(made.statusCallback)).toBe(`${BASE}/v1/webhooks/twilio/call-status?vc=${token}`);
    expect(String(made.twiml)).toContain(`action="${BASE}/v1/voice-callback?vc=${token}"`);
    expect(readDoc(`voice_calls/${token}`)).toMatchObject({ callSid: "CA9", status: "queued" });
  });

  it("keypad 1 on a call whose create timed out still acknowledges exactly that SOS (signed URL incl. ?vc)", async () => {
    seedFamily();
    tw.callCreate.mockImplementationOnce(timesOutButSucceeds(tw.callsMade, "CA"));
    tw.callList = async () => { throw busy(); }; // Twilio can't even be asked
    const r = await placeVoiceCall("sarah", "sos1", "Mom", { round: 1, isLastRound: false, throwOnTransient: true });
    expect(r.outcome).toBe("unknown"); // not thrown: a call is never retried blind
    expect(readDoc(`voice_calls/${r.token}`)).toMatchObject({ status: "unknown", callSid: null });

    const app = express();
    app.use(express.urlencoded({ extended: false }));
    app.use("/v1", require("../routes/voice").default);
    const params = { CallSid: "CAlate", Digits: "1" };
    const path = `/v1/voice-callback?vc=${r.token}`;
    // The signature covers the query: a different token fails it
    const forged = await request(app).post(`/v1/voice-callback?vc=vc_${"0".repeat(32)}`)
      .set("x-twilio-signature", sign(BASE + path, params)).type("form").send(params);
    expect(forged.status).toBe(403);
    const res = await request(app).post(path).set("x-twilio-signature", sign(BASE + path, params)).type("form").send(params);
    expect(res.status).toBe(200);
    expect(res.text).toContain("automatic calls have stopped");
    expect(sos()).toMatchObject({ acknowledgedBy: "sarah", acknowledgedVia: "voice" });
    expect(readDoc(`voice_calls/${r.token}`)).toMatchObject({ callSid: "CAlate", acknowledged: true });
  });

  it("the status callback finds the record by token and learns the CallSid", async () => {
    seedFamily();
    tw.callCreate.mockImplementationOnce(timesOutButSucceeds(tw.callsMade, "CA"));
    tw.callList = async () => { throw busy(); };
    const r = await placeVoiceCall("sarah", "sos1", "Mom", { round: 1, isLastRound: false });
    const app = express();
    app.use(express.urlencoded({ extended: false }));
    app.use("/v1/webhooks", require("../routes/webhooks").default);
    const params = { CallSid: "CAlate", CallStatus: "ringing" };
    const path = `/v1/webhooks/twilio/call-status?vc=${r.token}`;
    const res = await request(app).post(path).set("x-twilio-signature", sign(BASE + path, params)).type("form").send(params);
    expect(res.status).toBe(204);
    expect(readDoc(`voice_calls/${r.token}`)).toMatchObject({ callSid: "CAlate", status: "ringing" });
  });

  it("timeout, but Twilio has the call: treated as placed, never dialled twice", async () => {
    seedFamily();
    tw.callCreate.mockImplementationOnce(timesOutButSucceeds(tw.callsMade, "CA"));
    const r = await placeVoiceCall("sarah", "sos1", "Mom", { round: 1, isLastRound: false, throwOnTransient: true });
    expect(r).toMatchObject({ callSid: "CAlate", outcome: "placed" });
    expect(tw.callCreate).toHaveBeenCalledTimes(1);
    expect(readDoc(`voice_calls/${r.token}`)).toMatchObject({ callSid: "CAlate" });
  });

  it("timeout and no call found: retried, but the retry looks again first (the call showed up late)", async () => {
    seedFamily();
    seed("sos_events/sos1", { ...sos(), escalationSent: { "voice1:sarah": "queued" } });
    const task: SosCallTask = { sosId: "sos1", key: "voice1:sarah", guardianId: "sarah", round: 1, isLastRound: false, at: at(90).getTime() };
    const late: Created[] = [];
    tw.callCreate.mockImplementationOnce(timesOutButSucceeds(late, "CA"));
    tw.callList = async () => []; // not visible yet
    await expect(handleSosCallTask(task, { final: false })).rejects.toBeInstanceOf(TransientSendError);
    expect(typeof sos().escalationQueued["voice1:sarah"].checkSince).toBe("number");
    tw.callList = async () => late; // now it is
    await handleSosCallTask(task, { final: false });
    expect(tw.callCreate).toHaveBeenCalledTimes(1); // the retry did not dial
    expect(sos().escalationSent["voice1:sarah"]).toBe("sent");
    expect(sos().escalationLog.map((e: any) => [e.channel, e.callSid])).toEqual([["voice", "CAlate"]]);
  });

  it("the retry's check fails: recorded as an unconfirmed call (+ push), never dialled again", async () => {
    seedFamily();
    seed("sos_events/sos1", { ...sos(), escalationSent: { "voice1:sarah": "queued" }, escalationQueued: { "voice1:sarah": { checkSince: Date.now() - 5000 } } });
    tw.callList = async () => { throw busy(); };
    await handleSosCallTask({ sosId: "sos1", key: "voice1:sarah", guardianId: "sarah", round: 1, isLastRound: false, at: at(90).getTime() }, { final: false });
    expect(tw.callCreate).not.toHaveBeenCalled();
    expect(sos().escalationSent["voice1:sarah"]).toBe("sent");
    expect(sos().escalationLog[0]).toMatchObject({ channel: "voice", callSid: null, unconfirmed: true });
    expect(sentMessages.map((m) => m.token)).toEqual(["tok-sarah"]);
  });

  it("cancelActiveCalls: a call still dialling is hung up as soon as Twilio answers the create", async () => {
    seedFamily();
    tw.callCreate.mockImplementationOnce(async (c: Created) => {
      await acknowledgeSOS("sos1", "kevin", "app"); // flags the dialling record
      tw.callsMade.push({ ...c, sid: "CAx", dateCreated: new Date() });
      return { sid: "CAx" };
    });
    const r = await placeVoiceCall("sarah", "sos1", "Mom", { round: 1, isLastRound: false });
    expect(r.callSid).toBe("CAx");
    expect(tw.updates).toEqual([{ sid: "CAx", body: { status: "canceled" } }]);
    expect(readDoc(`voice_calls/${r.token}`)).toMatchObject({ status: "canceled", callSid: "CAx" });
  });

  it("cancelActiveCalls: a call whose sid we never learned is found at Twilio and hung up", async () => {
    seedFamily();
    tw.callCreate.mockImplementationOnce(timesOutButSucceeds(tw.callsMade, "CA"));
    const listing = tw.callList;
    tw.callList = async () => { throw busy(); };
    const r = await placeVoiceCall("sarah", "sos1", "Mom", { round: 1, isLastRound: false });
    expect(r.outcome).toBe("unknown");
    tw.callList = listing; // Twilio answers again
    expect(await cancelActiveCalls("sos1")).toBe(1);
    expect(tw.updates.map((u) => u.sid)).toEqual(["CAlate"]);
    expect(readDoc(`voice_calls/${r.token}`)!.status).toBe("canceled");
  });

  it("older records keyed by CallSid (no token) are still found and cancelled", async () => {
    seed("voice_calls/CAold", { sosEventId: "sos1", guardianId: "sarah", status: "ringing" });
    expect(await cancelActiveCalls("sos1")).toBe(1);
    expect(tw.updates.map((u) => u.sid)).toEqual(["CAold"]);
  });
});

// ---------------------------------------------------------------------------
describe("1. SMS: a timed-out create is looked up before it is retried", () => {
  function queuedSms(): SosSmsTask {
    seedFamily();
    seed("sos_events/sos1", { ...sos(), escalationSent: { "hop2:sarah": "queued" } });
    return { sosId: "sos1", key: "hop2:sarah", kind: "fallback", hop: 2, guardianId: "sarah", failChannel: "sms_failed", at: T0.getTime() };
  }

  it("found at Twilio: counted as sent, one text only", async () => {
    const task = queuedSms();
    tw.messageCreate.mockImplementationOnce(timesOutButSucceeds(tw.textsMade, "SM"));
    await handleSosSmsTask(task, { final: false });
    expect(tw.messageCreate).toHaveBeenCalledTimes(1);
    expect(sos().escalationSent["hop2:sarah"]).toBe("sent");
  });

  it("not found: retried; the retry looks again and sends only if it is still missing", async () => {
    const task = queuedSms();
    tw.messageCreate.mockImplementationOnce(async () => { throw timeout(); });
    await expect(handleSosSmsTask(task, { final: false })).rejects.toBeInstanceOf(TransientSendError);
    expect(typeof sos().escalationQueued["hop2:sarah"].checkSince).toBe("number");
    await handleSosSmsTask(task, { final: false });
    expect(tw.messageCreate).toHaveBeenCalledTimes(2);
    expect(sos().escalationSent["hop2:sarah"]).toBe("sent");
  });

  it("the check itself fails: no resend until the check works; on the very last attempt it is sent anyway", async () => {
    const task = queuedSms();
    seed("sos_events/sos1", { ...sos(), escalationQueued: { "hop2:sarah": { checkSince: Date.now() - 2000 } } });
    tw.messageList = async () => { throw busy(); };
    await expect(handleSosSmsTask(task, { final: false })).rejects.toBeInstanceOf(TransientSendError);
    expect(tw.messageCreate).not.toHaveBeenCalled();
    await handleSosSmsTask(task, { final: true });
    expect(tw.messageCreate).toHaveBeenCalledTimes(1);
    expect(sos().escalationSent["hop2:sarah"]).toBe("sent");
  });

  it("matching ignores the link (a retry carries a fresh one)", () => {
    expect(comparableBody("[Beaconify SOS] Mom is calling for help! View details: https://x/v1/evidence/share/abc"))
      .toBe(comparableBody("[Beaconify SOS] Mom is calling for help! View details: https://x/v1/evidence/share/zzz"));
  });
});

// ---------------------------------------------------------------------------
describe("2. queued only after the enqueue; the backstop picks up what never settled", () => {
  const task = (): SosSmsTask => ({ sosId: "sos1", key: "hop2:sarah", kind: "fallback", hop: 2, guardianId: "sarah", failChannel: "sms_failed", at: T0.getTime() });
  const claim = () => seed("sos_events/sos1", { ...sos(), escalationSent: { "hop2:sarah": "pending" }, escalationPending: { "hop2:sarah": Date.now() } });

  it("the target is still pending while it is enqueued, queued (with the task kept) after", async () => {
    seedFamily();
    claim();
    let during: unknown;
    __setTaskEnqueuerForTests(async (queue, data, opts) => {
      during = sos().escalationSent["hop2:sarah"];
      enqueued.push({ queue, data, opts });
      return "enqueued";
    });
    await queueSosSms(task());
    expect(during).toBe("pending");
    expect(sos().escalationSent["hop2:sarah"]).toBe("queued");
    expect(sos().escalationQueued["hop2:sarah"]).toMatchObject({ queue: "sendSosSms", redispatch: 0, task: { key: "hop2:sarah", guardianId: "sarah" } });
    expect(sos().escalationDeliveryCheckAt.toMillis()).toBeGreaterThanOrEqual(Date.now() + QUEUED_STALE_MS - 1000);
    expect(enqueued[0].opts.id).toBe("sms|sos1|hop2:sarah");
  });

  it("an enqueue that fails sends inline; the outcome is never overwritten with queued", async () => {
    seedFamily();
    claim();
    __setTaskEnqueuerForTests(async () => { throw new Error("PERMISSION_DENIED"); });
    await queueSosSms(task());
    expect(sos().escalationSent["hop2:sarah"]).toBe("sent");
    expect(sos().escalationQueued?.["hop2:sarah"]).toBeUndefined();
  });

  it("a task that finished before the mark is never set back to queued", async () => {
    seedFamily();
    claim();
    __setTaskEnqueuerForTests(async (_q, data) => {
      await handleSosSmsTask(data as unknown as SosSmsTask, { final: false }); // ran at once
      return "enqueued";
    });
    await queueSosSms(task());
    expect(sos().escalationSent["hop2:sarah"]).toBe("sent");
  });

  it("the queue's last attempt never throws: the target goes back to the backstop", async () => {
    seedFamily();
    seed("sos_events/sos1", { ...sos(), escalationSent: { "hop2:sarah": "queued" } });
    tw.messageCreate.mockImplementation(async () => { throw busy(); });
    await expect(runSosSmsTask(task(), 0)).rejects.toBeInstanceOf(TransientSendError); // queue retries
    await expect(runSosSmsTask(task(), SMS_RETRY.maxAttempts - 1)).resolves.toBeUndefined();
    const rec = sos().escalationQueued["hop2:sarah"];
    expect(sos().escalationSent["hop2:sarah"]).toBe("queued");
    expect(rec.retryAt).toBeGreaterThan(Date.now());
    expect(rec.retryAt).toBeLessThanOrEqual(Date.now() + QUEUED_RETRY_MS);
    expect(sos().escalationDeliveryCheckAt.toMillis()).toBe(rec.retryAt);
  });

  it("even a non-Twilio failure (Firestore) on the last attempt is not thrown away", async () => {
    seedFamily();
    seed("sos_events/sos1", { ...sos(), escalationSent: { "voice1:sarah": "queued" } });
    jest.spyOn(fairUse, "reserveVoiceMinute").mockRejectedValue(Object.assign(new Error("UNAVAILABLE"), { code: 14 }));
    const call: SosCallTask = { sosId: "sos1", key: "voice1:sarah", guardianId: "sarah", round: 1, isLastRound: false, at: at(90).getTime() };
    await expect(runSosCallTask(call, 0)).rejects.toThrow("UNAVAILABLE");
    await expect(runSosCallTask(call, CALL_RETRY.maxAttempts - 1)).resolves.toBeUndefined();
    expect(sos().escalationSent["voice1:sarah"]).toBe("queued");
    expect(sos().escalationQueued["voice1:sarah"]).toMatchObject({ queue: "placeSosCall", redispatch: 0, task: { guardianId: "sarah" } });
    expect(tw.callCreate).not.toHaveBeenCalled();
    // Out of hand-overs: recorded as failed instead
    await runSosCallTask({ ...call, redispatch: MAX_REDISPATCH }, CALL_RETRY.maxAttempts - 1);
    expect(sos().escalationSent["voice1:sarah"]).toBe("failed");
    expect(sos().escalationLog.map((e: any) => e.channel)).toEqual(["voice_failed"]);
  });

  it("backstop: hands a stale queued target over again with a new task id, then gives up after MAX_REDISPATCH", async () => {
    seedFamily();
    const old = Date.now() - QUEUED_STALE_MS - 1000;
    seed("sos_events/sos1", {
      ...sos(), escalationSent: { "hop2:sarah": "queued", "hop2:kevin": "sent" },
      escalationQueued: {
        "hop2:sarah": { queue: "sendSosSms", task: task(), queuedAt: old, redispatch: 0 },
        "hop2:kevin": { queue: "sendSosSms", task: { ...task(), key: "hop2:kevin" }, queuedAt: old, redispatch: 0 },
      },
      escalationDeliveryCheckAt: ts(old + QUEUED_STALE_MS),
    });
    __setTaskEnqueuerForTests(async (queue, data, opts) => { enqueued.push({ queue, data, opts }); return "enqueued"; });
    expect(await redispatchStaleDeliveries()).toBe(1);
    expect(enqueued.map((e) => [e.queue, e.opts.id, e.data.redispatch])).toEqual([["sendSosSms", "sms|sos1|hop2:sarah|r1", 1]]);
    expect(sos().escalationQueued["hop2:sarah"]).toMatchObject({ redispatch: 1 });
    expect(sos().escalationQueued["hop2:kevin"]).toBeUndefined(); // settled: tidied
    expect(sos().escalationDeliveryCheckAt.toMillis()).toBeGreaterThan(Date.now());
    // Not due again yet
    expect(await redispatchStaleDeliveries()).toBe(0);
    // Each hand-over that never settles…
    for (let n = 2; n <= MAX_REDISPATCH; n++) {
      expect(await redispatchStaleDeliveries({ now: new Date(Date.now() + n * QUEUED_STALE_MS) })).toBe(1);
    }
    expect(await redispatchStaleDeliveries({ now: new Date(Date.now() + 10 * QUEUED_STALE_MS) })).toBe(0);
    expect(sos().escalationSent["hop2:sarah"]).toBe("failed");
    expect(sos().escalationLog.map((e: any) => e.channel)).toEqual(["sms_failed"]);
  });

  it("backstop without Cloud Tasks sends inline", async () => {
    seedFamily();
    const old = Date.now() - QUEUED_STALE_MS - 1000;
    seed("sos_events/sos1", {
      ...sos(), escalationSent: { "hop2:sarah": "queued" },
      escalationQueued: { "hop2:sarah": { queue: "sendSosSms", task: task(), queuedAt: old, redispatch: 0 } },
      escalationDeliveryCheckAt: ts(old + QUEUED_STALE_MS),
    });
    await redispatchStaleDeliveries();
    expect(tw.messageCreate).toHaveBeenCalledTimes(1);
    expect(sos().escalationSent["hop2:sarah"]).toBe("sent");
    expect(sos().escalationQueued?.["hop2:sarah"]).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
describe("3. SOS without guardians", () => {
  function seedAlone() {
    seed("users/mom", { displayName: "Mom", role: "protected", timeZone: "Asia/Shanghai", locale: "en" });
    seed("emergency_contacts/mom", { contacts: [{ id: "c1", name: "Mei", phone: "+8613800000009" }] });
  }

  it("a second press joins the SOS while its contact texts are still queued", async () => {
    seedAlone();
    __setTaskEnqueuerForTests(async (queue, data, opts) => { enqueued.push({ queue, data, opts }); return "enqueued"; });
    const first = await createSOSEvent({ personId: "mom" });
    await advanceEscalation(first.sosEventId);
    await advanceEscalation(first.sosEventId);
    expect(sos(first.sosEventId)).toMatchObject({ escalationState: "no_guardians", escalationSent: { "contact:c1": "queued" } });
    const second = await createSOSEvent({ personId: "mom" });
    expect(second).toMatchObject({ sosEventId: first.sosEventId, created: false });
    // The text still goes out
    await handleSosSmsTask(enqueued.find((e) => e.queue === "sendSosSms")!.data as unknown as SosSmsTask);
    expect(tw.messageCreate).toHaveBeenCalledTimes(1);
    expect(sos(first.sosEventId).escalationSent["contact:c1"]).toBe("sent");
    // Now everything went out: a third press is a new emergency
    const third = await createSOSEvent({ personId: "mom" });
    expect(third.created).toBe(true);
    expect(sos(first.sosEventId)).toMatchObject({ resolvedBy: "system", supersededBy: third.sosEventId });
  });

  it("contact texts are sent even after the system closed the SOS; never after the person cancelled", async () => {
    seedAlone();
    const t: SosSmsTask = { sosId: "s2", key: "contact:c1", kind: "contact", hop: 1, contactId: "c1", at: Date.now() };
    seed("sos_events/s2", { protectedPersonId: "mom", triggeredAt: ts(T0), resolvedAt: ts(T0), resolvedBy: "system", resolution: "timeout", escalationSent: { "contact:c1": "queued" } });
    await handleSosSmsTask(t);
    expect(sos("s2").escalationSent["contact:c1"]).toBe("sent");
    seed("sos_events/s3", { protectedPersonId: "mom", triggeredAt: ts(T0), resolvedAt: ts(T0), resolvedBy: "mom", resolution: "protectedCancelled", escalationSent: { "contact:c1": "queued" } });
    await handleSosSmsTask({ ...t, sosId: "s3" });
    expect(sos("s3").escalationSent["contact:c1"]).toBe("skipped");
    expect(tw.messageCreate).toHaveBeenCalledTimes(1);
  });

  it("isStaleSOS: no_guardians is stale only once no contact text is pending or queued", () => {
    const now = T0.getTime() + 60_000;
    const base = { escalationState: "no_guardians", triggeredAt: ts(T0) };
    expect(isStaleSOS({ ...base, escalationSent: { "contact:a": "queued" } }, now)).toBe(false);
    expect(isStaleSOS({ ...base, escalationSent: { "contact:a": "pending" } }, now)).toBe(false);
    expect(isStaleSOS({ ...base, escalationSent: { "contact:a": "sent", "crew:alert": "sent" } }, now)).toBe(true);
    expect(isStaleSOS({ ...base }, now)).toBe(true);
    expect(isStaleSOS({ escalationState: "exhausted", triggeredAt: ts(T0) }, now)).toBe(true);
  });
});
