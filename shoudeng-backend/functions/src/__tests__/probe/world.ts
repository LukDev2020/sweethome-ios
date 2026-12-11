/**
 * The probe world: two families whose every stored value carries the family's canary.
 *
 *   family A  pa (person)  ga (guardian of pa)     canary "ZQXA", position 43.6789123,-79.4567891
 *   family B  pb (person)  gb (guardian of pb)     canary "ZQXB"
 *   ox        an outsider with an account and nothing else
 *
 * Family A's data is made through the API itself (as the app would), so the world holds
 * what the routes really store. Anything with "ZQXA" or A's coordinates in a response to
 * pb, gb or ox is a leak; any change to A's documents made by them is a write that
 * should have been refused.
 */
import * as http from "http";
import request from "supertest";
import { resetFakeAdmin, seed, tokenFor, allDocs, ts } from "../helpers/fakeAdmin";
import { __resetMemoryRateLimits } from "../../middleware/rateLimit";

export const A = { person: "pa", guardian: "ga" };
export const B = { person: "pb", guardian: "gb" };
export const OUTSIDER = "ox";
export const CANARY_A = "ZQXA";
export const A_LAT = 43.6789123;
export const A_LNG = -79.4567891;
/** What gives family A away in a response */
export const A_MARKERS = [CANARY_A, "43.67891", "-79.45678"];

export interface WorldIds {
  tripId?: string;
  postId?: string;
  sosId?: string;
  itineraryId?: string;
  visitId?: string;
  shareToken?: string;
  reportId?: string;
  safeZoneId?: string;
  inviteCode?: string;
  inviteId?: string;
  [k: string]: string | undefined;
}

export interface Built { ids: WorldIds; failures: string[] }

const iso = (ms: number) => new Date(ms).toISOString();

// One listening server and kept-alive sockets: tens of thousands of calls would
// otherwise run the machine out of ephemeral ports (ECONNRESET)
const servers = new WeakMap<object, http.Server>();
const keepAlive = new http.Agent({ keepAlive: true, maxSockets: 4 });
function serverFor(app: any): http.Server {
  let s = servers.get(app);
  if (!s) {
    s = http.createServer(app).listen(0);
    s.unref();
    servers.set(app, s);
  }
  return s;
}

export function call(app: any, uid: string | null, method: string, path: string, body?: unknown) {
  __resetMemoryRateLimits();
  let r = (request(serverFor(app)) as any)[method](path).agent(keepAlive);
  if (uid) r = r.set("Authorization", `Bearer ${tokenFor(uid)}`);
  if (body !== undefined && method !== "get") r = r.send(body as object);
  return r;
}

function seedPeople() {
  const base = { role: "protected", timeZone: "America/Toronto", countryCode: "CA", locale: "en", subscriptionTier: "family", onboardingComplete: true, createdAt: ts("2026-11-01T00:00:00Z"), updatedAt: ts("2026-11-01T00:00:00Z"), trialStartedAt: ts("2026-11-01T00:00:00Z"), cityName: "", authProviders: ["phone"] };
  // ↑ the fields POST /v1/auth/signup writes (routes/auth.ts), so profiles read as real ones do
  seed(`users/${A.person}`, { ...base, avatarInitial: "P", displayName: `Pa ${CANARY_A}`, phone: "+14165550101", email: "pa.zqxa@example.com" });
  seed(`users/${A.guardian}`, { ...base, avatarInitial: "G", role: "guardian", displayName: `Ga ${CANARY_A}`, phone: "+14165550102" });
  seed(`users/${B.person}`, { ...base, avatarInitial: "P", displayName: "Pb ZQXB", phone: "+14165550201" });
  seed(`users/${B.guardian}`, { ...base, avatarInitial: "G", role: "guardian", displayName: "Gb ZQXB", phone: "+14165550202" });
  seed(`users/${OUTSIDER}`, { ...base, avatarInitial: "O", displayName: "Ox ZQXO", phone: "+14165550301" });
  const perms = { canSeeLocation: true, canSeeBattery: true, canSeePhoneActivity: true, canSeeTrips: true, canSeeHealth: true, canHearEmergencyAudio: true, canReceiveSOS: true };
  const now = new Date();
  seed(`guardian_links/${A.guardian}_${A.person}`, { guardianId: A.guardian, protectedPersonId: A.person, status: "active", permissions: perms, createdAt: now });
  seed(`guardian_links/${B.guardian}_${B.person}`, { guardianId: B.guardian, protectedPersonId: B.person, status: "active", permissions: perms, createdAt: now });
}

