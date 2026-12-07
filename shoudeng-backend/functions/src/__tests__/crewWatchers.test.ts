/**
 * Shift watchers are re-checked when each alert is SENT, not only at shift start (T8):
 *  - a guardian revoked mid-shift and a crew mate who left get no "shift overdue",
 *    "Still OK?" missed or crash push; current watchers still do
 *  - leaving a crew takes the leaver off former mates' running shifts (and the
 *    former mates off the leaver's)
 *  - none of these pushes carries coordinates, so a guardian whose link hides the
 *    location learns no position from them
 * Pushes go through the real fcm/push code to the fake APNs transport (sentMessages).
 */
jest.mock("firebase-admin", () => require("./helpers/fakeAdmin").fakeAdminModule);
jest.mock("firebase-admin/firestore", () => require("./helpers/fakeAdmin").fakeFirestoreSubmodule);
jest.mock("../middleware/rateLimit", () => ({
  ...jest.requireActual("../middleware/rateLimit"),
  createRateLimiter: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));

import express from "express";
import request from "supertest";
import { resetFakeAdmin, seed, readDoc, ts, tokenFor, sentMessages } from "./helpers/fakeAdmin";
import { checkOverdueShifts, checkStillOk } from "../services/crew";
import { reportCrash } from "../services/safetyEvents";

const app = express();
app.use(express.json());
app.use("/v1/crew", require("../routes/crew").default);
const as = (uid: string) => ({
  post: (p: string, body: object = {}) => request(app).post(p).set("Authorization", `Bearer ${tokenFor(uid)}`).send(body),
});

const KAI = { latitude: -37.8125, longitude: 144.9685 };
const tokenOf = (uid: string) => `tok-${uid}`;
const reached = (action: string) => [...new Set(sentMessages
  .filter((m) => m.payload.action === action)
  .map((m) => m.token.replace("tok-", "")))].sort();

const PEOPLE = ["kai", "wei", "ahmed", "mum", "exg", "dad"];

beforeEach(async () => {
  resetFakeAdmin();
  for (const id of PEOPLE) {
    seed(`users/${id}`, { displayName: id[0].toUpperCase() + id.slice(1), role: "protected", timeZone: "Australia/Melbourne" });
    seed(`device_tokens/d_${id}`, { userId: id, token: tokenOf(id) });
  }
  seed("user_telemetry/kai", { ...KAI, locationTimestamp: ts(Date.now()) });
  seed("guardian_links/mum_kai", { guardianId: "mum", protectedPersonId: "kai", status: "active" });
  seed("guardian_links/exg_kai", { guardianId: "exg", protectedPersonId: "kai", status: "active" });
  // Dad may not see Kai's location
  seed("guardian_links/dad_kai", { guardianId: "dad", protectedPersonId: "kai", status: "active",
    permissions: { canSeeLocation: false } });
  const code = (await as("kai").post("/v1/crew", { name: "CBD" })).body.crew.inviteCode as string;
  await as("wei").post("/v1/crew/join", { code });
  await as("ahmed").post("/v1/crew/join", { code });
});

/** Kai on shift, overdue, with a missed "Still OK?" pending; all five watch it. */
async function overdueShift() {
  const past = new Date(Date.now() - 31 * 60_000);
  const res = await as("kai").post("/v1/crew/shift", { onShift: true, plannedEnd: past.toISOString(),
    watcherIds: ["wei", "ahmed", "mum", "exg", "dad"] });
  expect(res.status).toBe(200);
  const shift = readDoc("rider_shifts/kai")!;
  seed("rider_shifts/kai", { ...shift, checkDueAt: ts(past),
    stillOk: { everyMin: 60, fromHour: 0, toHour: 0, nextAt: ts(past), sentAt: ts(new Date(Date.now() - 20 * 60_000)) } });
  sentMessages.length = 0;
}

/** The guardian link ends (DELETE /v1/protected/guardians/:id sets "revoked") */
const revoke = (guardianId: string) =>
  seed(`guardian_links/${guardianId}_kai`, { ...readDoc(`guardian_links/${guardianId}_kai`)!, status: "revoked" });

async function sendAllThree() {
  expect(await checkOverdueShifts()).toBe(1);
  expect(await checkStillOk()).toBe(1);
  await reportCrash("kai", { clientEventId: "crash-0001", hurt: false, ...KAI });
}

describe("watchers are re-checked at send time", () => {
  it("before any change, every watcher is told", async () => {
    await overdueShift();
    await sendAllThree();
    for (const action of ["shift_overdue", "shift_still_ok_missed", "crash_reported"]) {
      expect(reached(action)).toEqual(["ahmed", "dad", "exg", "mum", "wei"]);
    }
  });

  it("a revoked guardian and an ex-crew mate get no overdue, missed or crash alert; current watchers do", async () => {
    await overdueShift();
    revoke("exg");
    expect((await as("ahmed").post("/v1/crew/leave")).status).toBe(200);
    // Leaving took Ahmed off Kai's running shift and saved watchers
    expect(readDoc("rider_shifts/kai")!.watcherIds).toEqual(["wei", "mum", "exg", "dad"]);
    expect(readDoc("users/kai")!.riderWatchers).toEqual(["wei", "mum", "exg", "dad"]);
    await sendAllThree();
    for (const action of ["shift_overdue", "shift_still_ok_missed", "crash_reported"]) {
      expect(reached(action)).toEqual(["dad", "mum", "wei"]);
    }
  });

  it("a stale snapshot (not pruned) is still filtered when the alert goes out", async () => {
    await overdueShift();
    revoke("exg");
    await as("ahmed").post("/v1/crew/leave");
    // As if the prune had not happened (shift saved before the fix, a failed write…)
    const stale = ["wei", "ahmed", "mum", "exg", "dad"];
    seed("rider_shifts/kai", { ...readDoc("rider_shifts/kai")!, watcherIds: stale });
    seed("users/kai", { ...readDoc("users/kai")!, riderWatchers: stale });
    await sendAllThree();
    for (const action of ["shift_overdue", "shift_still_ok_missed", "crash_reported"]) {
      expect(reached(action)).not.toContain("exg");
      expect(reached(action)).not.toContain("ahmed");
      expect(reached(action)).toEqual(["dad", "mum", "wei"]);
    }
  });

  it("a deleted guardian link counts as revoked", async () => {
    await overdueShift();
    const { fakeDb } = require("./helpers/fakeAdmin");
    await fakeDb.collection("guardian_links").doc("exg_kai").delete();
    await sendAllThree();
    for (const action of ["shift_overdue", "shift_still_ok_missed", "crash_reported"]) {
      expect(reached(action)).not.toContain("exg");
    }
  });

  it("chosen watchers all gone: only the rider's current guardians, never the crew they didn't pick", async () => {
    await overdueShift();
    for (const g of ["mum", "exg", "dad"]) revoke(g);
    await as("ahmed").post("/v1/crew/leave");
    await as("wei").post("/v1/crew/leave");
    // Kai now rides in another crew
    await as("kai").post("/v1/crew/leave");
    const code = (await as("ahmed").post("/v1/crew", { name: "Docklands" })).body.crew.inviteCode as string;
    await as("kai").post("/v1/crew/join", { code });
    seed("rider_shifts/kai", { ...readDoc("rider_shifts/kai")!, crewId: "the-old-crew", watcherIds: ["wei", "exg"] });
    seed("guardian_links/mum_kai", { ...readDoc("guardian_links/mum_kai")!, status: "active" });
    sentMessages.length = 0;
    expect(await checkOverdueShifts()).toBe(1);
    expect(reached("shift_overdue")).toEqual(["mum"]);
    expect(await checkStillOk()).toBe(1);
    expect(reached("shift_still_ok_missed")).toEqual(["mum"]);
  });

  it("no watchers ever chosen: the rider's current crew and current guardians, never the old ones", async () => {
    await overdueShift();
    for (const g of ["exg", "dad"]) revoke(g);
    await as("ahmed").post("/v1/crew/leave");
    await as("wei").post("/v1/crew/leave");
    // Kai now rides in another crew
    await as("kai").post("/v1/crew/leave");
    const code = (await as("ahmed").post("/v1/crew", { name: "Docklands" })).body.crew.inviteCode as string;
    await as("kai").post("/v1/crew/join", { code });
    // A shift saved without watchers (older app)
    const shift: Record<string, unknown> = { ...readDoc("rider_shifts/kai")!, crewId: "the-old-crew" };
    delete shift.watcherIds;
    seed("rider_shifts/kai", shift);
    sentMessages.length = 0;
    expect(await checkOverdueShifts()).toBe(1);
    expect(reached("shift_overdue")).toEqual(["ahmed", "mum"]);

    // An empty list is "none chosen" too
    seed("rider_shifts/kai", { ...shift, watcherIds: [], overdueAlerted: false, checkDueAt: ts(Date.now() - 60_000) });
    sentMessages.length = 0;
    expect(await checkOverdueShifts()).toBe(1);
    expect(reached("shift_overdue")).toEqual(["ahmed", "mum"]);
  });
});

describe("leaving a crew prunes running shifts", () => {
  it("the leaver comes off mates' shifts and the mates off the leaver's; guardians stay", async () => {
    await as("wei").post("/v1/crew/shift", { onShift: true, watcherIds: ["kai", "ahmed"] });
    await overdueShift();
    expect((await as("kai").post("/v1/crew/leave")).status).toBe(200);
    expect(readDoc("rider_shifts/wei")!.watcherIds).toEqual(["ahmed"]);
    expect(readDoc("rider_shifts/kai")!.watcherIds).toEqual(["mum", "exg", "dad"]);
    // A mate without a running shift: nothing is created
    expect(readDoc("rider_shifts/ahmed")).toBeUndefined();
  });
});

describe("hidden location stays hidden", () => {
  it("a guardian who may not see the location gets no coordinates in any shift or crash alert", async () => {
    await overdueShift();
    await sendAllThree();
    const toDad = sentMessages.filter((m) => m.token === tokenOf("dad"));
    expect(toDad.map((m) => m.payload.action).sort()).toEqual(["crash_reported", "shift_overdue", "shift_still_ok_missed"]);
    for (const m of toDad) {
      const json = JSON.stringify(m.payload);
      for (const key of ["lat", "lng", "latitude", "longitude"]) expect(m.payload).not.toHaveProperty(key);
      expect(json).not.toContain(String(KAI.latitude));
      expect(json).not.toContain(String(KAI.longitude));
    }
  });
});
