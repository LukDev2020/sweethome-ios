/**
 * Account data lifecycle (audit 2026-12-04, data-storage findings 2, 4, 5, 9):
 *  - erasure leaves nothing that names the person (scan of every doc and file);
 *  - nightly retention never stalls behind docs a paid plan keeps;
 *  - collections that hold places, phone numbers or names have a retention;
 *  - the data export covers everything we hold about the person.
 */
jest.mock("firebase-admin", () => require("./helpers/fakeAdmin").fakeAdminModule);
jest.mock("firebase-admin/firestore", () => require("./helpers/fakeAdmin").fakeFirestoreSubmodule);
jest.mock("firebase-functions", () => ({ config: () => ({}) }));
jest.mock("@google-cloud/bigquery", () => ({
  BigQuery: jest.fn(() => ({
    createQueryJob: async () => [{ getQueryResults: async () => [[]] }],
    query: async () => [[]],
  })),
}));

import { resetFakeAdmin, seed, readDoc, listDocs, allDocs, savedFiles, ts } from "./helpers/fakeAdmin";
/* eslint-disable @typescript-eslint/no-var-requires */
const {
  eraseAccount, exportAccount, applyFirestoreRetention, applyPlaceVisitRetention, cleanupOperationalLogs,
  cleanupExpiredCautions, sweepExpired, RETENTION_CURSORS,
} = require("../services/accountData");
const { uploadEvidenceBundle, evidencePath } = require("../services/storage");
const { crashReportFields } = require("../routes/user");
/* eslint-enable @typescript-eslint/no-var-requires */

const DAY = 86400_000;
const ago = (days: number) => ts(Date.now() - days * DAY);

// Distinctive identifiers so a leftover anywhere is found by a plain text search
const UID = "u7XiuLanQ";
const PHONE = "+8613800138000";
const NAME = "秀兰Chen";

