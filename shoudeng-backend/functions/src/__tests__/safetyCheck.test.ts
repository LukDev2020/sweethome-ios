/**
 * Safety check (确认平安, services/safetyCheck.ts) — against "virtual kidnapping":
 * a guardian asks "Are you safe?", the person answers with their safe codeword
 * (checked on the phone; only the outcome is sent).
 */
jest.mock("firebase-admin", () => require("./helpers/fakeAdmin").fakeAdminModule);
jest.mock("firebase-admin/firestore", () => require("./helpers/fakeAdmin").fakeFirestoreSubmodule);
// Account erasure also deletes BigQuery rows: never reach a real project from a test
jest.mock("@google-cloud/bigquery", () => ({
  BigQuery: jest.fn().mockImplementation(() => ({
    query: jest.fn(async () => [[]]),
    createQueryJob: jest.fn(async () => [{ getQueryResults: async () => [[]] }]),
    dataset: () => ({ table: () => ({ insert: jest.fn(async () => undefined) }) }),
  })),
}));

import express from "express";
import request from "supertest";
import { resetFakeAdmin, seed, readDoc, listDocs, tokenFor, sentMessages, ts } from "./helpers/fakeAdmin";
import { expireSafetyChecks, MAX_CHECKS_PER_HOUR, LATE_ANSWER_MS } from "../services/safetyCheck";
import { openOutbox } from "../services/dueAt";
import { eraseAccount } from "../services/accountData";

const app = express();
app.use(express.json());
app.use("/v1/safety-check", require("../routes/safetyCheck").default);
app.use("/v1/sos", require("../routes/sos").default);

const auth = (uid: string) => ({ Authorization: `Bearer ${tokenFor(uid)}` });
const as = (uid: string) => ({
  post: (p: string, body: object = {}) => request(app).post(`/v1/safety-check${p}`).set(auth(uid)).send(body),
  get: (p: string) => request(app).get(`/v1/safety-check${p}`).set(auth(uid)),
});
const MIN = 60_000;
const later = (ms: number) => Date.now() + ms;
const pushesTo = (token: string) => sentMessages.filter((m) => m.token === token);
const actions = (token: string) => pushesTo(token).map((m) => m.payload.action);

beforeEach(() => {
  resetFakeAdmin();
  seed("users/mom", { displayName: "Mom", role: "guardian", locale: "zh-Hans" });
  seed("users/dad", { displayName: "Dad", role: "guardian", locale: "en" });
  seed("users/lily", { displayName: "Lily", role: "protected", locale: "en" });
  seed("users/eve", { displayName: "Eve", role: "guardian" });
  seed("guardian_links/mom_lily", { guardianId: "mom", protectedPersonId: "lily", status: "active" });
  seed("guardian_links/dad_lily", { guardianId: "dad", protectedPersonId: "lily", status: "active" });
  seed("device_tokens/t-lily", { userId: "lily", token: "tok-lily", environment: "production" });
  seed("device_tokens/t-mom", { userId: "mom", token: "tok-mom", environment: "production" });
  seed("device_tokens/t-dad", { userId: "dad", token: "tok-dad", environment: "production" });
  seed("user_telemetry/lily", { latitude: 48.85, longitude: 2.35, locationTimestamp: ts(new Date(Date.now() - 5 * MIN)) });
});

async function ask(guardian = "mom", body: object = {}) {
  const res = await as(guardian).post("", { personId: "lily", ...body });
  return res;
}

