/**
 * Synthetic guard (WP1, .claude/audit-2026-12-04/remote-bots.md §5): bot accounts
 * (uid "synthbot-…") never reach APNs, Twilio SMS / voice or BigQuery, their
 * documents carry `synthetic: true`, they only link to bots, and ttlCleanup purges
 * their data. Every test runs a REAL family next to a SYNTHETIC one and checks
 * that the real family still gets exactly the provider calls it got before.
 *
 * Runs on the in-memory Firestore (helpers/fakeAdmin) with the real APNs client
 * (fake transport), the real SMS / voice services (fake Twilio client) and the
 * full Express app.
 */
jest.mock("firebase-admin", () => require("./helpers/fakeAdmin").fakeAdminModule);
jest.mock("firebase-admin/firestore", () => require("./helpers/fakeAdmin").fakeFirestoreSubmodule);

const mockBqInserts: { table: string; rows: Record<string, unknown>[] }[] = [];
jest.mock("@google-cloud/bigquery", () => ({
  BigQuery: jest.fn().mockImplementation(() => ({
    query: jest.fn(async () => [[]]),
    dataset: () => ({
      table: (table: string) => ({
        insert: jest.fn(async (rows: Record<string, unknown>[]) => { mockBqInserts.push({ table, rows }); }),
      }),
    }),
  })),
}));

import request from "supertest";
import {
  resetFakeAdmin, seed, readDoc, listDocs, sentMessages, ts, tokenFor,
} from "./helpers/fakeAdmin";
import {
  isSyntheticUid, syntheticTag, sameSyntheticWorld, syntheticsEnabled, purgeSyntheticData,
  SYNTHETIC_RETENTION_MS, recordSyntheticDelivery,
} from "../services/synthetic";
import { sendPushToUser } from "../services/push";
import {
  sendSOSSms, sendEmergencyContactSms, sendCheckinReminderSms, sendVerificationSms, __setSmsClientForTests,
} from "../services/sms";
import { initiateVoiceCall, __setTwilioClientForTests } from "../services/twilio";
import { createSOSEvent } from "../services/sosTrigger";
import { advanceEscalation, ESCALATION_PLAN } from "../services/escalation";
import { riderFunnel } from "../services/riderProfile";
import { acknowledgeSOS } from "../services/escalation";
import { alertCrewOfSOS, checkOverdueShifts, checkStillOk } from "../services/crew";
import { reportCrash } from "../services/safetyEvents";
import { checkUser } from "../scheduled/heartbeatCheck";
import { runTtlCleanup, syntheticPurgeDeadline, SYNTHETIC_PURGE_BUDGET_MS, TTL_TIMEOUT_SECONDS, TTL_SAFETY_MARGIN_MS } from "../scheduled/ttlCleanup";
import { validTokens } from "./helpers/fakeAdmin";
import express from "express";
import jwt from "jsonwebtoken";
import * as syntheticModule from "../services/synthetic";
import * as storageModule from "../services/storage";
import * as accountDataModule from "../services/accountData";
import * as rateLimitModule from "../middleware/rateLimit";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { app } = require("../app");

// ---------------------------------------------------------------------------
// Fake Twilio: one client for SMS and voice, every request recorded
// ---------------------------------------------------------------------------

const twilioSms: { to: string; body: string }[] = [];
const twilioCalls: { to: string }[] = [];
const fakeTwilio = {
  messages: { create: jest.fn(async (o: { to: string; body: string }) => { twilioSms.push(o); return { sid: `SM${twilioSms.length}` }; }) },
  calls: { create: jest.fn(async (o: { to: string }) => { twilioCalls.push(o); return { sid: `CA${twilioCalls.length}` }; }) },
};

// ---------------------------------------------------------------------------
// Two families. Bots get phones and device tokens here ON PURPOSE: the guard
// must hold even if a bot ever had a number (e.g. a Firebase test number).
// ---------------------------------------------------------------------------

const REAL = { person: "mom", guardians: ["sarah", "kevin"] };
const BOT = { person: "synthbot-sh-person-1", guardians: ["synthbot-sh-guardian-1", "synthbot-pa-guardian-1"] };

const phoneOf: Record<string, string> = {
  mom: "+8613800000001",
  sarah: "+14165550101",
  kevin: "+8613900000003",
  "synthbot-sh-person-1": "+15005550001",
  "synthbot-sh-guardian-1": "+15005550002",
  "synthbot-pa-guardian-1": "+15005550003",
};
const tokenOf = (uid: string) => `tok-${uid}`;
const allBotPhones = () => BOT.guardians.concat(BOT.person).map((u) => phoneOf[u]);
const allBotTokens = () => BOT.guardians.concat(BOT.person).map(tokenOf);

function seedFamily(f: { person: string; guardians: string[] }, opts: { withSyntheticFlag?: boolean } = {}) {
  const flag = opts.withSyntheticFlag ? { synthetic: true } : {};
  seed(`users/${f.person}`, { displayName: "Person", role: "protected", timeZone: "Asia/Shanghai", locale: "zh", phone: phoneOf[f.person], ...flag });
  seed(`device_tokens/d_${f.person}`, { userId: f.person, token: tokenOf(f.person) });
  for (const g of f.guardians) {
    seed(`users/${g}`, { displayName: g, role: "guardian", locale: "en", phone: phoneOf[g], ...flag });
    seed(`device_tokens/d_${g}`, { userId: g, token: tokenOf(g) });
    seed(`guardian_links/${g}_${f.person}`, { guardianId: g, protectedPersonId: f.person, status: "active" });
  }
}

const inbox = (uid: string) => listDocs(`synthetic_inbox/${uid}/items`).map((d) => d.data);
const apnsTokens = () => sentMessages.map((m) => m.token);
const bqUserIds = () => mockBqInserts.flatMap((i) => i.rows.map((r) => String(r.user_id)));

const as = (uid: string) => {
  const auth = { Authorization: `Bearer ${tokenFor(uid)}` };
  return {
    get: (p: string) => request(app).get(p).set(auth),
    post: (p: string, body: object = {}) => request(app).post(p).set(auth).send(body),
  };
};

beforeEach(() => {
  resetFakeAdmin();
  mockBqInserts.length = 0;
  twilioSms.length = 0;
  twilioCalls.length = 0;
  jest.clearAllMocks();
  process.env.TWILIO_ACCOUNT_SID = "AC-test";
  process.env.TWILIO_AUTH_TOKEN = "token-test";
  process.env.TWILIO_FROM_NUMBER = "+15550001111";
  process.env.PUBLIC_API_BASE_URL = "https://us-central1-test.cloudfunctions.net/api";
  delete process.env.SYNTHETICS_ENABLED;
  __setSmsClientForTests(fakeTwilio);
  __setTwilioClientForTests(fakeTwilio);
  jest.spyOn(console, "log").mockImplementation(() => undefined);
  jest.spyOn(console, "warn").mockImplementation(() => undefined);
});

afterEach(() => jest.restoreAllMocks());

afterAll(() => {
  for (const k of ["TWILIO_ACCOUNT_SID", "TWILIO_AUTH_TOKEN", "TWILIO_FROM_NUMBER", "PUBLIC_API_BASE_URL", "SYNTHETICS_ENABLED"]) delete process.env[k];
  __setSmsClientForTests(null);
  __setTwilioClientForTests(null);
});

// ---------------------------------------------------------------------------