/** A whole family around the person, as the API writes it (paths and fields per writer). */
async function seedWorld() {
  seed(`users/${UID}`, { displayName: NAME, phone: PHONE, role: "protected", crewId: "crew1", riderWatchers: ["lee"] });
  seed("users/sarah", { displayName: "Sarah", phone: "+14165550100", role: "guardian" });
  seed("users/lee", { displayName: "Lee", crewId: "crew1", riderWatchers: [UID] });
  seed("crews/crew1", { name: "Jing'an", ownerId: UID, memberIds: [UID, "lee"] });
  seed("crews/crew1/cautions/k1", { userId: UID, latitude: 31.2, longitude: 121.4, note: "dog", expiresAt: ago(-0.5) });
  seed("crews/crew1/cautions/k2", { userId: "lee", latitude: 31.2, longitude: 121.4, note: "ice", expiresAt: ago(-0.5) });
  seed("organizations/o1", { name: "Fleet", adminIds: [UID, "boss"] });

  for (const c of ["subscriptions", "home_timers", "safety_timers", "medical_cards", "selected_hotlines", "user_telemetry",
    "emergency_contacts", "silent_alarm_schedules", "rider_shifts", "user_preferences"]) {
    seed(`${c}/${UID}`, { owner: UID });
  }
  seed(`users/${UID}/ble_tags/t1`, { name: "keys" });
  seed(`guardian_links/sarah_${UID}`, { guardianId: "sarah", protectedPersonId: UID, status: "active" });
  seed(`duty_schedules/d1`, { guardianId: "sarah", protectedPersonId: UID });
  seed("device_tokens/tok1", { userId: UID, token: "apns" });
  seed("checkins/c1", { userId: UID, timestamp: ago(1) });
  seed("timeline_entries/te1", { userId: UID, timestamp: ago(1), description: "已安全到达「家」" });
  seed("safe_zones/z1", { userId: UID, name: "Home" });
  seed("arrival_reports/a1", { userId: UID, placeName: "家", timestamp: ago(1) });
  seed("itineraries/i1", { userId: UID });
  seed("invites/inv1", { createdBy: UID, code: "111111" });
  seed("invites/inv2", { createdBy: "sarah", acceptedBy: UID, code: "222222" });
  seed("crash_reports/cr1", { userId: UID, reason: "x", receivedAt: ago(1) });
  seed("evidence_shares/sh1", { protectedPersonId: UID, createdBy: "sarah", expiresAt: ago(-1) });
  seed("evidence_shares/sh2", { protectedPersonId: UID, createdBy: "system_escalation", expiresAt: ago(-1) });
  seed("medical_card_shares/mc1", { userId: UID, expiresAt: ago(-30) });
  seed("trips/tr1", { userId: UID, startTime: ago(1), source: "auto", exit: { placeName: "Office" } });
  seed("trips/tr1/points/p1", { latitude: 31.2, longitude: 121.4 });
  seed(`place_visits/${UID}_v1`, { userId: UID, arrivalTime: ago(1) });
  seed(`auto_trip_requests/sarah_${UID}`, { guardianId: "sarah", personId: UID });
  seed("sos_events/sos1", { protectedPersonId: UID, personName: NAME, triggeredAt: ago(1) });
  seed("sos_events/sos1/voice_notes/n1", { url: "x" });
  seed("voice_calls/CA1", { sosEventId: "sos1", guardianId: "sarah", personName: NAME, createdAt: ago(1) });
  seed("voice_calls/CA2", { sosEventId: "sosOfDad", guardianId: UID, personName: "Dad", createdAt: ago(1) });
  seed("sms_delivery_log/m1", { messageSid: "SM1", to: PHONE, timestamp: ago(1) });
  seed(`sos_usage/${UID}_2026-11`, { personId: UID, month: "2026-11", smsCount: 2 });
  seed("family_posts/fp1", { authorId: UID, authorName: NAME, text: "hi" });
  seed("family_posts/fp1/comments/x1", { authorId: "sarah", text: "❤️" });
  seed("family_posts/fp2", { authorId: "sarah", text: "dinner", recentComments: [{ authorId: UID, authorName: NAME, text: "yum" }] });
  seed("family_posts/fp2/comments/x2", { authorId: UID, authorName: NAME, text: "yum" });
  seed("apple_subscription_owners/ot1", { uid: UID });
  seed("auth_identities/apple_h", { uid: UID, provider: "apple", subject: "001.apple" });
  seed(`safety_events/${UID}_e1`, { userId: UID, type: "fall", detectedAt: ago(1), latitude: 31.2 });
  seed("incident_reports/r1", { personId: UID, createdBy: "sarah" });
  seed("incident_reports/r2", { personId: "dad", createdBy: UID });
  seed("incident_report_audit/au1", { reportId: "r1", action: "create", who: "sarah" });
  seed("incident_report_audit/au2", { reportId: "r2", action: "create", who: UID });
  seed("incident_report_audit/au3", { reportId: "r9", action: "verify", who: UID });
  seed("insurance_reports/ir1", { reportId: "RPT-1", protectedPersonId: UID, requestedBy: "sarah", description: "fell" });
  seed("insurance_reports/ir2", { reportId: "RPT-2", protectedPersonId: "dad", requestedBy: UID, description: "x" });
  seed("claim_material_exports/cm1", { userId: UID });
  seed("org_members/o1_x", { orgId: "o1", userId: UID });
  seed("org_roll_calls/rc1", { userId: UID });

  // Unrelated people's data must survive
  seed("checkins/other", { userId: "sarah", timestamp: ago(1) });
  seed("evidence_shares/other", { protectedPersonId: "dad", createdBy: "sarah", expiresAt: ago(-1) });
  seed("sms_delivery_log/other", { messageSid: "SM2", to: "+14165550199", timestamp: ago(1) });

  savedFiles.set(`family/${UID}/photo.jpg`, Buffer.from("jpeg"));
  // A guardian's evidence bundle about the person goes under the person's folder
  await uploadEvidenceBundle(UID, "bundle1", { personName: NAME }, "json");
  await uploadEvidenceBundle("dad", "bundle2", { personName: "Dad" }, "json");
}

describe("account erasure", () => {
  beforeEach(() => resetFakeAdmin());

  it("leaves no document or file that names the person (uid, phone or name)", async () => {
    await seedWorld();
    expect(savedFiles.has(`evidence/${UID}/bundle1.json`)).toBe(true);

    await eraseAccount(UID);

    const needles = [UID, PHONE, NAME];
    const leftovers = allDocs()
      .filter(({ path, data }) => needles.some((n) => path.includes(n) || JSON.stringify(data).includes(n)))
      .map(({ path }) => path);
    expect(leftovers).toEqual([]);
    expect([...savedFiles.keys()].filter((f) => f.includes(UID))).toEqual([]);

    // Nobody else's data went with it
    expect(readDoc("checkins/other")).toBeDefined();
    expect(readDoc("evidence_shares/other")).toBeDefined();
    expect(readDoc("sms_delivery_log/other")).toBeDefined();
    expect(readDoc("crews/crew1/cautions/k2")).toBeDefined();
    expect(readDoc("incident_report_audit/au1")).toBeUndefined();   // trail of a report about the person
    expect(readDoc("family_posts/fp1/comments/x1")).toBeUndefined(); // under the person's post
    expect(readDoc("family_posts/fp2")).toMatchObject({ authorId: "sarah", text: "dinner" });
    expect(readDoc("organizations/o1")?.adminIds).toEqual(["boss"]);
    expect(readDoc("users/lee")?.riderWatchers).toEqual([]);
    expect(savedFiles.has("evidence/dad/bundle2.json")).toBe(true);
  });

  it("evidence files are stored under the person, with ids that cannot leave the folder", () => {
    expect(evidencePath("abc", "b-1", "json")).toBe("evidence/abc/b-1.json");
    expect(() => evidencePath("../x", "b", "json")).toThrow();
    expect(() => evidencePath("abc", "a/b", "json")).toThrow();
  });
});

