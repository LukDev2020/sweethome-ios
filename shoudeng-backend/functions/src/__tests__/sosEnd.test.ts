/**
 * Ending an SOS from the person's phone (sec-sosend): how it was ended is recorded
 * (`endedVia`), the duress code does NOT end it (it is marked duressCancelled, the
 * escalation keeps going and the guardians get a "possible coercion" alert, while the
 * person's phone and timeline see exactly what a real end looks like), and repeated
 * failed attempts to end it alert the guardians once.
 *
 * Real app + escalation against the in-memory Firestore; real push payloads (fake APNs).
 */
jest.mock("firebase-admin", () => require("./helpers/fakeAdmin").fakeAdminModule);
jest.mock("firebase-admin/firestore", () => require("./helpers/fakeAdmin").fakeFirestoreSubmodule);
jest.mock("@google-cloud/bigquery", () => ({
  BigQuery: jest.fn().mockImplementation(() => ({
    query: jest.fn(async () => [[]]),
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
import { acknowledgeSOS, initialEscalationFields, END_METHODS, MAX_END_FAILURES } from "../services/escalation";

const { app } = require("../app");
const auth = (uid: string) => ({ Authorization: `Bearer ${tokenFor(uid)}` });

const T0 = new Date("2026-12-06T03:00:00Z");

function seedFamily() {
  seed("users/mom", { displayName: "Mom", role: "protected", locale: "en" });
  seed("users/sarah", { displayName: "Sarah", role: "guardian", locale: "en" });
  seed("users/kevin", { displayName: "Kevin", role: "guardian", locale: "zh" });
  seed("users/stranger", { displayName: "X", role: "guardian", locale: "en" });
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

beforeEach(() => {
  resetFakeAdmin();
  jest.clearAllMocks();
  seedFamily();
});

describe("POST /v1/sos/resolve — endedVia", () => {
  it("records how the person ended their SOS", async () => {
    for (const via of ["biometric", "passcode", "safeCode", "confirmation"]) {
      resetFakeAdmin();
      seedFamily();
      seedSOS();
      const r = await resolveAs("mom", { endedVia: via });
      expect(r.status).toBe(200);
      const d = readDoc("sos_events/sos1")!;
      expect(d.resolvedAt).toBeTruthy();
      expect(d.endedVia).toBe(via);
      expect(d.escalationState).toBe("resolved");
    }
  });

  it("accepts every END_METHOD and rejects anything else", async () => {
    expect([...END_METHODS].sort()).toEqual(["biometric", "confirmation", "deviceAuth", "duress", "passcode", "precancel", "safeCode"]);
    seedSOS();
    const r = await resolveAs("mom", { endedVia: "faceId" });
    expect(r.status).toBe(400);
    expect(readDoc("sos_events/sos1")!.resolvedAt).toBeNull();
  });

  it("older apps (no endedVia) still resolve, recorded as null", async () => {
    seedSOS();
    const r = await resolveAs("mom", {});
    expect(r.status).toBe(200);
    expect(readDoc("sos_events/sos1")!.endedVia).toBeNull();
  });

  it("only the person reports endedVia — a guardian sending it is refused", async () => {
    seedSOS();
    const r = await resolveAs("sarah", { resolution: "guardianConfirmedSafe", endedVia: "duress" });
    expect(r.status).toBe(400);
    expect(readDoc("sos_events/sos1")!.duressCancelled).toBeUndefined();
    expect(readDoc("sos_events/sos1")!.resolvedAt).toBeNull();
  });

  it("maps the device-local id like a plain resolve", async () => {
    seedSOS();
    const r = await request(app).post("/v1/sos/resolve").set(auth("mom"))
      .send({ sosEventId: "local-1", resolution: "protectedCancelled", endedVia: "passcode" });
    expect(r.status).toBe(200);
    expect(r.body.sosEventId).toBe("sos1");
    expect(readDoc("sos_events/sos1")!.endedVia).toBe("passcode");
  });
});

describe("POST /v1/sos/resolve — duress code", () => {
  it("does not resolve: marks duressCancelled, keeps the escalation, alerts every guardian", async () => {
    seedSOS();
    const r = await resolveAs("mom", { endedVia: "duress" });
    // Same answer as a real end
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ success: true, sosEventId: "sos1" });

    const d = readDoc("sos_events/sos1")!;
    expect(d.resolvedAt).toBeNull();
    expect(d.duressCancelled).toBe(true);
    expect(d.endedVia).toBe("duress");
    expect(d.duressCancelledAt).toBeTruthy();
    // Escalation untouched
    expect(d.escalationState).toBe("hop1_notified");
    expect(d.escalationNextStep).toBe("hop2");
    expect(d.escalationNextAt).toBeTruthy();

    // Coercion alert to both guardians, in their language, as an SOS-class alert
    const sarah = pushTo("tok-sarah");
    expect(sarah).toHaveLength(1);
    expect(sarah[0].payload.aps.alert.title).toBe("Possible coercion: Mom");
    expect(sarah[0].payload.aps.alert.body).toMatch(/duress code/);
    expect(sarah[0].payload.aps.category).toBe("SOS_ALERT");
    expect(sarah[0].payload.kind).toBe("sos_coercion");
    expect(sarah[0].payload.person_id).toBe("mom");
    const kevin = pushTo("tok-kevin");
    expect(kevin).toHaveLength(1);
    expect(kevin[0].payload.aps.alert.title).toBe("Mom可能被胁迫");
    // Nobody is told "she is safe", and nothing reaches her phone
    expect(sentMessages.some((m) => m.payload.action === "sos_resolved_by_person")).toBe(false);
    expect(pushTo("tok-mom")).toHaveLength(0);
  });

  it("writes the same timeline entry as a real end (the phone gives nothing away)", async () => {
    seedSOS();
    await resolveAs("mom", { endedVia: "duress" });
    const duressEntries = listDocs("timeline_entries").map((e) => ({ type: e.data.type, description: e.data.description }));

    resetFakeAdmin();
    seedFamily();
    seedSOS();
    await resolveAs("mom", { endedVia: "biometric" });
    const realEntries = listDocs("timeline_entries").map((e) => ({ type: e.data.type, description: e.data.description }));
    expect(duressEntries).toEqual(realEntries);
  });

  it("records what had been sent at that moment (her own export shows only that)", async () => {
    seedSOS({ escalationSent: { "hop1:sarah": "sent" }, escalationSms: { kevin: true } });
    await resolveAs("mom", { endedVia: "duress" });
    expect(readDoc("sos_events/sos1")!.duressEscalationAtEnd).toEqual({
      escalationSent: { "hop1:sarah": "sent" }, escalationSms: { kevin: true },
    });
  });

  it("is idempotent (an offline-queue replay alerts no one twice)", async () => {
    seedSOS();
    await resolveAs("mom", { endedVia: "duress" });
    const again = await resolveAs("mom", { endedVia: "duress" });
    expect(again.status).toBe(200);
    expect(pushTo("tok-sarah")).toHaveLength(1);
    expect(listDocs("timeline_entries")).toHaveLength(1);
  });

  it("the SOS stays active for the guardians, flagged duressCancelled", async () => {
    seedSOS();
    await resolveAs("mom", { endedVia: "duress" });
    const r = await request(app).get("/v1/sos/active").set(auth("mom"));
    expect(r.body.active).toBe(true);
    expect(r.body.sos.duressCancelled).toBe(true);
  });

  it("after a duress cancel, a guardian's acknowledge sends nothing to her phone", async () => {
    seedSOS({ duressCancelled: true });
    const r = await acknowledgeSOS("sos1", "sarah", "app");
    expect(r.status).toBe("acknowledged");
    expect(pushTo("tok-mom")).toHaveLength(0);
    // The other guardian is still told
    expect(pushTo("tok-kevin")).toHaveLength(1);
  });

  it("a normal acknowledge still tells her", async () => {
    seedSOS();
    await acknowledgeSOS("sos1", "sarah", "app");
    expect(pushTo("tok-mom")).toHaveLength(1);
  });

  it("a guardian closing a duress-cancelled SOS wakes her phone silently (no banner)", async () => {
    seedSOS({ duressCancelled: true });
    const r = await resolveAs("sarah", { resolution: "guardianConfirmedSafe" });
    expect(r.status).toBe(200);
    expect(readDoc("sos_events/sos1")!.resolvedAt).toBeTruthy();
    const mom = pushTo("tok-mom");
    expect(mom).toHaveLength(1);
    expect(mom[0].payload.action).toBe("sos_resolved");
    expect(mom[0].payload.aps.alert).toBeUndefined();
    expect(mom[0].payload.aps["content-available"]).toBe(1);
  });

  it.each(["biometric", "passcode", "deviceAuth"])(
    "the real owner can still end it afterwards with Face ID / passcode (%s)", async (via) => {
    seedSOS({ duressCancelled: true });
    const r = await resolveAs("mom", { endedVia: via });
    expect(r.status).toBe(200);
    expect(readDoc("sos_events/sos1")!.resolvedAt).toBeTruthy();
    expect(readDoc("sos_events/sos1")!.endedVia).toBe(via);
  });

  it.each(["safeCode", "confirmation", "precancel", undefined])(
    "a weaker end afterwards (%s) is answered as done but kept open for the guardians", async (via) => {
    seedSOS({ duressCancelled: true });
    const r = await resolveAs("mom", via ? { endedVia: via } : {});
    expect(r.status).toBe(200);
    expect(r.body.success).toBe(true);
    expect(readDoc("sos_events/sos1")!.resolvedAt).toBeNull();
    // Nobody is told she is safe
    expect(pushTo("tok-sarah")).toHaveLength(0);
    expect(pushTo("tok-kevin")).toHaveLength(0);
  });
});

describe("POST /v1/sos/end-failed", () => {
  const report = (uid: string, attempts: unknown, id = "sos1") =>
    request(app).post("/v1/sos/end-failed").set(auth(uid)).send({ sosEventId: id, attempts });

  it("records attempts below the limit without alerting", async () => {
    seedSOS();
    const r = await report("mom", 2);
    expect(r.status).toBe(200);
    expect(r.body.guardiansAlerted).toBe(false);
    expect(readDoc("sos_events/sos1")!.endFailedAttempts).toBe(2);
    expect(sentMessages).toHaveLength(0);
  });

  it(`alerts every guardian once at ${MAX_END_FAILURES} failures; the SOS stays on`, async () => {
    seedSOS();
    const r = await report("mom", MAX_END_FAILURES);
    expect(r.status).toBe(200);
    expect(r.body.guardiansAlerted).toBe(true);
    const d = readDoc("sos_events/sos1")!;
    expect(d.resolvedAt).toBeNull();
    expect(d.escalationNextStep).toBe("hop2");
    const sarah = pushTo("tok-sarah");
    expect(sarah).toHaveLength(1);
    expect(sarah[0].payload.aps.alert.title).toBe("Someone is trying to end Mom's SOS");
    expect(sarah[0].payload.aps.alert.body).toMatch(/^5 failed attempts/);
    expect(sarah[0].payload.kind).toBe("sos_end_failed");
    expect(pushTo("tok-mom")).toHaveLength(0);

    // More failures, or a replay: no second alert
    await report("mom", MAX_END_FAILURES + 2);
    await report("mom", MAX_END_FAILURES);
    expect(pushTo("tok-sarah")).toHaveLength(1);
    expect(readDoc("sos_events/sos1")!.endFailedAttempts).toBe(MAX_END_FAILURES + 2);
  });

  it("maps the device-local id", async () => {
    seedSOS();
    const r = await report("mom", 1, "local-1");
    expect(r.status).toBe(200);
    expect(readDoc("sos_events/sos1")!.endFailedAttempts).toBe(1);
  });

  it("only the person can report; bad input is refused; a resolved SOS is 409", async () => {
    seedSOS();
    expect((await report("sarah", 5)).status).toBe(403);
    expect((await report("mom", 0)).status).toBe(400);
    expect((await report("mom", "5")).status).toBe(400);
    expect((await report("mom", 1.5)).status).toBe(400);
    expect((await report("mom", 1, "nope")).status).toBe(404);
    seed("sos_events/sos1", { ...readDoc("sos_events/sos1")!, resolvedAt: ts(T0) });
    expect((await report("mom", 5)).status).toBe(409);
    expect(sentMessages).toHaveLength(0);
  });
});