/** Family A's day, through the API. Returns the ids the probes aim at. */
export async function buildWorld(app: any): Promise<Built> {
  resetFakeAdmin();
  seedPeople();
  const ids: WorldIds = {};
  const failures: string[] = [];
  const now = Date.now();
  const P = A.person;
  const loc = { latitude: A_LAT, longitude: A_LNG };

  const step = async (label: string, uid: string, method: string, path: string, body?: unknown, take?: (b: any) => void) => {
    const r = await call(app, uid, method, path, body);
    if (r.status >= 300) failures.push(`${label}: ${r.status} ${JSON.stringify(r.body).slice(0, 160)}`);
    else if (take) take(r.body);
    return r;
  };

  await step("location", P, "post", "/v1/location/report", { userId: P, ...loc, accuracy: 5, timestamp: iso(now - 60_000) });
  await step("heartbeat", P, "post", "/v1/heartbeat", { userId: P, timestamp: iso(now - 30_000), ...loc, accuracy: 5, batteryLevel: 0.47, batteryState: "unplugged" });
  await step("checkin", P, "post", "/v1/checkin", { userId: P, ...loc, note: `${CANARY_A} fine` });
  await step("home timer", P, "post", "/v1/home-timer", { deadline: iso(now + 3_600_000), label: `${CANARY_A} home`, destination: `${CANARY_A} street`, ...loc });
  await step("trip", P, "post", "/v1/trip/start", { destination: { name: `${CANARY_A} depot`, ...loc }, eta: iso(now + 3_600_000), mode: "walk" },
    (b) => { ids.tripId = b.tripId ?? b.id; });
  if (ids.tripId) {
    await step("trip points", P, "post", `/v1/trip/${ids.tripId}/points`, {
      points: [0, 1, 2].map((i) => ({ ...loc, latitude: A_LAT + i * 1e-4, accuracy: 5, timestamp: iso(now - 30_000 + i * 5_000), seq: i })),
    });
  }
  await step("auto trip settings", P, "put", "/v1/trip/auto/settings", { enabled: true, shareWithGuardians: true, recordPlaces: true, consentVersion: "v1" });
  await step("visits", P, "post", "/v1/places/visits", {
    visits: [{ clientVisitId: "visit-zqxa-0001", arrivalTime: iso(now - 7_200_000), departureTime: iso(now - 3_600_000), ...loc, accuracy: 10, placeName: `${CANARY_A} Cafe` }],
  }, (b) => { ids.visitId = b.ids?.[0] ?? b.visits?.[0]?.id ?? "visit-zqxa-0001"; });
  await step("post", P, "post", "/v1/family/posts", { text: `${CANARY_A} post`, mediaURLs: [], ...loc, locationName: `${CANARY_A} park` },
    (b) => { ids.postId = b.id ?? b.postId ?? b.post?.id; });
  if (ids.postId) await step("comment", A.guardian, "post", `/v1/family/posts/${ids.postId}/comments`, { text: `${CANARY_A} comment` });
  await step("medical card", P, "put", "/v1/medical-card", { bloodType: "O+", allergies: [`${CANARY_A} peanut`], emergencyNote: `${CANARY_A} note`, insurancePolicyNumber: `${CANARY_A}-POL` });
  await step("medical share", P, "post", "/v1/medical-card/share", {}, (b) => { ids.shareToken = b.token; });
  await step("contacts", P, "put", "/v1/emergency-contacts", [{ id: "c1", name: `${CANARY_A} Contact`, phone: "+14165550199", relationship: "friend" }]);
  await step("itinerary", P, "post", "/v1/itinerary", { type: "flight", departureCity: `${CANARY_A} A`, arrivalCity: `${CANARY_A} B`, departureTime: iso(now + 7_200_000), flightNumber: "AC1" },
    (b) => { ids.itineraryId = b.id ?? b.itineraryId; });
  await step("safe zone home", P, "put", "/v1/safe-zone/home", { enabled: true, ...loc, radius: 200 });
  await step("safe zone", P, "post", "/v1/safe-zone/save", { name: `${CANARY_A} zone`, ...loc }, (b) => { ids.safeZoneId = b.id ?? b.zone?.id; });
  await step("consulate", P, "put", "/v1/consulate/selected", { countryCode: "CA", countryName: `${CANARY_A} land`, flag: "🇨🇦", emergency: "911", embassy: `${CANARY_A} embassy` });
  await step("arrival", P, "post", "/v1/arrival-report", { placeName: `${CANARY_A} place`, arrivedAt: iso(now - 60_000), ...loc, clientId: "arrival-zqxa-1" });
  await step("silent alarm", P, "post", "/v1/silent-alarm/schedule", { enabled: true, times: [{ hour: 9, minute: 0 }], windowMinutes: 30, gracePeriodMisses: 1, timeZone: "America/Toronto" });
  await step("claim report", P, "post", "/v1/insurance/claim-report", { incidentDate: iso(now - 86_400_000), description: `${CANARY_A} fell` },
    (b) => { ids.reportId = b.reportId ?? b.id; });
  await step("sos", P, "post", "/v1/sos/trigger", { protectedPersonId: P, triggerMethod: "manual", ...loc, batteryLevel: 0.47, clientSOSId: "sos-zqxa-0001" },
    (b) => { ids.sosId = b.sosEventId ?? b.id ?? b.sosId; });
  if (ids.sosId) await step("voice note", P, "post", `/v1/sos/${ids.sosId}/voice-notes`, { transcript: `${CANARY_A} help`, duration: 3, senderRole: "protected" });
  await step("invite", P, "post", "/v1/invite/create", { role: "guardian", inviterRole: "protected" },
    (b) => { ids.inviteCode = b.code ?? b.inviteCode; ids.inviteId = b.inviteId ?? b.id; });

  await step("safety check", A.guardian, "post", "/v1/safety-check", { personId: P, clientCheckId: "check-zqxa-0001", note: `${CANARY_A} ok?` },
    (b) => { ids.safetyCheckId = b.check?.id ?? b.id ?? b.checkId; });
  await step("recording", P, "post", "/v1/recordings", { recordingId: "rec-zqxa-0001", kind: "audio", key: Buffer.alloc(32, 7).toString("base64"), startedAt: iso(now - 60_000), trigger: "manual", ...(ids.sosId ? { sosId: ids.sosId } : {}) },
    (b) => { ids.recordingId = b.recordingId ?? b.id ?? "rec-zqxa-0001"; });
  await step("crew", P, "post", "/v1/crew", { name: `${CANARY_A} crew` }, (b) => { ids.crewCode = b.crew?.inviteCode; });
  await step("visits list", P, "get", "/v1/places/visits", undefined, (b) => {
    const list = Array.isArray(b) ? b : b.visits ?? [];
    ids.visitId = list[0]?.id ?? ids.visitId;
  });

  // Family B: enough of its own that its members have something to look at
  await step("b location", B.person, "post", "/v1/location/report", { userId: B.person, latitude: 48.85, longitude: 2.35, accuracy: 5 });
  await step("b post", B.person, "post", "/v1/family/posts", { text: "ZQXB post", mediaURLs: [] });
  return { ids, failures };
}

/** Every document, as comparable JSON (Timestamps flatten to their fields) */
export function snapshot(): Map<string, string> {
  return new Map(allDocs().map((d) => [d.path, JSON.stringify(d.data)]));
}

/** Documents that belong to family A: under its uids or carrying its canary */
export function isFamilyA(path: string, json: string): boolean {
  const ids = [A.person, A.guardian];
  if (ids.some((id) => path.split("/").includes(id) || path.includes(`${id}_`) || path.includes(`_${id}`))) return true;
  if (json.includes(CANARY_A)) return true;
  return ids.some((id) => json.includes(`"${id}"`));
}
