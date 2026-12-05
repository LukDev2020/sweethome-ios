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
      console.error("[Guardian] fetch protected persons error:", error);
      res.status(500).json({ error: "Failed to fetch protected persons" });
    }
  }
);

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
    activeSOSDoc(personId),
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
  };
}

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
  const batteryLevel = num(telemetry?.batteryLevel) ?? num(heartbeat?.battery_level);
  const batteryState =
    (telemetry?.batteryState as string) ?? (heartbeat?.battery_state as string) ?? "unknown";

  const status = computeSafetyStatus(
    input.lastCheckIn ? new Date(input.lastCheckIn) : null,
    lastHeartbeat ? new Date(lastHeartbeat) : null,
    input.now
  );

  const showLocation = canSeeLocation && lat != null && lng != null;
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

/**
 * Compute safety status based on check-in and heartbeat recency.
 */
export function computeSafetyStatus(
  lastCheckIn: Date | null,
  lastHeartbeat: Date | null,
  nowDate?: Date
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
    const checkinAge = now - lastCheckIn.getTime();
    if (checkinAge > 8 * 60 * 60 * 1000) return "overdue"; // 8 hours
    if (checkinAge > 6 * 60 * 60 * 1000) return "pendingCheckIn"; // 6 hours
  } else {
    // Never checked in
    return "pendingCheckIn";
  }

  return "normal";
}

export default router;
