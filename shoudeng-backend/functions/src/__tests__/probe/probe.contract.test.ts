/**
 * Contract probe: the responses the iOS app decodes, made by the real routes from the
 * probe world (family A's full day), saved to ShouDengTests/ContractFixtures/probe/ for
 * ShouDengTests/ProbeContractTests.swift to decode with the app's own models.
 *
 * The list mirrors the app's calls (path, caller, the Swift type in the comment). Each
 * call must succeed. The committed fixture's SHAPE (keys and value types, not values)
 * must match what the route returns now: a shape change fails here until the fixtures
 * are regenerated (UPDATE_CONTRACT_FIXTURES=1) and the iOS suite decodes them again.
 */
jest.mock("firebase-admin", () => require("../helpers/fakeAdmin").fakeAdminModule);
jest.mock("firebase-admin/firestore", () => require("../helpers/fakeAdmin").fakeFirestoreSubmodule);
jest.mock("@google-cloud/bigquery", () => ({
  BigQuery: jest.fn().mockImplementation(() => ({
    query: jest.fn(async () => [[]]),
    createQueryJob: jest.fn(async () => [{ getQueryResults: async () => [[]] }]),
    dataset: () => ({ table: () => ({ insert: jest.fn(async () => undefined) }) }),
  })),
}));
jest.mock("../../services/geocoding", () => ({ ...jest.requireActual("../../services/geocoding"), reverseGeocode: jest.fn(async () => "Probe Road, Toronto") }));
jest.mock("../../middleware/subscription", () => ({ requireFeature: () => (_q: unknown, _s: unknown, n: () => void) => n() }));

import * as fs from "fs";
import * as path from "path";
import { buildWorld, call, A, OUTSIDER, WorldIds } from "./world";
import { quietOffline } from "./probeMocks";

const DIR = path.resolve(__dirname, "../../../../../ShouDengTests/ContractFixtures/probe");

interface Case { name: string; who: string; method: string; path: (ids: WorldIds) => string; body?: (ids: WorldIds) => unknown }
const P = A.person, G = A.guardian;
const day = (d: number) => new Date(Date.now() + d * 86_400_000).toISOString();