describe("isSyntheticUid: the one marker", () => {
  it("is true only for the synthbot- prefix", () => {
    expect(isSyntheticUid("synthbot-sh-person-1")).toBe(true);
    expect(isSyntheticUid("synthbot-")).toBe(true);
    for (const uid of ["mom", "Synthbot-x", "SYNTHBOT-x", "synthbot", "synthbotx", "xsynthbot-1", " synthbot-1", "", "abcSynth"]) {
      expect(isSyntheticUid(uid)).toBe(false);
    }
    expect(isSyntheticUid(undefined)).toBe(false);
    expect(isSyntheticUid(null)).toBe(false);
    expect(isSyntheticUid(42)).toBe(false);
  });

  it("tags bots only; real users get an empty object (documents unchanged)", () => {
    expect(syntheticTag("synthbot-a")).toEqual({ synthetic: true });
    expect(syntheticTag("mom")).toEqual({});
    expect(Object.keys({ a: 1, ...syntheticTag("mom") })).toEqual(["a"]);
  });

  it("sameSyntheticWorld: bot↔bot and real↔real only", () => {
    expect(sameSyntheticWorld("synthbot-a", "synthbot-b")).toBe(true);
    expect(sameSyntheticWorld("mom", "sarah")).toBe(true);
    expect(sameSyntheticWorld("mom", "synthbot-b")).toBe(false);
    expect(sameSyntheticWorld("synthbot-a", "sarah")).toBe(false);
  });

  it("kill switch: enabled unless SYNTHETICS_ENABLED says no", () => {
    expect(syntheticsEnabled()).toBe(true);
    for (const v of ["false", "off", "0", " FALSE "]) {
      process.env.SYNTHETICS_ENABLED = v;
      expect(syntheticsEnabled()).toBe(false);
    }
    process.env.SYNTHETICS_ENABLED = "true";
    expect(syntheticsEnabled()).toBe(true);
  });
});

describe("push sink", () => {
  it("a bot's push lands in its inbox, never at Apple; a real user's push is unchanged", async () => {
    seedFamily(REAL);
    seedFamily(BOT);
    const msg = { notification: { title: "Hi", body: "There" }, data: { action: "test" } };

    const real = await sendPushToUser("sarah", msg, "t");
    const bot = await sendPushToUser("synthbot-sh-guardian-1", msg, "t");

    expect(real).toEqual({ successCount: 1, failureCount: 0, allFailed: false, deviceCount: 1 });
    expect(bot).toEqual({ successCount: 1, failureCount: 0, allFailed: false, deviceCount: 1 });
    expect(apnsTokens()).toEqual([tokenOf("sarah")]);
    expect(sentMessages[0].payload).toMatchObject({ action: "test", aps: { alert: { title: "Hi", body: "There" } } });
    expect(inbox("synthbot-sh-guardian-1")).toEqual([
      expect.objectContaining({ channel: "push", label: "t", title: "Hi", body: "There", data: { action: "test" }, synthetic: true }),
    ]);
    expect(listDocs("synthetic_inbox").map((d) => d.id)).toEqual(["synthbot-sh-guardian-1"]);
  });

  it("a bot without any device still counts as delivered (no SMS fallback)", async () => {
    seed("users/synthbot-x", { displayName: "x" });
    const r = await sendPushToUser("synthbot-x", { aps: { "content-available": 1 } }, "silent");
    expect(r.allFailed).toBe(false);
    expect(inbox("synthbot-x")[0]).toMatchObject({ channel: "push", label: "silent", data: { aps: { "content-available": 1 } } });
  });

  it("inbox items expire after 2 days (expireAt for the TTL policy)", async () => {
    const now = new Date("2026-12-04T10:00:00Z");
    await recordSyntheticDelivery("synthbot-x", { channel: "push", label: "x" }, now);
    const item = inbox("synthbot-x")[0];
    expect(item.expireAt.toMillis() - item.at.toMillis()).toBe(SYNTHETIC_RETENTION_MS);
  });

  it("never writes an inbox for a real uid", async () => {
    expect(await recordSyntheticDelivery("mom", { channel: "push", label: "x" })).toBe(false);
    expect(listDocs("synthetic_inbox")).toEqual([]);
  });
});

describe("SMS and voice providers", () => {
  it("real guardians are texted and called; bots never reach Twilio", async () => {
    seedFamily(REAL);
    seedFamily(BOT);

    expect(await sendSOSSms("sarah", "Mom", "sos-real")).toBe(true);
    expect(await sendSOSSms("synthbot-sh-guardian-1", "Bot", "sos-bot", "https://x/v1/evidence/share/SECRET")).toBe(true);
    expect(await sendCheckinReminderSms("kevin", "Mom")).toBe(true);
    expect(await sendCheckinReminderSms("synthbot-pa-guardian-1", "Bot")).toBe(true);
    expect(await sendEmergencyContactSms("+8613800000009", "Mom", "zh", undefined, "mom")).toBe(true);
    expect(await sendEmergencyContactSms("+15005550099", "Bot", "zh", "https://x/share/SECRET", "synthbot-sh-person-1")).toBe(true);
    expect(await sendEmergencyContactSms("+8613800000010", "Mom", "zh", undefined, "mom")).toBe(true);

    const realCall = await initiateVoiceCall("sarah", "sos-real", "Mom", { round: 1, isLastRound: false });
    const botCall = await initiateVoiceCall("synthbot-sh-guardian-1", "sos-bot", "Bot", { round: 2, isLastRound: false });

    expect(twilioSms.map((m) => m.to)).toEqual([phoneOf.sarah, phoneOf.kevin, "+8613800000009", "+8613800000010"]);
    expect(realCall).toBe("CA1");
    expect(twilioCalls.map((c) => c.to)).toEqual([phoneOf.sarah]);
    // Recorded before dialling under its own token, with the CallSid once placed
    expect(listDocs("voice_calls").find((d) => d.data.callSid === "CA1")?.data).toMatchObject({ sosEventId: "sos-real", guardianId: "sarah" });

    expect(botCall).toBeNull();
    expect(listDocs("voice_calls").map((d) => d.data.callSid)).toEqual(["CA1"]);
    expect(inbox("synthbot-sh-guardian-1").map((i) => [i.channel, i.label])).toEqual([["sms", "sos_sms"], ["voice", "voice_round_2"]]);
    expect(inbox("synthbot-pa-guardian-1").map((i) => [i.channel, i.label])).toEqual([["sms", "checkin_sms"]]);
    expect(inbox("synthbot-sh-person-1").map((i) => [i.channel, i.label])).toEqual([["sms", "contact_sms"]]);
    // Share links are secrets: only whether there was one
    expect(JSON.stringify(listDocs("synthetic_inbox/synthbot-sh-guardian-1/items"))).not.toContain("SECRET");
    expect(JSON.stringify(listDocs("synthetic_inbox/synthbot-sh-person-1/items"))).not.toContain("SECRET");
  });
});

describe("SMS guards cannot be skipped", () => {
  it("verification codes: a bot's is recorded (no number, no code), everyone else's is texted", async () => {
    expect(await sendVerificationSms("+15005550009", "424242", "synthbot-v")).toBe(true);
    expect(await sendVerificationSms("+8613800000011", "515151", null)).toBe(true);
    expect(await sendVerificationSms("+8613800000012", "616161", "mom")).toBe(true);
    expect(twilioSms.map((m) => m.to)).toEqual(["+8613800000011", "+8613800000012"]);
    expect(inbox("synthbot-v").map((i) => i.label)).toEqual(["verification_sms"]);
    expect(JSON.stringify(listDocs("synthetic_inbox/synthbot-v/items"))).not.toMatch(/424242|15005550009/);
  });
});

