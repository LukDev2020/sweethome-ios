/**
 * Places stayed (1.1, /v1/places/visits): upload, who sees them (hidden ones never
 * reach guardians), rename / hide / delete, retention, account export and erasure.
 */
jest.mock("firebase-admin", () => require("./helpers/fakeAdmin").fakeAdminModule);
jest.mock("firebase-admin/firestore", () => require("./helpers/fakeAdmin").fakeFirestoreSubmodule);
jest.mock("firebase-functions", () => ({ config: () => ({}) }));
jest.mock("@google-cloud/bigquery", () => ({
  BigQuery: jest.fn(() => ({
    query: async () => [[]],
    createQueryJob: async () => [{ getQueryResults: async () => [[]] }],
  })),
}));

import express from "express";
import request from "supertest";
import { resetFakeAdmin, seed, readDoc, listDocs, tokenFor, ts, FakeTimestamp } from "./helpers/fakeAdmin";
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { exportAccount, eraseAccount, applyPlaceVisitRetention, cleanupAutoTripRequests } = require("../services/accountData");

const app = express();
app.use(express.json());
app.use("/v1/places", require("../routes/places").default);

const auth = (uid: string) => `Bearer ${tokenFor(uid)}`;
const as = (uid: string) => ({
  get: (p: string) => request(app).get(p).set("Authorization", auth(uid)),
  post: (p: string, body: object = {}) => request(app).post(p).set("Authorization", auth(uid)).send(body),
  put: (p: string, body: object = {}) => request(app).put(p).set("Authorization", auth(uid)).send(body),
  delete: (p: string) => request(app).delete(p).set("Authorization", auth(uid)),
});

const HOUR = 3600_000;
const DAY = 24 * HOUR;
const isoAgo = (ms: number) => new Date(Date.now() - ms).toISOString().replace(/\.\d{3}Z$/, "Z");

const visit = (clientVisitId: string, arrivedAgo = 2 * HOUR, extra: Record<string, unknown> = {}) => ({
  clientVisitId,
  arrivalTime: isoAgo(arrivedAgo),
  departureTime: null,
  latitude: 43.65, longitude: -79.38, accuracy: 30,
  placeName: "Starbucks", address: "100 King St W",
  ...extra,
});

const momSettings = (autoTrips: Record<string, unknown>) =>
  seed("users/mom", { ...readDoc("users/mom"), autoTrips });

beforeEach(() => {
  resetFakeAdmin();
  seed("users/mom", { displayName: "Mom", autoTrips: { enabled: true, recordPlaces: true, shareWithGuardians: true } });
  seed("users/sarah", { displayName: "Sarah" });
  seed("guardian_links/sarah_mom", {
    guardianId: "sarah", protectedPersonId: "mom", status: "active", permissions: { canSeeLocation: true },
  });
  seed("guardian_links/lily_mom", {
    guardianId: "lily", protectedPersonId: "mom", status: "active", permissions: { canSeeLocation: false },
  });
  seed("guardian_links/kevin_mom", { guardianId: "kevin", protectedPersonId: "mom", status: "revoked" });
});