/** name → the app's call. The Swift type each decodes into is in ProbeContractTests.swift */
const CASES: Case[] = [
  { name: "user_me", who: P, method: "get", path: () => "/v1/user/me" },
  { name: "safe_zones", who: P, method: "get", path: () => "/v1/safe-zones" },
  { name: "safe_zone_home", who: P, method: "get", path: () => "/v1/safe-zone/home" },
  { name: "timeline_person", who: P, method: "get", path: () => "/v1/timeline" },
  { name: "timeline_guardian", who: G, method: "get", path: () => `/v1/timeline?personId=${P}&limit=50` },
  { name: "guardian_circle", who: G, method: "get", path: () => `/v1/guardian/circle?personId=${P}` },
  { name: "guardian_protected_persons", who: G, method: "get", path: () => "/v1/guardian/protected-persons" },
  { name: "protected_guardians", who: P, method: "get", path: () => "/v1/protected/guardians" },
  { name: "consulate_selected", who: P, method: "get", path: () => "/v1/consulate/selected/me" },
  { name: "sos_active_person", who: P, method: "get", path: () => "/v1/sos/active" },
  { name: "sos_active_guardian", who: G, method: "get", path: () => `/v1/guardian/sos/active?personId=${P}` },
  { name: "family_posts", who: P, method: "get", path: () => "/v1/family/posts" },
  { name: "emergency_contacts", who: P, method: "get", path: () => "/v1/emergency-contacts" },
  { name: "auto_settings", who: P, method: "get", path: () => "/v1/trip/auto/settings" },
  { name: "auto_settings_shared", who: G, method: "get", path: () => `/v1/trip/auto/settings?userId=${P}` },
  { name: "last_exit", who: P, method: "get", path: () => "/v1/trip/last-exit" },
  { name: "last_exit_guardian", who: G, method: "get", path: () => `/v1/trip/last-exit?userId=${P}` },
  { name: "place_visits", who: P, method: "get", path: () => `/v1/places/visits?from=${day(-2)}&to=${day(1)}` },
  { name: "place_visits_guardian", who: G, method: "get", path: () => `/v1/places/visits?from=${day(-2)}&to=${day(1)}&userId=${P}` },
  { name: "trip_list", who: P, method: "get", path: () => "/v1/trip/list" },
  { name: "trip_list_auto", who: P, method: "get", path: () => `/v1/trip/list?source=auto&from=${day(-2)}&to=${day(1)}` },
  { name: "trip_list_guardian", who: G, method: "get", path: () => `/v1/trip/list?userId=${P}` },
  { name: "trip_detail", who: P, method: "get", path: (i) => `/v1/trip/${i.tripId}` },
  { name: "trip_detail_guardian", who: G, method: "get", path: (i) => `/v1/trip/${i.tripId}` },
  { name: "trip_detail_since", who: G, method: "get", path: (i) => `/v1/trip/${i.tripId}?sinceSeq=0` },
  { name: "crew", who: P, method: "get", path: () => "/v1/crew" },
  { name: "crew_alerts", who: P, method: "get", path: () => "/v1/crew/alerts" },
  { name: "watch_back", who: P, method: "get", path: () => "/v1/watch-back" },
  { name: "inactivity_settings", who: P, method: "get", path: () => "/v1/protected/inactivity-settings" },
  { name: "guardian_watch", who: G, method: "get", path: () => `/v1/guardian/watch/${P}` },
  { name: "recordings", who: P, method: "get", path: () => "/v1/recordings" },
  { name: "recordings_guardian", who: G, method: "get", path: () => `/v1/recordings?personId=${P}` },
  { name: "auth_providers", who: P, method: "get", path: () => "/v1/auth/providers" },
  { name: "auth_methods", who: P, method: "get", path: () => "/v1/auth/methods" },
  { name: "nearby_alerts", who: P, method: "get", path: () => "/v1/nearby/alerts?lat=43.65&lng=-79.38&radiusKm=30" },
  { name: "safety_check_pending", who: P, method: "get", path: () => "/v1/safety-check/pending" },
  { name: "safety_check_latest", who: G, method: "get", path: () => `/v1/safety-check/latest?personId=${P}` },
  { name: "safety_check_requests", who: P, method: "get", path: () => "/v1/safety-check/requests" },
  { name: "advisories_current", who: P, method: "get", path: () => "/v1/advisories/current?lang=en" },
  { name: "home_timer", who: P, method: "get", path: () => "/v1/home-timer" },
  { name: "itinerary", who: P, method: "get", path: () => "/v1/itinerary" },
  { name: "medical_card", who: P, method: "get", path: () => "/v1/medical-card" },
  { name: "medical_card_guardian", who: G, method: "get", path: () => `/v1/medical-card/${P}` },
  { name: "invite_preview", who: OUTSIDER, method: "get", path: (i) => `/v1/invite/preview?code=${i.inviteCode}` },
  { name: "seat_pricing", who: P, method: "get", path: () => "/v1/payment/seats/pricing" },
  // Writes whose answers the app reads
  { name: "home_timer_extend", who: P, method: "post", path: () => "/v1/home-timer/extend", body: () => ({ minutes: 15 }) },
  { name: "trip_start", who: P, method: "post", path: () => "/v1/trip/start", body: () => ({ mode: "walk" }) },
  { name: "family_post_create", who: P, method: "post", path: () => "/v1/family/posts", body: () => ({ text: "Probe post", mediaURLs: [] }) },
  { name: "family_comment_create", who: G, method: "post", path: (i) => `/v1/family/posts/${i.postId}/comments`, body: () => ({ text: "Probe comment" }) },
  { name: "invite_create", who: P, method: "post", path: () => "/v1/invite/create", body: () => ({ role: "guardian", inviterRole: "protected" }) },
  { name: "arrival_report", who: P, method: "post", path: () => "/v1/arrival-report", body: () => ({ placeName: "Probe place", arrivedAt: new Date(Date.now() - 60_000).toISOString(), latitude: 43.65, longitude: -79.38 }) },
  { name: "auto_settings_put", who: P, method: "put", path: () => "/v1/trip/auto/settings", body: () => ({ enabled: true, shareWithGuardians: true, recordPlaces: true, consentVersion: "v1" }) },
  { name: "safe_zone_home_put", who: P, method: "put", path: () => "/v1/safe-zone/home", body: () => ({ enabled: true, latitude: 43.65, longitude: -79.38, radius: 200 }) },
  { name: "watch_settings_put", who: G, method: "put", path: () => `/v1/guardian/watch/${P}/settings`, body: () => ({}) },
  { name: "inactivity_settings_put", who: P, method: "put", path: () => "/v1/protected/inactivity-settings", body: () => ({}) },
  { name: "sos_trigger", who: "pb", method: "post", path: () => "/v1/sos/trigger", body: () => ({ protectedPersonId: "pb", triggerMethod: "manual", latitude: 48.85, longitude: 2.35, clientSOSId: "sos-probe-contract-1" }) },
];

/**
 * Keys and value types, recursively. An array is the set of its items' shapes, in
 * no order: a timeline mixes kinds of item, and two at the same moment may come
 * either way round.
 */
export function shape(v: unknown): unknown {
  if (v === null) return "null";
  if (Array.isArray(v)) return [...new Set(v.map((x) => JSON.stringify(shape(x))))].sort().map((x) => JSON.parse(x));
  if (typeof v === "object") return Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, shape((v as any)[k])]));
  if (typeof v === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(v)) return "date";
  return typeof v;
}

describe("contract probe: what the app decodes, from the probe world", () => {
  let app: any;
  beforeAll(() => { quietOffline(); app = require("../../app").app; });

  it("every call the app makes succeeds, and its shape matches the fixture iOS decodes", async () => {
    const world = await buildWorld(app);
    expect(world.failures).toEqual([]);
    const update = process.env.UPDATE_CONTRACT_FIXTURES === "1";
    fs.mkdirSync(DIR, { recursive: true });
    const failed: string[] = [];
    const drift: string[] = [];
    for (const c of CASES) {
      const res = await call(app, c.who, c.method, c.path(world.ids), c.body?.(world.ids));
      if (res.status >= 300) { failed.push(`${c.name}: ${c.method.toUpperCase()} ${c.path(world.ids)} → ${res.status} ${(res.text ?? "").slice(0, 120)}`); continue; }
      const file = path.join(DIR, `${c.name}.json`);
      const body = res.text ? JSON.parse(res.text) : null;
      if (update || !fs.existsSync(file)) { fs.writeFileSync(file, JSON.stringify(body, null, 2) + "\n"); continue; }
      const committed = JSON.parse(fs.readFileSync(file, "utf8"));
      if (JSON.stringify(shape(committed)) !== JSON.stringify(shape(body))) drift.push(c.name);
    }
    expect(failed).toEqual([]);
    expect(drift).toEqual([]);
  }, 120_000);
});