describe("SOS escalation, a real family and a synthetic family side by side", () => {
  it("the real family gets pushes, SMS and calls; the synthetic one only inbox items", async () => {
    seedFamily(REAL);
    seedFamily(BOT, { withSyntheticFlag: true });

    const real = await createSOSEvent({ personId: REAL.person, triggerMethod: "longPress", latitude: 30.6, longitude: 104.0, batteryLevel: 0.5 });
    const bot = await createSOSEvent({ personId: BOT.person, triggerMethod: "synthetic-drill", latitude: 31.23, longitude: 121.47, batteryLevel: 0.8 });
    expect(real.created && bot.created).toBe(true);

    // Documents: tagged for the bot only
    const realDoc = readDoc(`sos_events/${real.sosEventId}`)!;
    const botDoc = readDoc(`sos_events/${bot.sosEventId}`)!;
    expect(botDoc.synthetic).toBe(true);
    expect("synthetic" in realDoc).toBe(false);
    const timeline = listDocs("timeline_entries").map((d) => d.data);
    expect(timeline.find((t) => t.userId === BOT.person)).toMatchObject({ type: "sosTriggered", synthetic: true });
    expect("synthetic" in timeline.find((t) => t.userId === REAL.person)!).toBe(false);

    // Whole chain, nobody acknowledges: hop1 → hop2 → voice1 → share → voice2 → voice3
    const t0 = realDoc.triggeredAt.toMillis();
    for (const p of ESCALATION_PLAN) {
      const at = new Date(t0 + p.offsetMs + 1000);
      expect((await advanceEscalation(real.sosEventId, at)).ran).toBe(p.step);
      expect((await advanceEscalation(bot.sosEventId, at)).ran).toBe(p.step);
    }

    // Real family: unchanged behaviour — pushes to their phones, share-link SMS, 3 call rounds
    const realTokens = REAL.guardians.map(tokenOf);
    expect(new Set(apnsTokens())).toEqual(new Set(realTokens));
    expect(twilioSms.map((m) => m.to).sort()).toEqual(REAL.guardians.map((g) => phoneOf[g]).sort());
    expect(twilioCalls.map((c) => c.to).sort()).toEqual(
      REAL.guardians.flatMap((g) => [phoneOf[g], phoneOf[g], phoneOf[g]]).sort());
    const realLog = readDoc(`sos_events/${real.sosEventId}`)!.escalationLog as { channel: string }[];
    expect(realLog.filter((e) => e.channel === "voice")).toHaveLength(6);
    expect(realLog.filter((e) => e.channel === "sms_link")).toHaveLength(2);

    // Synthetic family: nothing reached Apple or Twilio
    for (const tok of allBotTokens()) expect(apnsTokens()).not.toContain(tok);
    for (const phone of allBotPhones()) {
      expect(twilioSms.map((m) => m.to)).not.toContain(phone);
      expect(twilioCalls.map((c) => c.to)).not.toContain(phone);
    }
    expect(listDocs("voice_calls").every((d) => !String(d.data.guardianId).startsWith("synthbot-"))).toBe(true);
    expect(bqUserIds().filter(isSyntheticUid)).toEqual([]);

    // …but every hop is in the bots' inboxes, so a drill can assert it
    for (const g of BOT.guardians) {
      const items = inbox(g);
      expect(items.filter((i) => i.channel === "push" && i.data?.action === "sos_alert").length).toBeGreaterThanOrEqual(2); // hop1 + hop2
      expect(items.filter((i) => i.channel === "sms" && i.label === "sos_sms")).toHaveLength(1); // share link
      expect(items.filter((i) => i.channel === "voice").map((i) => i.label)).toEqual(["voice_round_1", "voice_round_2", "voice_round_3"]);
      expect(items.every((i) => i.data?.sos_id === undefined || i.data.sos_id === bot.sosEventId)).toBe(true);
    }
    // Nothing for the bots leaked into the real family's inboxes (there are none)
    expect(listDocs("synthetic_inbox").map((d) => d.id).sort()).toEqual([...BOT.guardians].sort());
  });

  it("a bot with no guardians: its emergency contacts are never texted", async () => {
    seed("users/synthbot-lonely", { displayName: "Lonely", phone: "" });
    seed("emergency_contacts/synthbot-lonely", { contacts: [{ id: "c1", phone: "+8613800000077" }] });
    seed("users/lonely", { displayName: "Lonely real", phone: "" });
    seed("emergency_contacts/lonely", { contacts: [{ id: "c1", phone: "+8613800000078" }] });

    const bot = await createSOSEvent({ personId: "synthbot-lonely", triggerMethod: "synthetic-drill" });
    const real = await createSOSEvent({ personId: "lonely", triggerMethod: "longPress" });
    await advanceEscalation(bot.sosEventId, new Date(Date.now() + 1000));
    await advanceEscalation(real.sosEventId, new Date(Date.now() + 1000));

    expect(twilioSms.map((m) => m.to)).toEqual(["+8613800000078"]);
    expect(inbox("synthbot-lonely").map((i) => i.label)).toEqual(["contact_sms"]);
  });
});

describe("API routes", () => {
  it("GET /v1/synthetic/inbox: bots read only their own items; real users get 404", async () => {
    await recordSyntheticDelivery("synthbot-a", { channel: "push", label: "one" }, new Date("2026-12-04T10:00:00Z"));
    await recordSyntheticDelivery("synthbot-a", { channel: "sms", label: "two" }, new Date("2026-12-04T10:05:00Z"));
    await recordSyntheticDelivery("synthbot-b", { channel: "push", label: "other bot" }, new Date("2026-12-04T10:01:00Z"));

    const mine = await as("synthbot-a").get("/v1/synthetic/inbox");
    expect(mine.status).toBe(200);
    expect(mine.body.userId).toBe("synthbot-a");
    expect(mine.body.items.map((i: { label: string }) => i.label)).toEqual(["one", "two"]);
    expect(mine.body.items[0]).toMatchObject({ channel: "push", at: "2026-12-04T10:00:00.000Z" });

    const since = await as("synthbot-a").get("/v1/synthetic/inbox?since=2026-12-04T10:00:00Z");
    expect(since.body.items.map((i: { label: string }) => i.label)).toEqual(["two"]);
    expect((await as("synthbot-a").get("/v1/synthetic/inbox?since=yesterday")).status).toBe(400);
    expect((await as("synthbot-a").get("/v1/synthetic/inbox?limit=1")).body.items).toHaveLength(1);

    const realUser = await as("mom").get("/v1/synthetic/inbox");
    expect(realUser.status).toBe(404);
    expect(JSON.stringify(realUser.body)).not.toContain("one");
    expect((await request(app).get("/v1/synthetic/inbox")).status).toBe(401);
  });

  it("kill switch: SYNTHETICS_ENABLED=false blocks bots, never real users", async () => {
    seed("users/mom", { displayName: "Mom", role: "protected", createdAt: ts("2026-01-01T00:00:00Z") });
    seed("users/synthbot-a", { displayName: "Bot", role: "protected", synthetic: true, createdAt: ts("2026-01-01T00:00:00Z") });
    process.env.SYNTHETICS_ENABLED = "false";
    const bot = await as("synthbot-a").get("/v1/user/me");
    expect(bot.status).toBe(403);
    expect(bot.body.code).toBe("SYNTHETICS_DISABLED");
    expect((await as("mom").get("/v1/user/me")).status).toBe(200);
    delete process.env.SYNTHETICS_ENABLED;
    expect((await as("synthbot-a").get("/v1/user/me")).status).toBe(200);
  });

  it("check-in: both tagged correctly, real guardian pushed by APNs, bot guardian by inbox, BigQuery real only", async () => {
    seedFamily(REAL);
    seedFamily(BOT);
    expect((await as("mom").post("/v1/checkin", { userId: "mom", note: "home" })).status).toBe(200);
    expect((await as(BOT.person).post("/v1/checkin", { userId: BOT.person, note: "SYNTH ok" })).status).toBe(200);

    const checkins = listDocs("checkins").map((d) => d.data);
    expect(checkins.find((c) => c.userId === BOT.person)!.synthetic).toBe(true);
    expect("synthetic" in checkins.find((c) => c.userId === "mom")!).toBe(false);
    const timeline = listDocs("timeline_entries").map((d) => d.data);
    expect(timeline.find((t) => t.userId === BOT.person)).toMatchObject({ type: "checkIn", synthetic: true });
    expect("synthetic" in timeline.find((t) => t.userId === "mom")!).toBe(false);

    expect(new Set(apnsTokens())).toEqual(new Set(REAL.guardians.map(tokenOf)));
    for (const g of BOT.guardians) expect(inbox(g).map((i) => i.data?.action)).toEqual(["checkin_safe"]);

    expect(bqUserIds()).toContain("mom");
    expect(bqUserIds().filter(isSyntheticUid)).toEqual([]);
  });

  it("location report and heartbeat: BigQuery gets the real user only", async () => {
    seedFamily(REAL);
    seedFamily(BOT);
    const now = new Date().toISOString();
    for (const uid of ["mom", BOT.person]) {
      expect((await as(uid).post("/v1/location/report", { userId: uid, latitude: 31.23, longitude: 121.47, accuracy: 10, timestamp: now })).status).toBe(200);
      expect((await as(uid).post("/v1/heartbeat", { userId: uid, timestamp: now, source: "synthetic", batteryLevel: 0.8 })).status).toBe(200);
    }
    expect(mockBqInserts.map((i) => i.table).sort()).toEqual(["heartbeat_signals", "location_reports"]);
    expect(new Set(bqUserIds())).toEqual(new Set(["mom"]));
    // The guardian view still works for bots (Firestore, not BigQuery)
    expect(readDoc(`user_telemetry/${BOT.person}`)).toMatchObject({ batteryLevel: 0.8 });
  });

  it("trips and home timers: tagged for bots only", async () => {
    seedFamily(REAL);
    seedFamily(BOT);
    const realTrip = await as("mom").post("/v1/trip/start");
    const botTrip = await as(BOT.person).post("/v1/trip/start");
    expect(readDoc(`trips/${botTrip.body.tripId}`)!.synthetic).toBe(true);
    expect("synthetic" in readDoc(`trips/${realTrip.body.tripId}`)!).toBe(false);

    const deadline = new Date(Date.now() + 3600_000).toISOString();
    expect((await as("mom").post("/v1/home-timer", { deadline, label: "home" })).status).toBe(201);
    expect((await as(BOT.person).post("/v1/home-timer", { deadline, label: "SYNTH" })).status).toBe(201);
    expect(readDoc(`home_timers/${BOT.person}`)!.synthetic).toBe(true);
    expect("synthetic" in readDoc("home_timers/mom")!).toBe(false);
  });
});