describe("asking", () => {
  it("a linked guardian asks: the person gets a time-sensitive push (never critical) and a pending check", async () => {
    const res = await ask("mom", { windowMinutes: 5 });
    expect(res.status).toBe(201);
    expect(res.body.check).toMatchObject({ status: "pending", windowMinutes: 5, requestedByMe: true });
    const [push] = pushesTo("tok-lily");
    expect(push.payload).toMatchObject({ action: "safety_check_request", check_id: res.body.check.id });
    expect(push.payload.aps).toMatchObject({ category: "SAFETY_CHECK", "interruption-level": "time-sensitive" });
    expect(push.payload.aps.sound).toBe("default");
    expect(push.payload.aps.alert.title).toBe("Are you safe?");
    expect(push.payload.aps.alert.body).toContain("Mom");

    const pending = await as("lily").get("/pending");
    expect(pending.body.checks).toEqual([expect.objectContaining({ id: res.body.check.id, state: "open", guardianName: "Mom", triesLeft: 3 })]);
  });

  it("tenancy: no link, a revoked link or asking about yourself is refused", async () => {
    expect((await ask("eve")).status).toBe(403);
    seed("guardian_links/dad_lily", { guardianId: "dad", protectedPersonId: "lily", status: "revoked" });
    expect((await ask("dad")).status).toBe(403);
    expect((await as("lily").post("", { personId: "lily" })).status).toBe(403);
    expect((await as("mom").post("", {})).status).toBe(400);
    expect((await ask("mom", { windowMinutes: 7 })).status).toBe(400);
    expect(sentMessages).toHaveLength(0);
    expect(listDocs("safety_checks")).toHaveLength(0);
  });

  it("tenancy: other people can't read or escalate a check", async () => {
    const id = (await ask("mom")).body.check.id;
    expect((await as("eve").get(`/${id}`)).status).toBe(404);
    expect((await as("eve").post(`/${id}/escalate`)).status).toBe(404);
    // Dad looks after Lily too, but Mom's check wasn't addressed to him
    expect((await as("dad").get(`/${id}`)).status).toBe(404);
    expect((await as("eve").post(`/${id}/respond`, { outcome: "codeword" })).status).toBe(404);
    expect((await as("eve").get("/latest?personId=lily")).status).toBe(403);
    // Mom loses her link: she loses the check
    seed("guardian_links/mom_lily", { guardianId: "mom", protectedPersonId: "lily", status: "revoked" });
    expect((await as("mom").get(`/${id}`)).status).toBe(404);
  });

  it("asking again while a check is open returns it instead of pushing again", async () => {
    const a = await ask();
    const b = await ask();
    expect(b.status).toBe(200);
    expect(b.body).toMatchObject({ created: false, check: { id: a.body.check.id } });
    expect(pushesTo("tok-lily")).toHaveLength(1);
  });

  it(`rate limit: at most ${MAX_CHECKS_PER_HOUR} checks an hour per guardian and person`, async () => {
    for (let i = 0; i < MAX_CHECKS_PER_HOUR; i++) {
      const id = (await ask()).body.check.id;
      expect((await as("lily").post(`/${id}/respond`, { outcome: "codeword" })).status).toBe(200);
    }
    const limited = await ask();
    expect(limited.status).toBe(429);
    expect(limited.body).toMatchObject({ code: "RATE_LIMITED" });
    expect(limited.body.retryAfterSeconds).toBeGreaterThan(0);
    // Another guardian has their own budget
    expect((await ask("dad")).status).toBe(201);
    // An hour later it is allowed again
    for (const d of listDocs("safety_checks")) {
      seed(`safety_checks/${d.id}`, { ...d.data, createdAt: ts(new Date(Date.now() - 61 * MIN)) });
    }
    expect((await ask()).status).toBe(201);
  });
});

