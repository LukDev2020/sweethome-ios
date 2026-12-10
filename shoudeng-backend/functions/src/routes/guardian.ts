import { Router, Request, Response } from "express";
import * as admin from "firebase-admin";
import { authMiddleware } from "../middleware/auth";
import { toIso } from "../services/time";
import { activeSOSDoc, sosStatus, sosFor, SOSStatus } from "../services/escalation";
import { reverseGeocode } from "../services/geocoding";
import { guardiansOf } from "../services/guardianList";
import { getDocsById } from "../services/batchRead";
import { mapLimit } from "../services/concurrency";
import { addressFor, guardianCountOf, lastCheckInIso } from "../services/telemetryState";
import { guardianAccess } from "../services/access";
import {
  ACK_ACTIONS, ACK_KINDS, AckAction, AckKind, WatchStatus, buildWatch, inactivityOpen, parseGuardianWatchSettings, periodFor,
} from "../services/watch";
import { addAwakeMs, personInactivitySettingsOf, trackingPaused } from "../services/watch";
import { cleanBatteryLevel, cleanBatteryState } from "../services/deviceFields";
import { endGuardianAlertActivity, sendAttentionAck } from "../services/watchPush";
import { guardiansToTell } from "../services/dueAt";
import { answerContention } from "../services/contention";

const router = Router();
const db = admin.firestore();

router.use(authMiddleware);

/**
 * GET /v1/guardian/protected-persons
 * Get all protected persons that this guardian is watching, with their current status.
 * This is the main data source for GuardianHomeView.
 */
router.get(
  "/protected-persons",
  async (req: Request, res: Response) => {
    const uid = req.uid!;

    try {
      // Find all active guardian links where this user is the guardian
      const linksSnapshot = await db
        .collection("guardian_links")
        .where("guardianId", "==", uid)
        .where("status", "==", "active")
        .get();

      if (linksSnapshot.empty) {
        res.json([]);
        return;
      }

      // Profiles and telemetry for everyone in two batched reads; then each person's
      // remaining lookups, a few people at a time (a carer watching many people must
      // not fan out unboundedly). The order of the links is kept. One person with
      // bad data must not blank the whole dashboard.
      const personIds = linksSnapshot.docs.map((d) => d.data().protectedPersonId as string);
      const [users, telemetry] = await Promise.all([
        getDocsById("users", personIds),
        getDocsById("user_telemetry", personIds),
      ]);
      const rows = await mapLimit(linksSnapshot.docs, DASHBOARD_PARALLELISM, async (linkDoc) => {
        const link = linkDoc.data();
        const personId = link.protectedPersonId;
        try {
          const user = users.get(personId);
          if (!user) return null;
          return await loadPersonStatus(personId, link, user, telemetry.get(personId) ?? null);
        } catch (err) {
          console.error(`[Guardian] status for ${personId} failed:`, err);
          return null;
        }
      });
      const result = rows.filter((row) => row);

      res.json(result);
    } catch (error) {
      if (answerContention(res, error, "guardian")) return;
      console.error("[Guardian] fetch protected persons error:", error);
      res.status(500).json({ error: "Failed to fetch protected persons" });
    }
  }
);

/**
 * The person's open SOS for the dashboard, from user_telemetry.activeSosId (kept by
 * the SOS code and the sos_events trigger, telemetryState.ts) instead of a query per
 * person when it names one: that SOS is read by id (one document) and checked to be
 * still open. A null or missing field, or an id whose SOS has closed: the query, as
 * before — a stale null must never hide an open SOS from a guardian.
 */
export async function openSOSDocOf(
  personId: string,
  telemetry: admin.firestore.DocumentData | null
): Promise<admin.firestore.DocumentSnapshot | null> {
  const id = telemetry && "activeSosId" in telemetry ? telemetry.activeSosId : undefined;
  // A null id is not trusted on its own: a missed SOS on the guardian's screen costs far
  // more than one query, so fall through to the query unless an open SOS was found.
  if (typeof id === "string" && id) {
    const doc = await db.collection("sos_events").doc(id).get();
    const d = doc.data();
    if (d && d.protectedPersonId === personId && !d.resolvedAt) return doc;
  }
  return activeSOSDoc(personId);
}

