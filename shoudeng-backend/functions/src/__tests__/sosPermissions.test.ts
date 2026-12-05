/**
 * During an SOS, a guardian the person hid her location (or battery) from still gets
 * the SOS — but never where she is (T1, T2), and share links die with the guardian's
 * access (T4). Real routers and escalation against the in-memory Firestore; real push
 * payloads (fake APNs), mocked SMS / Twilio.
 *
 *  - sarah: sees everything (default permissions)
 *  - kevin: location and battery hidden
 */
jest.mock("firebase-admin", () => require("./helpers/fakeAdmin").fakeAdminModule);
jest.mock("firebase-admin/firestore", () => require("./helpers/fakeAdmin").fakeFirestoreSubmodule);
jest.mock("@google-cloud/bigquery", () => ({
  BigQuery: jest.fn().mockImplementation(() => ({
    query: jest.fn(async () => [[]]),
    dataset: () => ({ table: () => ({ insert: jest.fn(async () => undefined) }) }),
  })),
}));

const mockSms = {
  sendSOSSms: jest.fn(async (..._a: unknown[]) => true),
};
jest.mock("../services/sms", () => ({
  ...jest.requireActual("../services/sms"),
  sendSOSSms: (...a: unknown[]) => mockSms.sendSOSSms(...a),
  hasAppInstalled: async () => true,
}));
jest.mock("../services/twilio", () => {
  const initiateVoiceCall = jest.fn(async () => null);
  return {
    ...jest.requireActual("../services/twilio"),
    initiateVoiceCall,
    // The escalation calls placeVoiceCall: answered from the initiateVoiceCall mock
    placeVoiceCall: async (...a: unknown[]) => {
      const sid = await (initiateVoiceCall as (...x: unknown[]) => Promise<string | null>)(...a);
      return { callSid: sid, outcome: sid ? "placed" : "not_placed", token: null };
    },
  };
});

import request from "supertest";
import { resetFakeAdmin, seed, readDoc, listDocs, sentMessages, tokenFor, ts } from "./helpers/fakeAdmin";
import { advanceEscalation, initialEscalationFields, sosFor, SOSStatus } from "../services/escalation";

const { app } = require("../app");
const auth = (uid: string) => ({ Authorization: `Bearer ${tokenFor(uid)}` });

const T0 = new Date("2026-10-30T03:00:00Z");
const at = (sec: number) => new Date(T0.getTime() + sec * 1000);

const HIDDEN = { canSeeLocation: false, canSeeBattery: false, canSeeHealth: false, canSeePhoneActivity: false, canHearEmergencyAudio: false };

function seedFamily() {
  seed("users/mom", { displayName: "Mom", role: "protected", timeZone: "Asia/Shanghai", locale: "en" });
  seed("users/sarah", { displayName: "Sarah", role: "guardian", locale: "en", phone: "+14165550101" });
  seed("users/kevin", { displayName: "Kevin", role: "guardian", locale: "en", phone: "+14165550102" });
  seed("guardian_links/sarah_mom", { guardianId: "sarah", protectedPersonId: "mom", status: "active" });
  seed("guardian_links/kevin_mom", { guardianId: "kevin", protectedPersonId: "mom", status: "active", permissions: HIDDEN });
  seed("device_tokens/t_sarah", { userId: "sarah", token: "tok-sarah" });
  seed("device_tokens/t_kevin", { userId: "kevin", token: "tok-kevin" });
}

function seedSOS(extra: Record<string, unknown> = {}) {
  seed("sos_events/sos1", {
    protectedPersonId: "mom",
    triggeredAt: ts(T0),
    resolvedAt: null,
    acknowledgedBy: null,
    batteryLevel: 0.23,
    latitude: 30.6586,
    longitude: 104.0647,
    trail: [{ latitude: 30.6586, longitude: 104.0647, at: T0.toISOString() }],
    route: { name: "Clinic", latitude: 30.66, longitude: 104.06, mode: "walking", sharedAt: T0.toISOString() },
    lastVehicleExit: { latitude: 30.65, longitude: 104.05, accuracy: 10, address: "Exit St", parked: false },
    ...initialEscalationFields(ts(T0) as any),
    ...extra,
  });
}