describe("POST /v1/places/visits", () => {
  it("arrival, then departure: one doc, created once", async () => {
    const res = await as("mom").post("/v1/places/visits", { visits: [visit("visit-0001-abcd")] });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ saved: 1 });
    const first = readDoc("place_visits/mom_visit-0001-abcd")!;
    expect(first).toMatchObject({
      userId: "mom", clientVisitId: "visit-0001-abcd", departureTime: null, latitude: 43.65,
      placeName: "Starbucks", address: "100 King St W", safeZoneId: null, source: "clvisit", hidden: false,
    });
    expect(first.arrivalTime).toBeInstanceOf(FakeTimestamp);
    expect(first.createdAt).toBeInstanceOf(FakeTimestamp);

    await as("mom").put("/v1/places/visits/mom_visit-0001-abcd", { hidden: true });
    const dep = await as("mom").post("/v1/places/visits", {
      visits: [visit("visit-0001-abcd", 2 * HOUR, { departureTime: isoAgo(HOUR), placeName: null, address: null })],
    });
    expect(dep.status).toBe(200);
    const after = readDoc("place_visits/mom_visit-0001-abcd")!;
    expect(after.departureTime).toBeInstanceOf(FakeTimestamp);
    expect(after.hidden).toBe(true);                  // the person's choice survives the update
    expect(after.placeName).toBe("Starbucks");        // no new name: the old one stays
    expect(after.address).toBe("100 King St W");
    expect(after.createdAt.toMillis()).toBe(first.createdAt.toMillis());
    expect(listDocs("place_visits")).toHaveLength(1);

    // An arrival re-sent late doesn't erase the departure
    await as("mom").post("/v1/places/visits", { visits: [visit("visit-0001-abcd")] });
    expect(readDoc("place_visits/mom_visit-0001-abcd")!.departureTime).toBeInstanceOf(FakeTimestamp);
  });

  it("the person's own name for a place wins over the phone's", async () => {
    await as("mom").post("/v1/places/visits", { visits: [visit("visit-0002-abcd")] });
    await as("mom").put("/v1/places/visits/mom_visit-0002-abcd", { placeName: "Grandma's" });
    await as("mom").post("/v1/places/visits", { visits: [visit("visit-0002-abcd", 2 * HOUR, { placeName: "Tim Hortons" })] });
    expect(readDoc("place_visits/mom_visit-0002-abcd")).toMatchObject({ placeName: "Grandma's", nameEditedByUser: true });
  });

  it("refused when automatic trips are off or places are off", async () => {
    momSettings({ enabled: false, recordPlaces: true });
    expect((await as("mom").post("/v1/places/visits", { visits: [visit("visit-0003-abcd")] })).status).toBe(403);
    momSettings({ enabled: true, recordPlaces: false });
    expect((await as("mom").post("/v1/places/visits", { visits: [visit("visit-0003-abcd")] })).status).toBe(403);
    expect((await as("sarah").post("/v1/places/visits", { visits: [visit("visit-0003-abcd")] })).status).toBe(403);
    expect(listDocs("place_visits")).toHaveLength(0);
  });

  it("validates the batch and every visit", async () => {
    const bad = [
      {},
      { visits: [] },
      { visits: Array.from({ length: 51 }, (_, i) => visit(`visit-${1000 + i}-abcd`)) },
      { visits: [visit("bad id!")] },
      { visits: [visit("visit-0004-abcd", HOUR, { latitude: -91 })] },
      { visits: [visit("visit-0004-abcd", HOUR, { accuracy: -1 })] },
      { visits: [visit("visit-0004-abcd", HOUR, { arrivalTime: "soon" })] },
      { visits: [visit("visit-0004-abcd", HOUR, { departureTime: isoAgo(2 * HOUR) })] }, // left before arriving
      { visits: [visit("visit-0004-abcd", HOUR, { placeName: 42 })] },
    ];
    for (const body of bad) {
      expect((await as("mom").post("/v1/places/visits", body)).status).toBe(400);
    }
    expect((await as("mom").post("/v1/places/visits", {
      visits: Array.from({ length: 50 }, (_, i) => visit(`visit-${1000 + i}-abcd`)),
    })).body).toEqual({ saved: 50 });
  });
});

describe("GET /v1/places/visits", () => {
  beforeEach(async () => {
    await as("mom").post("/v1/places/visits", {
      visits: [
        visit("visit-0010-abcd", 3 * HOUR, { departureTime: isoAgo(2 * HOUR) }),
        visit("visit-0011-abcd", HOUR, { placeName: "Clinic", safeZoneId: "zone-1" }),
        visit("visit-0012-abcd", 9 * DAY),
      ],
    });
    await as("mom").put("/v1/places/visits/mom_visit-0011-abcd", { hidden: true });
  });

  it("the person sees their places of the last 7 days, newest first, hidden ones included", async () => {
    const res = await as("mom").get("/v1/places/visits");
    expect(res.status).toBe(200);
    expect(res.body.visits.map((v: { id: string }) => v.id)).toEqual(["mom_visit-0011-abcd", "mom_visit-0010-abcd"]);
    expect(res.body.visits[0]).toEqual({
      id: "mom_visit-0011-abcd", arrivalTime: expect.stringMatching(/Z$/), departureTime: null,
      latitude: 43.65, longitude: -79.38, accuracy: 30, placeName: "Clinic", address: "100 King St W",
      safeZoneId: "zone-1", hidden: true,
    });
    expect(res.body.visits[1].departureTime).toMatch(/Z$/);

    const all = await as("mom").get(`/v1/places/visits?from=${isoAgo(10 * DAY)}&to=${isoAgo(0)}`);
    expect(all.body.visits).toHaveLength(3);
    const one = await as("mom").get(`/v1/places/visits?from=${isoAgo(10 * DAY)}&limit=1`);
    expect(one.body.visits).toHaveLength(1);
    expect((await as("mom").get("/v1/places/visits?from=yesterday")).status).toBe(400);
    expect((await as("mom").get("/v1/places/visits?limit=0")).status).toBe(400);
  });

  it("a guardian who may see location never gets hidden places", async () => {
    const res = await as("sarah").get("/v1/places/visits?userId=mom");
    expect(res.status).toBe(200);
    expect(res.body.visits.map((v: { id: string }) => v.id)).toEqual(["mom_visit-0010-abcd"]);
  });

  it("'only me', hidden location, revoked link, stranger: 403 Not shared", async () => {
    for (const uid of ["lily", "kevin", "mallory"]) {
      const res = await as(uid).get("/v1/places/visits?userId=mom");
      expect(res.status).toBe(403);
      expect(res.body).toEqual({ error: "Not shared" });
    }
    momSettings({ enabled: true, shareWithGuardians: false });
    const sarah = await as("sarah").get("/v1/places/visits?userId=mom");
    expect(sarah.status).toBe(403);
    expect(sarah.body).toEqual({ error: "Not shared" });
  });
});