describe("bots only link to bots", () => {
  async function invite(from: string) {
    const r = await as(from).post("/v1/invite/create", { inviterRole: "guardian" });
    expect(r.status).toBe(201);
    return r.body as { inviteId: string; code: string };
  }

  beforeEach(() => {
    for (const u of ["sarah", "mom", "synthbot-g", "synthbot-p"]) seed(`users/${u}`, { displayName: u, role: u.includes("g") ? "guardian" : "protected" });
  });

  it("a real user cannot preview or accept a bot's invite", async () => {
    const inv = await invite("synthbot-g");
    expect((await as("mom").get(`/v1/invite/preview?code=${inv.code}`)).status).toBe(404);
    const r = await as("mom").post("/v1/invite/accept", { code: inv.code });
    expect(r.status).toBe(404);
    expect(r.body.code).toBe("NOT_FOUND");
    expect((await as("mom").post("/v1/invite/accept", { inviteId: inv.inviteId })).status).toBe(404);
    expect(listDocs("guardian_links")).toEqual([]);
  });

  it("a bot cannot accept a real user's invite", async () => {
    const inv = await invite("sarah");
    expect((await as("synthbot-p").get(`/v1/invite/preview?code=${inv.code}`)).status).toBe(404);
    expect((await as("synthbot-p").post("/v1/invite/accept", { code: inv.code })).status).toBe(404);
    expect(listDocs("guardian_links")).toEqual([]);
    expect(readDoc(`invites/${inv.inviteId}`)!.status).toBe("pending");
  });

  it("bot↔bot and real↔real links still work", async () => {
    const botInv = await invite("synthbot-g");
    expect((await as("synthbot-p").get(`/v1/invite/preview?code=${botInv.code}`)).status).toBe(200);
    expect((await as("synthbot-p").post("/v1/invite/accept", { code: botInv.code })).status).toBe(200);
    const realInv = await invite("sarah");
    expect((await as("mom").post("/v1/invite/accept", { code: realInv.code })).status).toBe(200);
    expect(listDocs("guardian_links").map((d) => d.id).sort()).toEqual(["sarah_mom", "synthbot-g_synthbot-p"]);
  });

  it("crews: a real rider cannot join a bot crew, nor a bot a real crew", async () => {
    expect((await as("synthbot-g").post("/v1/crew", { name: "SYNTH Jing'an" })).status).toBe(201);
    expect((await as("sarah").post("/v1/crew", { name: "Real crew" })).status).toBe(201);
    const codeOf = (owner: string) => listDocs("crews").find((c) => c.data.ownerId === owner)!.data.inviteCode as string;

    const realIntoBot = await as("mom").post("/v1/crew/join", { code: codeOf("synthbot-g") });
    expect(realIntoBot.status).toBe(404);
    const botIntoReal = await as("synthbot-p").post("/v1/crew/join", { code: codeOf("sarah") });
    expect(botIntoReal.status).toBe(404);

    expect((await as("synthbot-p").post("/v1/crew/join", { code: codeOf("synthbot-g") })).status).toBe(200);
    expect((await as("mom").post("/v1/crew/join", { code: codeOf("sarah") })).status).toBe(200);
    const members = Object.fromEntries(listDocs("crews").map((c) => [c.data.ownerId, [...c.data.memberIds].sort()]));
    expect(members).toEqual({ "synthbot-g": ["synthbot-g", "synthbot-p"], sarah: ["mom", "sarah"] });
  });
});

describe("analytics", () => {
  it("the rider funnel skips bots", async () => {
    const since = new Date("2026-11-01T00:00:00Z");
    const onboarded = { riderProfile: { onboardedAt: ts("2026-11-10T00:00:00Z"), milestones: {} } };
    seed("users/rider", onboarded);
    seed("users/synthbot-sh-rider-1", onboarded);
    expect((await riderFunnel(since, new Date("2026-12-01T00:00:00Z"))).started).toBe(1);
  });
});

