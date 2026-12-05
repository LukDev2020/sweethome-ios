/**
 * user_telemetry.activeSosId is set and cleared by the SOS code itself (no trigger
 * lag): createSOSEvent marks it, POST /v1/sos/resolve clears it. Neither may ever
 * fail an SOS. Also: one writer of the check-in state (lastCheckInAt +
 * checkinOverdueAt), shared by the routes and the checkins trigger.
 */
jest.mock("firebase-admin", () => require("./helpers/fakeAdmin").fakeAdminModule);
jest.mock("firebase-admin/firestore", () => require("./helpers/fakeAdmin").fakeFirestoreSubmodule);
jest.mock("../services/fcm", () => ({
  sendSOSResolvedNotification: jest.fn(async () => undefined),
  sendSOSEndedByPersonNotification: jest.fn(async () => undefined),
  sendSOSRouteNotification: jest.fn(async () => undefined),
}));

import express from "express";
import request from "supertest";
import { resetFakeAdmin, seed, readDoc, ts, tokenFor, fakeDb } from "./helpers/fakeAdmin";
import { createSOSEvent } from "../services/sosTrigger";
import { noteCheckIn } from "../services/telemetryState";
import { onCheckinCreate } from "../triggers/telemetrySync";
import { CHECKIN_OVERDUE_MS } from "../services/dueAt";

const app = express();
app.use(express.json());
app.use("/v1/sos", require("../routes/sos").default);
const resolve = (uid: string, sosEventId: string) =>
  request(app).post("/v1/sos/resolve").set("Authorization", `Bearer ${tokenFor(uid)}`)
    .send({ sosEventId, resolution: uid === "mom" ? "protectedCancelled" : "guardianConfirmedSafe" });

/** user_telemetry unreachable (every call on it throws) */
function breakTelemetry() {
  const real = fakeDb.collection.bind(fakeDb);
  return jest.spyOn(fakeDb, "collection").mockImplementation(((name: string) => {
    if (name === "user_telemetry") return { doc: () => { throw new Error("telemetry down"); } };
    return real(name);
  }) as typeof fakeDb.collection);
}

beforeEach(() => {
  resetFakeAdmin();
  seed("users/mom", { displayName: "Mom", role: "protected" });
  seed("guardian_links/sarah_mom", { guardianId: "sarah", protectedPersonId: "mom", status: "active" });
  seed("user_telemetry/mom", { latitude: 30.66, longitude: 104.07, activeSosId: null, activeSosVerifiedAt: ts(Date.now()) });
});
afterEach(() => jest.restoreAllMocks());

describe("activeSosId set by the SOS code", () => {
  it("a new SOS is marked on user_telemetry at once", async () => {
    const r = await createSOSEvent({ personId: "mom", triggerMethod: "longPress" });
    expect(r.created).toBe(true);
    const tel = readDoc("user_telemetry/mom")!;
    expect(tel.activeSosId).toBe(r.sosEventId);
    expect(tel.activeSosVerifiedAt.toMillis()).toBeGreaterThan(Date.now() - 5000);
  });

  it("resolving clears it (person or guardian)", async () => {
    for (const who of ["mom", "sarah"]) {
      const { sosEventId } = await createSOSEvent({ personId: "mom" });
      expect(readDoc("user_telemetry/mom")!.activeSosId).toBe(sosEventId);
      const res = await resolve(who, sosEventId);
      expect(res.status).toBe(200);
      expect(readDoc("user_telemetry/mom")!.activeSosId).toBeNull();
    }
  });

  it("an SOS is created and resolved even when user_telemetry can't be written", async () => {
    jest.spyOn(console, "warn").mockImplementation(() => undefined);
    const spy = breakTelemetry();
    const r = await createSOSEvent({ personId: "mom" });
    expect(r.created).toBe(true);
    expect(readDoc(`sos_events/${r.sosEventId}`)!.resolvedAt).toBeNull();
    const res = await resolve("mom", r.sosEventId);
    spy.mockRestore();
    expect(res.status).toBe(200);
    expect(readDoc(`sos_events/${r.sosEventId}`)!.resolvedAt).not.toBeNull();
  });
});

describe("check-in state: one writer, one field name", () => {
  it("noteCheckIn writes lastCheckInAt and checkinOverdueAt together, never moving back", async () => {
    const at = new Date(Date.now() - 60_000);
    await noteCheckIn("mom", at);
    let tel = readDoc("user_telemetry/mom")!;
    expect(tel.lastCheckInAt.toMillis()).toBe(at.getTime());
    expect(tel.checkinOverdueAt.toMillis()).toBe(at.getTime() + CHECKIN_OVERDUE_MS);
    expect(tel.lastCheckinAt).toBeUndefined();
    // A replayed older check-in leaves both
    await noteCheckIn("mom", new Date(at.getTime() - 3600_000));
    tel = readDoc("user_telemetry/mom")!;
    expect(tel.lastCheckInAt.toMillis()).toBe(at.getTime());
    expect(tel.checkinOverdueAt.toMillis()).toBe(at.getTime() + CHECKIN_OVERDUE_MS);
  });

  it("the checkins trigger after the route wrote the same check-in changes nothing", async () => {
    const at = new Date(Date.now() - 1000);
    await noteCheckIn("mom", at);
    const before = { ...readDoc("user_telemetry/mom")! };
    // e.g. the job re-armed the deadline after a reminder: the trigger must not undo it
    seed("user_telemetry/mom", { ...before, checkinOverdueAt: ts(Date.now() + 3 * 3600_000) });
    await onCheckinCreate({ userId: "mom", timestamp: ts(at) });
    expect(readDoc("user_telemetry/mom")!.checkinOverdueAt.toMillis()).toBeGreaterThan(Date.now() + 2 * 3600_000);
  });

  it("a failed write: the route path swallows it, the trigger throws so the event is retried", async () => {
    seed("user_telemetry/mom", { lastHeartbeat: ts(Date.now()) });
    const at = new Date(Date.now() - 1000);
    const broken = jest.spyOn(fakeDb, "runTransaction").mockRejectedValue(new Error("UNAVAILABLE"));
    jest.spyOn(console, "warn").mockImplementation(() => undefined);
    await expect(noteCheckIn("mom", at)).resolves.toBeUndefined();               // POST /checkin: non-fatal
    await expect(onCheckinCreate({ userId: "mom", timestamp: ts(at) })).rejects.toThrow("UNAVAILABLE");
    broken.mockRestore();
    // The retried event lands
    await onCheckinCreate({ userId: "mom", timestamp: ts(at) });
    expect(readDoc("user_telemetry/mom")!.lastCheckInAt.toMillis()).toBe(at.getTime());
  });

  it("the trigger never creates telemetry for an erased account", async () => {
    await onCheckinCreate({ userId: "gone", timestamp: ts(new Date()) });
    expect(readDoc("user_telemetry/gone")).toBeUndefined();
  });
});