describe("Firestore retention", () => {
  beforeEach(() => resetFakeAdmin());

  const paidGuardian = () => {
    seed("subscriptions/payer", { planId: "single", status: "active", currentPeriodEnd: ago(-30) });
    seed("guardian_links/payer_paidmom", { guardianId: "payer", protectedPersonId: "paidmom", status: "active" });
  };

  it("an expired free check-in is deleted even behind more than 2000 kept paid check-ins", async () => {
    paidGuardian();
    for (let i = 0; i < 2100; i++) {
      seed(`checkins/paid${i}`, { userId: i % 2 ? "payer" : "paidmom", timestamp: ago(400 - i / 100) });
    }
    seed("checkins/freeOld", { userId: "freebie", timestamp: ago(31) });
    seed("checkins/freeNew", { userId: "freebie", timestamp: ago(29) });

    const removed = await applyFirestoreRetention();

    expect(removed.checkins).toBe(1);
    expect(readDoc("checkins/freeOld")).toBeUndefined();
    expect(readDoc("checkins/freeNew")).toBeDefined();
    expect(listDocs("checkins")).toHaveLength(2101);
  });

  it("a sweep that hits its read budget continues from its cursor the next night", async () => {
    for (let i = 0; i < 30; i++) seed(`checkins/k${i}`, { userId: "keep", timestamp: ago(60 - i / 10) });
    seed("checkins/gone", { userId: "drop", timestamp: ago(31) });
    const opts = {
      collection: "checkins", field: "timestamp", olderThan: Date.now() - 30 * DAY,
      expired: (d: { userId: string }) => d.userId === "drop", pageSize: 10, maxScan: 20,
    };

    const first = await sweepExpired(opts);
    expect(first).toMatchObject({ scanned: 20, removed: 0, complete: false });
    expect(readDoc(`${RETENTION_CURSORS}/checkins`)).toBeDefined();

    const second = await sweepExpired(opts);
    expect(second).toMatchObject({ removed: 1, complete: true });
    expect(readDoc("checkins/gone")).toBeUndefined();
    expect(readDoc(`${RETENTION_CURSORS}/checkins`)).toBeUndefined();
  });

  it("arrival reports and the timeline follow check-in retention; trips and safety events follow location", async () => {
    paidGuardian();
    seed("arrival_reports/old", { userId: "freebie", placeName: "家", timestamp: ago(31) });
    seed("arrival_reports/recent", { userId: "freebie", placeName: "家", timestamp: ago(20) });
    seed("arrival_reports/paid", { userId: "paidmom", placeName: "家", timestamp: ago(200) });
    seed("timeline_entries/old", { userId: "freebie", timestamp: ago(31) });
    seed("timeline_entries/paid", { userId: "payer", timestamp: ago(200) });
    seed("trips/old", { userId: "freebie", startTime: ago(8) });
    seed("trips/old/points/p1", { latitude: 1 });
    seed("trips/paid", { userId: "paidmom", startTime: ago(30) });
    seed("trips/paidOld", { userId: "paidmom", startTime: ago(91) });
    seed("safety_events/old", { userId: "freebie", type: "fall", detectedAt: ago(8), latitude: 1 });
    seed("safety_events/new", { userId: "freebie", type: "crash", detectedAt: ago(2), latitude: 1 });

    const removed = await applyFirestoreRetention();

    expect(removed).toMatchObject({ arrival_reports: 1, timeline_entries: 1, trips: 2, safety_events: 1 });
    expect(listDocs("arrival_reports").map((d) => d.id).sort()).toEqual(["paid", "recent"]);
    expect(listDocs("timeline_entries").map((d) => d.id)).toEqual(["paid"]);
    expect(listDocs("trips").map((d) => d.id)).toEqual(["paid"]);
    expect(readDoc("trips/old/points/p1")).toBeUndefined();
    expect(listDocs("safety_events").map((d) => d.id)).toEqual(["new"]);
  });

  it("places stayed page past kept ones too", async () => {
    paidGuardian();
    for (let i = 0; i < 2100; i++) seed(`place_visits/p${i}`, { userId: "paidmom", arrivalTime: ago(60 - i / 100) });
    seed("place_visits/free", { userId: "freebie", arrivalTime: ago(8) });
    expect(await applyPlaceVisitRetention()).toBe(1);
    expect(readDoc("place_visits/free")).toBeUndefined();
  });

  it("service logs with phone numbers, names or device details are kept a fixed time", async () => {
    seed("sms_delivery_log/old", { to: PHONE, timestamp: ago(31) });
    seed("sms_delivery_log/new", { to: PHONE, timestamp: ago(1) });
    seed("voice_calls/old", { personName: NAME, createdAt: ago(31) });
    seed("crash_reports/old", { userId: "x", receivedAt: ago(91) });
    seed("crash_reports/new", { userId: "x", receivedAt: ago(30) });
    seed("geocoding_cache/old", { address: "x", latitude: 1, longitude: 2, cachedAt: ago(31) });

    expect(await cleanupOperationalLogs()).toEqual({ sms_delivery_log: 1, voice_calls: 1, crash_reports: 1, geocoding_cache: 1 });
    expect(listDocs("sms_delivery_log").map((d) => d.id)).toEqual(["new"]);
    expect(listDocs("crash_reports").map((d) => d.id)).toEqual(["new"]);
  });

  it("crew caution spots are deleted a day after they fade", async () => {
    seed("crews/c1", { memberIds: ["a"] });
    seed("crews/c1/cautions/old", { userId: "a", expiresAt: ago(2) });
    seed("crews/c1/cautions/faded", { userId: "a", expiresAt: ago(0.5) });
    seed("crews/c1/cautions/live", { userId: "a", expiresAt: ago(-0.5) });
    expect(await cleanupExpiredCautions()).toBe(1);
    expect(listDocs("crews/c1/cautions").map((d) => d.id).sort()).toEqual(["faded", "live"]);
  });
});