describe("answering", () => {
  it("safe codeword: the guardian who asked is told, with the place if they may see it", async () => {
    const id = (await ask()).body.check.id;
    const res = await as("lily").post(`/${id}/respond`, { outcome: "codeword", latitude: 48.86, longitude: 2.34 });
    expect(res.body).toEqual({ received: true });

    const toMom = pushesTo("tok-mom");
    expect(toMom).toHaveLength(1);
    expect(toMom[0].payload).toMatchObject({ action: "safety_check_result", status: "confirmed", person_id: "lily" });
    expect(toMom[0].payload.aps.alert.title).toBe("✅ Lily已确认平安");
    expect(pushesTo("tok-dad")).toHaveLength(0);

    const view = (await as("mom").get(`/${id}`)).body;
    expect(view).toMatchObject({ role: "guardian", check: { status: "confirmed", location: { latitude: 48.86, source: "answer" } } });
    expect(view.check.respondedAt).toBeTruthy();
    expect((await as("mom").get("/latest?personId=lily")).body.check).toMatchObject({ id, status: "confirmed" });
    // Not pending any more for the person
    expect((await as("lily").get("/pending")).body.checks).toEqual([]);
    expect(readDoc(`safety_checks/${id}`)).toMatchObject({ notify: null, notifyUntil: null });
  });

  it("location stays hidden from a guardian the person doesn't share it with", async () => {
    seed("guardian_links/mom_lily", { guardianId: "mom", protectedPersonId: "lily", status: "active", permissions: { canSeeLocation: false } });
    const id = (await ask()).body.check.id;
    await as("lily").post(`/${id}/respond`, { outcome: "codeword", latitude: 48.86, longitude: 2.34 });
    expect((await as("mom").get(`/${id}`)).body.check.location).toBeNull();
  });

  it("no codeword set: Face ID / passcode is a weaker 'confirmed (no codeword)'", async () => {
    const id = (await ask()).body.check.id;
    expect((await as("lily").post(`/${id}/respond`, { outcome: "device" })).body).toEqual({ received: true });
    expect(pushesTo("tok-mom")[0].payload.status).toBe("confirmed_no_codeword");
    const check = (await as("mom").get(`/${id}`)).body.check;
    expect(check.status).toBe("confirmed_no_codeword");
    // No answer location: the last known one
    expect(check.location).toMatchObject({ latitude: 48.85, source: "lastKnown" });
  });

  it("duress code: looks like a normal answer to the person; every guardian is told and one SOS is raised", async () => {
    const id = (await ask()).body.check.id;
    const safeId = (await ask("dad")).body.check.id;
    const duress = await as("lily").post(`/${id}/respond`, { outcome: "duress", clientSOSId: "sc-duress-0001", latitude: 48.86, longitude: 2.34 });
    const safe = await as("lily").post(`/${safeId}/respond`, { outcome: "codeword" });
    // Same status and body for a real and a forced answer
    expect(duress.status).toBe(safe.status);
    expect(duress.body).toEqual(safe.body);
    expect((await as("lily").get(`/${id}`)).body.check.state).toBe("answered");
    expect((await as("lily").get(`/${safeId}`)).body.check.state).toBe("answered");

    const sos = listDocs("sos_events");
    expect(sos).toHaveLength(1);
    expect(sos[0].data).toMatchObject({ protectedPersonId: "lily", triggerMethod: "duressPassword", clientSOSIds: ["sc-duress-0001"] });
    // The phone's own silent SOS (same id) joins it
    await request(app).post("/v1/sos/trigger").set(auth("lily"))
      .send({ protectedPersonId: "lily", triggerMethod: "duressPassword", clientSOSId: "sc-duress-0001" });
    expect(listDocs("sos_events")).toHaveLength(1);

    // Both guardians hear about the duress, not just the one who asked
    expect(pushesTo("tok-mom").map((m) => m.payload.status)).toContain("duress");
    expect(pushesTo("tok-dad").map((m) => m.payload.status)).toContain("duress");
    const check = (await as("mom").get(`/${id}`)).body.check;
    expect(check).toMatchObject({ status: "duress", sosEventId: sos[0].id });
    // Never "confirmed" for the guardian
    expect(check.status).not.toMatch(/confirmed/);
  });

  it("wrong codeword three times: failed (= no answer, flagged), then locked", async () => {
    const id = (await ask()).body.check.id;
    expect((await as("lily").post(`/${id}/respond`, { outcome: "wrong" })).body).toEqual({ received: false, triesLeft: 2, locked: false });
    expect((await as("lily").post(`/${id}/respond`, { outcome: "wrong" })).body).toEqual({ received: false, triesLeft: 1, locked: false });
    expect(pushesTo("tok-mom")).toHaveLength(0);
    expect((await as("lily").post(`/${id}/respond`, { outcome: "wrong" })).body).toEqual({ received: false, triesLeft: 0, locked: true });
    expect(pushesTo("tok-mom").map((m) => m.payload.status)).toEqual(["failed"]);
    expect((await as("mom").get(`/${id}`)).body.check).toMatchObject({ status: "failed", wrongAttempts: 3 });
    // The right codeword now doesn't turn it into "confirmed"
    expect((await as("lily").post(`/${id}/respond`, { outcome: "codeword" })).body).toMatchObject({ locked: true });
    expect((await as("lily").get(`/${id}`)).body.check.state).toBe("locked");
    // …but a duress answer still goes through
    expect((await as("lily").post(`/${id}/respond`, { outcome: "duress" })).body).toEqual({ received: true });
    expect(listDocs("sos_events")).toHaveLength(1);
  });

  it("rejects a bad outcome and answers for someone else's check", async () => {
    const id = (await ask()).body.check.id;
    expect((await as("lily").post(`/${id}/respond`, { outcome: "yes", codeword: "tulip" })).status).toBe(400);
    expect((await as("mom").post(`/${id}/respond`, { outcome: "codeword" })).status).toBe(404);
    expect(readDoc(`safety_checks/${id}`)!.status).toBe("pending");
    // The codeword is never stored, even if a client sent it
    expect(JSON.stringify(readDoc(`safety_checks/${id}`))).not.toContain("tulip");
  });

  it("'I'm safe' sent unprompted tells every guardian", async () => {
    expect((await as("lily").post("/proactive", { outcome: "codeword" })).body).toEqual({ received: true });
    expect(pushesTo("tok-mom").map((m) => m.payload.status)).toEqual(["confirmed"]);
    expect(pushesTo("tok-dad")[0].payload.aps.alert.body).toBe("Sent on their own, confirmed with their safe word.");
    expect((await as("dad").get("/latest?personId=lily")).body.check).toMatchObject({ status: "confirmed", proactive: true, requestedByMe: false });
    expect((await as("lily").post("/proactive", { outcome: "wrong" })).status).toBe(400);
  });

  it("'I'm safe' with the duress code raises the SOS", async () => {
    expect((await as("lily").post("/proactive", { outcome: "duress", clientSOSId: "sc-duress-0002" })).body).toEqual({ received: true });
    expect(listDocs("sos_events")[0].data).toMatchObject({ triggerMethod: "duressPassword" });
    expect(pushesTo("tok-dad").map((m) => m.payload.status)).toEqual(["duress"]);
  });
});