describe("ttlCleanup synthetic purge", () => {
  it("removes bot data older than 2 days and never touches real users", async () => {
    const now = new Date("2026-12-04T03:00:00Z");
    const old = ts(new Date(now.getTime() - SYNTHETIC_RETENTION_MS - 3600_000));
    const recent = ts(new Date(now.getTime() - 3600_000));
    const bot = "synthbot-sh-person-1";
    seed(`users/${bot}`, { displayName: "Bot", synthetic: true, crewId: "botcrew" });
    seed("users/mom", { displayName: "Mom", crewId: "realcrew" });
    // A deleted bot, found only through its inbox
    await recordSyntheticDelivery("synthbot-gone", { channel: "push", label: "old" }, old.toDate());

    for (const [uid, tag] of [[bot, "b"], ["mom", "r"]] as const) {
      seed(`timeline_entries/${tag}-old`, { userId: uid, timestamp: old, type: "checkIn" });
      seed(`timeline_entries/${tag}-new`, { userId: uid, timestamp: recent, type: "checkIn" });
      seed(`checkins/${tag}-old`, { userId: uid, timestamp: old });
      seed(`checkins/${tag}-new`, { userId: uid, timestamp: recent });
      seed(`trips/${tag}-old`, { userId: uid, startTime: old, status: "completed" });
      seed(`trips/${tag}-old/points/p1`, { latitude: 1, longitude: 2 });
      seed(`trips/${tag}-new`, { userId: uid, startTime: recent, status: "recording" });
      seed(`sos_events/${tag}-old-resolved`, { protectedPersonId: uid, triggeredAt: old, resolvedAt: recent });
      seed(`sos_events/${tag}-old-open`, { protectedPersonId: uid, triggeredAt: old, resolvedAt: null });
      seed(`home_timers/${uid}`, { userId: uid, status: "dismissed", createdAt: old });
    }
    seed("crews/botcrew", { ownerId: bot, memberIds: [bot, "synthbot-sh-rider-2"] });
    seed("crews/botcrew/cautions/c-old", { userId: bot, createdAt: old });
    seed("crews/botcrew/cautions/c-new", { userId: bot, createdAt: recent });
    seed("crews/realcrew", { ownerId: "mom", memberIds: ["mom"] });
    seed("crews/realcrew/cautions/c-old", { userId: "mom", createdAt: old });
    await recordSyntheticDelivery(bot, { channel: "push", label: "old" }, old.toDate());
    await recordSyntheticDelivery(bot, { channel: "push", label: "new" }, recent.toDate());

    const counts = await purgeSyntheticData(now);

    expect(counts).toMatchObject({
      bots: 2, synthetic_inbox: 2, timeline_entries: 1, checkins: 1, trips: 1, sos_events: 1, home_timers: 1, cautions: 1,
    });
    // Bot: old gone, recent and still-open kept
    expect(readDoc("timeline_entries/b-old")).toBeUndefined();
    expect(readDoc("timeline_entries/b-new")).toBeDefined();
    expect(readDoc("checkins/b-old")).toBeUndefined();
    expect(readDoc("trips/b-old")).toBeUndefined();
    expect(readDoc("trips/b-old/points/p1")).toBeUndefined();
    expect(readDoc("trips/b-new")).toBeDefined();
    expect(readDoc("sos_events/b-old-resolved")).toBeUndefined();
    expect(readDoc("sos_events/b-old-open")).toBeDefined();
    expect(readDoc(`home_timers/${bot}`)).toBeUndefined();
    expect(readDoc("crews/botcrew/cautions/c-old")).toBeUndefined();
    expect(readDoc("crews/botcrew/cautions/c-new")).toBeDefined();
    expect(inbox(bot).map((i) => i.label)).toEqual(["new"]);
    expect(inbox("synthbot-gone")).toEqual([]);
    // Real user: every document still there
    for (const p of ["timeline_entries/r-old", "timeline_entries/r-new", "checkins/r-old", "checkins/r-new", "trips/r-old",
      "trips/r-old/points/p1", "trips/r-new", "sos_events/r-old-resolved", "sos_events/r-old-open", "home_timers/mom",
      "crews/realcrew/cautions/c-old", "users/mom"]) {
      expect(readDoc(p)).toBeDefined();
    }
    expect(readDoc(`users/${bot}`)).toBeDefined(); // accounts stay
  });
});

// ---------------------------------------------------------------------------
// Review fixes (2026-12-04): sign-in boundary, kill switch at sign-in, purge budget,
// partner organisations, sender-side isolation over a deliberately mixed link
// ---------------------------------------------------------------------------

describe("sign-in: custom tokens are for bots only, bots only come from custom tokens", () => {
  const authApp = express();
  authApp.use(express.json());
  authApp.use("/v1/auth", require("../routes/auth").default);
  const post = (path: string, body: object) => request(authApp).post(`/v1/auth${path}`).send(body);
  const signupBody = (idToken: string) => ({ idToken, displayName: "X", role: "protected", countryCode: "CN" });

  /** Production path: admin.auth().verifyIdToken (fakeAdmin) answers these claims */
  function verified(uid: string, provider: string, phone?: string): string {
    const token = `idt-${provider}-${uid}`;
    validTokens.set(token, { uid, firebase: { sign_in_provider: provider }, ...(phone ? { phone_number: phone } : {}) });
    return token;
  }
  /** Emulator path: the payload is decoded without verification */
  function emulatorToken(uid: string, provider?: string): string {
    const payload = { user_id: uid, sub: uid, ...(provider ? { firebase: { sign_in_provider: provider } } : {}) };
    return `e30.${Buffer.from(JSON.stringify(payload)).toString("base64")}.sig`;
  }
  const refreshTokenFor = (uid: string) =>
    jwt.sign({ uid, type: "refresh" }, require("../services/session").getJwtSecret(), { expiresIn: "1h" });

  afterEach(() => { delete process.env.FUNCTIONS_EMULATOR; });

  it("a custom token for a real uid is refused at login and signup (401); nothing is created", async () => {
    seed("users/mom", { displayName: "Mom", role: "protected", phone: "+8613800000001" });
    const login = await post("/login", { idToken: verified("mom", "custom") });
    expect(login.status).toBe(401);
    expect(login.body.accessToken).toBeUndefined();
    const signup = await post("/signup", signupBody(verified("stranger", "custom")));
    expect(signup.status).toBe(401);
    expect(readDoc("users/stranger")).toBeUndefined();
    // The same people by phone: unchanged
    expect((await post("/login", { idToken: verified("mom", "phone", "+8613800000001") })).status).toBe(200);
    expect((await post("/signup", signupBody(verified("stranger", "phone", "+8613800000002")))).status).toBe(201);
  });

  it("a bot signs up and logs in with its custom token; its account is tagged", async () => {
    const token = verified("synthbot-sh-person-9", "custom");
    const signup = await post("/signup", signupBody(token));
    expect(signup.status).toBe(201);
    expect(readDoc("users/synthbot-sh-person-9")).toMatchObject({ synthetic: true, phone: "" });
    expect((await post("/login", { idToken: token })).status).toBe(200);
  });

  it("a synthbot- uid from any other sign-in (phone, unknown) is refused; no account", async () => {
    for (const provider of ["phone", "password", "anonymous"]) {
      const res = await post("/signup", signupBody(verified(`synthbot-${provider}`, provider, "+15005550001")));
      expect(res.status).toBe(401);
      expect(readDoc(`users/synthbot-${provider}`)).toBeUndefined();
    }
    seed("users/synthbot-existing", { displayName: "Bot", synthetic: true });
    expect((await post("/login", { idToken: verified("synthbot-existing", "phone") })).status).toBe(401);
    // A token without any provider claim cannot make a bot either
    validTokens.set("bare", "synthbot-bare");
    expect((await post("/signup", signupBody("bare"))).status).toBe(401);
  });

  it("emulator mode checks the same claim", async () => {
    process.env.FUNCTIONS_EMULATOR = "true";
    seed("users/mom", { displayName: "Mom", role: "protected" });
    expect((await post("/login", { idToken: emulatorToken("mom", "custom") })).status).toBe(401);
    expect((await post("/login", { idToken: emulatorToken("mom", "phone") })).status).toBe(200);
    expect((await post("/signup", signupBody(emulatorToken("synthbot-e", "phone")))).status).toBe(401);
    expect((await post("/signup", signupBody(emulatorToken("synthbot-e")))).status).toBe(401);
    expect((await post("/signup", signupBody(emulatorToken("synthbot-e", "custom")))).status).toBe(201);
  });

  it("link-phone with a custom token is refused too", async () => {
    seed("users/mom", { displayName: "Mom", role: "protected" });
    const access = require("../services/session").generateTokens("mom").accessToken;
    const res = await request(authApp).post("/v1/auth/link-phone").set("Authorization", `Bearer ${access}`)
      .send({ idToken: verified("mom", "custom") });
    expect(res.status).toBe(400);
    expect(readDoc("users/mom")!.phone).toBeUndefined();
  });

  it("kill switch: SYNTHETICS_ENABLED=false blocks bot signup, login and refresh (403), never real users", async () => {
    seed("users/synthbot-a", { displayName: "Bot", role: "protected", synthetic: true });
    seed("users/mom", { displayName: "Mom", role: "protected", phone: "+8613800000001" });
    process.env.SYNTHETICS_ENABLED = "false";
    for (const res of [
      await post("/signup", signupBody(verified("synthbot-new", "custom"))),
      await post("/login", { idToken: verified("synthbot-a", "custom") }),
      await post("/refresh", { refreshToken: refreshTokenFor("synthbot-a") }),
    ]) {
      expect(res.status).toBe(403);
      expect(res.body.code).toBe("SYNTHETICS_DISABLED");
      expect(res.body.accessToken).toBeUndefined();
    }
    expect(readDoc("users/synthbot-new")).toBeUndefined();
    expect((await post("/login", { idToken: verified("mom", "phone", "+8613800000001") })).status).toBe(200);
    expect((await post("/refresh", { refreshToken: refreshTokenFor("mom") })).status).toBe(200);
    delete process.env.SYNTHETICS_ENABLED;
    expect((await post("/refresh", { refreshToken: refreshTokenFor("synthbot-a") })).status).toBe(200);
  });
});