describe("data export", () => {
  beforeEach(() => resetFakeAdmin());

  it("includes comments, safety events, reports, cautions, shares, sign-in methods and crash reports", async () => {
    await seedWorld();
    const out = await exportAccount(UID);

    expect(out.comments.map((c: { id: string; postId: string }) => `${c.postId}/${c.id}`)).toEqual(["fp2/x2"]);
    expect(out.safetyEvents).toHaveLength(1);
    expect(out.incidentReports.aboutMe.map((r: { id: string }) => r.id)).toEqual(["r1"]);
    expect(out.incidentReports.madeByMe.map((r: { id: string }) => r.id)).toEqual(["r2"]);
    expect(out.insuranceReports.aboutMe.map((r: { id: string }) => r.id)).toEqual(["ir1"]);
    expect(out.insuranceReports.requestedByMe.map((r: { id: string }) => r.id)).toEqual(["ir2"]);
    expect(out.crewCautions).toEqual([expect.objectContaining({ id: "k1", crewId: "crew1", note: "dog" })]);
    expect(out.invites.accepted.map((r: { id: string }) => r.id)).toEqual(["inv2"]);
    expect(out.signInMethods).toEqual([expect.objectContaining({ provider: "apple" })]);
    expect(out.crashReports).toHaveLength(1);
    expect(out.sosUsage).toHaveLength(1);
    expect(out.subscription).toBeDefined();
    expect(out.riderShift).toBeDefined();
    // Live share-link tokens are not written into a file that may be passed around
    expect(out.medicalCardShares).toHaveLength(1);
    expect(out.locationShareLinks).toHaveLength(2);
    expect(JSON.stringify(out)).not.toContain("mc1");
    expect(JSON.stringify(out)).not.toContain("sh1");
  });
});

describe("crash reports keep only the app's fields", () => {
  it("drops anything else and caps lengths", () => {
    const out = crashReportFields({
      type: "signal", name: "SIGSEGV", reason: "r".repeat(5000), callStack: ["a", 3, "b".repeat(900)],
      timestamp: "2026-12-04T00:00:00Z", appVersion: "1.1.0", buildNumber: "71", osVersion: "27.0", deviceModel: "iPhone",
      latitude: 31.2, email: "x@y.z", nested: { a: 1 },
    });
    expect(Object.keys(out).sort()).toEqual(
      ["appVersion", "buildNumber", "callStack", "deviceModel", "name", "osVersion", "reason", "timestamp", "type"]);
    expect((out.reason as string).length).toBe(2000);
    expect(out.callStack).toEqual(["a", "b".repeat(500)]);
    expect(crashReportFields(null)).toEqual({});
  });
});