/** People whose dashboard rows are built at once */
const DASHBOARD_PARALLELISM = 8;

/**
 * One dashboard row from the person's user_telemetry document: position, battery,
 * heartbeat, and the denormalised guardianCount / lastCheckInAt / address (each
 * falls back to its query when not recorded yet). No BigQuery on this path.
 */
async function loadPersonStatus(
  personId: string,
  link: admin.firestore.DocumentData,
  user: admin.firestore.DocumentData,
  telemetry: admin.firestore.DocumentData | null
): Promise<ProtectedPersonStatus | null> {
  const [protectionLayers, lastCheckIn, sosDoc] = await Promise.all([
    guardianCountOf(personId, telemetry),
    lastCheckInIso(personId, telemetry),
    openSOSDocOf(personId, telemetry),
  ]);
  // Location and battery during the SOS follow this guardian's permissions (same as /sos/active)
  const activeSOS = sosDoc ? sosFor(link, await sosStatus(sosDoc)) : null;

  const row = await buildPersonStatus({
    personId,
    user,
    permissions: link.permissions,
    telemetry,
    heartbeat: null,
    lastCheckIn,
    protectionLayers,
    reverseGeocode: (lat, lng) => addressFor(telemetry, lat, lng, reverseGeocode),
  });
  return {
    ...row,
    // An active SOS overrides every other status
    status: activeSOS ? "alert" : row.status,
    activeSOS,
    // Offline / activity / acknowledgement / shared trip, as this guardian may see them
    watch: buildWatch({ guardianId: link.guardianId, link, person: user, tel: telemetry, nowMs: Date.now() }),
  };
}

// ---------------------------------------------------------------------------
// Watch: acknowledgements and per-person settings (services/watch.ts)
// ---------------------------------------------------------------------------

const NO_LINK = "No active guardian link for this person";

/** The watch block for this guardian and person, read fresh */
async function watchFor(guardianId: string, personId: string, link: admin.firestore.DocumentData | undefined): Promise<WatchStatus> {
  const [person, tel] = await Promise.all([
    db.collection("users").doc(personId).get(),
    db.collection("user_telemetry").doc(personId).get(),
  ]);
  return buildWatch({ guardianId, link, person: person.data(), tel: tel.data(), nowMs: Date.now() });
}

/**
 * GET /v1/guardian/watch/:protectedId
 * The `watch` block of one person (same as in /protected-persons).
 */
router.get("/watch/:protectedId", async (req: Request, res: Response) => {
  const uid = req.uid!;
  const personId = req.params.protectedId;
  try {
    const access = await guardianAccess(uid, personId);
    if (!access.active) {
      res.status(403).json({ error: NO_LINK });
      return;
    }
    res.json(await watchFor(uid, personId, access.link));
  } catch (error) {
    if (answerContention(res, error, "guardian")) return;
    console.error("[Guardian] watch error:", error);
    res.status(500).json({ error: "Failed to load the watch status" });
  }
});

/**
 * POST /v1/guardian/watch/:protectedId/ack { kind: offline|inactivity|overdue|late, action: contacting|safe }
 * "I'm contacting them" stops further alert levels for the current period / episode;
 * "they're safe" also ends it (counts as fresh activity for the inactivity check).
 * The other guardians are told (attention_ack); the guardians' lock-screen alert ends.
 * Answers the watch block (§5).
 */
