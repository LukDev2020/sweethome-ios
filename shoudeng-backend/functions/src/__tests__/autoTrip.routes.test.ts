/**
 * Automatic trips (1.1): settings, ride upload, the exit point, who may see what,
 * the guardian's "please turn it on" request, and what an SOS carries.
 *
 * Mom is looked after by Sarah (may see location), Lily (location hidden from her)
 * and Kevin (link revoked); Mallory is a stranger.
 */
jest.mock("firebase-admin", () => require("./helpers/fakeAdmin").fakeAdminModule);
jest.mock("firebase-admin/firestore", () => require("./helpers/fakeAdmin").fakeFirestoreSubmodule);
jest.mock("@google-cloud/bigquery", () => ({
  BigQuery: jest.fn().mockImplementation(() => ({
    query: jest.fn(async () => [[]]),
    dataset: () => ({ table: () => ({ insert: jest.fn(async () => undefined) }) }),
  })),
}));
jest.mock("../services/geocoding", () => ({ reverseGeocode: jest.fn(async () => null) }));

import express from "express";
import request from "supertest";
import { resetFakeAdmin, seed, readDoc, listDocs, tokenFor, ts, sentMessages, FakeTimestamp } from "./helpers/fakeAdmin";

const app = express();
app.use(express.json());
app.use("/v1/trip", require("../routes/trip").default);
app.use("/v1/places", require("../routes/places").default);
app.use("/v1/sos", require("../routes/sos").default);
app.use("/v1/guardian", require("../routes/guardian").default);

const auth = (uid: string) => `Bearer ${tokenFor(uid)}`;
const as = (uid: string) => ({
  get: (p: string) => request(app).get(p).set("Authorization", auth(uid)),
  post: (p: string, body: object = {}) => request(app).post(p).set("Authorization", auth(uid)).send(body),
  put: (p: string, body: object = {}) => request(app).put(p).set("Authorization", auth(uid)).send(body),
  delete: (p: string) => request(app).delete(p).set("Authorization", auth(uid)),
});

const HOUR = 3600_000;
const isoAgo = (ms: number) => new Date(Date.now() - ms).toISOString().replace(/\.\d{3}Z$/, "Z");

/** A ride that ended `endedAgoMs` ago (exit at the end), like the phone sends it */
function ride(clientTripId: string, endedAgoMs = HOUR, extra: Record<string, unknown> = {}) {
  const startAgo = endedAgoMs + 30 * 60_000;
  const points = Array.from({ length: 5 }, (_, i) => ({
    latitude: 43.80 + i * 0.01, longitude: -79.20, accuracy: 8, speed: 12, altitude: 150,
    timestamp: isoAgo(startAgo - i * 6 * 60_000), activityType: "automotive",
  }));
  return {
    clientTripId,
    startTime: isoAgo(startAgo),
    endTime: isoAgo(endedAgoMs),
    start: { latitude: 43.80, longitude: -79.20, accuracy: 10, address: "1 Home St" },
    exit: {
      latitude: 43.84, longitude: -79.20, accuracy: 12, time: isoAgo(endedAgoMs),
      precision: "precise", confidence: "high", address: "311 Valleymede Dr", placeName: "Mall", likelyOwnVehicle: true,
    },
    segments: [{ startTime: isoAgo(startAgo), endTime: isoAgo(endedAgoMs), transportMode: "automotive", distanceMeters: 4400, pointCount: 5 }],
    points,
    ...extra,
  };
}

const momSettings = (autoTrips: Record<string, unknown>) =>
  seed("users/mom", { ...readDoc("users/mom"), autoTrips });

beforeEach(() => {
  resetFakeAdmin();
  seed("users/mom", {
    displayName: "Mom", locale: "en", timeZone: "America/Toronto",
    autoTrips: { enabled: true, recordPlaces: true, shareWithGuardians: true },
  });
  seed("users/sarah", { displayName: "Sarah", locale: "en" });
  seed("users/lily", { displayName: "Lily" });
  seed("users/mallory", { displayName: "Mallory", autoTrips: { enabled: true } });
  seed("guardian_links/sarah_mom", {
    guardianId: "sarah", protectedPersonId: "mom", status: "active", permissions: { canSeeLocation: true },
  });
  seed("guardian_links/lily_mom", {
    guardianId: "lily", protectedPersonId: "mom", status: "active", permissions: { canSeeLocation: false },
  });
  seed("guardian_links/kevin_mom", { guardianId: "kevin", protectedPersonId: "mom", status: "revoked" });
});