const pushTo = (token: string) => sentMessages.filter((m) => m.token === token);

beforeEach(() => {
  resetFakeAdmin();
  jest.clearAllMocks();
  mockSms.sendSOSSms.mockImplementation(async () => true);
  process.env.PUBLIC_API_BASE_URL = "https://us-central1-test.cloudfunctions.net/api";
  seedFamily();
});

describe("sosFor", () => {
  const full = (): SOSStatus => ({
    latitude: 1, longitude: 2, batteryLevel: 0.5, trail: [{ latitude: 1, longitude: 2, at: "x" }],
    route: { name: "Clinic", latitude: 1, longitude: 2, mode: "walking", sharedAt: "x" },
    lastVehicleExit: { latitude: 1, longitude: 2, accuracy: 0, time: null, address: null, precision: "approximate", parked: false },
    personName: "Mom",
  } as unknown as SOSStatus);

  it("keeps everything for a default link and hides per permission otherwise", () => {
    expect(sosFor({ status: "active" }, full())).toEqual(full());
    const hidden = sosFor({ permissions: { canSeeLocation: false } }, full());
    expect(hidden).toMatchObject({ latitude: null, longitude: null, trail: [], route: null, batteryLevel: 0.5, personName: "Mom" });
    expect(hidden).not.toHaveProperty("lastVehicleExit");
    expect(sosFor({ permissions: { canSeeBattery: false } }, full())).toMatchObject({ latitude: 1, batteryLevel: null });
  });

  it("returns a copy (the shared status is not mutated)", () => {
    const s = full();
    sosFor({ permissions: { canSeeLocation: false, canSeeBattery: false } }, s);
    expect(s.latitude).toBe(1);
    expect(s.batteryLevel).toBe(0.5);
  });
});

describe("guardian dashboard and /sos/active (T1)", () => {
  it("a hidden guardian sees the SOS without location or battery; a visible one sees both", async () => {
    seedSOS();
    const dash = async (uid: string) => {
      const r = await request(app).get("/v1/guardian/protected-persons").set(auth(uid));
      expect(r.status).toBe(200);
      return r.body[0].activeSOS;
    };
    const active = async (uid: string) => {
      const r = await request(app).get("/v1/guardian/sos/active?personId=mom").set(auth(uid));
      expect(r.status).toBe(200);
      expect(r.body.active).toBe(true);
      return r.body.sos;
    };
    for (const sos of [await dash("kevin"), await active("kevin")]) {
      expect(sos).toMatchObject({
        sosEventId: "sos1", personName: "Mom",
        latitude: null, longitude: null, trail: [], route: null, batteryLevel: null,
      });
      expect(sos.lastVehicleExit).toBeUndefined();
      expect(JSON.stringify(sos)).not.toContain("30.6");
      expect(JSON.stringify(sos)).not.toContain("Clinic");
    }
    for (const sos of [await dash("sarah"), await active("sarah")]) {
      expect(sos).toMatchObject({ latitude: 30.6586, longitude: 104.0647, batteryLevel: 0.23 });
      expect(sos.trail).toHaveLength(1);
      expect(sos.route.name).toBe("Clinic");
      expect(sos.lastVehicleExit.latitude).toBe(30.65);
    }
  });
});

