/**
 * Next stop: a trip with a destination, shared with guardians and/or the rider's
 * crew (docs/design/inactivity-next-stop-api.md §8).
 *
 *   trips/{id}.destination      { name, address, latitude, longitude }
 *   trips/{id}.eta / .mode / .shareWithGuardians / .shareWithCrew
 *   trips/{id}.arrivedAt        the phone's geofence said "arrived" (the trip keeps recording)
 *   trips/{id}.lateCheckAt      eta + 20 min while shared and not arrived (scheduled late check)
 *   trips/{id}.lateAlerted      the late push was claimed (once per trip)
 *   user_telemetry/{uid}.activeTrip   the trip shared with guardians now (their list reads it)
 *   crews/{crewId}/departs/{tripId}   "on my way to …" for crew mates (only while on shift)
 *
 * Pushes carry the destination's name only, never coordinates.
 */
import * as admin from "firebase-admin";
import { ADDRESS_MAX, PLACE_NAME_MAX, isLatitude, isLongitude, optionalText, parseDate } from "./autoTrips";
import {
  Budget, Stats, bump, deliverOutbox, forEachDue, guardiansToTell, logStats, millisOf, openOutbox, startBudget, tsOf,
} from "./dueAt";
import { mapLimit } from "./concurrency";
import { sendTripPush, TripPushKind } from "./watchPush";
import { throwIfPushFailed } from "./push";
import { normalizeTransportMode, legacyTripMode } from "./tripTrack";
import { runTripAutoClose } from "./tripFinalize";

type Data = FirebaseFirestore.DocumentData;
const db = () => admin.firestore();

const MIN = 60_000;
/** A shared trip not arrived this long after its ETA: guardians are told, once */
export const TRIP_LATE_AFTER_MS = 20 * MIN;
/** An ETA further out than this is refused */
export const MAX_ETA_AHEAD_MS = 7 * 24 * 60 * MIN;
export const TRIP_MODES = ["walk", "bike", "drive"] as const;
/** Stored in the shared vocabulary (services/tripTrack.ts); walk/bike/drive still accepted */
const TRIP_MODES_STORED = ["walking", "running", "cycling", "automotive"];
/** A crew "on my way" note disappears this long after the ETA (or after the start without one) */
const DEPART_AFTER_ETA_MS = 60 * MIN;
const DEPART_NO_ETA_MS = 6 * 60 * MIN;

export interface TripShare {
  destination: { name: string; address: string | null; latitude: number | null; longitude: number | null } | null;
  etaMs: number | null;
  mode: string | null;
  shareWithGuardians: boolean;
  shareWithCrew: boolean;
}

/** The optional next-stop fields of POST /v1/trip/start (none: an ordinary trip). */
export function parseTripShare(body: Data, nowMs: number): TripShare | { error: string } {
  let destination: TripShare["destination"] = null;
  if (body.destination !== undefined && body.destination !== null) {
    const d = body.destination as Data;
    if (typeof d !== "object") return { error: "destination must be an object" };
    const name = optionalText(d.name, PLACE_NAME_MAX);
    if (!name) return { error: "destination.name is required" };
    const address = optionalText(d.address, ADDRESS_MAX);
    if (address === undefined) return { error: "destination.address must be a string" };
    const hasCoord = d.latitude !== undefined && d.latitude !== null;
    if (hasCoord && (!isLatitude(d.latitude) || !isLongitude(d.longitude))) {
      return { error: "destination latitude must be -90..90 and longitude -180..180" };
    }
    destination = { name, address, latitude: hasCoord ? d.latitude : null, longitude: hasCoord ? d.longitude : null };
  }
  let etaMs: number | null = null;
  if (body.eta !== undefined && body.eta !== null) {
    const eta = parseDate(body.eta);
    if (!eta || eta.getTime() > nowMs + MAX_ETA_AHEAD_MS) return { error: "eta must be an ISO 8601 date within 7 days" };
    etaMs = eta.getTime();
  }
  let mode: string | null = null;
  if (body.mode !== undefined && body.mode !== null) {
    const m = normalizeTransportMode(body.mode);
    if (!m || !TRIP_MODES_STORED.includes(m)) return { error: "mode must be walk, bike or drive" };
    mode = m;
  }
  for (const k of ["shareWithGuardians", "shareWithCrew"]) {
    if (body[k] !== undefined && body[k] !== null && typeof body[k] !== "boolean") return { error: `${k} must be a boolean` };
  }
  const shareWithGuardians = body.shareWithGuardians === true;
  const shareWithCrew = body.shareWithCrew === true;
  if ((shareWithGuardians || shareWithCrew) && !destination) return { error: "destination is required to share a trip" };
  return { destination, etaMs, mode, shareWithGuardians, shareWithCrew };
}