describe("settings", () => {
  it("defaults to off, places on, not shared", async () => {
    const res = await as("sarah").get("/v1/trip/auto/settings");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ enabled: false, recordPlaces: true, shareWithGuardians: false, consentVersion: null, updatedAt: null });
  });

  it("saves the person's choice and stamps when it was turned on", async () => {
    const res = await as("sarah").put("/v1/trip/auto/settings", { enabled: true, shareWithGuardians: false, consentVersion: "1.1-1" });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ enabled: true, recordPlaces: true, shareWithGuardians: false, consentVersion: "1.1-1" });
    expect(typeof res.body.updatedAt).toBe("string");
    const stored = readDoc("users/sarah")!.autoTrips;
    expect(stored.enabledAt).toBeInstanceOf(FakeTimestamp);
    expect(readDoc("users/sarah")!.displayName).toBe("Sarah"); // merge, not overwrite

    // Turning it off keeps the consent version; places can be switched alone
    const off = await as("sarah").put("/v1/trip/auto/settings", { enabled: false, shareWithGuardians: false, recordPlaces: false });
    expect(off.body).toMatchObject({ enabled: false, recordPlaces: false, consentVersion: "1.1-1" });
  });

  it("rejects anything but booleans and a short consent version", async () => {
    expect((await as("sarah").put("/v1/trip/auto/settings", { enabled: "yes", shareWithGuardians: false })).status).toBe(400);
    expect((await as("sarah").put("/v1/trip/auto/settings", { enabled: true })).status).toBe(400);
    expect((await as("sarah").put("/v1/trip/auto/settings", { enabled: true, shareWithGuardians: true, recordPlaces: 1 })).status).toBe(400);
    expect((await as("sarah").put("/v1/trip/auto/settings", {
      enabled: true, shareWithGuardians: true, consentVersion: "x".repeat(21),
    })).status).toBe(400);
  });

  it("a guardian only learns whether it is shared with them — never the person's settings", async () => {
    const sarah = await as("sarah").get("/v1/trip/auto/settings?userId=mom");
    expect(sarah.body).toEqual({ shared: true });
    expect((await as("lily").get("/v1/trip/auto/settings?userId=mom")).body).toEqual({ shared: false });
    for (const uid of ["kevin", "mallory"]) {
      const res = await as(uid).get("/v1/trip/auto/settings?userId=mom");
      expect(res.status).toBe(403);
      expect(res.body.error).toBe("Not shared");
    }
    momSettings({ enabled: true, shareWithGuardians: false });
    expect((await as("sarah").get("/v1/trip/auto/settings?userId=mom")).body).toEqual({ shared: false });
    momSettings({ enabled: false, shareWithGuardians: true });
    expect((await as("sarah").get("/v1/trip/auto/settings?userId=mom")).body).toEqual({ shared: false });
  });
});