describe("escalation (T2)", () => {
  it("each guardian's SOS push carries only what they may see", async () => {
    seedSOS();
    expect((await advanceEscalation("sos1", at(0))).ran).toBe("hop1");
    const [kevin] = pushTo("tok-kevin");
    const [sarah] = pushTo("tok-sarah");
    expect(kevin.payload).toMatchObject({ action: "sos_alert", sos_id: "sos1", person_id: "mom" });
    expect(kevin.payload.lat).toBeUndefined();
    expect(kevin.payload.lng).toBeUndefined();
    expect(kevin.payload.battery).toBeUndefined();
    expect(kevin.payload.aps.alert.body).not.toContain("23%");
    expect(sarah.payload).toMatchObject({ lat: "30.6586", lng: "104.0647", battery: "0.23" });
    expect(sarah.payload.aps.alert.body).toContain("23%");
  });

  it("the +120 s share step sends a per-recipient link only to guardians who may see location", async () => {
    seedSOS({ escalationNextStep: "share", escalationNextAt: ts(at(120)) });
    expect((await advanceEscalation("sos1", at(120))).ran).toBe("share");
    const calls = mockSms.sendSOSSms.mock.calls;
    const byGuardian = Object.fromEntries(calls.map((c) => [c[0], c[3]]));
    expect(Object.keys(byGuardian).sort()).toEqual(["kevin", "sarah"]);
    expect(byGuardian.kevin).toBeUndefined();
    expect(String(byGuardian.sarah)).toMatch(/\/v1\/evidence\/share\/[0-9a-f]{64}$/);
    const shares = listDocs("evidence_shares");
    expect(shares).toHaveLength(1);
    expect(shares[0].id).toBe(String(byGuardian.sarah).split("/").pop());
    expect(shares[0].data).toMatchObject({ protectedPersonId: "mom", createdBy: "system_escalation", recipientGuardianId: "sarah" });
    const log = readDoc("sos_events/sos1")!.escalationLog.filter((e: { hop: number }) => e.hop === 4);
    expect(Object.fromEntries(log.map((e: { targetId: string; channel: string }) => [e.targetId, e.channel])))
      .toEqual({ sarah: "sms_link", kevin: "sms_no_link" });

    // The link opens for Sarah
    const open = await request(app).get(`/v1/evidence/share/${shares[0].id}`).set("Accept", "application/json");
    expect(open.status).toBe(200);
  });

  it("an undelivered link (SMS off) is not left behind", async () => {
    mockSms.sendSOSSms.mockImplementation(async () => false);
    seedSOS({ escalationNextStep: "share", escalationNextAt: ts(at(120)) });
    await advanceEscalation("sos1", at(120));
    expect(listDocs("evidence_shares")).toHaveLength(0);
  });

  it("the shared destination is pushed only to guardians who may see location", async () => {
    seedSOS({ route: null });
    const r = await request(app).post("/v1/sos/route").set(auth("mom"))
      .send({ name: "Second Hospital", latitude: 30.66, longitude: 104.06, mode: "walking" });
    expect(r.status).toBe(200);
    const routePushes = sentMessages.filter((m) => m.payload.action === "sos_route");
    expect(routePushes.map((m) => m.token)).toEqual(["tok-sarah"]);
    expect(JSON.stringify(pushTo("tok-kevin"))).not.toContain("Second Hospital");
  });
});