describe("no answer", () => {
  it("times out after the window: the guardian who asked is told once, whatever runs again", async () => {
    const id = (await ask("mom", { windowMinutes: 10 })).body.check.id;
    expect(await expireSafetyChecks(later(9 * MIN))).toBe(0);
    expect(await expireSafetyChecks(later(10 * MIN + 1000))).toBe(1);
    expect(readDoc(`safety_checks/${id}`)).toMatchObject({ status: "no_response", notify: null });
    expect(actions("tok-mom")).toEqual(["safety_check_result"]);
    expect(pushesTo("tok-mom")[0].payload.status).toBe("no_response");
    expect(pushesTo("tok-mom")[0].payload.aps.alert.body).toContain("12308");
    expect(pushesTo("tok-dad")).toHaveLength(0);

    // Overlapping / repeated runs: nothing more
    await Promise.all([expireSafetyChecks(later(11 * MIN)), expireSafetyChecks(later(11 * MIN))]);
    await expireSafetyChecks(later(30 * MIN));
    expect(pushesTo("tok-mom")).toHaveLength(1);

    // The guardian's card: no response + where they were last seen
    expect((await as("mom").get(`/${id}`)).body.check).toMatchObject({ status: "no_response", location: { source: "lastKnown" } });
  });

  it("runs in the every-minute checkSafetyDeadlines job", async () => {
    await ask();
    const { runSafetyDeadlineChecks } = require("../scheduled/safetyChecks");
    expect((await runSafetyDeadlineChecks(later(11 * MIN))).checks).toBe(1);
    expect(pushesTo("tok-mom").map((m) => m.payload.status)).toEqual(["no_response"]);
  });

  it("a delivery that died after the claim is finished by the next run, once", async () => {
    const now = Date.now();
    seed("safety_checks/crashed", {
      personId: "lily", guardianId: "mom", audience: ["mom"], status: "no_response", proactive: false,
      createdAt: ts(new Date(now - 20 * MIN)), dueAt: ts(new Date(now - 10 * MIN)),
      ...openOutbox("notify", "no_response", now - 6 * MIN),
    });
    // The crashed run had taken a lease that is still running
    seed("safety_checks/crashed", { ...readDoc("safety_checks/crashed"), notifyUntil: ts(new Date(now + MIN)) });
    await expireSafetyChecks(now);
    expect(pushesTo("tok-mom")).toHaveLength(0);
    await expireSafetyChecks(now + 2 * MIN);
    expect(pushesTo("tok-mom")).toHaveLength(1);
    await expireSafetyChecks(now + 10 * MIN);
    expect(pushesTo("tok-mom")).toHaveLength(1);
  });

  it("a late answer still confirms, and the guardian is told", async () => {
    const id = (await ask()).body.check.id;
    await expireSafetyChecks(later(11 * MIN));
    expect((await as("lily").get("/pending")).body.checks).toHaveLength(1);
    expect((await as("lily").post(`/${id}/respond`, { outcome: "codeword" })).body).toEqual({ received: true });
    expect(pushesTo("tok-mom").map((m) => m.payload.status)).toEqual(["no_response", "confirmed"]);
    // Too late (a day after): closed
    const old = (await ask()).body.check.id;
    seed(`safety_checks/${old}`, { ...readDoc(`safety_checks/${old}`), status: "no_response", createdAt: ts(new Date(Date.now() - LATE_ANSWER_MS - MIN)) });
    expect((await as("lily").post(`/${old}/respond`, { outcome: "codeword" })).status).toBe(409);
  });

  it("escalate: only once overdue; every other guardian is told, once", async () => {
    const id = (await ask()).body.check.id;
    const early = await as("mom").post(`/${id}/escalate`);
    expect(early.status).toBe(409);
    await expireSafetyChecks(later(11 * MIN));
    const res = await as("mom").post(`/${id}/escalate`);
    expect(res.body).toEqual({ escalated: true, alreadyEscalated: false, otherGuardians: 1 });
    const toDad = pushesTo("tok-dad");
    expect(toDad).toHaveLength(1);
    expect(toDad[0].payload).toMatchObject({ action: "safety_check_escalated", person_id: "lily" });
    expect(toDad[0].payload.aps.alert.title).toBe("Mom can't reach Lily");
    expect(actions("tok-mom")).not.toContain("safety_check_escalated");
    // Again: nothing new
    expect((await as("mom").post(`/${id}/escalate`)).body).toMatchObject({ alreadyEscalated: true });
    await expireSafetyChecks(later(20 * MIN));
    expect(pushesTo("tok-dad")).toHaveLength(1);
    // The person answers late: everyone who was told it's escalated hears it's resolved
    await as("lily").post(`/${id}/respond`, { outcome: "codeword" });
    expect(pushesTo("tok-dad").map((m) => m.payload.status)).toContain("confirmed");
    // The person can't escalate
    expect((await as("lily").post(`/${id}/escalate`)).status).toBe(404);
  });
});

it("account erasure removes checks about and by the account", async () => {
  await ask("mom");
  await ask("dad");
  await eraseAccount("lily");
  expect(listDocs("safety_checks")).toHaveLength(0);
});