router.post("/watch/:protectedId/ack", async (req: Request, res: Response) => {
  const uid = req.uid!;
  const personId = req.params.protectedId;
  const kind = req.body?.kind as AckKind;
  const action = req.body?.action as AckAction;
  if (!(ACK_KINDS as readonly unknown[]).includes(kind) || !(ACK_ACTIONS as readonly unknown[]).includes(action)) {
    res.status(400).json({ error: "kind must be offline, inactivity, overdue or late; action contacting or safe" });
    return;
  }
  try {
    const access = await guardianAccess(uid, personId);
    if (!access.active) {
      res.status(403).json({ error: NO_LINK });
      return;
    }
    const [me, person] = await Promise.all([
      db.collection("users").doc(uid).get(),
      db.collection("users").doc(personId).get(),
    ]);
    const byName = String(me.data()?.displayName ?? "");
    const now = admin.firestore.Timestamp.now();
    const ref = db.collection("user_telemetry").doc(personId);
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const tel = snap.data();
      const entry = { kind, action, by: uid, byName, at: now, period: periodFor(kind, tel, now.toMillis()) };
      const update: Record<string, unknown> = { attention: entry, [`attentionByKind.${kind}`]: entry };
      if (kind === "inactivity" && action === "safe") {
        // Counts as fresh activity: the episode ends, the threshold counts from now
        update.inactivitySafeAt = now;
        update.inactivityDueAt = now;
        if (inactivityOpen(tel)) {
          update.inactivity = { state: "ok", endedAt: now.toDate().toISOString(), episode: tel?.inactivity?.episode ?? null };
        }
      }
      if (snap.exists) {
        tx.update(ref, update);
      } else {
        const { [`attentionByKind.${kind}`]: _dotted, ...rest } = update;
        tx.set(ref, { ...rest, attentionByKind: { [kind]: entry } }, { merge: true });
      }
    });

    // The others hear who took it on; everyone's lock-screen alert for it ends
    const personName = String(person.data()?.displayName ?? "");
    const guardians = await guardiansToTell(personId, "attention ack");
    await Promise.all([
      ...guardians.filter((g) => g !== uid).map((g) => sendAttentionAck(g, personId, personName, byName, kind, action)
        .catch((error) => console.warn(`[Guardian] ack push to ${g} failed:`, error))),
      ...(kind === "inactivity" ? guardians.map((g) => endGuardianAlertActivity(g, personId, kind)) : []),
    ]);
    res.json(await watchFor(uid, personId, access.link));
  } catch (error) {
    if (answerContention(res, error, "guardian")) return;
    console.error("[Guardian] watch ack error:", error);
    res.status(500).json({ error: "Failed to save the acknowledgement" });
  }
});

/**
 * PUT /v1/guardian/watch/:protectedId/settings
 * { enabled?, thresholdHours? (6|12|24|48), askFirstMinutes? (0|15|30|60), realActivityOnly? }
 * This guardian's inactivity alert settings for the person. Answers the watch block.
 */
router.put("/watch/:protectedId/settings", async (req: Request, res: Response) => {
  const uid = req.uid!;
  const personId = req.params.protectedId;
  const parsed = parseGuardianWatchSettings(req.body ?? {});
  if ("error" in parsed) {
    res.status(400).json({ error: parsed.error });
    return;
  }
  try {
    const access = await guardianAccess(uid, personId);
    if (!access.active) {
      res.status(403).json({ error: NO_LINK });
      return;
    }
    const linkRef = db.collection("guardian_links").doc(`${uid}_${personId}`);
    const fields = Object.fromEntries(Object.entries(parsed.ok).map(([k, v]) => [`watchSettings.${k}`, v]));
    if (Object.keys(fields).length > 0) {
      await linkRef.update({ ...fields, "watchSettings.updatedAt": admin.firestore.Timestamp.now() });
      // The inactivity check works the person's next step out again with these settings
      await db.collection("user_telemetry").doc(personId)
        .update({ inactivityDueAt: admin.firestore.Timestamp.now() })
        .catch(() => undefined);
    }
    const link = (await linkRef.get()).data();
    res.json(await watchFor(uid, personId, link));
  } catch (error) {
    if (answerContention(res, error, "guardian")) return;
    console.error("[Guardian] watch settings error:", error);
    res.status(500).json({ error: "Failed to save the settings" });
  }
});

/**
 * GET /v1/guardian/circle?personId=
 * Everyone who looks after this person (me included) and their duty hours, for the
 * guardian's Records → Schedule and Contacts. Requires an active guardian link.
 */