describe("POST /v1/trip/auto", () => {
  it("stores the ride with its exit and points, once", async () => {
    const res = await as("mom").post("/v1/trip/auto", ride("ride-0001-abcd"));
    expect(res.status).toBe(201);
    expect(res.body).toEqual({ tripId: "auto_ride-0001-abcd", created: true });

    const trip = readDoc("trips/auto_ride-0001-abcd")!;
    expect(trip).toMatchObject({
      userId: "mom", source: "auto", kind: "ride", status: "completed", clientTripId: "ride-0001-abcd",
      primaryTransportMode: "automotive", detectorVersion: "1", pointCount: 5, durationSeconds: 1800,
    });
    expect(trip.startTime).toBeInstanceOf(FakeTimestamp);
    expect(trip.exit).toMatchObject({
      latitude: 43.84, precision: "precise", confidence: "high", parked: false, likelyOwnVehicle: true,
      address: "311 Valleymede Dr", placeName: "Mall",
    });
    expect(trip.exit.time).toBeInstanceOf(FakeTimestamp);
    expect(trip.start).toMatchObject({ latitude: 43.8, address: "1 Home St", placeName: null });
    expect(trip.totalDistanceMeters).toBeGreaterThan(4000); // computed from the points
    expect(trip.segments[0]).toMatchObject({ transportMode: "automotive", distanceMeters: 4400 });
    expect(typeof trip.segments[0].startTime).toBe("string");
    expect(listDocs("trips/auto_ride-0001-abcd/points")).toHaveLength(5);

    // The phone retries (no answer the first time): same trip, nothing written twice
    const again = await as("mom").post("/v1/trip/auto", ride("ride-0001-abcd"));
    expect(again.status).toBe(200);
    expect(again.body).toEqual({ tripId: "auto_ride-0001-abcd", created: false });
    expect(listDocs("trips/auto_ride-0001-abcd/points")).toHaveLength(5);

    // Someone else can't claim the id
    expect((await as("mallory").post("/v1/trip/auto", ride("ride-0001-abcd"))).status).toBe(409);
  });

  it("uses the phone's distance when it sends one", async () => {
    await as("mom").post("/v1/trip/auto", ride("ride-0002-abcd", HOUR, { totalDistanceMeters: 1234.4 }));
    expect(readDoc("trips/auto_ride-0002-abcd")!.totalDistanceMeters).toBe(1234);
  });

  it("is refused while automatic trips are off", async () => {
    const res = await as("sarah").post("/v1/trip/auto", ride("ride-0003-abcd"));
    expect(res.status).toBe(403);
    expect(res.body.error).toBe("Auto trips are off");
    expect(readDoc("trips/auto_ride-0003-abcd")).toBeUndefined();
  });

  it("validates ids, coordinates, times and sizes", async () => {
    const bad: Record<string, unknown>[] = [
      ride("short"),
      ride("has space in it"),
      ride("ride-0004-abcd", HOUR, { endTime: isoAgo(5 * HOUR) }),            // ends before it starts
      ride("ride-0004-abcd", HOUR, { startTime: "yesterday" }),
      { ...ride("ride-0004-abcd"), exit: { ...ride("x").exit, latitude: 91 } },
      { ...ride("ride-0004-abcd"), exit: { ...ride("x").exit, precision: "exact" } },
      { ...ride("ride-0004-abcd"), exit: { ...ride("x").exit, confidence: "sure" } },
      { ...ride("ride-0004-abcd"), start: { latitude: 0, longitude: 200, accuracy: 5 } },
      ride("ride-0004-abcd", HOUR, { points: [{ latitude: 1, longitude: 2, accuracy: 5, timestamp: "nope" }] }),
      ride("ride-0004-abcd", HOUR, {
        points: Array.from({ length: 451 }, () => ({ latitude: 1, longitude: 2, accuracy: 5, timestamp: isoAgo(HOUR) })),
      }),
      ride("ride-0004-abcd", HOUR, { segments: Array.from({ length: 51 }, () => ride("x").segments[0]) }),
    ];
    for (const body of bad) {
      const res = await as("mom").post("/v1/trip/auto", body);
      expect(res.status).toBe(400);
    }
    expect(listDocs("trips")).toHaveLength(0);
  });

  it("a ride from the future (a phone clock far ahead) is refused; a few minutes of skew is fine", async () => {
    const future = (ms: number) => new Date(Date.now() + ms).toISOString().replace(/\.\d{3}Z$/, "Z");
    const r = ride("future-exit-0001");
    const exitAhead = await as("mom").post("/v1/trip/auto", { ...r, exit: { ...r.exit, time: future(30 * 24 * HOUR) } });
    expect([exitAhead.status, exitAhead.body.error]).toEqual([400, "exit time is in the future"]);
    const allAhead = await as("mom").post("/v1/trip/auto", ride("future-all-0001", -30 * 24 * HOUR));
    expect([allAhead.status, allAhead.body.error]).toEqual([400, "endTime is in the future"]);
    expect((await as("mom").post("/v1/trip/auto", ride("skewed-ride-0001", -5 * 60_000))).status).toBe(201);
  });

  it("caps long text instead of refusing the ride", async () => {
    const body = ride("ride-0005-abcd");
    body.exit.address = "A".repeat(500);
    expect((await as("mom").post("/v1/trip/auto", body)).status).toBe(201);
    expect(readDoc("trips/auto_ride-0005-abcd")!.exit.address).toHaveLength(200);
  });

  it("450 points fit in one batch with the trip", async () => {
    const points = Array.from({ length: 450 }, (_, i) => ({
      latitude: 43 + i * 0.0001, longitude: -79, accuracy: 5, timestamp: isoAgo(2 * HOUR - i * 1000),
    }));
    expect((await as("mom").post("/v1/trip/auto", ride("ride-0006-abcd", HOUR, { points }))).status).toBe(201);
    expect(listDocs("trips/auto_ride-0006-abcd/points")).toHaveLength(450);
  });

  it("manual trips are marked as manual", async () => {
    const res = await as("mom").post("/v1/trip/start");
    expect(readDoc(`trips/${res.body.tripId}`)!.source).toBe("manual");
  });
});