describe("share links follow the holder's access (T4)", () => {
  const future = () => ts(Date.now() + 3600_000);
  const open = (token: string) => request(app).get(`/v1/evidence/share/${token}`).set("Accept", "application/json");

  beforeEach(() => {
    seed("user_telemetry/mom", { latitude: 30.6, longitude: 104.0, locationTimestamp: ts(Date.now()), batteryLevel: 0.2 });
    seed("evidence_shares/sent", { protectedPersonId: "mom", createdBy: "system_escalation", recipientGuardianId: "sarah", expiresAt: future(), accessCount: 0, maxAccess: 10 });
    seed("evidence_shares/made", { protectedPersonId: "mom", createdBy: "sarah", expiresAt: future(), accessCount: 0, maxAccess: 10 });
    seed("evidence_shares/own", { protectedPersonId: "mom", createdBy: "mom", expiresAt: future(), accessCount: 0, maxAccess: 10 });
    seed("evidence_shares/kevins", { protectedPersonId: "mom", createdBy: "system_escalation", recipientGuardianId: "kevin", expiresAt: future(), accessCount: 0, maxAccess: 10 });
    seed("evidence_shares/other", { protectedPersonId: "dad", createdBy: "sarah", expiresAt: future(), accessCount: 0, maxAccess: 10 });
  });

  it("opens while the guardian may see location", async () => {
    expect((await open("sent")).status).toBe(200);
    expect((await open("made")).status).toBe(200);
  });

  it("410 once the guardian's link is revoked (even if nothing deleted the share)", async () => {
    seed("guardian_links/sarah_mom", { ...readDoc("guardian_links/sarah_mom"), status: "revoked" });
    for (const t of ["sent", "made"]) {
      const r = await open(t);
      expect(r.status).toBe(410);
      expect(r.body).toEqual({ error: "Share link has expired" });
    }
    expect(readDoc("evidence_shares/sent")!.accessCount).toBe(0);
    // The person's own link is unaffected
    expect((await open("own")).status).toBe(200);
  });

  it("410 once location is hidden from the guardian", async () => {
    seed("guardian_links/sarah_mom", { ...readDoc("guardian_links/sarah_mom"), permissions: { canSeeLocation: false } });
    expect((await open("sent")).status).toBe(410);
    expect((await open("made")).status).toBe(410);
    expect((await open("kevins")).status).toBe(410); // Kevin never had location
  });

  it("hides battery from a holder the person hid it from", async () => {
    seed("guardian_links/sarah_mom", { ...readDoc("guardian_links/sarah_mom"), permissions: { canSeeBattery: false } });
    const r = await open("sent");
    expect(r.status).toBe(200);
    expect(r.body.latest).toMatchObject({ latitude: 30.6, batteryLevel: null });
    const html = await request(app).get("/v1/evidence/share/made").set("Accept", "text/html");
    expect(html.text).not.toContain("battery");
  });

  it("removing a guardian deletes the share links they made or were sent", async () => {
    const r = await request(app).delete("/v1/protected/guardians/sarah").set(auth("mom"));
    expect(r.status).toBe(200);
    expect(listDocs("evidence_shares").map((d) => d.id).sort()).toEqual(["kevins", "other", "own"]);
  });

  it("removing a guardian succeeds even if the share cleanup fails: watch-back still ends, links still die", async () => {
    // Mom watches Sarah back
    seed("guardian_links/mom_sarah", { guardianId: "mom", protectedPersonId: "sarah", status: "active", watchBack: true });
    const evidence = require("../services/evidence");
    const spy = jest.spyOn(evidence, "revokeGuardianShares").mockRejectedValueOnce(new Error("deadline exceeded"));
    const quiet = jest.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const r = await request(app).delete("/v1/protected/guardians/sarah").set(auth("mom"));
      expect(r.status).toBe(200);
      expect(r.body).toEqual({ success: true });
      expect(spy).toHaveBeenCalledWith("sarah", "mom");
    } finally {
      spy.mockRestore();
      quiet.mockRestore();
    }
    expect(readDoc("guardian_links/sarah_mom")).toMatchObject({ status: "revoked", revokedBy: "mom" });
    expect(readDoc("guardian_links/mom_sarah")).toBeUndefined();
    // The shares were not deleted, but no longer open
    expect(listDocs("evidence_shares")).toHaveLength(5);
    expect((await open("sent")).status).toBe(410);
    expect((await open("made")).status).toBe(410);
  });

  it("hiding location from a guardian deletes their share links; other permission changes don't", async () => {
    const keep = await request(app).put("/v1/protected/guardians/sarah/permissions").set(auth("mom"))
      .send({ canSeeLocation: true, canSeeBattery: false });
    expect(keep.status).toBe(200);
    expect(keep.body).toEqual({ success: true });
    expect(listDocs("evidence_shares")).toHaveLength(5);

    const hide = await request(app).put("/v1/protected/guardians/sarah/permissions").set(auth("mom"))
      .send({ canSeeLocation: false });
    expect(hide.status).toBe(200);
    expect(hide.body).toEqual({ success: true });
    expect(listDocs("evidence_shares").map((d) => d.id).sort()).toEqual(["kevins", "other", "own"]);
  });

  it("a rejected permission update deletes nothing", async () => {
    const r = await request(app).put("/v1/protected/guardians/sarah/permissions").set(auth("dad"))
      .send({ canSeeLocation: false });
    expect(r.status).toBe(404);
    expect(listDocs("evidence_shares")).toHaveLength(5);
  });
});