router.get("/circle", async (req: Request, res: Response) => {
  const uid = req.uid!;
  const personId = typeof req.query.personId === "string" ? req.query.personId : "";
  if (!personId) {
    res.status(400).json({ error: "personId is required" });
    return;
  }
  try {
    const link = await db.collection("guardian_links").doc(`${uid}_${personId}`).get();
    if (!link.exists || link.data()?.status !== "active") {
      res.status(403).json({ error: "No active guardian link for this person" });
      return;
    }
    res.json(await guardiansOf(personId));
  } catch (error) {
    if (answerContention(res, error, "guardian")) return;
    console.error("[Guardian] circle error:", error);
    res.status(500).json({ error: "Failed to fetch the guardian circle" });
  }
});

/**
 * GET /v1/guardian/sos/active?personId=
 * The protected person's unresolved SOS (location, battery, escalation step,
 * who acknowledged, elapsed time) for GuardianAlertResponseView.
 * Requires an active guardian link.
 */
router.get("/sos/active", async (req: Request, res: Response) => {
  const uid = req.uid!;
  const personId = typeof req.query.personId === "string" ? req.query.personId : "";
  if (!personId) {
    res.status(400).json({ error: "personId is required" });
    return;
  }
  try {
    const link = await db.collection("guardian_links").doc(`${uid}_${personId}`).get();
    if (!link.exists || link.data()?.status !== "active") {
      res.status(403).json({ error: "No active guardian link for this person" });
      return;
    }
    const doc = await activeSOSDoc(personId);
    if (!doc) {
      res.json({ active: false, sos: null });
      return;
    }
    // Location and battery are shared during an SOS only if the person allows this guardian
    res.json({ active: true, sos: sosFor(link.data(), await sosStatus(doc)) });
  } catch (error) {
    if (answerContention(res, error, "guardian")) return;
    console.error("[Guardian] active SOS error:", error);
    res.status(500).json({ error: "Failed to load SOS" });
  }
});

/** Shape decoded by iOS `ProtectedPersonStatusResponse` (see ContractFixtures). */
export interface ProtectedPersonStatus {
  personId: string;
  displayName: string;
  status: string;
  latitude: number | null;
  longitude: number | null;
  locationTimestamp: string | null;
  locationAddress: string | null;
  locationAccuracy: number | null;
  batteryLevel: number | null;
  batteryState: string;
  lastCheckIn: string | null;
  lastPhoneActivity: string | null;
  protectionLayers: number;
  timeZoneId: string | null;
  countryCode: string | null;
  cityName: string | null;
  /** So "Call now" can dial them (family who look after them already know it) */
  phone: string | null;
  activeSOS?: SOSStatus | null;
  /** docs/design/inactivity-next-stop-api.md §5 */
  watch?: WatchStatus;
}

const num = (v: unknown): number | null =>
  typeof v === "number" && isFinite(v) ? v : null;

