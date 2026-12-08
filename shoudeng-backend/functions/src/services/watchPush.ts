/**
 * Pushes of the watch features (docs/design/inactivity-next-stop-api.md): repeated
 * offline alerts, the inactivity check / alerts, acknowledgements, shared trips, and
 * the guardian lock-screen Live Activity. Text in each recipient's language
 * (services/pushCopy.ts). No push carries coordinates.
 *
 * `data.type` names the push (the contract's key); `data.action` carries the same
 * value for the app's existing handler, which reads `action` first.
 */
import * as admin from "firebase-admin";
import { alertCopy, AlertCopy, nameOr } from "./pushCopy";
import { userLang } from "./locale";
import { sendPushToUser, sendLiveActivityToUser, throwIfPushFailed, PushResult } from "./push";
import { hhmm, isValidTimeZone } from "./localTime";
import { zoneAbbreviation, zonesDiffer } from "./tripTrack";
import { noPlaceTripCopy } from "./tripPushCopy";
import { deviceOfflinePrefOn, inactivityPrefOn, AckAction, AckKind } from "./watch";

type Data = FirebaseFirestore.DocumentData;

async function recipient(userId: string): Promise<{ user: Data | undefined; copy: AlertCopy }> {
  const user = (await admin.firestore().collection("users").doc(userId).get()).data();
  return { user, copy: alertCopy(userLang(user)) };
}

const TIME_SENSITIVE = { sound: "default", "interruption-level": "time-sensitive" } as const;

function alertMessage(title: string, body: string, data: Record<string, string>, aps: Record<string, unknown> = { sound: "default" }) {
  return { notification: { title, body }, aps: { ...aps, alert: { title, body } }, data: { action: data.type, ...data } };
}

// ---------------------------------------------------------------------------
// Offline (§2)
// ---------------------------------------------------------------------------

/**
 * "Mom's phone has not connected for 4 hours (it may be off…)" to a guardian, unless
 * they turned offline alerts off. Throws when nothing could be delivered (outbox retry).
 */
export async function sendDeviceOfflineAlert(guardianId: string, personId: string, personName: string,
  offlineSince: string, level: number, minutes: number): Promise<void> {
  const { user, copy } = await recipient(guardianId);
  if (!deviceOfflinePrefOn(user)) return;
  const name = nameOr(personName, copy);
  const r = await sendPushToUser(guardianId, alertMessage(copy.deviceOfflineTitle(name), copy.deviceOfflineBody(name, copy.duration(minutes)), {
    type: "device_offline",
    protectedId: personId,
    offlineSince,
    level: String(level),
    hours: String(Math.floor(minutes / 60)),
  }, level >= 3 ? TIME_SENSITIVE : { sound: "default" }), "heartbeat alert");
  throwIfPushFailed(r, "device offline");
}

// ---------------------------------------------------------------------------
// Inactivity (§6)
// ---------------------------------------------------------------------------

/** L1, to the person: "Are you OK?" with an "I'm OK" action */
export async function sendInactivityCheck(personId: string): Promise<void> {
  const { copy } = await recipient(personId);
  const r = await sendPushToUser(personId, alertMessage(copy.inactivityCheckTitle, copy.inactivityCheckBody, {
    type: "inactivity_check",
    protectedId: personId,
  }, { ...TIME_SENSITIVE, category: "INACTIVITY_CHECK" }), "inactivity check");
  throwIfPushFailed(r, "inactivity check");
}

export interface InactivityAlert {
  personId: string;
  personName: string;
  level: 2 | 3;
  /** Since the activity this guardian counts */
  inactiveMinutes: number;
  /** The phone is offline too: for how long (null: online) */
  offlineMinutes: number | null;
  /** ISO: when the episode started */
  since: string;
}

function inactivityText(copy: AlertCopy, a: InactivityAlert): { title: string; body: string } {
  const name = nameOr(a.personName, copy);
  const d = copy.duration(a.inactiveMinutes);
  const body = a.offlineMinutes === null
    ? copy.inactivityOnlineBody(name, d)
    : copy.inactivityOfflineBody(name, d, copy.duration(a.offlineMinutes));
  return a.level === 3
    ? { title: copy.inactivityStrongTitle(name), body: `${body} ${copy.inactivityNobodyYet}` }
    : { title: copy.inactivityAlertTitle(name), body };
}

/**
 * L2 / L3 to a guardian (unless they turned inactivity alerts off), then the
 * lock-screen Live Activity (best effort: the push above is what must arrive).
 */
export async function sendInactivityAlert(guardianId: string, a: InactivityAlert): Promise<void> {
  const { user, copy } = await recipient(guardianId);
  if (!inactivityPrefOn(user)) return;
  const { title, body } = inactivityText(copy, a);
  const r = await sendPushToUser(guardianId, alertMessage(title, body, {
    type: "inactivity_alert",
    protectedId: a.personId,
    level: String(a.level),
    hours: String(Math.floor(a.inactiveMinutes / 60)),
    phoneOnline: a.offlineMinutes === null ? "true" : "false",
    since: a.since,
  }, { ...TIME_SENSITIVE, category: "INACTIVITY_ALERT" }), "inactivity alert");
  throwIfPushFailed(r, "inactivity alert");
  await startGuardianAlertActivity(guardianId, {
    protectedId: a.personId, protectedName: nameOr(a.personName, copy), kind: "inactivity", level: a.level, title, body, since: a.since,
  });
}

// ---------------------------------------------------------------------------
// Guardian lock-screen alert (Live Activity, §7)
// ---------------------------------------------------------------------------