describe("ttlCleanup: the bots' purge runs last, on its own time budget", () => {
  function spySteps(order: string[]) {
    const step = (name: string, value: unknown = 0) => async () => { order.push(name); return value as never; };
    jest.spyOn(accountDataModule, "applyBigQueryRetention").mockImplementation(step("bq retention"));
    jest.spyOn(accountDataModule, "applyFirestoreRetention").mockImplementation(step("firestore retention"));
    jest.spyOn(accountDataModule, "applyPlaceVisitRetention").mockImplementation(step("place visits"));
    jest.spyOn(accountDataModule, "cleanupAutoTripRequests").mockImplementation(step("auto trips"));
    jest.spyOn(accountDataModule, "processPendingDeletions").mockImplementation(step("erasures"));
    jest.spyOn(rateLimitModule, "cleanupRateLimits").mockImplementation(step("rate limits"));
    jest.spyOn(storageModule, "cleanupExpiredEvidence").mockImplementation(step("evidence files"));
    return jest.spyOn(syntheticModule, "purgeSyntheticData").mockImplementation(step("synthetic purge", {}));
  }

  it("after every real-user step, with a deadline of at most the budget", async () => {
    const order: string[] = [];
    const purge = spySteps(order);
    const t0 = 1_800_000_000_000;
    await runTtlCleanup(() => t0);
    expect(order[order.length - 1]).toBe("synthetic purge");
    expect(order.indexOf("evidence files")).toBeLessThan(order.indexOf("synthetic purge"));
    expect(order.indexOf("erasures")).toBeLessThan(order.indexOf("synthetic purge"));
    expect(purge).toHaveBeenCalledTimes(1);
    expect(purge.mock.calls[0][1]).toMatchObject({ deadlineMs: t0 + SYNTHETIC_PURGE_BUDGET_MS });
  });

  it("never past the function's timeout; skipped when no time is left", async () => {
    const t0 = 1_800_000_000_000;
    const end = t0 + TTL_TIMEOUT_SECONDS * 1000 - TTL_SAFETY_MARGIN_MS;
    expect(syntheticPurgeDeadline(t0, t0 + 480_000)).toBe(end);
    expect(syntheticPurgeDeadline(t0, t0 + 1000)).toBe(t0 + 1000 + SYNTHETIC_PURGE_BUDGET_MS);

    const order: string[] = [];
    const purge = spySteps(order);
    let calls = 0;
    // The real-user steps took 520 s
    await runTtlCleanup(() => (calls++ === 0 ? t0 : t0 + 520_000));
    expect(order).toContain("evidence files");
    expect(purge).not.toHaveBeenCalled();
  });

  it("purgeSyntheticData stops when its budget runs out and the next run finishes", async () => {
    const now = new Date("2026-12-04T03:00:00Z");
    const old = ts(new Date(now.getTime() - SYNTHETIC_RETENTION_MS - 3600_000));
    const bots = ["synthbot-1", "synthbot-2", "synthbot-3", "synthbot-4"];
    for (const b of bots) {
      seed(`users/${b}`, { displayName: b, synthetic: true });
      seed(`checkins/${b}-old`, { userId: b, timestamp: old });
    }
    seed("checkins/mom-old", { userId: "mom", timestamp: old });
    let t = 0;
    const clock = () => (t += 1000);

    const first = await purgeSyntheticData(now, { deadlineMs: 3000, clock });
    expect(first.stoppedEarly).toBe(1);
    expect(first.botsDone).toBeLessThan(bots.length);
    const left = bots.filter((b) => readDoc(`checkins/${b}-old`)).length;
    expect(left).toBeGreaterThan(0);

    const second = await purgeSyntheticData(now);
    expect(second.stoppedEarly).toBe(0);
    expect(second.botsDone).toBe(bots.length);
    for (const b of bots) expect(readDoc(`checkins/${b}-old`)).toBeUndefined();
    expect(readDoc("checkins/mom-old")).toBeDefined();
  });
});

describe("partner organisations: bots only join bot partners", () => {
  beforeEach(() => {
    for (const u of ["sarah", "mom", "synthbot-g", "synthbot-p"]) seed(`users/${u}`, { displayName: u, role: "guardian" });
    seed("organizations/realorg", { name: "Riders Union", adminIds: ["sarah"], memberCount: 0 });
    seed("partner_codes/REALCD", { orgId: "realorg" });
    seed("organizations/botorg", { name: "SYNTH Union", adminIds: ["synthbot-g"], memberCount: 0 });
    seed("partner_codes/BOTSYN", { orgId: "botorg" });
  });

  it("preview and join answer 404 across the boundary; same-world joins work", async () => {
    expect((await as("mom").get("/v1/org/partner/BOTSYN")).status).toBe(404);
    expect((await as("synthbot-p").get("/v1/org/partner/REALCD")).status).toBe(404);
    expect((await as("mom").post("/v1/org/partner/BOTSYN/join", { shareStats: true })).status).toBe(404);
    expect((await as("synthbot-p").post("/v1/org/partner/REALCD/join", { shareStats: true })).status).toBe(404);
    expect(listDocs("org_members")).toEqual([]);
    expect(readDoc("users/mom")!.riderProfile).toBeUndefined();

    expect((await as("mom").get("/v1/org/partner/REALCD")).body).toEqual({ name: "Riders Union" });
    expect((await as("synthbot-p").get("/v1/org/partner/BOTSYN")).body).toEqual({ name: "SYNTH Union" });
    expect((await as("mom").post("/v1/org/partner/REALCD/join", { shareStats: true })).status).toBe(200);
    expect((await as("synthbot-p").post("/v1/org/partner/BOTSYN/join", { shareStats: true })).status).toBe(200);
    expect(listDocs("org_members").map((d) => d.id).sort()).toEqual(["botorg_synthbot-p", "realorg_mom"]);
  });

  it("an organisation a bot creates is tagged (and so is a bot org)", async () => {
    const r = await as("synthbot-g").post("/v1/org", { name: "SYNTH Riders", type: "rider_union" });
    expect(r.status).toBe(201);
    expect(readDoc(`organizations/${r.body.orgId}`)!.synthetic).toBe(true);
    const real = await as("sarah").post("/v1/org", { name: "Real Riders", type: "rider_union" });
    expect("synthetic" in readDoc(`organizations/${real.body.orgId}`)!).toBe(false);
  });

  it("a bot planted in a real partner never shows in its rider totals (shifts, SOS)", async () => {
    const recent = ts(new Date(Date.now() - 3600_000));
    seed("org_members/realorg_mom", { orgId: "realorg", userId: "mom", role: "rider", shareStats: true });
    // Deliberately mixed: a bot rider in the real partner
    seed("org_members/realorg_synthbot-p", { orgId: "realorg", userId: "synthbot-p", role: "rider", shareStats: true });
    seed("users/synthbot-p", { displayName: "Bot", riderOnShift: true, riderProfile: { lastShiftAt: recent } });
    seed("sos_events/bot-sos", { protectedPersonId: "synthbot-p", triggeredAt: recent, resolvedAt: null });
    seed("users/mom", { displayName: "Mom", riderOnShift: false });

    const stats = await as("sarah").get("/v1/org/riders");
    expect(stats.status).toBe(200);
    expect(stats.body).toMatchObject({ riders: 1, notCounted: 0, activeLast7d: 0, onShiftNow: 0, sosLast30d: 0 });
  });
});

