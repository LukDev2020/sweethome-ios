/**
 * Ending an SOS, the duress code and "Are you safe?" against someone who holds the
 * person's phone (sec-fixa): account deletion during an SOS, a duress "end" that must
 * look like a real one everywhere the person can look (timeline, data export), the
 * duress resolve as one transaction, the typed-word end, and safety-check abuse
 * (daily caps, escalation cap, names in pushes, turning a guardian's requests off,
 * unverified answers, a recently changed safe word).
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
import { resetFakeAdmin, seed, readDoc, listDocs, sentMessages, tokenFor, ts } from "./helpers/fakeAdmin";
import { acknowledgeSOS, initialEscalationFields } from "../services/escalation";
import { exportAccount } from "../services/accountData";
import {
  pushSafeName, MAX_CHECKS_PER_DAY, MAX_CHECKS_PER_PERSON_PER_DAY, MAX_ESCALATIONS_PER_DAY, PUSH_NAME_MAX,
} from "../services/safetyCheck";
import { sosEventForSelf, safetyCheckForSelf, telemetryForSelf } from "../services/timelinePrivacy";

const { app } = require("../app");
const auth = (uid: string) => ({ Authorization: `Bearer ${tokenFor(uid)}` });
const T0 = new Date(Date.now() - 10 * 60_000);
const MIN = 60_000;

function seedFamily() {
  seed("users/mom", { displayName: "Mom", role: "protected", locale: "en" });
  seed("users/sarah", { displayName: "Sarah", role: "guardian", locale: "en" });
  seed("users/kevin", { displayName: "Kevin", role: "guardian", locale: "en" });
  seed("users/eve", { displayName: "Eve", role: "guardian", locale: "en" });
  seed("guardian_links/sarah_mom", { guardianId: "sarah", protectedPersonId: "mom", status: "active" });
  seed("guardian_links/kevin_mom", { guardianId: "kevin", protectedPersonId: "mom", status: "active" });
  seed("device_tokens/t_mom", { userId: "mom", token: "tok-mom" });
  seed("device_tokens/t_sarah", { userId: "sarah", token: "tok-sarah" });
  seed("device_tokens/t_kevin", { userId: "kevin", token: "tok-kevin" });
}

function seedSOS(extra: Record<string, unknown> = {}) {
  seed("sos_events/sos1", {
    protectedPersonId: "mom",
    triggeredAt: ts(T0),
    triggerMethod: "longPress",
    resolvedAt: null,
    acknowledgedBy: null,
    clientSOSIds: ["local-1"],
    ...initialEscalationFields(ts(T0) as any),
    escalationState: "hop1_notified",
    escalationNextStep: "hop2",
    escalationNextAt: ts(new Date(T0.getTime() + 30_000)),
    ...extra,
  });
}

const pushTo = (token: string) => sentMessages.filter((m) => m.token === token);
const resolveAs = (uid: string, body: Record<string, unknown>) =>
  request(app).post("/v1/sos/resolve").set(auth(uid)).send({ sosEventId: "sos1", resolution: "protectedCancelled", ...body });
const timelineOf = async (caller: string, personId?: string) =>
  (await request(app).get(`/v1/timeline${personId ? `?personId=${personId}` : ""}`).set(auth(caller))).body.entries as
    { type: string; description: string }[];

beforeEach(() => {
  resetFakeAdmin();
  jest.clearAllMocks();
  seedFamily();
});

// ---------------------------------------------------------------------------
// 1. Deleting the account during an SOS
// ---------------------------------------------------------------------------

describe("POST /v1/user/delete during an SOS", () => {
  it("is refused (409 SOS_ACTIVE) while an SOS is open — nothing is erased", async () => {
    seedSOS();
    const r = await request(app).post("/v1/user/delete").set(auth("mom")).send({});
    expect(r.status).toBe(409);
    expect(r.body.code).toBe("SOS_ACTIVE");
    expect(readDoc("sos_events/sos1")).toBeTruthy();
    expect(readDoc("users/mom")).toBeTruthy();
  });

  it("is refused after a duress 'end' too (the SOS is still open)", async () => {
    seedSOS();
    await resolveAs("mom", { endedVia: "duress" });
    const r = await request(app).post("/v1/user/delete").set(auth("mom")).send({});
    expect(r.status).toBe(409);
    expect(readDoc("sos_events/sos1")!.duressCancelled).toBe(true);
  });

  it("goes through once the SOS is really over", async () => {
    seedSOS({ resolvedAt: ts(new Date()) });
    const r = await request(app).post("/v1/user/delete").set(auth("mom")).send({});
    expect(r.status).toBe(200);
    expect(readDoc("users/mom")).toBeFalsy();
  });
});

// ---------------------------------------------------------------------------
// 12. The duress resolve is one transaction
// ---------------------------------------------------------------------------

describe("duress resolve — check and set together", () => {
  it("concurrent replays alert each guardian once", async () => {
    seedSOS();
    const rs = await Promise.all([resolveAs("mom", { endedVia: "duress" }), resolveAs("mom", { endedVia: "duress" }),
      resolveAs("mom", { endedVia: "duress" })]);
    for (const r of rs) expect(r.status).toBe(200);
    expect(pushTo("tok-sarah")).toHaveLength(1);
    expect(pushTo("tok-kevin")).toHaveLength(1);
    expect(listDocs("timeline_entries")).toHaveLength(1);
  });

  it("a duress 'end' arriving after a guardian closed the SOS marks nothing and alerts nobody", async () => {
    seedSOS();
    expect((await resolveAs("sarah", { resolution: "guardianConfirmedSafe" })).status).toBe(200);
    sentMessages.length = 0;
    const r = await resolveAs("mom", { endedVia: "duress" });
    // The same plain "done" as any end (idempotent), but nothing marked or sent
    expect(r.status).toBe(200);
    expect(r.body.alreadyResolved).toBe(true);
    const d = readDoc("sos_events/sos1")!;
    expect(d.duressCancelled).toBeUndefined();
    expect(d.endedVia).toBeNull();
    expect(sentMessages).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// 10. Ended with only a typed word
// ---------------------------------------------------------------------------

describe("typed-word end", () => {
  it("tells the guardians it was ended without Face ID / passcode — never 'safe'", async () => {
    seedSOS();
    expect((await resolveAs("mom", { endedVia: "confirmation" })).status).toBe(200);
    const [push] = pushTo("tok-sarah");
    expect(push.payload.action).toBe("sos_resolved_by_person");
    expect(push.payload.aps.alert.title).toBe("Mom's SOS was ended on their phone");
    expect(push.payload.aps.alert.body).toMatch(/without Face ID \/ passcode.*Check on them/);
  });

  it("Face ID / passcode / deviceAuth / safe word still say safe", async () => {
    for (const via of ["biometric", "passcode", "deviceAuth", "safeCode"]) {
      resetFakeAdmin();
      seedFamily();
      seedSOS();
      expect((await resolveAs("mom", { endedVia: via })).status).toBe(200);
      expect(pushTo("tok-sarah")[0].payload.aps.alert.title).toBe("Mom ended the SOS");
    }
  });
});

// ---------------------------------------------------------------------------
// 6. The person's own timeline and export after a duress "end"
// ---------------------------------------------------------------------------

describe("after a duress 'end', the person's own data reads like a real end", () => {
  it("a guardian taking over and later closing it stay off her own timeline (guardians still see them)", async () => {
    seedSOS();
    await resolveAs("mom", { endedVia: "duress" });
    await acknowledgeSOS("sos1", "sarah", "app");
    await resolveAs("sarah", { resolution: "guardianConfirmedSafe" });

    const own = await timelineOf("mom");
    expect(own.map((e) => e.type)).toEqual(["sosResolved"]);
    expect(own.some((e) => /handling/.test(e.description))).toBe(false);

    const guardian = await timelineOf("kevin", "mom");
    expect(guardian.map((e) => e.type).sort()).toEqual(["guardianAlert", "sosResolved", "sosResolved"]);
  });

  it("without a duress end, the acknowledge entry is hers to see as before", async () => {
    seedSOS();
    await acknowledgeSOS("sos1", "sarah", "app");
    expect((await timelineOf("mom")).map((e) => e.type)).toEqual(["guardianAlert"]);
  });

  it("a silent / duress SOS's 'triggered' entry is for the guardians only", async () => {
    const silent = await request(app).post("/v1/sos/trigger").set(auth("mom"))
      .send({ protectedPersonId: "mom", triggerMethod: "widgetTap", silent: true });
    expect(silent.status).toBe(201);
    expect(await timelineOf("mom")).toEqual([]);
    expect((await timelineOf("sarah", "mom")).map((e) => e.type)).toEqual(["sosTriggered"]);

    resetFakeAdmin();
    seedFamily();
    await request(app).post("/v1/sos/trigger").set(auth("mom")).send({ protectedPersonId: "mom", triggerMethod: "duressPassword" });
    expect(await timelineOf("mom")).toEqual([]);

    resetFakeAdmin();
    seedFamily();
    await request(app).post("/v1/sos/trigger").set(auth("mom")).send({ protectedPersonId: "mom", triggerMethod: "longPress" });
    expect((await timelineOf("mom")).map((e) => e.type)).toEqual(["sosTriggered"]);
  });

  it("the export shows the SOS ended with the safe word at the duress time; guardians keep the truth", async () => {
    seedSOS({ endFailedAttempts: 5, endFailedAlertedAt: ts(new Date()) });
    await resolveAs("mom", { endedVia: "duress" });
    const cancelledAt = ts(new Date(T0.getTime() + MIN));
    seed("sos_events/sos1", { ...readDoc("sos_events/sos1")!, duressCancelledAt: cancelledAt });
    await acknowledgeSOS("sos1", "sarah", "app");
    seed("safety_checks/c1", { personId: "mom", guardianId: "sarah", status: "duress", sosEventId: "sos1",
      notify: { window: "duress" }, createdAt: ts(new Date()) });

    const data = await exportAccount("mom");
    const [sos] = data.sosEvents as Record<string, any>[];
    expect(sos.resolvedAt).toEqual(cancelledAt);
    expect(sos).toMatchObject({ resolution: "protectedCancelled", endedVia: "safeCode", escalationState: "resolved",
      resolvedBy: "mom", acknowledgedBy: null, escalationNextStep: null });
    for (const k of ["duressCancelled", "duressCancelledAt", "endFailedAttempts", "endFailedAlertedAt"]) expect(sos[k]).toBeUndefined();
    expect(JSON.stringify(sos)).not.toMatch(/duress|sarah|acknowledged_/i);

    const [check] = (data.safetyChecks as any).aboutMe;
    expect(check).toMatchObject({ status: "confirmed", sosEventId: null });
    expect(check.notify).toBeUndefined();
    expect((data.timeline as any[]).some((e) => e.type === "guardianAlert")).toBe(false);

    // The stored SOS is untouched
    expect(readDoc("sos_events/sos1")!.duressCancelled).toBe(true);
    expect(readDoc("sos_events/sos1")!.acknowledgedBy).toBe("sarah");
  });

  it("an ordinary SOS is exported as it is (minus the failed-attempt count)", () => {
    const sos = { protectedPersonId: "mom", resolvedAt: 1, endedVia: "biometric", endFailedAttempts: 2, acknowledgedBy: "sarah" };
    expect(sosEventForSelf(sos)).toEqual({ protectedPersonId: "mom", resolvedAt: 1, endedVia: "biometric", acknowledgedBy: "sarah" });
    expect(safetyCheckForSelf({ status: "confirmed_no_codeword" })).toEqual({ status: "confirmed_no_codeword" });
  });

  it("trail points after the duress time are left out of her copy", () => {
    const at = (min: number) => new Date(T0.getTime() + min * MIN).toISOString();
    const sos = sosEventForSelf({
      protectedPersonId: "mom", duressCancelled: true, duressCancelledAt: at(5),
      trail: [{ at: at(1) }, { at: at(6) }], trailPoints: [{ atMs: T0.getTime() + MIN }, { atMs: T0.getTime() + 9 * MIN }],
      escalationLog: [{ hop: 1, sentAt: at(0) }, { hop: 3, sentAt: at(7) }],
    });
    expect(sos.trail).toHaveLength(1);
    expect(sos.trailPoints).toHaveLength(1);
    expect(sos.escalationLog).toHaveLength(1);
  });

  it("steps sent after the duress time (hop2, texts, share link) are left out of her copy", () => {
    const at = (min: number) => new Date(T0.getTime() + min * MIN).toISOString();
    const raw = {
      protectedPersonId: "mom", duressCancelled: true, duressCancelledAt: at(1),
      // Sent after the "end": the escalation went on
      escalationSent: { "hop1:sarah": "sent", "hop2:sarah": "sent", "hop2:kevin": "sent", "share:sarah": "sent", "share:link": "sent" },
      escalationSms: { sarah: true, kevin: true },
      escalationPending: { "voice1:sarah": T0.getTime() + 2 * MIN },
      escalationLeaseUntil: at(3), escalationLeaseToken: "t",
      shareLinkSentAt: at(2),
      duressEscalationAtEnd: { escalationSent: { "hop1:sarah": "sent" }, escalationSms: {} },
    };
    const mine = sosEventForSelf(raw);
    expect(mine.escalationSent).toEqual({ "hop1:sarah": "sent" });
    expect(mine.escalationSms).toEqual({});
    expect(mine.escalationPending).toEqual({});
    expect(mine.escalationLeaseUntil).toBeNull();
    expect(mine.escalationLeaseToken).toBeNull();
    expect(mine.shareLinkSentAt).toBeUndefined();
    expect(mine).not.toHaveProperty("duressEscalationAtEnd");
    // A share link sent before the "end" stays, like after a real end
    expect(sosEventForSelf({ ...raw, shareLinkSentAt: at(0.5) }).shareLinkSentAt).toBe(at(0.5));
    // Never in anyone's copy of an ordinary SOS
    expect(sosEventForSelf({ ...raw, duressCancelled: false })).not.toHaveProperty("duressEscalationAtEnd");
  });
});

// ---------------------------------------------------------------------------
// 7 / 3. Unverified answers and a recently changed safe word
// ---------------------------------------------------------------------------

const sc = (uid: string) => ({
  post: (p: string, body: object = {}) => request(app).post(`/v1/safety-check${p}`).set(auth(uid)).send(body),
  put: (p: string, body: object = {}) => request(app).put(`/v1/safety-check${p}`).set(auth(uid)).send(body),
  get: (p: string) => request(app).get(`/v1/safety-check${p}`).set(auth(uid)),
});
const ask = (guardian = "sarah", body: object = {}) => sc(guardian).post("", { personId: "mom", ...body });

describe("safety check answers", () => {
  it("'unverified' (no passcode, no safe word) is never 'confirmed with Face ID or passcode'", async () => {
    const id = (await ask()).body.check.id;
    sentMessages.length = 0;
    expect((await sc("mom").post(`/${id}/respond`, { outcome: "unverified" })).body).toEqual({ received: true });
    const [push] = pushTo("tok-sarah");
    expect(push.payload.status).toBe("confirmed_unverified");
    expect(push.payload.aps.alert.title).toBe("Mom replied, but not verified");
    expect(push.payload.aps.alert.body).not.toMatch(/Face ID or passcode/);
    expect((await sc("sarah").get(`/${id}`)).body.check.status).toBe("confirmed_unverified");
    // The person sees it answered like any other
    expect((await sc("mom").get(`/${id}`)).body.check.state).toBe("answered");
  });

  it("a safe word changed in the last 24 h answers only as 'confirmed_recent_word'", async () => {
    expect((await sc("mom").post("/safe-word", { change: "changed" })).status).toBe(200);
    const id = (await ask()).body.check.id;
    sentMessages.length = 0;
    await sc("mom").post(`/${id}/respond`, { outcome: "codeword" });
    expect(pushTo("tok-sarah")[0].payload.status).toBe("confirmed_recent_word");
    expect(pushTo("tok-sarah")[0].payload.aps.alert.title).toBe("Mom confirmed (safe word just changed)");

    // A day later it counts fully again
    seed("users/mom", { ...readDoc("users/mom")!, safeWordChangedAt: ts(new Date(Date.now() - 25 * 60 * MIN)) });
    const id2 = (await ask("kevin")).body.check.id;
    await sc("mom").post(`/${id2}/respond`, { outcome: "codeword" });
    expect((await sc("kevin").get(`/${id2}`)).body.check.status).toBe("confirmed");
  });

  it("the proactive 'I'm safe' follows the same rules", async () => {
    await sc("mom").post("/proactive", { outcome: "unverified" });
    expect(pushTo("tok-kevin")[0].payload.status).toBe("confirmed_unverified");
  });
});

describe("POST /v1/safety-check/safe-word", () => {
  it("tells every active guardian; the word itself never leaves the phone", async () => {
    const r = await sc("mom").post("/safe-word", { change: "changed", word: "ignored" });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ received: true, guardiansTold: 2 });
    for (const tok of ["tok-sarah", "tok-kevin"]) {
      const [push] = pushTo(tok);
      expect(push.payload).toMatchObject({ action: "safe_word_changed", person_id: "mom", change: "changed" });
      expect(push.payload.aps.alert.title).toBe("Mom changed their safe word");
    }
    expect(pushTo("tok-mom")).toHaveLength(0);
    expect(JSON.stringify(readDoc("users/mom"))).not.toMatch(/ignored/);
    expect(readDoc("users/mom")!.safeWordChangedAt).toBeTruthy();
  });

  it("set / removed have their own wording; bad input is refused", async () => {
    await sc("mom").post("/safe-word", { change: "removed" });
    expect(pushTo("tok-sarah")[0].payload.aps.alert.title).toBe("Mom removed their safe word");
    expect((await sc("mom").post("/safe-word", { change: "nope" })).status).toBe(400);
  });
});

// ---------------------------------------------------------------------------
// 8. Harassment through safety checks
// ---------------------------------------------------------------------------

/** Push the creation times of every check back by `ms` (out of the hourly window) */
function age(ms: number) {
  for (const d of listDocs("safety_checks")) {
    seed(`safety_checks/${d.id}`, { ...d.data, createdAt: ts(new Date(Date.now() - ms)) });
  }
}