export async function buildPersonStatus(input: {
  personId: string;
  user: admin.firestore.DocumentData;
  permissions?: Record<string, unknown>;
  telemetry: admin.firestore.DocumentData | null;
  heartbeat: Record<string, unknown> | null;
  lastCheckIn: string | null;
  protectionLayers: number;
  reverseGeocode: (lat: number, lng: number) => Promise<string | null>;
  now?: Date;
}): Promise<ProtectedPersonStatus> {
  const { user, telemetry, heartbeat } = input;
  const canSeeLocation = input.permissions?.canSeeLocation !== false;
  const canSeeBattery = input.permissions?.canSeeBattery !== false;
  // Opt-in: off unless the person turned it on (matches DEFAULT_LINK_PERMISSIONS)
  const canSeePhoneActivity = input.permissions?.canSeePhoneActivity === true;

  const lastHeartbeat = toIso(telemetry?.lastHeartbeat) ?? toIso(heartbeat?.timestamp);
  const lat = num(telemetry?.latitude) ?? num(heartbeat?.latitude);
  const lng = num(telemetry?.longitude) ?? num(heartbeat?.longitude);
  const locationTimestamp =
    toIso(telemetry?.locationTimestamp) ?? (lat != null ? lastHeartbeat : null);
  const accuracy = num(telemetry?.accuracy) ?? num(heartbeat?.accuracy);
  // Cleaned on the way out too: values stored before validation (80, -1, "melting")
  const batteryLevel = cleanBatteryLevel(telemetry?.batteryLevel) ?? cleanBatteryLevel(heartbeat?.battery_level);
  const batteryState =
    cleanBatteryState(telemetry?.batteryState) ?? cleanBatteryState(heartbeat?.battery_state) ?? "unknown";

  const inactivity = personInactivitySettingsOf(user);
  const status = computeSafetyStatus(
    input.lastCheckIn ? new Date(input.lastCheckIn) : null,
    lastHeartbeat ? new Date(lastHeartbeat) : null,
    input.now,
    { sleepStart: inactivity.sleepStart, sleepEnd: inactivity.sleepEnd, timeZone: user.timeZone }
  );

  // A pause (POST /v1/location/pause) hides where she is here too, as on the watch
  // card and the trip list; an SOS still shows it (activeSOS, its own permissions)
  const paused = trackingPaused(telemetry, (input.now ?? new Date()).getTime());
  const showLocation = canSeeLocation && !paused && lat != null && lng != null;
  let address: string | null = null;
  if (showLocation) {
    try {
      address = await input.reverseGeocode(lat!, lng!);
    } catch {
      address = null;
    }
  }

  return {
    personId: input.personId,
    displayName: String(user.displayName ?? ""),
    status,
    latitude: showLocation ? lat : null,
    longitude: showLocation ? lng : null,
    locationTimestamp: showLocation ? locationTimestamp : null,
    locationAddress: address,
    locationAccuracy: showLocation ? accuracy : null,
    batteryLevel: canSeeBattery ? batteryLevel : null,
    batteryState: canSeeBattery ? batteryState : "unknown",
    lastCheckIn: input.lastCheckIn,
    lastPhoneActivity: canSeePhoneActivity ? lastHeartbeat : null,
    protectionLayers: input.protectionLayers,
    timeZoneId: user.timeZone ?? null,
    countryCode: user.countryCode ?? null,
    cityName: user.cityName ?? null,
    phone: typeof user.phone === "string" && user.phone ? user.phone : null,
  };
}

/** The person's sleep window, so hours asleep don't make a check-in look overdue */
export interface SleepWindow {
  sleepStart: string;
  sleepEnd: string;
  timeZone: string | null | undefined;
}

/** A check-in this many awake hours old: "overdue" / "pendingCheckIn" */
export const CHECKIN_OVERDUE_AWAKE_MS = 8 * 60 * 60 * 1000;
export const CHECKIN_PENDING_AWAKE_MS = 6 * 60 * 60 * 1000;

/**
 * Compute safety status based on check-in and heartbeat recency.
 * With `sleep`, the check-in age counts awake time only (the same clock as the
 * inactivity watch, services/watch.ts addAwakeMs): a check-in at 23:00 is not
 * "overdue" at 08:00 after a night asleep.
 */
export function computeSafetyStatus(
  lastCheckIn: Date | null,
  lastHeartbeat: Date | null,
  nowDate?: Date,
  sleep?: SleepWindow | null
): string {
  const now = (nowDate ?? new Date()).getTime();

  // No data at all
  if (!lastCheckIn && !lastHeartbeat) return "unreachable";

  // Check heartbeat (phone connectivity)
  if (lastHeartbeat) {
    const heartbeatAge = now - lastHeartbeat.getTime();
    // No heartbeat for 30+ minutes → unreachable
    if (heartbeatAge > 30 * 60 * 1000) return "unreachable";
  }

  // Check check-in recency
  if (lastCheckIn) {
    const at = lastCheckIn.getTime();
    const due = (needMs: number) => sleep
      ? addAwakeMs(at, needMs, sleep.sleepStart, sleep.sleepEnd, sleep.timeZone)
      : at + needMs;
    if (now > due(CHECKIN_OVERDUE_AWAKE_MS)) return "overdue"; // 8 awake hours
    if (now > due(CHECKIN_PENDING_AWAKE_MS)) return "pendingCheckIn"; // 6 awake hours
  } else {
    // Never checked in
    return "pendingCheckIn";
  }

  return "normal";
}

export default router;