/** Fields the trip document gets (only the ones a next-stop trip has) */
export function tripShareFields(share: TripShare): Data {
  if (!share.destination && share.etaMs === null && share.mode === null) return {};
  return {
    destination: share.destination,
    eta: share.etaMs === null ? null : tsOf(share.etaMs),
    mode: share.mode,
    shareWithGuardians: share.shareWithGuardians,
    shareWithCrew: share.shareWithCrew,
    arrivedAt: null,
    lateAlerted: false,
    lateCheckAt: share.shareWithGuardians && share.etaMs !== null ? tsOf(share.etaMs + TRIP_LATE_AFTER_MS) : null,
  };
}

/** users/{uid}.crewId (as services/crew.ts; not imported: the scheduled late check stays small) */
async function crewIdOf(uid: string): Promise<string | null> {
  return ((await db().collection("users").doc(uid).get()).data()?.crewId as string | undefined) ?? null;
}

async function personOf(uid: string): Promise<Data> {
  return (await db().collection("users").doc(uid).get()).data() ?? {};
}

/**
 * Guardians the person hides their location from (link permission canSeeLocation:
 * false): their trip pushes carry no place, as the arrival push (routes/arrival.ts).
 */
export async function guardiansHidingLocation(uid: string): Promise<Set<string>> {
  const links = await db().collection("guardian_links")
    .where("protectedPersonId", "==", uid)
    .where("status", "==", "active")
    .get();
  return new Set(links.docs.filter((d) => d.data().permissions?.canSeeLocation === false)
    .map((d) => d.data().guardianId as string));
}

/** The trip's push to every guardian of the person. Never throws; returns how many were reached. */
async function pushGuardians(kind: TripPushKind, uid: string, tripId: string, trip: Data, person?: Data): Promise<number> {
  try {
    const user = person ?? await personOf(uid);
    const [guardians, hidden] = await Promise.all([guardiansToTell(uid, kind), guardiansHidingLocation(uid)]);
    const place = String((trip.destination as Data | null)?.name ?? "");
    const sent = await mapLimit(guardians, 5, (g) => sendTripPush(kind, g, {
      personId: uid, personName: String(user.displayName ?? ""), personTimeZone: user.timeZone ?? null,
      tripId, place: hidden.has(g) ? null : place, etaMs: millisOf(trip.eta),
    }).then((r) => !r.allFailed, (error) => {
      console.warn(`[TripShare] ${kind} to ${g} failed:`, error);
      return false;
    }));
    return sent.filter(Boolean).length;
  } catch (error) {
    console.error(`[TripShare] ${kind} for ${uid} failed:`, error);
    return 0;
  }
}

/** The denormalised copy in user_telemetry that the guardians' list shows */
function activeTripOf(tripId: string, trip: Data): Data {
  return {
    tripId,
    destination: trip.destination ?? null,
    eta: trip.eta ?? null,
    mode: trip.mode ?? null,
    startedAt: trip.startTime ?? null,
    arrivedAt: trip.arrivedAt ?? null,
  };
}

/**
 * After POST /v1/trip/start: shared with guardians → shown in their list and pushed
 * ("Mom left for X, expected at 14:20"); shared with the crew while on shift → an
 * "on my way" note crew mates see. Never throws.
 */