describe("who sees automatic rides", () => {
  beforeEach(async () => {
    seed("trips/m1", {
      userId: "mom", status: "completed", startTime: ts(Date.now() - 3 * HOUR), endTime: ts(Date.now() - 2 * HOUR),
      totalDistanceMeters: 900, pointCount: 0, durationSeconds: 3600, primaryTransportMode: "walking", segments: [],
    });
    expect((await as("mom").post("/v1/trip/auto", ride("ride-0010-abcd"))).status).toBe(201);
  });

  it("the person sees both, with source and exit", async () => {
    const res = await as("mom").get("/v1/trip/list");
    expect(res.status).toBe(200);
    const byId = Object.fromEntries(res.body.trips.map((t: { id: string }) => [t.id, t]));
    expect(byId.m1).toMatchObject({ source: "manual", exit: null });
    expect(byId["auto_ride-0010-abcd"]).toMatchObject({
      source: "auto",
      exit: { latitude: 43.84, longitude: -79.2, precision: "precise", confidence: "high", parked: false, likelyOwnVehicle: true,
        address: "311 Valleymede Dr", placeName: "Mall" },
    });
    expect(byId["auto_ride-0010-abcd"].exit.time).toMatch(/Z$/);
    expect(byId["auto_ride-0010-abcd"].exit.tripId).toBeUndefined();

    const autos = await as("mom").get("/v1/trip/list?source=auto");
    expect(autos.body.trips.map((t: { id: string }) => t.id)).toEqual(["auto_ride-0010-abcd"]);
    const manual = await as("mom").get("/v1/trip/list?source=manual");
    expect(manual.body.trips.map((t: { id: string }) => t.id)).toEqual(["m1"]);
  });

  it("a guardian who may see location sees them while the person shares", async () => {
    const list = await as("sarah").get("/v1/trip/list?userId=mom");
    expect(list.body.trips).toHaveLength(2);
    const detail = await as("sarah").get("/v1/trip/auto_ride-0010-abcd");
    expect(detail.status).toBe(200);
    expect(detail.body.trip).toMatchObject({
      source: "auto", exit: { address: "311 Valleymede Dr" }, start: { latitude: 43.8, address: "1 Home St" },
    });
    expect(detail.body.points).toHaveLength(5);
    expect(detail.body.segments).toHaveLength(1);
    expect((await as("sarah").get("/v1/trip/auto_ride-0010-abcd/export")).status).toBe(200);
    const last = await as("sarah").get("/v1/trip/last-exit?userId=mom");
    expect(last.body.exit).toMatchObject({ tripId: "auto_ride-0010-abcd", address: "311 Valleymede Dr" });
  });

  it("'only me': guardians keep manual trips but lose automatic ones, at once", async () => {
    momSettings({ enabled: true, shareWithGuardians: false });
    const list = await as("sarah").get("/v1/trip/list?userId=mom");
    expect(list.body.trips.map((t: { id: string }) => t.id)).toEqual(["m1"]);
    expect((await as("sarah").get("/v1/trip/list?userId=mom&source=auto")).body.trips).toEqual([]);
    for (const p of ["/v1/trip/auto_ride-0010-abcd", "/v1/trip/auto_ride-0010-abcd/export", "/v1/trip/last-exit?userId=mom"]) {
      const res = await as("sarah").get(p);
      expect(res.status).toBe(403);
      expect(res.body.error).toBe("Not shared");
    }
    expect((await as("sarah").get("/v1/trip/m1")).status).toBe(200);
    // The person still sees everything
    expect((await as("mom").get("/v1/trip/auto_ride-0010-abcd")).status).toBe(200);
    expect((await as("mom").get("/v1/trip/last-exit")).body.exit).not.toBeNull();
  });

  it("hidden location, revoked link and strangers: the same 'Not shared' everywhere", async () => {
    for (const uid of ["lily", "kevin", "mallory"]) {
      for (const p of [
        "/v1/trip/list?userId=mom", "/v1/trip/auto_ride-0010-abcd", "/v1/trip/auto_ride-0010-abcd/export",
        "/v1/trip/m1", "/v1/trip/last-exit?userId=mom",
      ]) {
        const res = await as(uid).get(p);
        expect(res.status).toBe(403);
        expect(res.body).toEqual({ error: "Not shared" });
      }
    }
  });

  it("GPX of a ride: automotive track and the exit as a waypoint, XML escaped", async () => {
    await as("mom").put("/v1/trip/auto_ride-0010-abcd/exit", { address: "Unit 3 & 4 <Back>" });
    const res = await as("mom").get("/v1/trip/auto_ride-0010-abcd/export");
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toMatch(/gpx/);
    const gpx = res.text;
    expect(gpx).toContain("<type>automotive</type>");
    expect(gpx).toContain("<type>vehicle_exit</type>");
    expect(gpx).toContain("<desc>Unit 3 &amp; 4 &lt;Back&gt;</desc>");
    expect(gpx).toMatch(/<name>Got out \d{2}:\d{2}<\/name>/);
    expect(gpx.indexOf("<wpt")).toBeLessThan(gpx.indexOf("<trk>")); // GPX 1.1 order
    expect((gpx.match(/<trkpt /g) ?? []).length).toBe(5);
    // A manual trip has neither
    const manual = (await as("mom").get("/v1/trip/m1/export")).text;
    expect(manual).not.toContain("<wpt");
    expect(manual).not.toContain("automotive");
  });
});

