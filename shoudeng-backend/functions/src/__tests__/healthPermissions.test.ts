/**
 * Health and emergency-audio permissions are enforced (audit 2026-12-04, T3).
 *
 * Mom is looked after by:
 *  - Hana: active, permissions.canSeeHealth and canHearEmergencyAudio true
 *  - Sarah: active, defaults (health and audio off)
 *  - Owen: active, an old link with no permissions map at all (= defaults)
 *  - Kevin: revoked, had every permission
 * Mallory is a stranger; synthbot-g is a bot with a (mixed-world) link that grants everything.
 */
jest.mock("firebase-admin", () => require("./helpers/fakeAdmin").fakeAdminModule);
jest.mock("firebase-admin/firestore", () => require("./helpers/fakeAdmin").fakeFirestoreSubmodule);
jest.mock("@google-cloud/bigquery", () => ({
  BigQuery: jest.fn().mockImplementation(() => ({
    query: jest.fn(async () => [[]]),
    dataset: () => ({ table: () => ({ insert: jest.fn(async () => undefined) }) }),
  })),
}));
jest.mock("../services/bigquery", () => ({
  ...jest.requireActual("../services/bigquery"),
  queryLocations: jest.fn(async () => []),
  queryHeartbeats: jest.fn(async () => []),
  insertConsentAudit: jest.fn(async () => undefined),
}));
jest.mock("../services/storage", () => ({ uploadEvidenceBundle: jest.fn(async () => "https://signed") }));
jest.mock("../middleware/subscription", () => ({
  requireFeature: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));

import express from "express";
import request from "supertest";
import { resetFakeAdmin, seed, readDoc, tokenFor, ts } from "./helpers/fakeAdmin";
import { guardianAccess, linkAllows } from "../services/access";
import { DEFAULT_LINK_PERMISSIONS } from "../services/guardianList";
import {
  applyMigration, classifyLink, migrationFields, migrateGuardianHealthAccess, parseArgs, planMigration,
} from "../../scripts/migrate-guardian-health-access";

const app = express();
app.use(express.json());
app.use("/v1/medical-card", require("../routes/medicalCard").default);
app.use("/v1/insurance", require("../routes/insurance").default);
app.use("/v1/sos", require("../routes/voiceNote").default);
app.use("/v1/timeline", require("../routes/timeline").default);
app.use("/v1/protected", require("../routes/protected").default);
app.use("/v1/evidence", require("../routes/evidence").default);

const as = (uid: string) => {
  const auth = { Authorization: `Bearer ${tokenFor(uid)}` };
  return {
    get: (p: string) => request(app).get(p).set(auth),
    post: (p: string, body: object = {}) => request(app).post(p).set(auth).send(body),
    put: (p: string, body: object = {}) => request(app).put(p).set(auth).send(body),
  };
};

const HOUR = 3600_000;
const incident = Date.now() - 2 * HOUR;
const ALL = { canSeeLocation: true, canSeeBattery: true, canSeeHealth: true, canSeePhoneActivity: false, canHearEmergencyAudio: true };

function family() {
  for (const [id, name] of [["mom", "Mom"], ["hana", "Hana"], ["sarah", "Sarah"], ["owen", "Owen"], ["kevin", "Kevin"], ["mallory", "Mallory"]]) {
    seed(`users/${id}`, { displayName: name });
  }
  seed("guardian_links/hana_mom", { guardianId: "hana", protectedPersonId: "mom", status: "active", permissions: ALL });
  seed("guardian_links/sarah_mom", { guardianId: "sarah", protectedPersonId: "mom", status: "active", permissions: DEFAULT_LINK_PERMISSIONS });
  seed("guardian_links/owen_mom", { guardianId: "owen", protectedPersonId: "mom", status: "active" });
  seed("guardian_links/kevin_mom", { guardianId: "kevin", protectedPersonId: "mom", status: "revoked", permissions: ALL });
  seed("guardian_links/synthbot-g_mom", { guardianId: "synthbot-g", protectedPersonId: "mom", status: "active", permissions: ALL });
  seed("medical_cards/mom", { userId: "mom", bloodType: "O+", allergies: ["penicillin"], insurancePolicyNumber: "POL-123" });
  seed("sos_events/s1", { protectedPersonId: "mom", triggeredAt: ts(incident), triggerMethod: "button", latitude: 43.65, longitude: -79.38 });
  seed("sos_events/s1/voice_notes/n1", { senderId: "mom", senderRole: "protected", transcript: "I fell on the stairs", createdAt: ts(incident + 60_000) });
  seed("sos_events/s1/voice_notes/n2", { senderId: "hana", senderRole: "guardian", transcript: "On my way", createdAt: ts(incident + 120_000) });
  seed("timeline_entries/t1", { userId: "mom", type: "voiceNote", description: "Mom: voice message", detail: "I fell on the stairs", timestamp: ts(incident + 60_000) });
  seed("timeline_entries/t2", { userId: "mom", type: "sosTriggered", description: "SOS", detail: null, timestamp: ts(incident) });
}

beforeEach(() => {
  resetFakeAdmin();
  family();
});

// ---------------------------------------------------------------------------
describe("access helper", () => {
  test("health and audio are opt-in; location and battery opt-out", async () => {
    const hana = await guardianAccess("hana", "mom");
    expect(hana.active).toBe(true);
    expect(hana.can("health")).toBe(true);
    expect(hana.can("audio")).toBe(true);
    const sarah = await guardianAccess("sarah", "mom");
    expect(sarah.active).toBe(true);
    expect(sarah.can("health")).toBe(false);
    expect(sarah.can("audio")).toBe(false);
    expect(sarah.can("location")).toBe(true);
    const owen = await guardianAccess("owen", "mom"); // no permissions map: defaults
    expect([owen.can("location"), owen.can("battery"), owen.can("health"), owen.can("audio")]).toEqual([true, true, false, false]);
  });

  test("revoked, strangers, other world, self and bad ids get nothing", async () => {
    for (const [g, p] of [["kevin", "mom"], ["mallory", "mom"], ["synthbot-g", "mom"], ["mom", "mom"], ["hana", "mom/x"], ["hana", ""], ["hana", 42]]) {
      const a = await guardianAccess(g as string, p);
      expect(a.active).toBe(false);
      expect(a.can("health")).toBe(false);
      expect(a.can("location")).toBe(false);
    }
  });

  test("a non-boolean value means the default, never a grant", () => {
    const link = { status: "active", permissions: { canSeeHealth: "yes", canHearEmergencyAudio: 1, canSeeLocation: null } };
    expect(linkAllows(link, "health")).toBe(false);
    expect(linkAllows(link, "audio")).toBe(false);
    expect(linkAllows(link, "location")).toBe(true);
    expect(linkAllows({ status: "revoked", permissions: ALL }, "health")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
describe("medical card: GET/PUT /v1/medical-card/:userId", () => {
  test("a guardian with the health permission reads and edits it", async () => {
    const res = await as("hana").get("/v1/medical-card/mom");
    expect(res.status).toBe(200);
    expect(res.body.bloodType).toBe("O+");
    const put = await as("hana").put("/v1/medical-card/mom", { bloodType: "A+" });
    expect(put.status).toBe(200);
    expect(readDoc("medical_cards/mom")).toMatchObject({ bloodType: "A+", lastEditedBy: "hana" });
  });

  test("an active guardian without it gets 403 on read and write, and nothing changes", async () => {
    for (const g of ["sarah", "owen"]) {
      const res = await as(g).get("/v1/medical-card/mom");
      expect(res.status).toBe(403);
      expect(JSON.stringify(res.body)).not.toContain("O+");
      expect((await as(g).put("/v1/medical-card/mom", { bloodType: "B-" })).status).toBe(403);
    }
    expect(readDoc("medical_cards/mom")!.bloodType).toBe("O+");
  });

  test("revoked guardians, strangers and a bot on a mixed link get 403", async () => {
    for (const g of ["kevin", "mallory", "synthbot-g"]) {
      expect((await as(g).get("/v1/medical-card/mom")).status).toBe(403);
      expect((await as(g).put("/v1/medical-card/mom", { bloodType: "B-" })).status).toBe(403);
    }
  });

  test("the person's own access is unchanged", async () => {
    const res = await as("mom").get("/v1/medical-card");
    expect(res.status).toBe(200);
    expect(res.body.insurancePolicyNumber).toBe("POL-123");
    expect((await as("mom").put("/v1/medical-card", { bloodType: "AB+" })).status).toBe(200);
    expect(readDoc("medical_cards/mom")!.bloodType).toBe("AB+");
  });

  test("the person's share link is unaffected", async () => {
    const made = await as("mom").post("/v1/medical-card/share");
    expect(made.status).toBe(200);
    const res = await request(app).get(`/v1/medical-card/share/${made.body.token}`);
    expect(res.status).toBe(200);
    expect(res.body.bloodType).toBe("O+");
  });
});

// ---------------------------------------------------------------------------
describe("insurance exports", () => {
  const body = (extra: object = {}) => ({ incidentDate: new Date(incident).toISOString(), windowHours: 24, protectedPersonId: "mom", ...extra });

  test("claim materials: no medical data for a guardian without the health permission", async () => {
    const res = await as("sarah").post("/v1/insurance/claim-materials", body({ includeMedicalCard: true }));
    expect(res.status).toBe(200);
    expect(res.body.sosEvents).toHaveLength(1); // the rest of the export still works
    expect(res.body.medicalSnapshot).toBeNull();
    expect(JSON.stringify(res.body)).not.toContain("POL-123");
    expect(JSON.stringify(res.body)).not.toContain("penicillin");
  });

  test("claim materials: medical snapshot with the permission, and for the person", async () => {
    const hana = await as("hana").post("/v1/insurance/claim-materials", body());
    expect(hana.status).toBe(200);
    expect(hana.body.medicalSnapshot).toMatchObject({ bloodType: "O+", policyNumber: "POL-123" });
    const mom = await as("mom").post("/v1/insurance/claim-materials", body({ protectedPersonId: undefined }));
    expect(mom.body.medicalSnapshot).toMatchObject({ bloodType: "O+" });
  });

  test("claim materials: a bot on a mixed link is refused", async () => {
    expect((await as("synthbot-g").post("/v1/insurance/claim-materials", body())).status).toBe(403);
  });

  test("claim report: medical card only with the permission", async () => {
    const sarah = await as("sarah").post("/v1/insurance/claim-report", { incidentDate: new Date(incident).toISOString(), protectedPersonId: "mom" });
    expect(sarah.status).toBe(200);
    expect(sarah.body.medicalCard).toBeNull();
    expect(JSON.stringify(sarah.body)).not.toContain("penicillin");
    const hana = await as("hana").post("/v1/insurance/claim-report", { incidentDate: new Date(incident).toISOString(), protectedPersonId: "mom" });
    expect(hana.body.medicalCard).toMatchObject({ bloodType: "O+" });
    const mom = await as("mom").post("/v1/insurance/claim-report", { incidentDate: new Date(incident).toISOString() });
    expect(mom.body.medicalCard).toMatchObject({ bloodType: "O+" });
    expect((await as("kevin").post("/v1/insurance/claim-report", { incidentDate: new Date(incident).toISOString(), protectedPersonId: "mom" })).status).toBe(403);
  });
});

// ---------------------------------------------------------------------------
describe("emergency audio: voice notes and their transcripts", () => {
  test("a guardian without the audio permission does not get the person's notes", async () => {
    const res = await as("sarah").get("/v1/sos/s1/voice-notes");
    expect(res.status).toBe(200);
    expect(res.body.notes.map((n: { id: string }) => n.id)).toEqual(["n2"]);
    expect(res.body.personNotesHidden).toBe(true);
    expect(JSON.stringify(res.body)).not.toContain("stairs");
  });

  test("with the permission, and for the person, every note", async () => {
    const hana = await as("hana").get("/v1/sos/s1/voice-notes");
    expect(hana.body.notes.map((n: { id: string }) => n.id)).toEqual(["n1", "n2"]);
    expect(hana.body.personNotesHidden).toBeUndefined();
    const mom = await as("mom").get("/v1/sos/s1/voice-notes");
    expect(mom.body.notes[0].transcript).toBe("I fell on the stairs");
  });

  test("strangers, revoked guardians and a bot on a mixed link are refused", async () => {
    for (const g of ["mallory", "kevin", "synthbot-g"]) {
      expect((await as(g).get("/v1/sos/s1/voice-notes")).status).toBe(403);
    }
  });

  test("timeline: the transcript in a voice-note entry only with the permission", async () => {
    const sarah = await as("sarah").get("/v1/timeline?personId=mom");
    expect(sarah.status).toBe(200);
    const vn = sarah.body.entries.find((e: { type: string }) => e.type === "voiceNote");
    expect(vn.description).toBe("Mom: voice message");
    expect(vn.detail).toBeNull();
    const hana = await as("hana").get("/v1/timeline?personId=mom");
    expect(hana.body.entries.find((e: { type: string }) => e.type === "voiceNote").detail).toBe("I fell on the stairs");
    const mom = await as("mom").get("/v1/timeline");
    expect(mom.body.entries.find((e: { type: string }) => e.type === "voiceNote").detail).toBe("I fell on the stairs");
  });

  test("evidence bundle: no transcript for a guardian without the permission", async () => {
    const window = { protectedPersonId: "mom", timeWindowStart: new Date(incident - HOUR).toISOString(), timeWindowEnd: new Date(incident + HOUR).toISOString() };
    const sarah = await as("sarah").post("/v1/evidence/generate", window);
    expect(sarah.status).toBe(200);
    expect(sarah.body.timeline.length).toBeGreaterThan(0);
    expect(JSON.stringify(sarah.body)).not.toContain("stairs");
    const hana = await as("hana").post("/v1/evidence/generate", window);
    expect(JSON.stringify(hana.body)).toContain("stairs");
  });
});

// ---------------------------------------------------------------------------
describe("battery and phone activity in exports", () => {
  // Heartbeat rows: a moment the phone was in use (phone activity) + its battery
  const HEARTBEATS = [{ timestamp: new Date(incident - 30 * 60_000).toISOString(), source: "app", battery_level: 0.41, battery_state: "unplugged", latitude: 43.65, longitude: -79.38 }];
  const window = { protectedPersonId: "mom", timeWindowStart: new Date(incident - HOUR).toISOString(), timeWindowEnd: new Date(incident + HOUR).toISOString() };
  const bq = () => require("../services/bigquery") as { queryHeartbeats: jest.Mock };

  beforeEach(() => {
    bq().queryHeartbeats.mockResolvedValue(HEARTBEATS);
    seed("sos_events/s1", { ...readDoc("sos_events/s1")!, batteryLevel: 0.23 });
    seed("users/pia", { displayName: "Pia" });
    seed("users/ben", { displayName: "Ben" });
    // Pia may see when the phone is used, not its battery; Ben both
    seed("guardian_links/pia_mom", { guardianId: "pia", protectedPersonId: "mom", status: "active",
      permissions: { ...DEFAULT_LINK_PERMISSIONS, canSeePhoneActivity: true, canSeeBattery: false } });
    seed("guardian_links/ben_mom", { guardianId: "ben", protectedPersonId: "mom", status: "active",
      permissions: { ...DEFAULT_LINK_PERMISSIONS, canSeePhoneActivity: true } });
  });
  afterEach(() => bq().queryHeartbeats.mockResolvedValue([]));

  test("evidence bundle: no heartbeat rows without phone activity; no battery on the SOS without battery", async () => {
    // Sarah (defaults): location and battery, no phone activity
    const sarah = await as("sarah").post("/v1/evidence/generate", window);
    expect(sarah.status).toBe(200);
    expect(sarah.body.heartbeats).toEqual([]);
    expect(sarah.body.sosEvents[0].batteryLevel).toBe(0.23);
    // Location only: neither
    seed("guardian_links/sarah_mom", { ...readDoc("guardian_links/sarah_mom")!, permissions: { ...DEFAULT_LINK_PERMISSIONS, canSeeBattery: false } });
    const hidden = await as("sarah").post("/v1/evidence/generate", window);
    expect(hidden.body.heartbeats).toEqual([]);
    expect(hidden.body.sosEvents).toHaveLength(1);
    expect(hidden.body.sosEvents[0].batteryLevel).toBeNull();
    // Battery values must not appear anywhere (match as JSON numbers, not inside timestamps)
    expect(JSON.stringify(hidden.body)).not.toMatch(/:0\.41[,}\]]/);
    expect(JSON.stringify(hidden.body)).not.toMatch(/:0\.23[,}\]]/);
  });

  test("evidence bundle: phone activity without battery keeps the rows but not their battery", async () => {
    const pia = await as("pia").post("/v1/evidence/generate", window);
    expect(pia.status).toBe(200);
    expect(pia.body.heartbeats).toHaveLength(1);
    expect(pia.body.heartbeats[0]).toMatchObject({ timestamp: HEARTBEATS[0].timestamp, battery_level: null, battery_state: null });
    expect(pia.body.sosEvents[0].batteryLevel).toBeNull();
    const ben = await as("ben").post("/v1/evidence/generate", window);
    expect(ben.body.heartbeats[0]).toMatchObject({ battery_level: 0.41, battery_state: "unplugged" });
    expect(ben.body.sosEvents[0].batteryLevel).toBe(0.23);
  });

  test("evidence bundle: the person keeps everything; no location = no bundle", async () => {
    const mom = await as("mom").post("/v1/evidence/generate", window);
    expect(mom.status).toBe(200);
    expect(mom.body.heartbeats[0]).toMatchObject({ battery_level: 0.41 });
    expect(mom.body.sosEvents[0].batteryLevel).toBe(0.23);
    seed("guardian_links/ben_mom", { ...readDoc("guardian_links/ben_mom")!, permissions: { ...DEFAULT_LINK_PERMISSIONS, canSeePhoneActivity: true, canSeeLocation: false } });
    expect((await as("ben").post("/v1/evidence/generate", window)).status).toBe(403);
    for (const g of ["kevin", "mallory", "synthbot-g"]) expect((await as(g).post("/v1/evidence/generate", window)).status).toBe(403);
  });

  test("share link: heartbeat history only for a holder who may see phone activity, battery only with battery", async () => {
    const open = async (holder: string) => {
      const made = await as(holder).post("/v1/evidence/share", { protectedPersonId: "mom" });
      expect(made.status).toBe(200);
      return request(app).get(`/v1/evidence/share/${made.body.token}`).set("Accept", "application/json");
    };
    expect((await open("sarah")).body.heartbeats).toEqual([]);
    const pia = await open("pia");
    expect(pia.body.heartbeats).toEqual([{ timestamp: HEARTBEATS[0].timestamp, batteryLevel: null, batteryState: null }]);
    expect((await open("ben")).body.heartbeats).toEqual([{ timestamp: HEARTBEATS[0].timestamp, batteryLevel: 0.41, batteryState: "unplugged" }]);
    // The person's own link: everything
    expect((await open("mom")).body.heartbeats[0]).toMatchObject({ batteryLevel: 0.41 });
  });
});

// ---------------------------------------------------------------------------
describe("PUT /v1/protected/guardians/:guardianId/permissions", () => {
  test("a field left out keeps its value: never granted (or removed) by omission", async () => {
    const res = await as("mom").put("/v1/protected/guardians/sarah/permissions", { canSeeLocation: false });
    expect(res.status).toBe(200);
    expect(readDoc("guardian_links/sarah_mom")!.permissions).toEqual({ ...DEFAULT_LINK_PERMISSIONS, canSeeLocation: false });
    // Hana keeps health and audio when an older app sends only some switches
    await as("mom").put("/v1/protected/guardians/hana/permissions", { canSeeBattery: false });
    expect(readDoc("guardian_links/hana_mom")!.permissions).toEqual({ ...ALL, canSeeBattery: false });
    // An old link without a map gets the defaults (audio off)
    await as("mom").put("/v1/protected/guardians/owen/permissions", {});
    expect(readDoc("guardian_links/owen_mom")!.permissions).toEqual(DEFAULT_LINK_PERMISSIONS);
  });

  test("the person switches health and audio on and off explicitly", async () => {
    await as("mom").put("/v1/protected/guardians/sarah/permissions", { ...DEFAULT_LINK_PERMISSIONS, canSeeHealth: true, canHearEmergencyAudio: true });
    expect((await as("sarah").get("/v1/medical-card/mom")).status).toBe(200);
    await as("mom").put("/v1/protected/guardians/sarah/permissions", { ...DEFAULT_LINK_PERMISSIONS });
    expect((await as("sarah").get("/v1/medical-card/mom")).status).toBe(403);
    expect(readDoc("guardian_links/sarah_mom")!.permissions.canHearEmergencyAudio).toBe(false);
  });

  test("non-boolean values are refused", async () => {
    const res = await as("mom").put("/v1/protected/guardians/sarah/permissions", { canSeeHealth: "true" });
    expect(res.status).toBe(400);
    expect(readDoc("guardian_links/sarah_mom")!.permissions.canSeeHealth).toBe(false);
  });
});

// ---------------------------------------------------------------------------
describe("migration: scripts/migrate-guardian-health-access.ts", () => {
  const CUTOFF = new Date("2026-12-05T00:00:00Z");
  const before = ts(CUTOFF.getTime() - 86_400_000);
  const after = ts(CUTOFF.getTime() + 60_000);

  test("classifyLink picks active, real, pre-cutoff links that are not migrated yet", () => {
    const c = CUTOFF.getTime();
    expect(classifyLink("a_b", { status: "active", guardianId: "a", protectedPersonId: "b", createdAt: before, permissions: DEFAULT_LINK_PERMISSIONS }, c)).toBe("migrate");
    expect(classifyLink("a_b", { status: "active", guardianId: "a", protectedPersonId: "b" }, c)).toBe("migrate"); // no dates: predates them
    expect(classifyLink("a_b", { status: "active", guardianId: "a", protectedPersonId: "b", acceptedAt: after }, c)).toBe("createdAfterCutoff");
    expect(classifyLink("a_b", { status: "active", guardianId: "a", protectedPersonId: "b", createdAt: after }, c)).toBe("createdAfterCutoff");
    expect(classifyLink("a_b", { status: "revoked", guardianId: "a", protectedPersonId: "b", createdAt: before }, c)).toBe("notActive");
    expect(classifyLink("synthbot-a_b", { status: "active", guardianId: "synthbot-a", protectedPersonId: "b", createdAt: before }, c)).toBe("synthetic");
    expect(classifyLink("a_synthbot-b", { status: "active", guardianId: "a", protectedPersonId: "synthbot-b", createdAt: before }, c)).toBe("synthetic");
    expect(classifyLink("a_b", { status: "active", guardianId: "a", protectedPersonId: "b", createdAt: before, permissions: ALL }, c)).toBe("alreadyMigrated");
  });

  test("migrationFields sets only the two switches that are not on yet, as dotted fields", () => {
    expect(migrationFields({ canSeeLocation: false, canSeeBattery: true })).toEqual({ "permissions.canSeeHealth": true, "permissions.canHearEmergencyAudio": true });
    expect(migrationFields(undefined)).toEqual({ "permissions.canSeeHealth": true, "permissions.canHearEmergencyAudio": true });
    expect(migrationFields({ canSeeHealth: true, canHearEmergencyAudio: false })).toEqual({ "permissions.canHearEmergencyAudio": true });
    expect(migrationFields({ canSeeHealth: "true" })).toEqual({ "permissions.canSeeHealth": true, "permissions.canHearEmergencyAudio": true });
  });

  test("dry run writes nothing; --apply migrates only the selected links, idempotently", async () => {
    resetFakeAdmin();
    seed("guardian_links/a_p", { guardianId: "a", protectedPersonId: "p", status: "active", createdAt: before, permissions: { ...DEFAULT_LINK_PERMISSIONS, canSeeLocation: false } });
    seed("guardian_links/b_p", { guardianId: "b", protectedPersonId: "p", status: "active", createdAt: after, permissions: DEFAULT_LINK_PERMISSIONS });
    seed("guardian_links/c_p", { guardianId: "c", protectedPersonId: "p", status: "revoked", createdAt: before, permissions: DEFAULT_LINK_PERMISSIONS });
    seed("guardian_links/synthbot-d_p", { guardianId: "synthbot-d", protectedPersonId: "p", status: "active", createdAt: before, permissions: DEFAULT_LINK_PERMISSIONS });
    seed("guardian_links/e_p", { guardianId: "e", protectedPersonId: "p", status: "active" });
    const log = jest.fn();

    const dry = await migrateGuardianHealthAccess({ cutoff: CUTOFF, apply: false, log });
    expect(dry.counts).toMatchObject({ migrate: 2, createdAfterCutoff: 1, synthetic: 1, alreadyMigrated: 0 });
    expect(dry.written).toBe(0);
    expect(readDoc("guardian_links/a_p")!.permissions.canSeeHealth).toBe(false);

    const run = await migrateGuardianHealthAccess({ cutoff: CUTOFF, apply: true, log });
    expect(run.written).toBe(2);
    expect(readDoc("guardian_links/a_p")!.permissions).toEqual({ ...DEFAULT_LINK_PERMISSIONS, canSeeLocation: false, canSeeHealth: true, canHearEmergencyAudio: true });
    expect(readDoc("guardian_links/a_p")!.healthAccessMigratedAt).toBeDefined();
    expect(readDoc("guardian_links/e_p")!.permissions.canSeeHealth).toBe(true);
    expect(readDoc("guardian_links/b_p")!.permissions.canSeeHealth).toBe(false);
    expect(readDoc("guardian_links/c_p")!.permissions.canSeeHealth).toBe(false);
    expect(readDoc("guardian_links/synthbot-d_p")!.permissions.canSeeHealth).toBe(false);

    const again = await migrateGuardianHealthAccess({ cutoff: CUTOFF, apply: true, log });
    expect(again.written).toBe(0);
    expect(again.counts.alreadyMigrated).toBe(2);
  });

  test("a change the person makes after the scan is never overwritten: counted, not written, picked up on the next run", async () => {
    resetFakeAdmin();
    seed("guardian_links/a_p", { guardianId: "a", protectedPersonId: "p", status: "active", createdAt: before, permissions: DEFAULT_LINK_PERMISSIONS });
    seed("guardian_links/b_p", { guardianId: "b", protectedPersonId: "p", status: "active", createdAt: before, permissions: DEFAULT_LINK_PERMISSIONS });
    const plan = await planMigration(CUTOFF);
    expect(plan.todo).toHaveLength(2);
    // Meanwhile the person hides her location from A (the API writes the whole map)
    seed("guardian_links/a_p", { ...readDoc("guardian_links/a_p")!, permissions: { ...DEFAULT_LINK_PERMISSIONS, canSeeLocation: false }, permissionsUpdatedAt: ts(Date.now()) });

    const run = await applyMigration(plan.todo, jest.fn());
    expect(run).toEqual({ written: 1, changedSinceScan: 1, failed: 0 });
    // Her change stands, untouched by the stale snapshot
    expect(readDoc("guardian_links/a_p")!.permissions).toEqual({ ...DEFAULT_LINK_PERMISSIONS, canSeeLocation: false });
    expect(readDoc("guardian_links/a_p")!.healthAccessMigratedAt).toBeUndefined();
    expect(readDoc("guardian_links/b_p")!.permissions).toEqual({ ...DEFAULT_LINK_PERMISSIONS, canSeeHealth: true, canHearEmergencyAudio: true });

    // Next run: A is migrated from what is stored now
    const again = await migrateGuardianHealthAccess({ cutoff: CUTOFF, apply: true, log: jest.fn() });
    expect(again).toMatchObject({ written: 1, changedSinceScan: 0, failed: 0 });
    expect(readDoc("guardian_links/a_p")!.permissions).toEqual({ ...DEFAULT_LINK_PERMISSIONS, canSeeLocation: false, canSeeHealth: true, canHearEmergencyAudio: true });
  });

  test("only the missing switches are written; the rest of the map is left as stored", async () => {
    resetFakeAdmin();
    seed("guardian_links/a_p", { guardianId: "a", protectedPersonId: "p", status: "active", createdAt: before,
      permissions: { canSeeLocation: false, canSeeHealth: true, canHearEmergencyAudio: false, futureSwitch: true } });
    const plan = await planMigration(CUTOFF);
    expect(plan.todo[0].fields).toEqual({ "permissions.canHearEmergencyAudio": true });
    await applyMigration(plan.todo, jest.fn());
    expect(readDoc("guardian_links/a_p")!.permissions).toEqual({ canSeeLocation: false, canSeeHealth: true, canHearEmergencyAudio: true, futureSwitch: true });
  });

  test("--skip-saved leaves links the person saved; the dry run reports both counts", async () => {
    resetFakeAdmin();
    const saved = ts(CUTOFF.getTime() - 3600_000);
    seed("guardian_links/a_p", { guardianId: "a", protectedPersonId: "p", status: "active", createdAt: before, permissions: DEFAULT_LINK_PERMISSIONS, permissionsUpdatedAt: saved });
    seed("guardian_links/b_p", { guardianId: "b", protectedPersonId: "p", status: "active", createdAt: before, permissions: DEFAULT_LINK_PERMISSIONS });
    seed("guardian_links/c_p", { guardianId: "c", protectedPersonId: "p", status: "active", createdAt: before });

    const lines: string[] = [];
    const dry = await migrateGuardianHealthAccess({ cutoff: CUTOFF, apply: false, log: (l) => lines.push(l) });
    expect(dry).toMatchObject({ savedByPerson: 1, selected: 3, skippedSaved: 0, written: 0 });
    expect(lines.join("\n")).toMatch(/to update by default \(saved ones included\): 3/);
    expect(lines.join("\n")).toMatch(/to update with --skip-saved:\s+2/);
    const dryCount = await migrateGuardianHealthAccess({ cutoff: CUTOFF, apply: false, skipSaved: true, log: jest.fn() });
    expect(dryCount).toMatchObject({ selected: 2, skippedSaved: 1, written: 0 });

    const run = await migrateGuardianHealthAccess({ cutoff: CUTOFF, apply: true, skipSaved: true, log: jest.fn() });
    expect(run).toMatchObject({ written: 2, skippedSaved: 1 });
    expect(readDoc("guardian_links/a_p")!.permissions).toEqual(DEFAULT_LINK_PERMISSIONS);
    expect(readDoc("guardian_links/b_p")!.permissions.canSeeHealth).toBe(true);
    expect(readDoc("guardian_links/c_p")!.permissions).toEqual({ canSeeHealth: true, canHearEmergencyAudio: true });

    // Default (no flag): the saved link is migrated too
    const all = await migrateGuardianHealthAccess({ cutoff: CUTOFF, apply: true, log: jest.fn() });
    expect(all).toMatchObject({ written: 1, skippedSaved: 0 });
    expect(readDoc("guardian_links/a_p")!.permissions.canHearEmergencyAudio).toBe(true);
  });

  test("--before is required and must be a date", () => {
    expect(parseArgs([])).toHaveProperty("error");
    expect(parseArgs(["--before=nope"])).toHaveProperty("error");
    expect(parseArgs(["--before=2026-12-05T00:00:00Z", "--aply"])).toHaveProperty("error");
    expect(parseArgs(["--before=2026-12-05T00:00:00Z"])).toMatchObject({ apply: false, skipSaved: false });
    expect(parseArgs(["--before=2026-12-05T00:00:00Z", "--apply"])).toMatchObject({ apply: true, skipSaved: false });
    expect(parseArgs(["--before=2026-12-05T00:00:00Z", "--skip-saved"])).toMatchObject({ apply: false, skipSaved: true });
    expect(parseArgs(["--before=2026-12-05T00:00:00Z", "--skip-saved", "--apply"])).toMatchObject({ apply: true, skipSaved: true });
    expect(parseArgs(["--before=2026-12-05T00:00:00Z", "--skipsaved"])).toHaveProperty("error");
  });
});
