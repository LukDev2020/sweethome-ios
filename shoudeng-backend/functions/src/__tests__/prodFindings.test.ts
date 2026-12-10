/**
 * Fixes for what the multi-agent prod run (synthetic bots, 2026-12-10) found:
 *  HS-1  consent taps other than granted/denied/revoked (consentRecords.test.ts)
 *  SEC-1 a name starting with an emoji / 𠮷 broke sign-up and profile save
 *  SOS-1 "I'm home" after the app expired the timer was refused (404)
 *  SOS-3/4/7 home timer: bad date or label, expire before the deadline
 *  HS-2  addresses outside China run together in Chinese order (formatAddress)
 *  HS-3  the dashboard showed the exact position while sharing was paused
 *  RC-1/2 "on my way" stayed with former crew mates / after the shift
 *  TA-1/2 itinerary: non-text fields and bad dates
 *  SEC-2/3, FL-1 ids Firestore can't use answered 500
 *  SEC-4 insurance incident date 9999-12-31 → 500
 *  SEC-5 check-in coordinates / note unchecked
 *  SEC-6 pinned hotline stored as number / null
 *  SEC-7 X-Powered-By
 *  HS-4/5/7/9 blank posts, emergency-text prototype keys, deleted posts' photos,
 *        medicine list missing on the public medical card
 *  SOS-5/6 voice notes: silent SOS privacy, notes after the end
 *  TA-3/4 future rides, zone-less arrival times
 *  FL-3  invite preview of a code accept refuses
 *
 * Real Express app on the in-memory Firestore.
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
jest.mock("../services/geocoding", () => ({
  ...jest.requireActual("../services/geocoding"),
  reverseGeocode: jest.fn(async () => "Queen St W, Toronto"),
}));
jest.mock("../middleware/subscription", () => ({
  requireFeature: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));

import request from "supertest";
import { resetFakeAdmin, seed, readDoc, listDocs, sentMessages, savedFiles, tokenFor, ts } from "./helpers/fakeAdmin";
import { __resetMemoryRateLimits } from "../middleware/rateLimit";
import { firstCharacter } from "../services/text";
import { formatAddress, languageForCountry } from "../services/geocoding";
import { isBadDocId } from "../middleware/idGuard";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { app } = require("../app");

const as = (uid: string) => ({
  get: (p: string) => request(app).get(p).set("Authorization", `Bearer ${tokenFor(uid)}`),
  post: (p: string, body: object = {}) => request(app).post(p).set("Authorization", `Bearer ${tokenFor(uid)}`).send(body),
  put: (p: string, body: object = {}) => request(app).put(p).set("Authorization", `Bearer ${tokenFor(uid)}`).send(body),
  delete: (p: string) => request(app).delete(p).set("Authorization", `Bearer ${tokenFor(uid)}`),
});
const MIN = 60_000;
const HOUR = 60 * MIN;
const iso = (ms: number) => new Date(ms).toISOString();

beforeEach(() => {
  resetFakeAdmin();
  __resetMemoryRateLimits();
  seed("users/mom", { displayName: "Mom", role: "protected", locale: "en" });
  seed("users/sarah", { displayName: "Sarah", role: "guardian", locale: "en" });
  seed("users/mallory", { displayName: "Mallory", role: "guardian" });
  seed("guardian_links/sarah_mom", {
    guardianId: "sarah", protectedPersonId: "mom", status: "active", permissions: { canSeeLocation: true },
  });
});

// ---------------------------------------------------------------------------
describe("SEC-1: the first character as a person sees it", () => {
  it("never half an emoji or a supplementary-plane character", () => {
    expect(firstCharacter("😀 Bob")).toBe("😀");
    expect(firstCharacter("𠮷田")).toBe("𠮷");
    expect(firstCharacter("👨‍👩‍👧 family")).toBe("👨‍👩‍👧");
    expect(firstCharacter("Bob")).toBe("B");
    expect(firstCharacter("")).toBe("");
  });

  it("a profile name starting with an emoji is saved, with a whole initial", async () => {
    const res = await as("mom").put("/v1/user/me", { displayName: "😀 Mom" });
    expect(res.status).toBe(200);
    expect(readDoc("users/mom")).toMatchObject({ displayName: "😀 Mom", avatarInitial: "😀" });
    expect((await as("mom").put("/v1/user/me", { displayName: "𠮷田" })).status).toBe(200);
    expect(readDoc("users/mom")!.avatarInitial).toBe("𠮷");
  });
});

// ---------------------------------------------------------------------------
describe("home timer", () => {
  const lapse = () => seed("home_timers/mom", { ...readDoc("home_timers/mom")!, deadline: ts(Date.now() - MIN) });

  it("SOS-1: \"I'm home\" after the app expired the timer still reaches the family", async () => {
    expect((await as("mom").post("/v1/home-timer", { deadline: iso(Date.now() + 20 * MIN), label: "Home" })).status).toBe(201);
    lapse();
    expect((await as("mom").post("/v1/home-timer/expire", { destination: "Home" })).status).toBe(200);
    expect(readDoc("home_timers/mom")!.status).toBe("expired");
    expect((await as("mom").post("/v1/home-timer/dismiss")).status).toBe(200);
    expect(readDoc("home_timers/mom")!.status).toBe("dismissed");
    expect(listDocs("timeline_entries").map((d) => d.data.type)).toContain("homeTimerDismissed");
    // Only once
    expect((await as("mom").post("/v1/home-timer/dismiss")).status).toBe(404);
  });

  it("SOS-7: expire well before the deadline is refused; the scheduler keeps the real one", async () => {
    await as("mom").post("/v1/home-timer", { deadline: iso(Date.now() + 35 * MIN), label: "Home" });
    sentMessages.length = 0;
    const res = await as("mom").post("/v1/home-timer/expire", { destination: "Home" });
    expect(res.status).toBe(409);
    expect(readDoc("home_timers/mom")!.status).toBe("active");
    expect(sentMessages).toHaveLength(0);
    // A minute of clock skew is fine
    seed("home_timers/mom", { ...readDoc("home_timers/mom")!, deadline: ts(Date.now() + MIN) });
    expect((await as("mom").post("/v1/home-timer/expire", {})).status).toBe(200);
  });

  it("SOS-3/4: a bad deadline or a non-text label is a 400, not a 500 or an undecodable timer", async () => {
    for (const deadline of ["soon", {}, [], true]) {
      expect((await as("mom").post("/v1/home-timer", { deadline })).status).toBe(400);
    }
    expect((await as("mom").post("/v1/home-timer", { deadline: iso(Date.now() + HOUR), label: 12345 })).status).toBe(400);
    expect((await as("mom").post("/v1/home-timer", { deadline: iso(Date.now() + HOUR), destination: { a: 1 } })).status).toBe(400);
    expect(readDoc("home_timers/mom")).toBeUndefined();
    // 0 is a real coordinate
    expect((await as("mom").post("/v1/home-timer", { deadline: iso(Date.now() + HOUR), latitude: 0, longitude: 0 })).status).toBe(201);
    expect(readDoc("home_timers/mom")).toMatchObject({ latitude: 0, longitude: 0, label: "回家" });
  });

  it("a timer stored with a non-text label still decodes", async () => {
    seed("home_timers/mom", { userId: "mom", status: "active", deadline: ts(Date.now() + HOUR), label: 42, createdAt: ts(Date.now()) });
    expect((await as("mom").get("/v1/home-timer")).body.label).toBe("回家");
  });
});

// ---------------------------------------------------------------------------
describe("HS-2: addresses in the place's own order", () => {
  const result = (parts: [string, string][]) => ({
    formatted_address: "x",
    address_components: parts.map(([name, type]) => ({ long_name: name, types: [type] })),
  });

  it("Chinese regions and Japan: biggest first, run together; elsewhere smallest first with commas", () => {
    const toronto = result([["Cynthia Pass", "route"], ["Old Toronto", "sublocality"], ["Toronto", "locality"]]);
    expect(formatAddress(toronto, "CA")).toBe("Cynthia Pass, Old Toronto, Toronto");
    const beijing = result([["建国路", "route"], ["朝阳区", "sublocality_level_1"], ["北京市", "locality"]]);
    expect(formatAddress(beijing, "CN")).toBe("北京市朝阳区建国路");
    expect(formatAddress(result([["Seoul", "locality"], ["Gangnam-gu", "sublocality"]]), "KR")).toBe("Seoul Gangnam-gu");
    // No repeats
    expect(formatAddress(result([["London", "locality"], ["London", "sublocality"]]), "GB")).toBe("London");
  });

  it("asks in the place's language", () => {
    expect(languageForCountry("CN")).toBe("zh-CN");
    expect(languageForCountry("HK")).toBe("zh-CN");
    expect(languageForCountry("JP")).toBe("ja");
    expect(languageForCountry("CA")).toBe("en");
  });

  it("a cell cached in the old run-together form abroad is asked again once", async () => {
    const geo = jest.requireActual("../services/geocoding") as typeof import("../services/geocoding");
    process.env.GOOGLE_MAPS_API_KEY = "k";
    const key = geo.geocodeCellKey(43.6536, -79.3832);
    seed(`geocoding_cache/${key}`, { address: "TorontoOld TorontoCynthia Pass", countryCode: "CA", cachedAt: ts(Date.now() - MIN) });
    const fetchMock = jest.fn(async () => ({ json: async () => ({ status: "OK", results: [{
      formatted_address: "Cynthia Pass, Toronto", address_components: [
        { long_name: "Cynthia Pass", types: ["route"] }, { long_name: "Old Toronto", types: ["sublocality"] },
        { long_name: "Toronto", types: ["locality"] }, { long_name: "Canada", short_name: "CA", types: ["country"] },
      ],
    }] }) }));
    const realFetch = global.fetch;
    global.fetch = fetchMock as unknown as typeof fetch;
    try {
      geo.__clearGeocodeMemoryCache();
      expect(await geo.reverseGeocode(43.6536, -79.3832)).toBe("Cynthia Pass, Old Toronto, Toronto");
      expect(readDoc(`geocoding_cache/${key}`)).toMatchObject({ addressFormat: 2, countryCode: "CA" });
      const calls = fetchMock.mock.calls.length;
      geo.__clearGeocodeMemoryCache();
      expect(await geo.reverseGeocode(43.6536, -79.3832)).toBe("Cynthia Pass, Old Toronto, Toronto");
      expect(fetchMock.mock.calls.length).toBe(calls);
      // A Chinese cell from before is fine as it is
      const bj = geo.geocodeCellKey(39.9, 116.4);
      seed(`geocoding_cache/${bj}`, { address: "北京市朝阳区", countryCode: "CN", cachedAt: ts(Date.now() - MIN) });
      expect(await geo.reverseGeocode(39.9, 116.4)).toBe("北京市朝阳区");
      expect(fetchMock.mock.calls.length).toBe(calls);
    } finally {
      global.fetch = realFetch;
    }
  });
});

// ---------------------------------------------------------------------------
describe("HS-3: a pause hides the position on the guardian dashboard", () => {
  it("no coordinates or address while paused, back after", async () => {
    seed("user_telemetry/mom", {
      latitude: 43.65, longitude: -79.38, locationTimestamp: ts(Date.now() - MIN), lastHeartbeat: ts(Date.now() - MIN),
      trackingPaused: true, trackingPausedUntil: ts(Date.now() + 10 * MIN),
    });
    const row = async () => (await as("sarah").get("/v1/guardian/protected-persons")).body.find((p: { personId: string }) => p.personId === "mom");
    const paused = await row();
    expect(paused).toMatchObject({ latitude: null, longitude: null, locationAddress: null, locationTimestamp: null, locationAccuracy: null });
    seed("user_telemetry/mom", { ...readDoc("user_telemetry/mom")!, trackingPausedUntil: ts(Date.now() - MIN) });
    expect(await row()).toMatchObject({ latitude: 43.65, longitude: -79.38, locationAddress: "Queen St W, Toronto" });
  });
});

// ---------------------------------------------------------------------------
describe("RC-1/2: \"on my way\" only while in the crew and on shift", () => {
  beforeEach(() => {
    for (const id of ["kai", "lee"]) seed(`users/${id}`, { displayName: id, crewId: "c1", riderOnShift: true });
    seed("crews/c1", { name: "Crew", memberIds: ["kai", "lee"], ownerId: "kai", inviteCode: "ABCD1234" });
    seed("crews/c1/departs/t1", { userId: "kai", tripId: "t1", destinationName: "Depot", expiresAt: ts(Date.now() + HOUR), startedAt: ts(Date.now()) });
    seed("crews/c1/departs/t2", { userId: "lee", tripId: "t2", destinationName: "Home", expiresAt: ts(Date.now() + HOUR), startedAt: ts(Date.now()) });
  });
  const departs = () => listDocs("crews/c1/departs").map((d) => d.id).sort();

  it("leaving the crew takes the rider's departs off the mates' list", async () => {
    const seenByLee = async () => (await as("lee").get("/v1/crew/alerts")).body.departs.map((d: { tripId: string }) => d.tripId);
    expect(await seenByLee()).toEqual(["t1"]);
    expect((await as("kai").post("/v1/crew/leave")).status).toBe(200);
    expect(departs()).toEqual(["t2"]);
    expect(await seenByLee()).toEqual([]);
  });

  it("ending the shift does too", async () => {
    expect((await as("kai").post("/v1/crew/shift", { onShift: false })).status).toBe(200);
    expect(departs()).toEqual(["t2"]);
  });

  it("RC-4: a planned end the server can't read is refused", async () => {
    for (const plannedEnd of ["tomorrow-ish", 12345]) {
      expect((await as("kai").post("/v1/crew/shift", { onShift: true, plannedEnd })).status).toBe(400);
    }
    expect((await as("kai").post("/v1/crew/shift", { onShift: true, plannedEnd: iso(Date.now() + HOUR), stillOkEveryMin: 45 })).status).toBe(400);
    expect((await as("kai").post("/v1/crew/shift", { onShift: true, plannedEnd: iso(Date.now() + HOUR) })).status).toBe(200);
  });
});

// ---------------------------------------------------------------------------
describe("TA-1/2: itinerary fields are text, times are dates", () => {
  const valid = { type: "flight", departureCity: "Toronto", arrivalCity: "Shanghai", departureTime: iso(Date.now() + 2 * HOUR) };

  it("refuses non-text fields and bad or zone-less dates with 400", async () => {
    const bad: object[] = [
      { ...valid, departureCity: { x: 1 } }, { ...valid, arrivalCity: ["x"] }, { ...valid, carrierCode: 7 },
      { ...valid, note: { a: 1 } }, { ...valid, type: "Rocket Ship!" }, { ...valid, departureTime: "not-a-date" },
      { ...valid, arrivalTime: "garbage" }, { ...valid, departureTime: "2026-12-10T22:00:00" },
    ];
    for (const body of bad) expect((await as("mom").post("/v1/itinerary", body)).status).toBe(400);
    expect(listDocs("itineraries")).toHaveLength(0);
    expect((await as("mom").post("/v1/itinerary", { ...valid, carrierCode: "AC", flightNumber: "025" })).status).toBe(201);
  });

  it("rows stored before validation are listed as text", async () => {
    seed("itineraries/old", {
      userId: "mom", type: "rocket", departureCity: { x: 1 }, arrivalCity: 42, carrierCode: 7, flightNumber: null, note: { a: 1 },
      departureTime: ts(Date.now() + HOUR), arrivalTime: null, status: "scheduled",
    });
    const [item] = (await as("sarah").get("/v1/itinerary")).body;
    expect(item).toMatchObject({ departureCity: "", arrivalCity: "", carrierCode: null, note: null, type: "rocket" });
  });
});

// ---------------------------------------------------------------------------
describe("SEC-2/3, FL-1: ids Firestore can't use are 400 / 404, never 500", () => {
  it("knows what Firestore refuses", () => {
    for (const id of ["a/b", "__x__", ".", "..", "x".repeat(600)]) expect(isBadDocId(id)).toBe(true);
    for (const id of ["synthbot-sh-person-1", "AbC123xyz", "auto_9F2C", "a".repeat(64)]) expect(isBadDocId(id)).toBe(false);
  });

  it("path, query and body", async () => {
    expect((await request(app).get("/v1/evidence/share/__x__")).status).toBe(404);
    expect((await request(app).get("/v1/evidence/share/a%2Fb")).status).toBe(404);
    expect((await as("mallory").get("/v1/trip/__x__")).status).toBe(404);
    expect((await as("mallory").get(`/v1/trip/${"x".repeat(1600)}`)).status).toBe(404);
    expect((await as("mallory").post("/v1/family/posts/__x__/comments", { text: "hi" })).status).toBe(404);
    expect((await as("mallory").get("/v1/sos/__x__/voice-notes")).status).toBe(404);
    expect((await as("mallory").get("/v1/guardian/circle?personId=a/b")).status).toBe(400);
    expect((await as("mallory").get("/v1/trip/list?userId=a/b")).status).toBe(400);
    expect((await as("mallory").post("/v1/invite/accept", { inviteId: "zz/yy" })).status).toBe(400);
  });

  it("SEC-7: no X-Powered-By", async () => {
    const res = await request(app).get("/v1/emergency-text/en");
    expect(res.headers["x-powered-by"]).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
describe("SEC-4: insurance incident date", () => {
  it("a date at the end of time or in the future is a 400", async () => {
    expect((await as("mom").post("/v1/insurance/claim-report", { incidentDate: "9999-12-31T23:30:00Z" })).status).toBe(400);
    expect((await as("mom").post("/v1/insurance/claim-report", { incidentDate: iso(Date.now() + 3 * 24 * HOUR) })).status).toBe(400);
  });
});

// ---------------------------------------------------------------------------
describe("SEC-5: check-in extras never refuse the check-in", () => {
  it("an unusable position is left out, 0 is kept, the note is text", async () => {
    expect((await as("mom").post("/v1/checkin", { userId: "mom", latitude: 999, longitude: "abc", note: { a: 1 } })).status).toBe(200);
    expect((await as("mom").post("/v1/checkin", { userId: "mom", latitude: 0, longitude: 0, note: "  at the park  " })).status).toBe(200);
    const rows = listDocs("checkins").map((d) => d.data);
    expect(rows.find((r) => r.latitude === null)).toMatchObject({ longitude: null, note: null });
    expect(rows.find((r) => r.latitude === 0)).toMatchObject({ longitude: 0, note: "at the park" });
    const entries = listDocs("timeline_entries").map((d) => d.data).filter((e) => e.type === "checkIn");
    expect(entries.every((e) => typeof e.description === "string")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
describe("SEC-6: the pinned hotline decodes in both apps", () => {
  const pin = { countryCode: "CA", countryName: "Canada", flag: "🇨🇦", emergency: "911", embassy: "+1 613" };

  it("refuses non-text, keeps empty text as empty text", async () => {
    expect((await as("mom").put("/v1/consulate/selected", { ...pin, countryCode: 12345 })).status).toBe(400);
    expect((await as("mom").put("/v1/consulate/selected", { ...pin, emergency: 911 })).status).toBe(400);
    expect((await as("mom").put("/v1/consulate/selected", { ...pin, embassy: "", emergency: "" })).status).toBe(200);
    const got = (await as("mom").get("/v1/consulate/selected/me")).body;
    expect(got).toMatchObject({ countryCode: "CA", embassy: "", emergency: "", countryName: "Canada" });
  });

  it("a pin stored with nulls before still decodes", async () => {
    seed("selected_hotlines/mom", { userId: "mom", countryCode: "CA", countryName: null, flag: null, emergency: null, embassy: null });
    expect((await as("mom").get("/v1/consulate/selected/me")).body).toMatchObject({ countryName: "", flag: "", emergency: "", embassy: "" });
  });
});

// ---------------------------------------------------------------------------
describe("family posts", () => {
  it("HS-4: spaces alone are no text", async () => {
    for (const text of ["   ", "\n\t "]) {
      expect((await as("sarah").post("/v1/family/posts", { text, mediaURLs: [] })).status).toBe(400);
    }
    expect((await as("sarah").post("/v1/family/posts", { text: "  hi  ", mediaURLs: [] })).status).toBe(201);
    expect(listDocs("family_posts")[0].data.text).toBe("hi");
  });

  it("HS-7: deleting a post deletes the author's own photo", async () => {
    const url = "https://storage.googleapis.com/test-bucket/family/sarah/1.jpg";
    savedFiles.set("family/sarah/1.jpg", Buffer.from("jpg"));
    savedFiles.set("family/sarah/2.jpg", Buffer.from("jpg"));
    const { postId } = (await as("sarah").post("/v1/family/posts", { text: "photo", mediaURLs: [url] })).body;
    expect((await as("sarah").delete(`/v1/family/posts/${postId}`)).status).toBe(200);
    expect(savedFiles.has("family/sarah/1.jpg")).toBe(false);
    expect(savedFiles.has("family/sarah/2.jpg")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
describe("HS-5: emergency text", () => {
  it("prototype names are not languages", async () => {
    const en = (await request(app).get("/v1/emergency-text/en")).body;
    for (const lang of ["constructor", "toString", "hasOwnProperty"]) {
      expect((await request(app).get(`/v1/emergency-text/${lang}`)).body).toEqual(en);
    }
    // Never a language, nor an id (idGuard)
    expect((await request(app).get("/v1/emergency-text/__proto__")).status).toBe(404);
  });
});

// ---------------------------------------------------------------------------
describe("HS-9: the public medical card lists the newer medicine list", () => {
  it("names, dosage, and where an emergency medicine is kept", async () => {
    seed("medical_cards/mom", {
      userId: "mom", bloodType: "A+", allergies: [], conditions: [], medications: [],
      medicationItems: [
        { id: "1", name: "Nitroglycerin", dosage: "1 under tongue", storageLocation: "bedside drawer", isEmergency: true },
        { id: "2", name: "Vitamin D", dosage: "daily", storageLocation: "kitchen", isEmergency: false },
      ],
    });
    const { token } = (await as("mom").post("/v1/medical-card/share")).body;
    const card = (await request(app).get(`/v1/medical-card/share/${token}`)).body;
    expect(card.medications).toEqual(["Nitroglycerin", "Vitamin D"]);
    expect(card.medicationItems).toEqual([
      { name: "Nitroglycerin", dosage: "1 under tongue", isEmergency: true, storageLocation: "bedside drawer" },
      { name: "Vitamin D", dosage: "daily", isEmergency: false, storageLocation: "" },
    ]);
  });
});

// ---------------------------------------------------------------------------
describe("SOS-5/6: voice notes", () => {
  const sos = (id: string, extra: object) => seed(`sos_events/${id}`, {
    protectedPersonId: "mom", triggeredAt: ts(Date.now() - MIN), status: "active", resolvedAt: null, ...extra,
  });

  it("SOS-6: none after the SOS ended", async () => {
    sos("ended", { resolvedAt: ts(Date.now()), status: "resolved" });
    expect((await as("sarah").post("/v1/sos/ended/voice-notes", { transcript: "late" })).status).toBe(409);
    expect((await as("mom").post("/v1/sos/ended/voice-notes", { transcript: "late" })).status).toBe(409);
  });

  it("SOS-5: a guardian's note about a silent SOS stays off the person's phone", async () => {
    sos("quiet", { silent: true, triggerMethod: "lockScreenSilent" });
    expect((await as("sarah").post("/v1/sos/quiet/voice-notes", { transcript: "on my way" })).status).toBe(201);
    const entry = listDocs("timeline_entries").map((d) => d.data).find((e) => e.type === "voiceNote")!;
    expect(entry.audience).toBe("guardians");
    expect((await as("mom").get("/v1/sos/quiet/voice-notes")).body.notes).toEqual([]);
    expect((await as("sarah").get("/v1/sos/quiet/voice-notes")).body.notes).toHaveLength(1);
  });

  it("a normal SOS: the person sees the guardian's note", async () => {
    sos("loud", { triggerMethod: "button" });
    expect((await as("sarah").post("/v1/sos/loud/voice-notes", { transcript: "coming" })).status).toBe(201);
    expect(listDocs("timeline_entries").map((d) => d.data).find((e) => e.type === "voiceNote")!.audience).toBeUndefined();
    expect((await as("mom").get("/v1/sos/loud/voice-notes")).body.notes).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
describe("TA-4: arrival time needs a zone", () => {
  it("a zone-less arrivedAt is a 400", async () => {
    expect((await as("mom").post("/v1/arrival-report", { placeName: "Home", arrivedAt: "2026-12-10T14:25:00" })).status).toBe(400);
    expect((await as("mom").post("/v1/arrival-report", { placeName: "Home", arrivedAt: iso(Date.now() - MIN) })).status).toBe(201);
  });
});

// ---------------------------------------------------------------------------
describe("FL-3: preview agrees with accept", () => {
  it("her code from before she removed the guardian is not found in the preview either", async () => {
    seed("invites/old", {
      code: "OLD123", createdBy: "mom", inviterRole: "protected", status: "pending", acceptedBy: null,
      createdAt: ts(Date.now() - 2 * HOUR), expiresAt: ts(Date.now() + HOUR),
    });
    seed("guardian_links/sarah_mom", {
      guardianId: "sarah", protectedPersonId: "mom", status: "revoked", revokedBy: "mom", revokedAt: ts(Date.now() - HOUR),
    });
    expect((await as("sarah").get("/v1/invite/preview?code=OLD123")).status).toBe(404);
    expect((await as("sarah").post("/v1/invite/accept", { code: "OLD123" })).status).toBe(404);
    // A code she made after the removal works in both
    seed("invites/new", {
      code: "NEW123", createdBy: "mom", inviterRole: "protected", status: "pending", acceptedBy: null,
      createdAt: ts(Date.now() - MIN), expiresAt: ts(Date.now() + HOUR),
    });
    expect((await as("sarah").get("/v1/invite/preview?code=NEW123")).body).toMatchObject({ status: "pending", inviterName: "Mom" });
  });
});