describe("GET /v1/trip/last-exit", () => {
  it("only exits from the last 24 hours", async () => {
    await as("mom").post("/v1/trip/auto", ride("ride-0020-abcd", 25 * HOUR));
    expect((await as("mom").get("/v1/trip/last-exit")).body).toEqual({ exit: null });

    await as("mom").post("/v1/trip/auto", ride("ride-0021-abcd", 2 * HOUR));
    await as("mom").post("/v1/trip/auto", ride("ride-0022-abcd", 20 * HOUR));
    const res = await as("mom").get("/v1/trip/last-exit");
    expect(res.body.exit).toMatchObject({
      tripId: "auto_ride-0021-abcd", latitude: 43.84, longitude: -79.2, accuracy: 12,
      precision: "precise", confidence: "high", address: "311 Valleymede Dr", placeName: "Mall",
      parked: false, likelyOwnVehicle: true,
    });
    expect(Object.keys(res.body.exit).sort()).toEqual([
      "accuracy", "address", "confidence", "latitude", "likelyOwnVehicle", "longitude", "parked", "placeName",
      "precision", "time", "tripId",
    ]);
  });

  it("nothing recorded: { exit: null }", async () => {
    expect((await as("sarah").get("/v1/trip/last-exit?userId=mom")).body).toEqual({ exit: null });
  });
});

describe("PUT /v1/trip/:id/exit", () => {
  beforeEach(async () => {
    await as("mom").post("/v1/trip/auto", ride("ride-0030-abcd"));
  });

  it("marks where the car is parked and renames the place", async () => {
    const res = await as("mom").put("/v1/trip/auto_ride-0030-abcd/exit", { parked: true, placeName: "Level P2" });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true });
    const exit = readDoc("trips/auto_ride-0030-abcd")!.exit;
    expect(exit).toMatchObject({ parked: true, placeName: "Level P2", address: "311 Valleymede Dr" });
    expect(exit.parkedMarkedAt).toBeInstanceOf(FakeTimestamp);
    expect((await as("mom").get("/v1/trip/last-exit")).body.exit.parked).toBe(true);

    await as("mom").put("/v1/trip/auto_ride-0030-abcd/exit", { parked: false });
    expect(readDoc("trips/auto_ride-0030-abcd")!.exit).toMatchObject({ parked: false, parkedMarkedAt: null });
  });

  it("owner only, automatic rides only, valid fields only", async () => {
    expect((await as("sarah").put("/v1/trip/auto_ride-0030-abcd/exit", { parked: true })).status).toBe(404);
    expect((await as("mom").put("/v1/trip/auto_ride-0030-abcd/exit", { parked: "yes" })).status).toBe(400);
    expect((await as("mom").put("/v1/trip/auto_ride-0030-abcd/exit", { placeName: 5 })).status).toBe(400);
    const start = await as("mom").post("/v1/trip/start");
    expect((await as("mom").put(`/v1/trip/${start.body.tripId}/exit`, { parked: true })).status).toBe(400);
    expect((await as("mom").put("/v1/trip/nope/exit", { parked: true })).status).toBe(404);
  });
});

