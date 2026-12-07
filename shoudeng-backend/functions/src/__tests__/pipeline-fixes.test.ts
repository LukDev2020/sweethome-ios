/**
 * Alert / SOS pipeline fixes (review 2026-12-07):
 *  1. emergency contacts: one entry per phone, and at most CONTACT_SMS_PER_DAY contact
 *     texts per SOS owner in any 24 h
 *  2. outbox senders throw when a push failed (or the tokens could not be read), so the
 *     outbox retries; a user with no device at all is not retried
 *  3. a server-raised SOS never joins an acknowledged ("frozen") SOS silently
 *  4. after a duress "end", the person's phone cannot close the SOS for the guardians
 *  5. an in-flight send never marks a recipient told on a replacement outbox
 *  6. arming a silent alarm skips a window already under way
 *  7. the outbox lease starts at the claim, not at the run's start
 *
 * Fake Firestore + fake APNs (helpers/fakeAdmin).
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
  sendEmergencyContactSms: jest.fn(async () => true),
  hasAppInstalled: async () => true,
}));
jest.mock("../services/twilio", () => ({
  ...jest.requireActual("../services/twilio"),
  initiateVoiceCall: jest.fn(async () => null),
  placeVoiceCall: jest.fn(async () => ({ callSid: null, outcome: "not_placed", token: null })),
  cancelActiveCalls: jest.fn(async () => undefined),
}));

import request from "supertest";
import { resetFakeAdmin, seed, readDoc, sentMessages, failingTokens, tokenFor, ts } from "./helpers/fakeAdmin";
import { sanitizeContacts } from "../routes/emergencyContacts";
import { emergencyContactsOf, handleSosSmsTask, SosSmsTask } from "../services/escalationDelivery";
import { CONTACT_SMS_PER_DAY, reserveContactSms, releaseContactSms } from "../services/fairUse";
import { sendEmergencyContactSms } from "../services/sms";
import { throwIfPushFailed } from "../services/push";
import { sendHeartbeatMissingAlert } from "../services/fcm";
import { deliverOutbox, openOutbox, silentAlarmDueFields, nextSilentEvents, DEFAULT_LEASE_MS, tsOf } from "../services/dueAt";
import { createSOSEvent } from "../services/sosTrigger";
import { initialEscalationFields } from "../services/escalation";

const { app } = require("../app");
const auth = (uid: string) => ({ Authorization: `Bearer ${tokenFor(uid)}` });

const T0 = new Date("2026-12-06T03:00:00Z");
const MIN = 60_000;

beforeEach(() => {
  resetFakeAdmin();
  jest.clearAllMocks();
  failingTokens.clear();
});

// ---------------------------------------------------------------------------
describe("1. emergency-contact texts", () => {
  const contact = (id: string, phone: string) => ({ id, name: `N${id}`, phone });

  it("saving keeps one contact per phone number (formatting ignored)", () => {
    const out = sanitizeContacts([
      contact("a", "+1 (555) 010-0000"), contact("b", "+15550100000"), contact("c", "1-555-010-0000"),
      contact("d", "+8613800000009"),
    ])!;
    expect(out.map((c) => c.id)).toEqual(["a", "d"]);
  });

  it("a stored list with duplicates (saved before the fix) is texted once per phone", async () => {
    seed("emergency_contacts/mom", { contacts: Array.from({ length: 10 }, (_, i) => contact(`c${i}`, "+15550100000")) });
    expect((await emergencyContactsOf("mom")).map((c) => c.id)).toEqual(["c0"]);
  });

  it(`at most ${CONTACT_SMS_PER_DAY} contact texts per owner in 24 h; then skipped and logged`, async () => {
    seed("users/mom", { displayName: "Mom", locale: "en" });
    seed("emergency_contacts/mom", { contacts: [contact("c1", "+15550100000")] });
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    const task = (n: number): SosSmsTask => ({ sosId: `s${n}`, key: "contact:c1", kind: "contact", hop: 1, contactId: "c1", at: T0.getTime() + n * MIN });
    for (let n = 0; n <= CONTACT_SMS_PER_DAY; n++) {
      seed(`sos_events/s${n}`, { protectedPersonId: "mom", triggeredAt: ts(T0), resolvedAt: null, escalationSent: { "contact:c1": "queued" } });
      await handleSosSmsTask(task(n));
    }
    expect(sendEmergencyContactSms).toHaveBeenCalledTimes(CONTACT_SMS_PER_DAY);
    expect(readDoc(`sos_events/s${CONTACT_SMS_PER_DAY - 1}`)!.escalationSent["contact:c1"]).toBe("sent");
    const last = readDoc(`sos_events/s${CONTACT_SMS_PER_DAY}`)!;
    expect(last.escalationSent["contact:c1"]).toBe("skipped");
    expect(JSON.stringify(last.escalationLog)).toContain("sms_contact_daily_limit");
    expect(warn.mock.calls.some((c) => String(c[0]).includes("contact texts in 24 h"))).toBe(true);
    warn.mockRestore();
  });

  it("the allowance rolls (24 h), a retry of the same target takes nothing more, a failed text is given back", async () => {
    for (let i = 0; i < CONTACT_SMS_PER_DAY; i++) expect(await reserveContactSms("mom", `s${i}|contact:c1`, T0)).toBe(true);
    expect(await reserveContactSms("mom", "s0|contact:c1", T0)).toBe(true); // same slot (a retry)
    expect(await reserveContactSms("mom", "new|contact:c1", T0)).toBe(false);
    await releaseContactSms("mom", "s0|contact:c1");
    expect(await reserveContactSms("mom", "new|contact:c1", T0)).toBe(true);
    expect(await reserveContactSms("mom", "later|contact:c1", new Date(T0.getTime() + 24 * 60 * MIN + 1))).toBe(true);
    expect(await reserveContactSms("dad", "x|contact:c1", T0)).toBe(true); // per owner
  });
});

// ---------------------------------------------------------------------------
describe("2. outbox senders throw on a failed push", () => {
  it("throwIfPushFailed: every device failed or tokens unreadable → throw; no device → nothing to retry", () => {
    expect(() => throwIfPushFailed({ successCount: 0, failureCount: 1, allFailed: true, deviceCount: 1 }, "x")).toThrow();
    expect(() => throwIfPushFailed({ successCount: 0, failureCount: 0, allFailed: true, deviceCount: 0, tokenReadFailed: true }, "x")).toThrow();
    expect(() => throwIfPushFailed({ successCount: 0, failureCount: 0, allFailed: true, deviceCount: 0 }, "x")).not.toThrow();
    expect(() => throwIfPushFailed({ successCount: 1, failureCount: 1, allFailed: false, deviceCount: 2 }, "x")).not.toThrow();
  });

  it("a heartbeat alert that reached no device keeps the guardian in the outbox; one without a phone is done", async () => {
    seed("users/sarah", { displayName: "Sarah", locale: "en" });
    seed("users/kevin", { displayName: "Kevin", locale: "en" });
    seed("device_tokens/t_sarah", { userId: "sarah", token: "tok-sarah" });
    failingTokens.add("tok-sarah");
    const now = Date.now();
    seed("user_telemetry/mom", { ...openOutbox("hbOutbox", "w1", now) });
    const ref = require("firebase-admin").firestore().collection("user_telemetry").doc("mom");
    const err = jest.spyOn(console, "error").mockImplementation(() => undefined);
    const r = await deliverOutbox(ref, {
      prefix: "hbOutbox", now,
      prepare: async () => ({ recipients: ["sarah", "kevin"], send: (g) => sendHeartbeatMissingAlert(g, "Mom", 45) }),
    });
    err.mockRestore();
    expect(r.status).toBe("partial");
    // Kevin has no phone: counted as told (never retried forever); Sarah is retried
    expect(readDoc("user_telemetry/mom")!.hbOutbox.notified).toEqual(["kevin"]);
  });
});

// ---------------------------------------------------------------------------
describe("3. a server-raised SOS and an acknowledged SOS", () => {
  function seedOpenSOS(extra: Record<string, unknown> = {}) {
    seed("users/mom", { displayName: "Mom", locale: "en" });
    seed("sos_events/old", {
      protectedPersonId: "mom", triggeredAt: ts(new Date(Date.now() - 5 * MIN)), resolvedAt: null,
      acknowledgedBy: null, clientSOSIds: ["phone-0001"],
      ...initialEscalationFields(ts(new Date(Date.now() - 5 * MIN)) as any), ...extra,
    });
  }

  it("a fall / dead-man / duress SOS after a guardian acknowledged starts a fresh SOS (alerts again)", async () => {
    seedOpenSOS({ escalationState: "frozen", acknowledgedBy: "sarah" });
    const r = await createSOSEvent({ personId: "mom", triggerMethod: "fallDetection", serverRaised: true });
    expect(r.created).toBe(true);
    expect(readDoc("sos_events/old")).toMatchObject({ resolvedBy: "system", supersededBy: r.sosEventId });
    expect(readDoc(`sos_events/${r.sosEventId}`)!.resolvedAt).toBeNull();
  });

  it("the same trigger (same device id) still joins; a phone press still joins; an unacknowledged SOS still absorbs it", async () => {
    seedOpenSOS({ escalationState: "frozen", acknowledgedBy: "sarah" });
    expect((await createSOSEvent({ personId: "mom", clientSOSId: "phone-0001", serverRaised: true })).created).toBe(false);
    expect((await createSOSEvent({ personId: "mom" })).created).toBe(false);
    resetFakeAdmin();
    seedOpenSOS({ escalationState: "hop1_notified" });
    expect(await createSOSEvent({ personId: "mom", triggerMethod: "deadManSwitch", serverRaised: true }))
      .toMatchObject({ sosEventId: "old", created: false });
  });
});

// ---------------------------------------------------------------------------
describe("4. after a duress end, her phone cannot close the SOS", () => {
  function seedFamily() {
    seed("users/mom", { displayName: "Mom", role: "protected", locale: "en" });
    seed("users/sarah", { displayName: "Sarah", role: "guardian", locale: "en" });
    seed("guardian_links/sarah_mom", { guardianId: "sarah", protectedPersonId: "mom", status: "active" });
    seed("device_tokens/t_sarah", { userId: "sarah", token: "tok-sarah" });
    seed("device_tokens/t_mom", { userId: "mom", token: "tok-mom" });
    seed("sos_events/sos1", {
      protectedPersonId: "mom", triggeredAt: ts(new Date(Date.now() - MIN)), triggerMethod: "longPress",
      resolvedAt: null, acknowledgedBy: null, clientSOSIds: ["local-1"],
      ...initialEscalationFields(ts(new Date(Date.now() - MIN)) as any), escalationState: "hop1_notified",
    });
  }
  const resolveAs = (uid: string, body: Record<string, unknown>) =>
    request(app).post("/v1/sos/resolve").set(auth(uid)).send({ sosEventId: "sos1", ...body });

  it("a new press joins the duress SOS; a weak cancel answers success but keeps it open; a guardian can close it", async () => {
    seedFamily();
    await resolveAs("mom", { resolution: "protectedCancelled", endedVia: "duress" });
    const sarahBefore = sentMessages.filter((m) => m.token === "tok-sarah").length;
    const press = await request(app).post("/v1/sos/trigger").set(auth("mom")).send({ protectedPersonId: "mom" });
    expect(press.body.sosEventId).toBe("sos1");
    const r = await resolveAs("mom", { resolution: "protectedCancelled", endedVia: "confirmation" });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ success: true, sosEventId: "sos1" });
    expect(readDoc("sos_events/sos1")).toMatchObject({ resolvedAt: null, duressCancelled: true });
    // No "she's safe" to the guardians
    expect(sentMessages.filter((m) => m.token === "tok-sarah")).toHaveLength(sarahBefore);
    const g = await resolveAs("sarah", { resolution: "guardianConfirmedSafe" });
    expect(g.status).toBe(200);
    expect(readDoc("sos_events/sos1")!.resolvedAt).toBeTruthy();
  });
});

// ---------------------------------------------------------------------------
describe("5–7. outbox bookkeeping", () => {
  const fb = () => require("firebase-admin").firestore();

  it("5. a send that finishes after the outbox was replaced does not mark the guardian told on the new one", async () => {
    const now = Date.now();
    seed("safety_checks/c1", { ...openOutbox("notify", "no_response", now) });
    const ref = fb().collection("safety_checks").doc("c1");
    const r = await deliverOutbox(ref, {
      prefix: "notify", now,
      prepare: async () => ({
        recipients: ["sarah"],
        send: async () => {
          // She answered with the duress code while the "no response" push was in flight
          await ref.update(openOutbox("notify", "duress", now + 1));
        },
      }),
    });
    expect(r.sent).toBe(1);
    expect(readDoc("safety_checks/c1")!.notify).toMatchObject({ window: "duress", notified: [] });
  });

  it("5. on the same outbox the guardian is marked told as before", async () => {
    const now = Date.now();
    seed("safety_checks/c2", { ...openOutbox("notify", "no_response", now) });
    const ref = fb().collection("safety_checks").doc("c2");
    let seen: unknown;
    await deliverOutbox(ref, {
      prefix: "notify", now, concurrency: 1,
      prepare: async () => ({
        recipients: ["sarah", "kevin"],
        send: async (to) => { if (to === "kevin") seen = readDoc("safety_checks/c2")!.notify.notified; },
      }),
    });
    expect(seen).toEqual(["sarah"]);
  });

  it("6. arming at 08:10 for an 08:00 + 30 min window arms tomorrow's full window, not today's 08:30", () => {
    const at0810 = Date.parse("2026-12-07T08:10:00Z");
    const f = silentAlarmDueFields({ enabled: true, times: [{ hour: 8, minute: 0 }], windowMinutes: 30 }, "UTC", at0810);
    expect(new Date(f.nextWindowCloseAt.toMillis()).toISOString()).toBe("2026-12-08T08:30:00.000Z");
    expect(new Date(f.nextPromptAt.toMillis()).toISOString()).toBe("2026-12-08T08:00:00.000Z");
    // The job moving past a closed window still counts the next one as before
    expect(new Date(nextSilentEvents([{ hour: 8, minute: 0 }], 30, "UTC", at0810).closeAt!).toISOString()).toBe("2026-12-07T08:30:00.000Z");
  });

  it("7. the lease runs from the claim, not from the run's start", async () => {
    const runStart = Date.now() - 4 * MIN;
    seed("user_telemetry/mom", { ...openOutbox("hbOutbox", "w1", runStart) });
    const ref = fb().collection("user_telemetry").doc("mom");
    let until = 0;
    await deliverOutbox(ref, {
      prefix: "hbOutbox", now: runStart,
      prepare: async () => ({ recipients: ["sarah"], send: async () => { until = readDoc("user_telemetry/mom")!.hbOutboxUntil.toMillis(); } }),
    });
    expect(until).toBeGreaterThanOrEqual(runStart + 4 * MIN + DEFAULT_LEASE_MS - 1000);
    // A fixed test time far from the real clock is used as is
    const fixed = T0.getTime();
    seed("user_telemetry/dad", { ...openOutbox("hbOutbox", "w1", fixed), hbOutboxUntil: tsOf(fixed) });
    const dad = fb().collection("user_telemetry").doc("dad");
    await deliverOutbox(dad, {
      prefix: "hbOutbox", now: fixed,
      prepare: async () => ({ recipients: ["x"], send: async () => { until = readDoc("user_telemetry/dad")!.hbOutboxUntil.toMillis(); } }),
    });
    expect(until).toBe(fixed + DEFAULT_LEASE_MS);
  });
});