export async function afterTripStarted(uid: string, tripId: string, trip: Data, nowMs: number): Promise<{ guardiansNotified: number; crew: boolean }> {
  let guardiansNotified = 0;
  let crew = false;
  const person = await personOf(uid).catch(() => ({} as Data));
  if (trip.shareWithGuardians === true) {
    try {
      await db().collection("user_telemetry").doc(uid).set({ activeTrip: activeTripOf(tripId, trip) }, { merge: true });
    } catch (error) {
      console.warn("[TripShare] activeTrip write failed:", error);
    }
    guardiansNotified = await pushGuardians("trip_started", uid, tripId, trip, person);
  }
  if (trip.shareWithCrew === true && person.riderOnShift === true) {
    try {
      const crewId = await crewIdOf(uid);
      if (crewId) {
        const etaMs = millisOf(trip.eta);
        await db().collection("crews").doc(crewId).collection("departs").doc(tripId).set({
          userId: uid,
          tripId,
          destinationName: (trip.destination as Data).name,
          eta: trip.eta ?? null,
          mode: trip.mode ?? null,
          startedAt: tsOf(nowMs),
          expiresAt: tsOf(etaMs !== null ? etaMs + DEPART_AFTER_ETA_MS : nowMs + DEPART_NO_ETA_MS),
        });
        crew = true;
      }
    } catch (error) {
      console.warn("[TripShare] crew depart failed:", error);
    }
  }
  return { guardiansNotified, crew };
}

/** The trip is over (ended, cancelled, deleted): off the guardians' list and the crew's. Never throws. */
export async function afterTripClosed(uid: string, tripId: string): Promise<void> {
  const tel = db().collection("user_telemetry").doc(uid);
  try {
    await db().runTransaction(async (tx) => {
      const data = (await tx.get(tel)).data();
      if (data?.activeTrip?.tripId === tripId) tx.update(tel, { activeTrip: null });
    });
  } catch (error) {
    console.warn("[TripShare] activeTrip clear failed:", error);
  }
  await removeCrewDepart(uid, tripId);
}

async function removeCrewDepart(uid: string, tripId: string): Promise<void> {
  try {
    const crewId = await crewIdOf(uid);
    if (crewId) await db().collection("crews").doc(crewId).collection("departs").doc(tripId).delete();
  } catch (error) {
    console.warn("[TripShare] crew depart removal failed:", error);
  }
}

export class TripShareError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

/**
 * POST /v1/trip/:tripId/arrived (the phone's 100 m geofence). Records the arrival
 * once and tells the guardians it was shared with; the trip keeps recording.
 * Returns false when it was already recorded (no second push).
 */
export async function markTripArrived(uid: string, tripId: string, now: Date): Promise<{ first: boolean; guardiansNotified: number }> {
  const ref = db().collection("trips").doc(tripId);
  const at = tsOf(now.getTime());
  const result = await db().runTransaction(async (tx) => {
    const trip = (await tx.get(ref)).data();
    if (!trip || trip.userId !== uid) throw new TripShareError(404, "Trip not found");
    if (trip.status !== "recording") throw new TripShareError(400, "Trip is not recording");
    if (!trip.destination) throw new TripShareError(400, "Trip has no destination");
    if (trip.arrivedAt) return { first: false, trip: trip as Data };
    tx.update(ref, { arrivedAt: at, lateCheckAt: null });
    return { first: true, trip: { ...trip, arrivedAt: at } as Data };
  });
  if (!result.first) return { first: false, guardiansNotified: 0 };
  let guardiansNotified = 0;
  if (result.trip.shareWithGuardians === true) {
    try {
      const tel = db().collection("user_telemetry").doc(uid);
      await db().runTransaction(async (tx) => {
        const data = (await tx.get(tel)).data();
        if (data?.activeTrip?.tripId === tripId) tx.update(tel, { "activeTrip.arrivedAt": at });
      });
    } catch (error) {
      console.warn("[TripShare] activeTrip arrival write failed:", error);
    }
    guardiansNotified = await pushGuardians("trip_arrived", uid, tripId, result.trip);
  }
  await removeCrewDepart(uid, tripId);
  return { first: true, guardiansNotified };
}

/** "On my way" notes of the caller's crew mates (GET /v1/crew/alerts → departs) */
export async function crewDeparts(uid: string, now: Date = new Date()): Promise<Data[]> {
  const crewId = await crewIdOf(uid);
  if (!crewId) return [];
  const snap = await db().collection("crews").doc(crewId).collection("departs")
    .where("expiresAt", ">", tsOf(now.getTime())).get();
  const others = snap.docs.map((d) => d.data()).filter((d) => d.userId !== uid);
  const users = await Promise.all([...new Set(others.map((d) => d.userId as string))].map(async (id) =>
    [id, await personOf(id)] as const));
  const names = new Map(users.map(([id, u]) => [id, String(u.displayName ?? "")]));
  const iso = (v: unknown) => { const ms = millisOf(v); return ms === null ? null : new Date(ms).toISOString(); };
  return others.map((d) => ({
    kind: "depart",
    tripId: d.tripId,
    riderId: d.userId,
    riderName: names.get(d.userId) ?? "",
    destinationName: d.destinationName ?? null,
    eta: iso(d.eta),
    mode: legacyTripMode(d.mode),
    startedAt: iso(d.startedAt),
  })).sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)));
}