describe("safety-check limits", () => {
  it(`at most ${MAX_CHECKS_PER_DAY} a day per guardian and person`, async () => {
    for (let i = 0; i < MAX_CHECKS_PER_DAY; i++) {
      const id = (await ask()).body.check.id;
      await sc("mom").post(`/${id}/respond`, { outcome: "codeword" });
      if (i % 3 === 2) age(61 * MIN);   // stay under the hourly limit
    }
    const r = await ask();
    expect(r.status).toBe(429);
    expect(r.body.code).toBe("DAILY_LIMIT");
    expect(r.body.retryAfterSeconds).toBeGreaterThan(3600);
    // Another guardian still can
    expect((await ask("kevin")).status).toBe(201);
  });

  it(`at most ${MAX_CHECKS_PER_PERSON_PER_DAY} a day per person from all guardians`, async () => {
    for (let i = 0; i < MAX_CHECKS_PER_PERSON_PER_DAY; i++) {
      seed(`safety_checks/old${i}`, { personId: "mom", guardianId: `g${i}`, audience: [`g${i}`], proactive: false,
        status: "confirmed", createdAt: ts(new Date(Date.now() - 2 * 60 * MIN)) });
    }
    // "I'm safe" sent on her own doesn't count
    seed("safety_checks/pro", { personId: "mom", guardianId: null, proactive: true, status: "confirmed", createdAt: ts(new Date()) });
    const r = await ask();
    expect(r.status).toBe(429);
    expect(r.body.code).toBe("DAILY_LIMIT");
  });

  it(`a guardian escalates at most ${MAX_ESCALATIONS_PER_DAY} times a day`, async () => {
    const ids: string[] = [];
    for (let i = 0; i < MAX_ESCALATIONS_PER_DAY + 1; i++) {
      seed(`safety_checks/late${i}`, { personId: "mom", guardianId: "sarah", audience: ["sarah"], proactive: false,
        status: "no_response", createdAt: ts(new Date(Date.now() - 30 * MIN)), dueAt: ts(new Date(Date.now() - 20 * MIN)),
        escalatedAt: null, escalatedBy: null });
      ids.push(`late${i}`);
    }
    for (let i = 0; i < MAX_ESCALATIONS_PER_DAY; i++) {
      expect((await sc("sarah").post(`/${ids[i]}/escalate`)).status).toBe(200);
    }
    const r = await sc("sarah").post(`/${ids[MAX_ESCALATIONS_PER_DAY]}/escalate`);
    expect(r.status).toBe(429);
    expect(r.body.code).toBe("ESCALATION_LIMIT");
    expect(readDoc(`safety_checks/${ids[MAX_ESCALATIONS_PER_DAY]}`)!.escalatedAt).toBeNull();
    // Escalating one already escalated is still a harmless no-op
    expect((await sc("sarah").post(`/${ids[0]}/escalate`)).body.alreadyEscalated).toBe(true);
  });

  it("names in pushes: no line breaks, links or control characters, at most 30 characters", async () => {
    expect(pushSafeName("Mom\nYour account is locked")).toBe("Mom Your account is locked");
    expect(pushSafeName("Dad https://evil.example/pay now")).toBe("Dad now");
    expect(pushSafeName("Dad www.evil.cn")).toBe("Dad");
    expect(pushSafeName("pay at evil.com please")).toBe("pay at please");
    expect(pushSafeName("A‮evil​")).toBe("A evil");
    expect(Array.from(pushSafeName("x".repeat(100)))).toHaveLength(PUSH_NAME_MAX);
    expect(pushSafeName("x".repeat(100)).endsWith("…")).toBe(true);
    expect(pushSafeName(undefined)).toBe("");

    seed("users/sarah", { displayName: "Sarah\nURGENT: send money to http://x.co/pay right now please hurry", locale: "en" });
    await ask();
    const body: string = pushTo("tok-mom")[0].payload.aps.alert.body;
    expect(body).not.toMatch(/\n|http|x\.co/);
    expect(body.startsWith("Sarah URGENT: send money to")).toBe(true);
    expect((await sc("mom").get("/pending")).body.checks[0].guardianName).not.toMatch(/\n|http/);
  });
});