describe("deleting", () => {
  beforeEach(async () => {
    await as("mom").post("/v1/trip/auto", ride("ride-0040-abcd"));
    await as("mom").post("/v1/trip/auto", ride("ride-0041-abcd", 3 * HOUR));
    seed("trips/m1", { userId: "mom", status: "completed", startTime: ts(Date.now() - HOUR) });
    seed("trips/m1/points/p1", { latitude: 1, longitude: 2, timestamp: isoAgo(HOUR) });
    seed("place_visits/mom_visit-0001-abcd", { userId: "mom", arrivalTime: ts(Date.now() - HOUR), latitude: 1, longitude: 2 });
    seed("place_visits/mom_visit-0002-abcd", { userId: "mom", arrivalTime: ts(Date.now() - 2 * HOUR), latitude: 1, longitude: 2 });
    seed("place_visits/sarah_visit-0001-abcd", { userId: "sarah", arrivalTime: ts(Date.now() - HOUR), latitude: 1, longitude: 2 });
  });

  it("one trip, with its points; only by the owner", async () => {
    expect((await as("sarah").delete("/v1/trip/auto_ride-0040-abcd")).status).toBe(404);
    expect((await as("mom").delete("/v1/trip/missing")).status).toBe(404);
    const res = await as("mom").delete("/v1/trip/auto_ride-0040-abcd");
    expect(res.body).toEqual({ success: true });
    expect(readDoc("trips/auto_ride-0040-abcd")).toBeUndefined();
    expect(listDocs("trips/auto_ride-0040-abcd/points")).toHaveLength(0);
    // Manual trips can be deleted too
    expect((await as("mom").delete("/v1/trip/m1")).status).toBe(200);
    expect(listDocs("trips/m1/points")).toHaveLength(0);
  });

  it("everything automatic: rides and places, never manual trips or other people's data", async () => {
    const res = await as("mom").delete("/v1/trip/auto/all");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ deletedTrips: 2, deletedVisits: 2 });
    expect(listDocs("trips").map((d) => d.id)).toEqual(["m1"]);
    expect(listDocs("trips/auto_ride-0041-abcd/points")).toHaveLength(0);
    expect(listDocs("place_visits").map((d) => d.id)).toEqual(["sarah_visit-0001-abcd"]);
  });
});

describe("POST /v1/trip/auto/request", () => {
  beforeEach(() => {
    seed("device_tokens/mom_ios", { userId: "mom", token: "tok-mom", environment: "production" });
  });

  it("pushes the person once a week, in their language", async () => {
    const res = await as("sarah").post("/v1/trip/auto/request", { personId: "mom" });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ sent: true });
    expect(readDoc("auto_trip_requests/sarah_mom")).toMatchObject({ guardianId: "sarah", personId: "mom", status: "pending" });
    expect(sentMessages).toHaveLength(1);
    expect(sentMessages[0].token).toBe("tok-mom");
    expect(sentMessages[0].payload).toMatchObject({ action: "auto_trip_request", guardian_id: "sarah", guardian_name: "Sarah" });
    expect(sentMessages[0].payload.aps.alert).toEqual({
      title: "Automatic trips",
      body: "Sarah asked you to turn on automatic trips. Only you can turn it on.",
    });

    const again = await as("sarah").post("/v1/trip/auto/request", { personId: "mom" });
    expect(again.status).toBe(429);
    expect(again.body).toEqual({ error: "Already asked", retryAfterDays: 7 });
    expect(sentMessages).toHaveLength(1);

    // A week later they may ask again
    seed("auto_trip_requests/sarah_mom", { ...readDoc("auto_trip_requests/sarah_mom"), requestedAt: ts(Date.now() - 8 * 24 * HOUR) });
    expect((await as("sarah").post("/v1/trip/auto/request", { personId: "mom" })).status).toBe(200);
    expect(sentMessages).toHaveLength(2);
  });

  it("works for a guardian the location is hidden from, but needs an active link", async () => {
    expect((await as("lily").post("/v1/trip/auto/request", { personId: "mom" })).status).toBe(200);
    expect((await as("kevin").post("/v1/trip/auto/request", { personId: "mom" })).status).toBe(403);
    expect((await as("mallory").post("/v1/trip/auto/request", { personId: "mom" })).status).toBe(403);
    expect((await as("sarah").post("/v1/trip/auto/request", {})).status).toBe(400);
    expect((await as("mom").post("/v1/trip/auto/request", { personId: "mom" })).status).toBe(400);
  });
});