// ---------------------------------------------------------------------------
// Late check (runs with checkHeartbeatMissing, every 5 minutes)
// ---------------------------------------------------------------------------

const LATE = "lateOutbox";

/**
 * Shared trips past their ETA, then trips left recording past 12.5 h (closed by the
 * server, services/tripFinalize.ts). `budget`: a Budget, or just `{ deadlineMs }` —
 * the time the invoking job must stop by (its own time left), so a storm of late
 * trips isn't cut at a fixed 50 s while the job still has minutes.
 */
export async function runTripLateCheck(now: Date = new Date(),
  budgetOrDeadline: Budget | { deadlineMs: number } = startBudget(50_000)): Promise<Stats> {
  const budget: Budget = "clock" in budgetOrDeadline
    ? budgetOrDeadline : { deadlineMs: budgetOrDeadline.deadlineMs, clock: Date.now };
  const stats: Stats = {};
  const nowTs = tsOf(now.getTime());
  try {
    await forEachDue("TripLate", db().collection("trips").where("lateCheckAt", "<=", nowTs).orderBy("lateCheckAt"),
      async (doc) => {
        const outcome = await claimTripLate(doc.id, now);
        if (outcome === "armed") bump(stats, `delivery_${(await deliverTripLate(doc.id, now)).status}`);
        return outcome;
      }, { budget, stats });
    await forEachDue("TripLate", db().collection("trips").where(`${LATE}Until`, "<=", nowTs).orderBy(`${LATE}Until`),
      async (doc) => `recovered_${(await deliverTripLate(doc.id, now)).status}`, { budget, stats });
  } catch (error) {
    console.error("[TripLate] run failed:", error);
  }
  logStats("TripLate", stats);
  // With the time left: trips nobody ended (no exported function of its own)
  const closed = await runTripAutoClose(now, budget);
  for (const [k, n] of Object.entries(closed)) bump(stats, `autoClose_${k}`, n);
  return stats;
}

const lateStill = (trip: Data | undefined) =>
  !!trip && trip.status === "recording" && !trip.arrivedAt && trip.shareWithGuardians === true;

/** Claim the trip's one late push (in a transaction: once, however many runs overlap). */
export async function claimTripLate(tripId: string, now: Date): Promise<string> {
  const ref = db().collection("trips").doc(tripId);
  return db().runTransaction(async (tx) => {
    const trip = (await tx.get(ref)).data();
    if (!trip) return "gone";
    if (!lateStill(trip) || trip.lateAlerted === true) {
      tx.update(ref, { lateCheckAt: null });
      return "not_late";
    }
    const etaMs = millisOf(trip.eta);
    if (etaMs === null) {
      tx.update(ref, { lateCheckAt: null });
      return "no_eta";
    }
    if (now.getTime() < etaMs + TRIP_LATE_AFTER_MS) {
      tx.update(ref, { lateCheckAt: tsOf(etaMs + TRIP_LATE_AFTER_MS) });
      return "not_due";
    }
    tx.update(ref, { lateCheckAt: null, lateAlerted: true, ...openOutbox(LATE, tripId, now.getTime()) });
    return "armed";
  });
}

export function deliverTripLate(tripId: string, now: Date) {
  return deliverOutbox(db().collection("trips").doc(tripId), {
    prefix: LATE,
    now: now.getTime(),
    // Arrived, ended or cancelled meanwhile: no late push
    wanted: (trip) => lateStill(trip),
    prepare: async (trip) => {
      const uid = trip.userId as string;
      const [person, guardians, hidden] = await Promise.all([
        personOf(uid), guardiansToTell(uid, "trip late"), guardiansHidingLocation(uid)]);
      return {
        recipients: guardians,
        send: async (g) => throwIfPushFailed(await sendTripPush("trip_late", g, {
          personId: uid, personName: String(person.displayName ?? ""), personTimeZone: person.timeZone ?? null,
          tripId, place: hidden.has(g) ? null : String((trip.destination as Data | null)?.name ?? ""), etaMs: millisOf(trip.eta),
        }), "trip late"),
      };
    },
  });
}
