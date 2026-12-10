/**
 * Data accuracy and labeling (gt-datafix audit, 2026-12-08):
 *  1. a silent SOS is stored as silent, and nothing about it reaches the person's phone
 *  2. battery level / state are validated
 *  3. every bot-generated doc carries `synthetic: true` (real users unchanged)
 *  4. check-ins say where they came from (manual / arrival)
 *  5. timeline entries carry structured params (no raw enum text needed on the phone)
 *  6. vehicle exit confidence survives; safe-zone radius under both names
 *  8. check-in push time in the guardian's zone
 *  9. awake-hours check-in status, zone-less timestamps, trigger methods, NaN distances
 *
 * Real Express app on the in-memory Firestore, real push payloads (fake APNs).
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

import * as fs from "fs";
import * as path from "path";
import request from "supertest";
import { resetFakeAdmin, seed, readDoc, listDocs, sentMessages, tokenFor, ts } from "./helpers/fakeAdmin";
import { __resetMemoryRateLimits } from "../middleware/rateLimit";
import { acknowledgeSOS } from "../services/escalation";
import { cleanBatteryLevel, cleanBatteryState } from "../services/deviceFields";
import { cleanTriggerMethod, parseClientTriggeredAt } from "../services/sosTrigger";
import { isSilentSOS, sosHiddenFromPerson, sosShownToSelf, withoutPlaces, GUARDIANS_ONLY } from "../services/timelinePrivacy";
import { pushClockTime } from "../services/pushTime";
import { computeSafetyStatus } from "../routes/guardian";
import { parseDate, parseSOSVehicleExit, sosVehicleExitOut } from "../services/autoTrips";
import { fetchGdacs, fetchEarthquakes, fetchTraffic, clearGdacsCache } from "../services/nearbyAlerts";
import { timelineEntry } from "../services/timelineEntry";
import { expectMatchesFixture } from "./helpers/contractFixtures";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { app } = require("../app");
const auth = (uid: string) => ({ Authorization: `Bearer ${tokenFor(uid)}` });
const pushTo = (token: string) => sentMessages.filter((m) => m.token === token);

const BOT = "synthbot-gt-person-1";
const BOT_G = "synthbot-gt-guardian-1";

function seedFamily() {
  seed("users/mom", { displayName: "Mom", role: "protected", locale: "en", timeZone: "Asia/Shanghai", trialExempt: true });
  seed("users/sarah", { displayName: "Sarah", role: "guardian", locale: "en", timeZone: "America/Toronto" });
  seed("users/kevin", { displayName: "Kevin", role: "guardian", locale: "en", timeZone: "Asia/Shanghai" });
  seed("guardian_links/sarah_mom", { guardianId: "sarah", protectedPersonId: "mom", status: "active" });
  seed("guardian_links/kevin_mom", { guardianId: "kevin", protectedPersonId: "mom", status: "active" });
  seed("device_tokens/t_mom", { userId: "mom", token: "tok-mom" });
  seed("device_tokens/t_sarah", { userId: "sarah", token: "tok-sarah" });
  seed("device_tokens/t_kevin", { userId: "kevin", token: "tok-kevin" });
  seed(`users/${BOT}`, { displayName: "Bot", role: "protected", locale: "en", synthetic: true, trialExempt: true, autoTrips: { enabled: true } });
  seed(`users/${BOT_G}`, { displayName: "BotG", role: "guardian", locale: "en", synthetic: true });
  seed(`guardian_links/${BOT_G}_${BOT}`, { guardianId: BOT_G, protectedPersonId: BOT, status: "active" });
}

beforeEach(() => {
  resetFakeAdmin();
  __resetMemoryRateLimits();
  sentMessages.length = 0;
  jest.clearAllMocks();
  seedFamily();
});

const trigger = (body: Record<string, unknown>) =>
  request(app).post("/v1/sos/trigger").set(auth("mom")).send({ protectedPersonId: "mom", ...body });

// ---------------------------------------------------------------------------
// 1. Silent SOS
// ---------------------------------------------------------------------------

describe("silent SOS", () => {
  it("stores silent (flag or silent method), a distinct method, and a guardians-only entry", async () => {
    const r = await trigger({ triggerMethod: "lockScreenSilent", silent: true, batteryLevel: 0.55 });
    expect(r.status).toBe(201);
    const d = readDoc(`sos_events/${r.body.sosEventId}`)!;
    expect(d.silent).toBe(true);
    expect(d.triggerMethod).toBe("lockScreenSilent");
    const entry = listDocs("timeline_entries").map((x) => x.data).find((e) => e.type === "sosTriggered")!;
    expect(entry.audience).toBe(GUARDIANS_ONLY);
    expect(entry.params).toEqual({ method: "lockScreenSilent", silent: "true" });
  });

  it("an older app that sends only the silent method is still silent", async () => {
    const r = await trigger({ triggerMethod: "fakeCall" });
    expect(readDoc(`sos_events/${r.body.sosEventId}`)!.silent).toBe(true);
  });

  it("an ordinary SOS is stored silent: false", async () => {
    const r = await trigger({ triggerMethod: "longPress" });
    expect(readDoc(`sos_events/${r.body.sosEventId}`)!.silent).toBe(false);
  });

  it("acknowledge: guardians are told, the person's phone gets nothing; the entry is guardians-only", async () => {
    const r = await trigger({ triggerMethod: "lockScreenSilent", silent: true });
    sentMessages.length = 0;
    const ack = await acknowledgeSOS(r.body.sosEventId, "sarah", "app");
    expect(ack.status).toBe("acknowledged");
    expect(pushTo("tok-mom")).toHaveLength(0);
    expect(pushTo("tok-kevin")).toHaveLength(1);
    const entry = listDocs("timeline_entries").map((x) => x.data).find((e) => e.type === "guardianAlert")!;
    expect(entry.audience).toBe(GUARDIANS_ONLY);
    expect(entry.params).toEqual({ guardianName: "Sarah", via: "app" });
  });

  it("a guardian closing it wakes the person's phone without a banner; her own timeline shows nothing", async () => {
    const r = await trigger({ triggerMethod: "lockScreenSilent", silent: true });
    await acknowledgeSOS(r.body.sosEventId, "sarah", "app");
    sentMessages.length = 0;
    const res = await request(app).post("/v1/sos/resolve").set(auth("sarah"))
      .send({ sosEventId: r.body.sosEventId, resolution: "guardianConfirmedSafe" });
    expect(res.status).toBe(200);
    const mom = pushTo("tok-mom");
    expect(mom).toHaveLength(1);
    expect(mom[0].payload.aps.alert).toBeUndefined();
    expect(mom[0].payload.aps["content-available"]).toBe(1);
    expect(mom[0].payload.action).toBe("sos_resolved");

    const own = await request(app).get("/v1/timeline").set(auth("mom"));
    expect(own.body.entries.filter((e: { type: string }) => /sos|guardianAlert/i.test(e.type))).toEqual([]);
    // The guardians still see all of it
    const theirs = await request(app).get("/v1/timeline?personId=mom").set(auth("sarah"));
    expect(theirs.body.entries.map((e: { type: string }) => e.type).sort()).toEqual(["guardianAlert", "sosResolved", "sosTriggered"]);
  });

  it("an ordinary SOS still tells the person (banner on acknowledge and resolve)", async () => {
    const r = await trigger({ triggerMethod: "longPress" });
    sentMessages.length = 0;
    await acknowledgeSOS(r.body.sosEventId, "sarah", "app");
    expect(pushTo("tok-mom")).toHaveLength(1);
    expect(pushTo("tok-mom")[0].payload.aps.alert).toBeDefined();
    await request(app).post("/v1/sos/resolve").set(auth("sarah"))
      .send({ sosEventId: r.body.sosEventId, resolution: "guardianConfirmedSafe" });
    expect(pushTo("tok-mom")[1].payload.aps.alert).toBeDefined();
  });

  it("helpers: silent / hidden / shown to self", () => {
    expect(isSilentSOS({ triggerMethod: "widgetTap", silent: true })).toBe(true);
    expect(isSilentSOS({ triggerMethod: "duressPassword" })).toBe(true);
    expect(isSilentSOS({ triggerMethod: "longPress", silent: false })).toBe(false);
    expect(sosHiddenFromPerson({ triggerMethod: "longPress", duressCancelled: true })).toBe(true);
    expect(sosShownToSelf({ triggerMethod: "lockScreenSilent" })).toBe(false);
    expect(sosShownToSelf({ triggerMethod: "longPress" })).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 1b / 9. Trigger method enum, clientTriggeredAt, battery on the SOS
// ---------------------------------------------------------------------------

describe("SOS trigger fields", () => {
  it("an unknown method is stored as other (raw kept), the SOS still goes out", async () => {
    const r = await trigger({ triggerMethod: "Automotive!!", clientTriggeredAt: "2026-12-08T09:00:00.000Z", batteryLevel: 80 });
    expect(r.status).toBe(201);
    const d = readDoc(`sos_events/${r.body.sosEventId}`)!;
    expect(d.triggerMethod).toBe("other");
    expect(d.triggerMethodRaw).toBe("Automotive!!");
    expect(d.clientTriggeredAt.toMillis()).toBe(Date.parse("2026-12-08T09:00:00.000Z"));
    expect(d.clientTriggeredAtRaw).toBe("2026-12-08T09:00:00.000Z");
    expect(d.batteryLevel).toBe(0.8);
  });

  it("cleanTriggerMethod / parseClientTriggeredAt", () => {
    expect(cleanTriggerMethod(undefined)).toEqual({ method: "longPress", raw: null });
    expect(cleanTriggerMethod("widgetTap")).toEqual({ method: "widgetTap", raw: null });
    expect(cleanTriggerMethod(42)).toEqual({ method: "other", raw: "42" });
    expect(parseClientTriggeredAt("2026-12-08T09:00:00").at).toBeNull();  // no zone
    expect(parseClientTriggeredAt("2026-12-08T09:00:00").raw).toBe("2026-12-08T09:00:00");
    expect(parseClientTriggeredAt("2026-12-08T09:00:00+08:00").at!.toMillis()).toBe(Date.parse("2026-12-08T01:00:00Z"));
    expect(parseClientTriggeredAt(undefined)).toEqual({ at: null, raw: null });
  });
});

// ---------------------------------------------------------------------------
// 2. Battery
// ---------------------------------------------------------------------------

describe("battery validation", () => {
  it("cleanBatteryLevel / cleanBatteryState", () => {
    expect(cleanBatteryLevel(0.42)).toBe(0.42);
    expect(cleanBatteryLevel(0)).toBe(0);
    expect(cleanBatteryLevel(1)).toBe(1);
    expect(cleanBatteryLevel(80)).toBe(0.8);
    expect(cleanBatteryLevel(100)).toBe(1);
    expect(cleanBatteryLevel(-1)).toBeNull();
    expect(cleanBatteryLevel(1.5)).toBeNull();
    expect(cleanBatteryLevel(101)).toBeNull();
    expect(cleanBatteryLevel(NaN)).toBeNull();
    expect(cleanBatteryLevel("0.5")).toBeNull();
    expect(cleanBatteryState("charging")).toBe("charging");
    expect(cleanBatteryState("melting")).toBeNull();
  });

  const heartbeat = (batteryLevel: unknown, batteryState: unknown) => request(app).post("/v1/heartbeat").set(auth("mom"))
    .send({ userId: "mom", timestamp: new Date().toISOString(), batteryLevel, batteryState });

  it("heartbeat: a percent is converted, garbage is not stored", async () => {
    await heartbeat(80, "melting");
    expect(readDoc("user_telemetry/mom")!.batteryLevel).toBe(0.8);
    expect(readDoc("user_telemetry/mom")!.batteryState).toBeUndefined();
    await heartbeat(-1, "charging");
    expect(readDoc("user_telemetry/mom")!.batteryLevel).toBe(0.8);   // unknown: the last real value stays
    expect(readDoc("user_telemetry/mom")!.batteryState).toBe("charging");
    await heartbeat(1.5, "unplugged");
    expect(readDoc("user_telemetry/mom")!.batteryLevel).toBe(0.8);
  });

  it("the guardian dashboard cleans values stored before validation", async () => {
    seed("user_telemetry/mom", { lastHeartbeat: ts(new Date()), batteryLevel: 1.5, batteryState: "melting" });
    const r = await request(app).get("/v1/guardian/protected-persons").set(auth("sarah"));
    const mom = r.body.find((p: { personId: string }) => p.personId === "mom");
    expect(mom.batteryLevel).toBeNull();
    expect(mom.batteryState).toBe("unknown");
  });

  it("a fall report's battery goes through the same helper", async () => {
    await request(app).post("/v1/safety-events/fall").set(auth("mom"))
      .send({ clientEventId: "fall-0001-abcd", outcome: "dismissed", batteryLevel: 55 });
    expect(readDoc("safety_events/mom_fall-0001-abcd")!.batteryLevel).toBe(0.55);
  });
});

// ---------------------------------------------------------------------------
// 3. Synthetic marker  /  4. check-in source
// ---------------------------------------------------------------------------

describe("synthetic marker and check-in source", () => {
  it("a bot's arrival report, its check-in and timeline entry are tagged; check-in says arrival", async () => {
    const r = await request(app).post("/v1/arrival-report").set(auth(BOT)).send({ placeName: "Park", latitude: 30.6, longitude: 104 });
    expect(r.status).toBe(201);
    expect(listDocs("arrival_reports").map((d) => d.data.synthetic)).toEqual([true]);
    const ck = listDocs("checkins").map((d) => d.data);
    expect(ck).toEqual([expect.objectContaining({ synthetic: true, source: "arrival", note: "到达报告：Park" })]);
    expect(listDocs("timeline_entries").every((d) => d.data.synthetic === true)).toBe(true);
  });

  it("a real person's docs carry no marker; a manual check-in says manual", async () => {
    await request(app).post("/v1/arrival-report").set(auth("mom")).send({ placeName: "Park" });
    await request(app).post("/v1/checkin").set(auth("mom")).send({ userId: "mom" });
    for (const col of ["arrival_reports", "checkins", "timeline_entries", "user_telemetry"]) {
      expect(listDocs(col).some((d) => "synthetic" in d.data)).toBe(false);
    }
    expect(listDocs("checkins").map((d) => d.data.source).sort()).toEqual(["arrival", "manual"]);
  });

  it("a bot's safe zone, place visit, telemetry, fall and itinerary are tagged", async () => {
    await request(app).post("/v1/safe-zone/save").set(auth(BOT)).send({ name: "Home", latitude: 30, longitude: 104, radius: 120 });
    await request(app).post("/v1/heartbeat").set(auth(BOT)).send({ userId: BOT, timestamp: new Date().toISOString(), batteryLevel: 0.5 });
    await request(app).post("/v1/places/visits").set(auth(BOT)).send({ visits: [{
      clientVisitId: "visit-0001", arrivalTime: new Date(Date.now() - 600_000).toISOString(), latitude: 30, longitude: 104, accuracy: 10,
    }] });
    await request(app).post("/v1/safety-events/fall").set(auth(BOT)).send({ clientEventId: "fall-0001-abcd", outcome: "dismissed" });
    await request(app).post("/v1/itinerary").set(auth(BOT))
      .send({ type: "flight", departureCity: "A", arrivalCity: "B", departureTime: new Date(Date.now() + 3600_000).toISOString() });
    expect(listDocs("safe_zones").map((d) => d.data.synthetic)).toEqual([true]);
    expect(readDoc(`user_telemetry/${BOT}`)!.synthetic).toBe(true);
    expect(listDocs("place_visits").map((d) => d.data.synthetic)).toEqual([true]);
    expect(listDocs("safety_events").map((d) => d.data.synthetic)).toEqual([true]);
    expect(listDocs("itineraries").map((d) => d.data.synthetic)).toEqual([true]);
    const timeline = listDocs("timeline_entries").map((d) => d.data);
    expect(timeline.length).toBeGreaterThanOrEqual(2);
    expect(timeline.every((e) => e.synthetic === true)).toBe(true);
  });

  it("every timeline_entries write in the source goes through timelineEntry() or syntheticTag()", () => {
    const root = path.join(__dirname, "..");
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
        if (f.name === "__tests__") continue;
        const p = path.join(dir, f.name);
        if (f.isDirectory()) walk(p); else if (p.endsWith(".ts")) files.push(p);
      }
    };
    walk(root);
    const untagged: string[] = [];
    for (const file of files) {
      const lines = fs.readFileSync(file, "utf8").split("\n");
      lines.forEach((line, i) => {
        if (!/collection\("timeline_entries"\)\.(add|doc\([^)]*\)\s*,|doc\(\)\s*,)/.test(line) &&
            !/\.set\(db\(?\)?\.collection\("timeline_entries"\)/.test(line)) return;
        // The write's next ~14 lines must tag it
        const block = lines.slice(i, i + 14).join("\n");
        if (!/timelineEntry\(|syntheticTag\(/.test(block)) untagged.push(`${path.relative(root, file)}:${i + 1}`);
      });
    }
    expect(untagged).toEqual([]);
  });

  it("timelineEntry adds detail and params, tags bots only", () => {
    expect(timelineEntry({ userId: "mom", type: "x", timestamp: 1, description: "d" })).toEqual(
      { userId: "mom", type: "x", timestamp: 1, description: "d", detail: null });
    expect(timelineEntry({ userId: BOT, type: "x", timestamp: 1, description: "d", params: { a: "1", b: undefined } })).toEqual(
      { userId: BOT, type: "x", timestamp: 1, description: "d", detail: null, params: { a: "1" }, synthetic: true });
  });
});

// ---------------------------------------------------------------------------
// 5. Timeline params
// ---------------------------------------------------------------------------

describe("timeline params", () => {
  it("are passed through; hidden-location guardians lose place params", async () => {
    seed("guardian_links/sarah_mom", { guardianId: "sarah", protectedPersonId: "mom", status: "active", permissions: { canSeeLocation: false } });
    await request(app).post("/v1/arrival-report").set(auth("mom")).send({ placeName: "公园" });
    const own = await request(app).get("/v1/timeline").set(auth("mom"));
    expect(own.body.entries.find((e: { type: string }) => e.type === "arrivalReport").params).toEqual({ placeName: "公园" });
    const hidden = await request(app).get("/v1/timeline?personId=mom").set(auth("sarah"));
    const e = hidden.body.entries.find((x: { type: string }) => x.type === "arrivalReport");
    expect(e.params).toBeUndefined();
    expect(JSON.stringify(e)).not.toContain("公园");
    expect(withoutPlaces({ type: "itineraryAdded", description: "x", detail: "CA1", params: { kind: "flight", from: "A", to: "B" } }).params)
      .toEqual({ kind: "flight" });
  });

  it("contract fixture with params for every entry type the app words itself", async () => {
    const rows: [string, Record<string, string> | undefined, string?][] = [
      ["checkIn", { source: "manual" }],
      ["sosTriggered", { method: "widgetTap" }],
      ["sosResolved", { resolution: "guardianConfirmedSafe" }],
      ["guardianAlert", { guardianName: "Sarah", via: "app" }],
      ["arrivalReport", { placeName: "Park" }],
      ["arrivalReport", undefined, "home"],
      ["missedCheckIn", undefined],
      ["homeTimerSet", { label: "Gym" }],
      ["homeTimerExpired", { destination: "Gym" }],
      ["itineraryAdded", { kind: "flight", from: "Chengdu", to: "Toronto" }],
      ["fallDetected", { outcome: "dismissed", respondedAfterSec: "12" }],
      ["crashReported", { hurt: "false" }],
      ["incidentReport", { reporterName: "Sarah" }],
      ["ble_separation", { tag: "Keys" }],
      ["silent_alarm_missed", { misses: "1", grace: "2" }],
      ["silent_alarm_confirmed", undefined],
      ["silent_alarm_escalated", undefined],
      ["trackingPaused", undefined],
      ["voiceNote", undefined],
    ];
    rows.forEach(([type, params, kind], i) => seed(`timeline_entries/p${String(i).padStart(2, "0")}`, {
      userId: "mom", type, description: `server text ${i}`, detail: null,
      timestamp: ts(Date.UTC(2026, 11, 8, 12, 0 - i)), ...(params ? { params } : {}), ...(kind ? { kind } : {}),
    }));
    const res = await request(app).get("/v1/timeline?limit=50").set(auth("mom"));
    expect(res.body.entries).toHaveLength(rows.length);
    expectMatchesFixture("timeline_params.json", res.body);
  });
});

// ---------------------------------------------------------------------------
// 6. Vehicle exit confidence, safe-zone radius
// ---------------------------------------------------------------------------

describe("vehicle exit confidence and safe-zone radius", () => {
  const exit = { latitude: 30, longitude: 104, accuracy: 10, time: "2026-12-08T09:00:00Z", precision: "precise" };

  it("confidence is passed through; missing or unknown → low", () => {
    expect(parseSOSVehicleExit({ ...exit, confidence: "high" })!.confidence).toBe("high");
    expect(parseSOSVehicleExit(exit)!.confidence).toBe("low");
    expect(parseSOSVehicleExit({ ...exit, confidence: "certain" })!.confidence).toBe("low");
    expect(sosVehicleExitOut({ latitude: 1, longitude: 2 })!.confidence).toBe("low");
    expect(sosVehicleExitOut({ latitude: 1, longitude: 2, confidence: "high" })!.confidence).toBe("high");
  });

  it("save accepts radius or radiusMeters; reads return both", async () => {
    let r = await request(app).post("/v1/safe-zone/save").set(auth("mom")).send({ name: "Home", latitude: 30, longitude: 104, radiusMeters: 150 });
    expect(r.body).toMatchObject({ radius: 150, radiusMeters: 150 });
    expect(readDoc(`safe_zones/${r.body.id}`)!.radiusMeters).toBe(150);
    r = await request(app).post("/v1/safe-zone/save").set(auth("mom")).send({ name: "Work", latitude: 30, longitude: 104, radius: 90 });
    seed("safe_zones/legacy", { userId: "mom", name: "Old", latitude: 1, longitude: 2, radius: 70, type: "custom", isActive: true });
    const list = await request(app).get("/v1/safe-zones").set(auth("mom"));
    const byName = Object.fromEntries(list.body.map((z: { name: string; radius: number; radiusMeters: number }) => [z.name, [z.radius, z.radiusMeters]]));
    expect(byName).toEqual({ Home: [150, 150], Work: [90, 90], Old: [70, 70] });
    const home = await request(app).put("/v1/safe-zone/home").set(auth("mom")).send({ latitude: 30, longitude: 104, radiusMeters: 200, enabled: true });
    expect(home.body.home).toMatchObject({ radius: 200, radiusMeters: 200 });
  });
});

// ---------------------------------------------------------------------------
// 8. Check-in push time
// ---------------------------------------------------------------------------

describe("check-in push time", () => {
  const at = new Date("2026-12-08T18:30:00Z"); // Shanghai 02:30, Toronto 13:30 EST

  it("pushClockTime: the recipient's zone, its name when the person's zone differs", () => {
    expect(pushClockTime(at, "America/Toronto", "Asia/Shanghai")).toBe("13:30 EST");
    expect(pushClockTime(at, "Asia/Shanghai", "Asia/Shanghai")).toBe("02:30");
    expect(pushClockTime(at, "Asia/Chongqing", "Asia/Shanghai")).toBe("02:30");   // same clock
    expect(pushClockTime(at, undefined, "Asia/Shanghai")).toBe("02:30");          // unknown: person's
    expect(pushClockTime(at, "Not/AZone", undefined)).toBe("18:30");
  });

  it("each guardian reads the time on their own clock", async () => {
    jest.useFakeTimers({ now: at, doNotFake: ["nextTick", "setImmediate", "setTimeout", "setInterval", "queueMicrotask"] });
    try {
      await request(app).post("/v1/checkin").set(auth("mom")).send({ userId: "mom" });
    } finally {
      jest.useRealTimers();
    }
    expect(pushTo("tok-sarah")[0].payload.aps.alert.body).toContain("13:30 EST");
    expect(pushTo("tok-kevin")[0].payload.aps.alert.body).toContain("02:30");
    expect(pushTo("tok-kevin")[0].payload.aps.alert.body).not.toContain("GMT");
  });
});

// ---------------------------------------------------------------------------
// 9. Low items
// ---------------------------------------------------------------------------

describe("low items", () => {
  it("check-in status counts awake hours: a 23:00 check-in is not overdue at 08:00", () => {
    const now = new Date("2026-12-06T08:00:00+08:00");
    const sleep = { sleepStart: "23:00", sleepEnd: "07:00", timeZone: "Asia/Shanghai" };
    const lastCheckIn = new Date(now.getTime() - 9 * 3600_000); // 23:00 the night before
    const hb = new Date(now.getTime() - 5 * 60_000);
    expect(computeSafetyStatus(lastCheckIn, hb, now)).toBe("overdue");            // no sleep window: old rule
    expect(computeSafetyStatus(lastCheckIn, hb, now, sleep)).toBe("normal");      // 1 h awake
    const afternoon = new Date("2026-12-06T17:30:00+08:00");                      // 10.5 h awake
    expect(computeSafetyStatus(lastCheckIn, new Date(afternoon.getTime() - 60_000), afternoon, sleep)).toBe("overdue");
  });

  it("zone-less date-times are refused; zoned and bare dates are read", () => {
    expect(parseDate("2026-12-08T09:00:00")).toBeUndefined();
    expect(parseDate("2026-12-08T09:00:00.123")).toBeUndefined();
    expect(parseDate("2026-12-08T09:00:00Z")!.toISOString()).toBe("2026-12-08T09:00:00.000Z");
    expect(parseDate("2026-12-08T09:00:00+08:00")!.toISOString()).toBe("2026-12-08T01:00:00.000Z");
    expect(parseDate("2026-12-08")!.toISOString()).toBe("2026-12-08T00:00:00.000Z");
  });

  it("a zone-less arrival time on a place visit is a 400", async () => {
    const r = await request(app).post("/v1/places/visits").set(auth("mom")).send({ visits: [{
      clientVisitId: "visit-0002", arrivalTime: "2026-12-08T09:00:00", latitude: 30, longitude: 104, accuracy: 10,
    }] });
    expect(r.status).toBe(400);
  });

  it("nearby feed items without coordinates are skipped, never sent as distance null", async () => {
    const fetchFn = async () => ({ ok: true, status: 200, json: async () => ({ features: [
      { geometry: { type: "Point", coordinates: [104.1, 30.7] }, properties: { eventtype: "FL", eventid: 1, alertlevel: "Orange", name: "ok" } },
      { geometry: { type: "Point", coordinates: [null, "x"] }, properties: { eventtype: "FL", eventid: 2, alertlevel: "Red", name: "bad" } },
    ] }) });
    clearGdacsCache();
    const out = await fetchGdacs(fetchFn as never, 30.66, 104.06, 100);
    expect(out.map((a) => a.id)).toEqual(["gdacs-FL-1"]);
    expect(out.every((a) => Number.isFinite(a.distanceKm))).toBe(true);
    const quakes = await fetchEarthquakes((async () => ({ ok: true, status: 200, json: async () => ({ features: [
      { id: "q1", geometry: { coordinates: [104.1, 30.7, 5] }, properties: { mag: 3, time: Date.now(), place: "p" } },
      { id: "q2", geometry: { coordinates: [] }, properties: { mag: 3, time: Date.now(), place: "p" } },
    ] }) })) as never, 30.66, 104.06, 100);
    expect(quakes.map((q) => q.id)).toEqual(["usgs-q1"]);
    const traffic = await fetchTraffic((async () => ({ ok: true, status: 200, json: async () => ({ incidents: [
      { geometry: { type: "Point", coordinates: ["a", "b"] }, properties: { iconCategory: 1 } },
    ] }) })) as never, "key", 30.66, 104.06, 10);
    expect(traffic).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Contract fixtures the iOS ContractFixtureTests decode (nearby, guardian watch)
// ---------------------------------------------------------------------------

describe("contract fixtures: nearby alerts and the guardian watch block", () => {
  it("nearby_alerts.json", async () => {
    const { nearbyAlerts, clearGdacsCache } = require("../services/nearbyAlerts");
    clearGdacsCache();
    const now = Date.UTC(2026, 11, 8, 12, 0);
    const fetchFn = async (url: string) => ({ ok: true, status: 200, json: async () => url.includes("usgs") ? { features: [
      { id: "q1", geometry: { coordinates: [104.1, 30.9, 5] }, properties: { mag: 4.6, time: now - 3600_000, place: "10 km N of Chengdu", url: "https://usgs/q1" } },
    ] } : { features: [
      { geometry: { type: "Point", coordinates: [104.2, 30.8] }, properties: { eventtype: "FL", eventid: 7, alertlevel: "Orange", name: "Flood", fromdate: "2026-12-07T10:00:00" } },
      { geometry: { type: "Point", coordinates: [null, null] }, properties: { eventtype: "FL", eventid: 8, alertlevel: "Red", name: "no position" } },
    ] } });
    jest.useFakeTimers({ now, doNotFake: ["nextTick", "setImmediate", "setTimeout", "setInterval", "queueMicrotask"] });
    let body;
    try {
      body = await nearbyAlerts(30.66, 104.06, 30, { fetchFn });
    } finally {
      jest.useRealTimers();
    }
    expect(body.alerts.map((a: { id: string }) => a.id).sort()).toEqual(["gdacs-FL-7", "usgs-q1"]);
    expectMatchesFixture("nearby_alerts.json", body);
  });

  it("guardian_protected_persons_watch.json (the watch block the older fixtures strip)", async () => {
    const NOW = new Date("2026-12-08T12:00:00.000Z");
    jest.useFakeTimers({ now: NOW, doNotFake: ["nextTick", "setImmediate", "setTimeout", "setInterval", "queueMicrotask"] });
    try {
      seed("user_telemetry/mom", {
        lastHeartbeat: ts("2026-12-08T08:00:00Z"), batteryLevel: 0.3, batteryState: "unplugged",
        lastActiveAt: ts("2026-12-08T07:30:00Z"), activitySource: "steps", activityReportedAt: ts("2026-12-01T00:00:00Z"),
      });
      const res = await request(app).get("/v1/guardian/protected-persons").set(auth("sarah"));
      expect(res.status).toBe(200);
      const mom = res.body.find((p: { personId: string }) => p.personId === "mom");
      expect(mom.watch).toBeDefined();
      expect(mom.watch.offlineSince).toBeTruthy();
      expectMatchesFixture("guardian_protected_persons_watch.json", res.body);
    } finally {
      jest.useRealTimers();
    }
  });
});