describe("SOS carries the last vehicle exit", () => {
  const exitSent = () => ({
    latitude: 43.84, longitude: -79.2, accuracy: 15, time: isoAgo(23 * 60_000),
    address: "311 Valleymede Dr", precision: "precise", parked: true,
  });
  const trigger = (extra: object = {}) =>
    as("mom").post("/v1/sos/trigger", { protectedPersonId: "mom", triggerMethod: "longPress", latitude: 43.85, longitude: -79.21, ...extra });
  const sosDoc = () => listDocs("sos_events")[0].data;

  it("stores what the phone sent; a guardian who may see location gets it, one who may not doesn't", async () => {
    expect((await trigger({ lastVehicleExit: exitSent() })).status).toBe(201);
    const stored = sosDoc().lastVehicleExit;
    expect(stored).toMatchObject({ latitude: 43.84, accuracy: 15, address: "311 Valleymede Dr", precision: "precise", parked: true });
    expect(stored.time).toBeInstanceOf(FakeTimestamp);

    const sarah = await as("sarah").get("/v1/guardian/sos/active?personId=mom");
    expect(sarah.body.sos.lastVehicleExit).toMatchObject({ latitude: 43.84, address: "311 Valleymede Dr", parked: true });
    expect(sarah.body.sos.lastVehicleExit.time).toMatch(/^\d{4}-\d{2}-\d{2}T.*Z$/);

    const lily = await as("lily").get("/v1/guardian/sos/active?personId=mom");
    expect(lily.status).toBe(200);
    expect(lily.body.sos.lastVehicleExit).toBeUndefined();
    expect(lily.body.sos.latitude).toBeNull();

    // The dashboard's copy of the SOS too
    const dash = await as("lily").get("/v1/guardian/protected-persons");
    expect(dash.body[0].activeSOS.lastVehicleExit).toBeUndefined();
    const dashSarah = await as("sarah").get("/v1/guardian/protected-persons");
    expect(dashSarah.body[0].activeSOS.lastVehicleExit).toMatchObject({ latitude: 43.84 });
  });

  it("drops an invalid value silently and falls back to the server's last exit (12 h)", async () => {
    await as("mom").post("/v1/trip/auto", ride("ride-0050-abcd", 2 * HOUR));
    expect((await trigger({ lastVehicleExit: { ...exitSent(), latitude: 120 } })).status).toBe(201);
    expect(sosDoc().lastVehicleExit).toMatchObject({ latitude: 43.84, address: "311 Valleymede Dr", precision: "precise", parked: false });
  });

  it("no fallback when the exit is older than 12 h, or the person doesn't share", async () => {
    await as("mom").post("/v1/trip/auto", ride("ride-0051-abcd", 13 * HOUR));
    expect((await trigger()).status).toBe(201);
    expect(sosDoc().lastVehicleExit).toBeNull();
  });

  it("ignores what the phone sent when the person chose 'only me'", async () => {
    momSettings({ enabled: true, shareWithGuardians: false });
    expect((await trigger({ lastVehicleExit: exitSent() })).status).toBe(201);
    expect(sosDoc().lastVehicleExit).toBeNull();
    const sarah = await as("sarah").get("/v1/guardian/sos/active?personId=mom");
    expect(sarah.body.sos.lastVehicleExit).toBeUndefined();
    expect(sarah.body.sos.latitude).toBe(43.85); // the SOS itself still goes out whole
  });

  it("ignores what the phone sent when the feature is off", async () => {
    momSettings({ enabled: false, shareWithGuardians: true });
    expect((await trigger({ lastVehicleExit: exitSent() })).status).toBe(201);
    expect(sosDoc().lastVehicleExit).toBeNull();
  });

  it("no fallback for 'only me'", async () => {
    await as("mom").post("/v1/trip/auto", ride("ride-0052-abcd", HOUR));
    momSettings({ enabled: true, shareWithGuardians: false });
    expect((await trigger()).status).toBe(201);
    expect(sosDoc().lastVehicleExit).toBeNull();
    const sarah = await as("sarah").get("/v1/guardian/sos/active?personId=mom");
    expect(sarah.body.sos.lastVehicleExit).toBeUndefined();
  });
});