describe("PUT / DELETE /v1/places/visits/:id", () => {
  beforeEach(async () => {
    await as("mom").post("/v1/places/visits", { visits: [visit("visit-0020-abcd")] });
  });

  it("owner only", async () => {
    expect((await as("sarah").put("/v1/places/visits/mom_visit-0020-abcd", { hidden: true })).status).toBe(404);
    expect((await as("sarah").delete("/v1/places/visits/mom_visit-0020-abcd")).status).toBe(404);
    expect(readDoc("place_visits/mom_visit-0020-abcd")!.hidden).toBe(false);
    expect((await as("mom").put("/v1/places/visits/mom_visit-0020-abcd", { hidden: "yes" })).status).toBe(400);
    expect((await as("mom").put("/v1/places/visits/missing", { hidden: true })).status).toBe(404);
  });

  it("hide, rename, delete", async () => {
    expect((await as("mom").put("/v1/places/visits/mom_visit-0020-abcd", { hidden: true, placeName: "Work" })).body)
      .toEqual({ success: true });
    expect(readDoc("place_visits/mom_visit-0020-abcd")).toMatchObject({ hidden: true, placeName: "Work", nameEditedByUser: true });
    expect((await as("mom").delete("/v1/places/visits/mom_visit-0020-abcd")).body).toEqual({ success: true });
    expect(readDoc("place_visits/mom_visit-0020-abcd")).toBeUndefined();
  });
});

describe("retention and account data", () => {
  it("places follow location retention (free: 7 days) by arrival time", async () => {
    seed("place_visits/mom_old", { userId: "mom", arrivalTime: ts(Date.now() - 8 * DAY) });
    seed("place_visits/mom_new", { userId: "mom", arrivalTime: ts(Date.now() - 3 * DAY) });
    expect(await applyPlaceVisitRetention()).toBe(1);
    expect(listDocs("place_visits").map((d) => d.id)).toEqual(["mom_new"]);
  });

  it("automatic-trip requests are kept 30 days", async () => {
    seed("auto_trip_requests/sarah_mom", { guardianId: "sarah", personId: "mom", requestedAt: ts(Date.now() - 31 * DAY) });
    seed("auto_trip_requests/lily_mom", { guardianId: "lily", personId: "mom", requestedAt: ts(Date.now() - 2 * DAY) });
    expect(await cleanupAutoTripRequests()).toBe(1);
    expect(listDocs("auto_trip_requests").map((d) => d.id)).toEqual(["lily_mom"]);
  });

  const seedAll = () => {
    seed("place_visits/mom_v1", { userId: "mom", arrivalTime: ts(Date.now() - HOUR), latitude: 1, longitude: 2 });
    seed("place_visits/sarah_v1", { userId: "sarah", arrivalTime: ts(Date.now() - HOUR), latitude: 1, longitude: 2 });
    seed("auto_trip_requests/sarah_mom", { guardianId: "sarah", personId: "mom", requestedAt: ts(Date.now()) });
    seed("auto_trip_requests/mom_grandma", { guardianId: "mom", personId: "grandma", requestedAt: ts(Date.now()) });
    seed("auto_trip_requests/sarah_lily", { guardianId: "sarah", personId: "lily", requestedAt: ts(Date.now()) });
  };

  it("export includes places, both kinds of requests and the settings", async () => {
    seedAll();
    const out = await exportAccount("mom");
    expect(out.placeVisits.map((v: { id: string }) => v.id)).toEqual(["mom_v1"]);
    expect(out.autoTripRequests.sent.map((v: { id: string }) => v.id)).toEqual(["mom_grandma"]);
    expect(out.autoTripRequests.received.map((v: { id: string }) => v.id)).toEqual(["sarah_mom"]);
    expect(out.profile.autoTrips).toMatchObject({ enabled: true, shareWithGuardians: true });
  });

  it("erasure removes places and requests on both sides, nobody else's", async () => {
    seedAll();
    await eraseAccount("mom");
    expect(listDocs("place_visits").map((d) => d.id)).toEqual(["sarah_v1"]);
    expect(listDocs("auto_trip_requests").map((d) => d.id)).toEqual(["sarah_lily"]);
  });
});
