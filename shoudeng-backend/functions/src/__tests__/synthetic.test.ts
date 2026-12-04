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
  sendSOSSms, sendEmergencyContactSms, sendCheckinReminderSms, __setSmsClientForTests,
} from "../services/sms";
import { initiateVoiceCall, __setTwilioClientForTests } from "../services/twilio";
import { createSOSEvent } from "../services/sosTrigger";
import { advanceEscalation, ESCALATION_PLAN } from "../services/escalation";
import { riderFunnel } from "../services/riderProfile";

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

    expect(real).toEqual({ successCount: 1, failureCount: 0, allFailed: false });
    expect(bot).toEqual({ successCount: 1, failureCount: 0, allFailed: false });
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
    // Older call shape (no user): unchanged
    expect(await sendEmergencyContactSms("+8613800000010", "Mom", "zh")).toBe(true);

    const realCall = await initiateVoiceCall("sarah", "sos-real", "Mom", { round: 1, isLastRound: false });
    const botCall = await initiateVoiceCall("synthbot-sh-guardian-1", "sos-bot", "Bot", { round: 2, isLastRound: false });

    expect(twilioSms.map((m) => m.to)).toEqual([phoneOf.sarah, phoneOf.kevin, "+8613800000009", "+8613800000010"]);
    expect(realCall).toBe("CA1");
    expect(twilioCalls.map((c) => c.to)).toEqual([phoneOf.sarah]);
    expect(readDoc("voice_calls/CA1")).toMatchObject({ sosEventId: "sos-real", guardianId: "sarah" });

    expect(botCall).toBeNull();
    expect(listDocs("voice_calls").map((d) => d.id)).toEqual(["CA1"]);
    expect(inbox("synthbot-sh-guardian-1").map((i) => [i.channel, i.label])).toEqual([["sms", "sos_sms"], ["voice", "voice_round_2"]]);
    expect(inbox("synthbot-pa-guardian-1").map((i) => [i.channel, i.label])).toEqual([["sms", "checkin_sms"]]);
    expect(inbox("synthbot-sh-person-1").map((i) => [i.channel, i.label])).toEqual([["sms", "contact_sms"]]);
    // Share links are secrets: only whether there was one
    expect(JSON.stringify(listDocs("synthetic_inbox/synthbot-sh-guardian-1/items"))).not.toContain("SECRET");
    expect(JSON.stringify(listDocs("synthetic_inbox/synthbot-sh-person-1/items"))).not.toContain("SECRET");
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