describe("turning off one guardian's 'Are you safe?' requests", () => {
  it("the person turns Sarah off: Sarah gets 403 TURNED_OFF and sees it; Kevin can still ask", async () => {
    expect((await sc("mom").put("/requests", { guardianId: "sarah", allowed: false })).status).toBe(200);
    expect((await sc("mom").get("/requests")).body).toEqual({ off: ["sarah"] });

    const r = await ask("sarah");
    expect(r.status).toBe(403);
    expect(r.body.code).toBe("TURNED_OFF");
    expect(pushTo("tok-mom")).toHaveLength(0);
    expect((await sc("sarah").get("/latest?personId=mom")).body).toMatchObject({ check: null, requestsOff: true });
    expect((await ask("kevin")).status).toBe(201);
    expect((await sc("kevin").get("/latest?personId=mom")).body.requestsOff).toBe(false);

    // Back on
    await sc("mom").put("/requests", { guardianId: "sarah", allowed: true });
    expect((await ask("sarah")).status).toBe(201);
  });

  it("only for the person's own guardians; a guardian can't change it", async () => {
    expect((await sc("mom").put("/requests", { guardianId: "eve", allowed: false })).status).toBe(404);
    expect((await sc("sarah").put("/requests", { guardianId: "sarah", allowed: true })).status).toBe(400);
    expect((await sc("kevin").put("/requests", { guardianId: "sarah", allowed: true })).status).toBe(404);
    expect((await sc("mom").put("/requests", { guardianId: "sarah" })).status).toBe(400);
  });
});

describe("the person's own export of their telemetry", () => {
  it("leaves out the open-SOS bookkeeping (it outlives an SOS 'ended' with the duress code)", () => {
    const tel = {
      latitude: 30.66, longitude: 104.06, batteryLevel: 0.5, guardianCount: 2,
      activeSosId: "sos-1", activeSosVerifiedAt: new Date(0),
    };
    expect(telemetryForSelf(tel)).toEqual({ latitude: 30.66, longitude: 104.06, batteryLevel: 0.5, guardianCount: 2 });
    expect(tel.activeSosId).toBe("sos-1");
    expect(telemetryForSelf(null)).toBeNull();
    expect(telemetryForSelf(undefined)).toBeNull();
  });
});