export interface GuardianAlertState {
  protectedId: string;
  protectedName: string;
  kind: string;
  level: number;
  title: string;
  body: string;
  since: string;
}

/** Push-to-start of GuardianAlertAttributes. Never throws. */
export async function startGuardianAlertActivity(guardianId: string, s: GuardianAlertState): Promise<PushResult | null> {
  try {
    return await sendLiveActivityToUser(guardianId, ["guardianAlert"], {
      event: "start",
      "attributes-type": "GuardianAlertAttributes",
      attributes: { protectedId: s.protectedId, protectedName: s.protectedName },
      "content-state": { kind: s.kind, level: s.level, title: s.title, body: s.body, since: s.since },
      alert: { title: s.title, body: s.body },
      "relevance-score": 1,
    }, "guardian alert start");
  } catch (error) {
    console.warn(`[Watch] live activity start to ${guardianId} failed:`, error);
    return null;
  }
}

/**
 * Ends the guardian's alert activity for this person: to the running activity's
 * token when the app registered one, else to its push-to-start token. Never throws.
 */
export async function endGuardianAlertActivity(guardianId: string, protectedId: string, kind: string): Promise<void> {
  const aps = {
    event: "end",
    "content-state": { kind, level: 0, title: "", body: "", since: new Date().toISOString() },
    "dismissal-date": Math.floor(Date.now() / 1000),
  };
  try {
    const r = await sendLiveActivityToUser(guardianId, ["guardianAlertActivity"], aps, "guardian alert end", protectedId);
    if ((r.deviceCount ?? 0) === 0) await sendLiveActivityToUser(guardianId, ["guardianAlert"], aps, "guardian alert end");
  } catch (error) {
    console.warn(`[Watch] live activity end to ${guardianId} failed:`, error);
  }
}

// ---------------------------------------------------------------------------
// Acknowledgements (§3)
// ---------------------------------------------------------------------------

/** "Siya is contacting Mom" to another guardian; also wakes their app (ends its alert card). */
export async function sendAttentionAck(toId: string, personId: string, personName: string, guardianName: string,
  kind: AckKind, action: AckAction): Promise<void> {
  const { copy } = await recipient(toId);
  const person = nameOr(personName, copy);
  const guardian = nameOr(guardianName, copy);
  const body = action === "contacting" ? copy.ackContactingBody(guardian, person) : copy.ackSafeBody(guardian, person);
  await sendPushToUser(toId, alertMessage(copy.ackTitle(person), body, {
    type: "attention_ack",
    protectedId: personId,
    kind,
    // `action` is the push's name for the app's handler; the guardian's choice is here
    ackAction: action,
    byName: guardianName,
  }, { sound: "default", "content-available": 1 }), "attention ack");
}

// ---------------------------------------------------------------------------
// Shared trips (§8)
// ---------------------------------------------------------------------------

export type TripPushKind = "trip_started" | "trip_arrived" | "trip_late";

/**
 * The ETA as the guardian reads it: their own clock, with the zone's short name
 * when the person is in another zone ("14:20 GMT+8"), so a time on the other side
 * of the world isn't read as local. No guardian zone: the person's, unlabelled.
 */
export function etaText(etaMs: number, guardianTimeZone: unknown, personTimeZone: unknown): string {
  const at = new Date(etaMs);
  const guardianTz = isValidTimeZone(guardianTimeZone) ? guardianTimeZone : null;
  const personTz = isValidTimeZone(personTimeZone) ? personTimeZone : null;
  const shown = guardianTz ?? personTz;
  const text = hhmm(at, shown);
  if (guardianTz && personTz && zonesDiffer(at, guardianTz, personTz)) {
    const abbr = zoneAbbreviation(at, guardianTz);
    return abbr ? `${text} ${abbr}` : text;
  }
  return text;
}

/**
 * One trip push to a guardian. The ETA in the guardian's zone, labelled when the
 * person's differs (etaText). Destination name only, never coordinates; `place`
 * null (a guardian the person hides their location from): no place at all.
 * Returns the push result.
 */
export async function sendTripPush(kind: TripPushKind, toId: string, trip: {
  personId: string; personName: string; personTimeZone?: string | null; tripId: string; place: string | null; etaMs: number | null;
}): Promise<PushResult> {
  const { user, copy } = await recipient(toId);
  const name = nameOr(trip.personName, copy);
  const eta = trip.etaMs === null ? undefined : etaText(trip.etaMs, user?.timeZone, trip.personTimeZone);
  const hidden = trip.place === null;
  const noPlace = noPlaceTripCopy(userLang(user));
  const place = trip.place ?? "";
  let title: string, body: string;
  if (kind === "trip_started") {
    title = copy.tripStartedTitle(name);
    body = hidden ? noPlace.started(name, eta) : copy.tripStartedBody(name, place, eta);
  } else if (kind === "trip_arrived") {
    title = copy.tripArrivedTitle(name);
    body = hidden ? noPlace.arrived(name) : copy.tripArrivedBody(name, place);
  } else {
    title = copy.tripLateTitle(name);
    body = hidden ? noPlace.late(name, eta ?? "") : copy.tripLateBody(name, place, eta ?? "");
  }
  return sendPushToUser(toId, alertMessage(title, body, {
    type: kind,
    protectedId: trip.personId,
    tripId: trip.tripId,
    ...(!hidden && { destinationName: place }),
    ...(trip.etaMs !== null && { eta: new Date(trip.etaMs).toISOString() }),
  }, kind === "trip_late" ? TIME_SENSITIVE : { sound: "default" }), kind.replace("_", " "));
}