describe("sender-side isolation over a deliberately mixed link", () => {
  // Same-world links plus two that must never exist (planted directly): a bot that
  // guards a real person, and a real guardian of a bot. Plus one crew with both.
  const REAL_G = "sarah", REAL_P = "mom", BOT_G = "synthbot-g", BOT_P = "synthbot-p";
  const everyone = [REAL_G, REAL_P, BOT_G, BOT_P];
  const phones: Record<string, string> = { sarah: "+14165550101", mom: "+8613800000001", "synthbot-g": "+15005550002", "synthbot-p": "+15005550001" };

  beforeEach(() => {
    for (const u of everyone) {
      seed(`users/${u}`, {
        displayName: u, role: u.endsWith("g") || u === REAL_G ? "guardian" : "protected", phone: phones[u],
        locale: "en", timeZone: "Asia/Shanghai", crewId: "mixed", riderOnShift: true,
        ...(isSyntheticUid(u) ? { synthetic: true } : {}),
      });
      seed(`device_tokens/d_${u}`, { userId: u, token: tokenOf(u) });
    }
    for (const [g, p] of [[REAL_G, REAL_P], [BOT_G, BOT_P], [BOT_G, REAL_P], [REAL_G, BOT_P]]) {
      seed(`guardian_links/${g}_${p}`, { guardianId: g, protectedPersonId: p, status: "active" });
    }
    seed("crews/mixed", { name: "Mixed", ownerId: REAL_P, memberIds: everyone, inviteCode: "MIXED123" });
  });

  /** Everything that left the backend, per world */
  const delivered = () => ({
    apns: apnsTokens(),
    sms: twilioSms.map((m) => m.to),
    calls: twilioCalls.map((c) => c.to),
    inboxOwners: listDocs("synthetic_inbox").map((d) => d.id).sort(),
  });
  function expectRealOnlyReached(d: ReturnType<typeof delivered>) {
    for (const u of [BOT_G, BOT_P]) {
      expect(d.apns).not.toContain(tokenOf(u));
      expect(d.sms).not.toContain(phones[u]);
      expect(d.calls).not.toContain(phones[u]);
    }
    expect(d.inboxOwners).toEqual([]);
  }
  function expectBotsOnlyReached(d: ReturnType<typeof delivered>) {
    expect(d.apns).toEqual([]);
    expect(d.sms).toEqual([]);
    expect(d.calls).toEqual([]);
    expect(d.inboxOwners.every(isSyntheticUid)).toBe(true);
  }

  it("SOS: the full escalation and the crew alert stay in the actor's world", async () => {
    const real = await createSOSEvent({ personId: REAL_P, triggerMethod: "longPress", latitude: 31.2, longitude: 121.4 });
    const t0 = readDoc(`sos_events/${real.sosEventId}`)!.triggeredAt.toMillis();
    for (const p of ESCALATION_PLAN) await advanceEscalation(real.sosEventId, new Date(t0 + p.offsetMs + 1000));
    expect(await alertCrewOfSOS(real.sosEventId, readDoc(`sos_events/${real.sosEventId}`)!)).toBe(1);
    const fromReal = delivered();
    expectRealOnlyReached(fromReal);
    expect(new Set(fromReal.apns)).toEqual(new Set([tokenOf(REAL_G)]));
    expect(fromReal.calls).toEqual([phones.sarah, phones.sarah, phones.sarah]);
    expect(readDoc(`sos_events/${real.sosEventId}`)!.crewNotified).toEqual([REAL_G]);
    const realLog = readDoc(`sos_events/${real.sosEventId}`)!.escalationLog as { targetId: string }[];
    expect(realLog.map((e) => e.targetId).filter(isSyntheticUid)).toEqual([]);

    sentMessages.length = 0; twilioSms.length = 0; twilioCalls.length = 0;
    const bot = await createSOSEvent({ personId: BOT_P, triggerMethod: "synthetic-drill", latitude: 31.2, longitude: 121.4 });
    const b0 = readDoc(`sos_events/${bot.sosEventId}`)!.triggeredAt.toMillis();
    for (const p of ESCALATION_PLAN) await advanceEscalation(bot.sosEventId, new Date(b0 + p.offsetMs + 1000));
    expect(await alertCrewOfSOS(bot.sosEventId, readDoc(`sos_events/${bot.sosEventId}`)!)).toBe(1);
    const fromBot = delivered();
    expectBotsOnlyReached(fromBot);
    expect(fromBot.inboxOwners).toEqual([BOT_G]);
    expect(readDoc(`sos_events/${bot.sosEventId}`)!.crewNotified).toEqual([BOT_G]);
    // Nothing about the real SOS ever reached a bot inbox
    expect(JSON.stringify(listDocs(`synthetic_inbox/${BOT_G}/items`))).not.toContain(real.sosEventId);
  });

  it("SOS: a real person whose only guardian is a bot goes to her emergency contacts", async () => {
    seed("users/dad", { displayName: "Dad", phone: "", locale: "en" });
    seed(`guardian_links/${BOT_G}_dad`, { guardianId: BOT_G, protectedPersonId: "dad", status: "active" });
    seed("emergency_contacts/dad", { contacts: [{ id: "c1", phone: "+8613800000078" }] });
    const sos = await createSOSEvent({ personId: "dad", triggerMethod: "longPress" });
    await advanceEscalation(sos.sosEventId, new Date(Date.now() + 1000));
    expect(twilioSms.map((m) => m.to)).toEqual(["+8613800000078"]);
    expect(listDocs("synthetic_inbox")).toEqual([]);
    expect(readDoc(`sos_events/${sos.sosEventId}`)!.noGuardians).toBe(true);
  });

  it("SOS: a bot cannot acknowledge or resolve a real SOS, nor a real guardian a bot's", async () => {
    const real = await createSOSEvent({ personId: REAL_P, triggerMethod: "longPress" });
    const bot = await createSOSEvent({ personId: BOT_P, triggerMethod: "synthetic-drill" });
    expect((await acknowledgeSOS(real.sosEventId, BOT_G, "app")).status).toBe("forbidden");
    expect((await acknowledgeSOS(bot.sosEventId, REAL_G, "app")).status).toBe("forbidden");
    expect((await as(BOT_G).post("/v1/sos/resolve", { sosEventId: real.sosEventId, resolution: "guardianConfirmedSafe" })).status).toBe(403);
    expect((await as(REAL_G).post("/v1/sos/resolve", { sosEventId: bot.sosEventId, resolution: "guardianConfirmedSafe" })).status).toBe(403);
    expect(readDoc(`sos_events/${real.sosEventId}`)!.resolvedAt).toBeNull();
    expect(readDoc(`sos_events/${real.sosEventId}`)!.acknowledgedBy ?? null).toBeNull();
    // Same world still works
    expect((await acknowledgeSOS(real.sosEventId, REAL_G, "app")).status).toBe("acknowledged");
  });

  it("SOS ended by the person: the 'safe' notice stays in her world", async () => {
    const real = await createSOSEvent({ personId: REAL_P, triggerMethod: "longPress" });
    const bot = await createSOSEvent({ personId: BOT_P, triggerMethod: "synthetic-drill" });
    sentMessages.length = 0;
    expect((await as(REAL_P).post("/v1/sos/resolve", { sosEventId: real.sosEventId, resolution: "protectedCancelled" })).status).toBe(200);
    expectRealOnlyReached(delivered());
    expect((await as(BOT_P).post("/v1/sos/resolve", { sosEventId: bot.sosEventId, resolution: "protectedCancelled" })).status).toBe(200);
    expect(apnsTokens().filter((t) => t !== tokenOf(REAL_G))).toEqual([]);
    expect(listDocs("synthetic_inbox").map((d) => d.id)).toEqual([BOT_G]);
  });

  it("check-in, home timer, arrival and tag separation: guardians of the actor's world only", async () => {
    const deadline = new Date(Date.now() + 3600_000).toISOString();
    for (const actor of [REAL_P, BOT_P]) {
      expect((await as(actor).post("/v1/checkin", { userId: actor, note: "ok" })).status).toBe(200);
      expect((await as(actor).post("/v1/home-timer", { deadline, label: "home" })).status).toBe(201);
      expect((await as(actor).post("/v1/home-timer/dismiss")).status).toBe(200);
      expect((await as(actor).post("/v1/home-timer", { deadline, label: "home" })).status).toBe(201);
      // The app expires it when its countdown reaches 0 (not before the deadline)
      seed(`home_timers/${actor}`, { ...readDoc(`home_timers/${actor}`)!, deadline: ts(new Date(Date.now() - 60_000)) });
      expect((await as(actor).post("/v1/home-timer/expire", { destination: "Home" })).status).toBe(200);
      expect((await as(actor).post("/v1/arrival-report", { placeName: "Home" })).status).toBe(201);
      expect((await as(actor).post("/v1/device/ble-separation", { tagName: "Keys" })).status).toBe(200);
      const d = delivered();
      if (actor === REAL_P) {
        expectRealOnlyReached(d);
        expect(d.apns.length).toBe(5);
        expect(new Set(d.apns)).toEqual(new Set([tokenOf(REAL_G)]));
      } else {
        expectBotsOnlyReached(d);
        expect(inbox(BOT_G).map((i) => i.data?.action ?? i.data?.type)).toEqual(
          ["checkin_safe", "home_timer_dismissed", "home_timer_expired", "arrival_report", "ble_separation"]);
      }
      sentMessages.length = 0;
    }
  });

  it("scheduled jobs (check-in overdue, home timer overdue, silent alarm): the actor's world only", async () => {
    const { checkCheckinOverdue } = require("../scheduled/checkinOverdue");
    const { checkHomeTimerExpiry } = require("../scheduled/homeTimerCheck");
    const { checkSilentAlarms } = require("../scheduled/silentAlarmCheck");
    const longAgo = ts(new Date(Date.now() - 30 * 24 * 3600_000));
    const justNow = ts(new Date());
    const lapsed = ts(new Date(Date.now() - 60_000));
    const closed = new Date(Date.now() - 31 * 60_000); // a check-in window that just closed
    const run = async (actor: string, other: string) => {
      seed(`users/${actor}`, { ...readDoc(`users/${actor}`)!, createdAt: longAgo });
      // The jobs read only what is due (services/dueAt.ts)
      seed(`user_telemetry/${actor}`, { ...(readDoc(`user_telemetry/${actor}`) ?? {}), checkinOverdueAt: lapsed });
      seed(`checkins/${other}-fresh`, { userId: other, timestamp: justNow });
      seed(`home_timers/${actor}`, { userId: actor, status: "active", deadline: lapsed, label: "home", createdAt: longAgo });
      seed(`silent_alarm_schedules/${actor}`, {
        enabled: true, timeZone: "UTC", times: [{ hour: closed.getUTCHours(), minute: closed.getUTCMinutes() }],
        windowMinutes: 30, gracePeriodMisses: 3, consecutiveMisses: 2,
        nextWindowCloseAt: ts(new Date(closed.getTime() + 30 * 60_000)),
      });
      for (const job of [checkCheckinOverdue, checkHomeTimerExpiry, checkSilentAlarms]) await job.run({}, {});
      for (const p of [`home_timers/${actor}`, `silent_alarm_schedules/${actor}`]) seed(p, { ...readDoc(p)!, status: "done", enabled: false });
    };

    await run(REAL_P, BOT_P);
    const fromReal = delivered();
    expectRealOnlyReached(fromReal);
    expect(fromReal.apns.length).toBeGreaterThanOrEqual(3);

    sentMessages.length = 0; twilioSms.length = 0;
    seed(`checkins/${REAL_P}-fresh`, { userId: REAL_P, timestamp: justNow });
    await run(BOT_P, REAL_P);
    expectBotsOnlyReached(delivered());
    expect(inbox(BOT_G).map((i) => i.data?.action)).toEqual(
      expect.arrayContaining(["home_timer_expired", "silent_alarm_escalation"]));
  });

  it("heartbeat missing: guardians of the actor's world only", async () => {
    const stale = ts(new Date(Date.now() - 6 * 3600_000));
    for (const u of [REAL_P, BOT_P]) seed(`user_telemetry/${u}`, { lastHeartbeat: stale });
    expect(await checkUser(REAL_P, "Mom")).toBe(true);
    expectRealOnlyReached(delivered());
    sentMessages.length = 0;
    expect(await checkUser(BOT_P, "Bot")).toBe(true);
    expectBotsOnlyReached(delivered());
    expect(listDocs("synthetic_inbox").map((d) => d.id)).toEqual([BOT_G]);
  });

  it("rider shifts: overdue, 'still OK?' missed and crash reports skip the other world's watchers", async () => {
    const now = new Date();
    const past = ts(new Date(now.getTime() - 3600_000));
    for (const u of [REAL_P, BOT_P]) {
      seed(`rider_shifts/${u}`, {
        crewId: "mixed", startedAt: past, plannedEnd: past, checkDueAt: past, overdueAlerted: false,
        watcherIds: everyone.filter((w) => w !== u),
        stillOk: { everyMin: 60, fromHour: 0, toHour: 0, nextAt: past, sentAt: ts(new Date(now.getTime() - 20 * 60_000)) },
      });
    }
    // Only the real rider's shift is due first
    const botShift = readDoc(`rider_shifts/${BOT_P}`)!;
    seed(`rider_shifts/${BOT_P}`, { ...botShift, checkDueAt: ts(new Date(now.getTime() + 3600_000)), stillOk: null });
    expect(await checkOverdueShifts(now)).toBe(1);
    expect(await checkStillOk(now)).toBe(1);
    expect((await reportCrash(REAL_P, { clientEventId: "crash-real-0001", hurt: false, notifyCrew: true })).notified).toBe(1);
    expectRealOnlyReached(delivered());
    expect(new Set(apnsTokens())).toEqual(new Set([tokenOf(REAL_G)]));

    sentMessages.length = 0;
    seed(`rider_shifts/${BOT_P}`, botShift);
    expect(await checkOverdueShifts(now)).toBe(1);
    expect(await checkStillOk(now)).toBe(1);
    expect((await reportCrash(BOT_P, { clientEventId: "crash-bot-00001", hurt: false, notifyCrew: true })).notified).toBe(1);
    expectBotsOnlyReached(delivered());
    expect(listDocs("synthetic_inbox").map((d) => d.id)).toEqual([BOT_G]);
  });

  it("crew: a mixed crew's SOS screen, answers and watch-back stay in one world", async () => {
    const real = await createSOSEvent({ personId: REAL_P, triggerMethod: "longPress" });
    const alertsForBot = await as(BOT_G).get("/v1/crew/alerts");
    expect(JSON.stringify(alertsForBot.body)).not.toContain(real.sosEventId);
    expect((await as(BOT_G).post("/v1/crew/respond", { sosEventId: real.sosEventId, response: "going" })).status).toBe(403);
    seed(`users/${REAL_P}`, { ...readDoc(`users/${REAL_P}`)!, riderWatchers: [BOT_G] });
    expect((await as(REAL_P).post("/v1/crew/watch-back", { memberId: BOT_G })).status).toBe(403);
    expect(listDocs("synthetic_inbox")).toEqual([]);
  });

  it("family watch-back is never offered or requested across the boundary", async () => {
    expect((await as(REAL_P).post("/v1/watch-back/request", { guardianId: BOT_G })).status).toBe(403);
    expect((await as(BOT_G).post("/v1/watch-back/offer", { personId: REAL_P })).status).toBe(403);
    expect(readDoc(`guardian_links/${REAL_P}_${BOT_G}`)).toBeUndefined();
    expect(listDocs("synthetic_inbox")).toEqual([]);
    expect(apnsTokens()).toEqual([]);
  });
});
