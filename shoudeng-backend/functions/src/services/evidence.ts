import * as admin from "firebase-admin";
import * as crypto from "crypto";
import { v4 as uuidv4 } from "uuid";
import { queryLocations, queryHeartbeats } from "./bigquery";
import { insertConsentAudit } from "./bigquery";
import { guardianAccess, Capability } from "./access";
import { TtlCache, singleFlight } from "./concurrency";

const db = admin.firestore();

/**
 * Generate an evidence bundle for a protected person within a time window.
 * Returns structured data that can be rendered as PDF/JSON/GPX by the caller.
 */
export async function generateEvidenceBundle(params: {
  protectedPersonId: string;
  timeWindowStart: string;
  timeWindowEnd: string;
  format: "pdf" | "json" | "gpx";
  requestedBy: string;
  reason: string;
}): Promise<{
  bundleId: string;
  user: Record<string, unknown> | null;
  locations: Record<string, unknown>[];
  heartbeats: Record<string, unknown>[];
  sosEvents: Record<string, unknown>[];
  timeline: Record<string, unknown>[];
  integrityProofs: Record<string, unknown>[];
  generatedAt: string;
}> {
  const bundleId = uuidv4();

  // Fetch user profile
  const userDoc = await db
    .collection("users")
    .doc(params.protectedPersonId)
    .get();
  // Only what identifies the person in a report — never phone, e-mail, sign-in
  // providers, consent records or other account fields
  const profile = userDoc.exists ? userDoc.data() ?? {} : null;
  const user = profile
    ? {
        displayName: profile.displayName ?? null,
        cityName: profile.cityName ?? null,
        countryCode: profile.countryCode ?? null,
        timeZone: profile.timeZone ?? null,
      }
    : null;

  // Fetch location trail from BigQuery
  const locations = await queryLocations(
    params.protectedPersonId,
    params.timeWindowStart,
    params.timeWindowEnd
  );

  // What the requester may see: the person everything; a guardian what their link
  // allows now (the route only checked location)
  const isOwner = params.requestedBy === params.protectedPersonId;
  const access = isOwner ? null : await guardianAccess(params.requestedBy, params.protectedPersonId);
  const can = (cap: Capability) => isOwner || !!access?.can(cap);

  // Heartbeat signals from BigQuery. Each row is a moment the phone was in use
  // (phone activity) and carries the battery level / state (battery).
  const heartbeats = can("phoneActivity")
    ? redactHeartbeats(
        await queryHeartbeats(params.protectedPersonId, params.timeWindowStart, params.timeWindowEnd),
        can("battery"))
    : [];

  // Fetch SOS events from Firestore
  const sosSnapshot = await db
    .collection("sos_events")
    .where("protectedPersonId", "==", params.protectedPersonId)
    .where(
      "triggeredAt",
      ">=",
      admin.firestore.Timestamp.fromDate(new Date(params.timeWindowStart))
    )
    .where(
      "triggeredAt",
      "<=",
      admin.firestore.Timestamp.fromDate(new Date(params.timeWindowEnd))
    )
    .get();
  const showBattery = can("battery");
  const sosEvents = sosSnapshot.docs.map((d) => {
    const event: Record<string, unknown> = { id: d.id, ...d.data() };
    return showBattery || !("batteryLevel" in event) ? event : { ...event, batteryLevel: null };
  });

  // Fetch timeline entries
  const timelineSnapshot = await db
    .collection("timeline_entries")
    .where("userId", "==", params.protectedPersonId)
    .where(
      "timestamp",
      ">=",
      admin.firestore.Timestamp.fromDate(new Date(params.timeWindowStart))
    )
    .where(
      "timestamp",
      "<=",
      admin.firestore.Timestamp.fromDate(new Date(params.timeWindowEnd))
    )
    .orderBy("timestamp", "desc")
    .get();
  // Voice-note transcripts (entry detail) only for the person, or a guardian
  // they let hear their emergency audio
  const hideAudio = !can("audio");
  const timeline = timelineSnapshot.docs.map((d) => {
    const entry: Record<string, unknown> = { id: d.id, ...d.data() };
    return hideAudio && entry.type === "voiceNote" ? { ...entry, detail: null } : entry;
  });

  // Fetch integrity proofs for covered dates
  const startDate = params.timeWindowStart.substring(0, 10);
  const endDate = params.timeWindowEnd.substring(0, 10);
  const proofsSnapshot = await db
    .collection("integrity_proofs")
    .where("date", ">=", startDate)
    .where("date", "<=", endDate)
    .get();
  const integrityProofs = proofsSnapshot.docs.map((d) => ({
    id: d.id,
    ...d.data(),
  }));

  // Log this access in consent audit
  await insertConsentAudit({
    userId: params.protectedPersonId,
    consentType: "data_export",
    action: "exported",
    grantedTo: params.requestedBy,
    detail: `Evidence bundle ${bundleId} generated: ${params.reason}, format: ${params.format}`,
  });

  return {
    bundleId,
    user,
    locations,
    heartbeats,
    sosEvents,
    timeline,
    integrityProofs,
    generatedAt: new Date().toISOString(),
  };
}

/**
 * Heartbeat rows for a viewer who may see phone activity: the battery level and state
 * are nulled unless they may also see the battery.
 */
export function redactHeartbeats<T extends Record<string, unknown>>(rows: T[], showBattery: boolean): T[] {
  return showBattery ? rows : rows.map((h) => ({ ...h, battery_level: null, battery_state: null }));
}

/**
 * Generate a GPX track from location data.
 */
export function generateGPX(
  locations: Record<string, unknown>[],
  personName: string
): string {
  const trackPoints = locations
    .map((loc) => {
      const lat = loc.latitude;
      const lon = loc.longitude;
      const ele = loc.altitude ?? 0;
      const time = loc.timestamp;
      return `      <trkpt lat="${lat}" lon="${lon}">
        <ele>${ele}</ele>
        <time>${time}</time>
      </trkpt>`;
    })
    .join("\n");

  return `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="ShouDeng Safety App"
     xmlns="http://www.topografix.com/GPX/1/1">
  <metadata>
    <name>${personName} - 位置轨迹</name>
    <time>${new Date().toISOString()}</time>
  </metadata>
  <trk>
    <name>${personName}</name>
    <trkseg>
${trackPoints}
    </trkseg>
  </trk>
</gpx>`;
}

/**
 * Create a time-limited share token for emergency data sharing.
 * Returns a token that can be used to access data without authentication.
 */
export async function createShareToken(params: {
  protectedPersonId: string;
  createdBy: string;
  expiresInHours: number;
  /** The guardian this link was made for (the SOS escalation's per-recipient link) */
  recipientGuardianId?: string;
}): Promise<string> {
  // Never longer than 48 h, whoever asks (privacy policy)
  const hours = Math.min(Math.max(params.expiresInHours, 0), 48);
  params = { ...params, expiresInHours: hours };
  const token = crypto.randomBytes(32).toString("hex");

  await db.collection("evidence_shares").doc(token).set({
    protectedPersonId: params.protectedPersonId,
    createdBy: params.createdBy,
    createdAt: admin.firestore.FieldValue.serverTimestamp(),
    expiresAt: admin.firestore.Timestamp.fromDate(
      new Date(Date.now() + params.expiresInHours * 60 * 60 * 1000)
    ),
    accessCount: 0,
    maxAccess: 10,
    ...(params.recipientGuardianId && { recipientGuardianId: params.recipientGuardianId }),
  });

  // Log in consent audit (best effort — BigQuery may be unavailable)
  await insertConsentAudit({
    userId: params.protectedPersonId,
    consentType: "data_export",
    action: "accessed",
    grantedTo: "public_share",
    detail: `Share token created by ${params.createdBy}, expires in ${params.expiresInHours}h`,
  }).catch((err) => console.warn("[Evidence] consent audit insert failed:", err));

  return token;
}

/**
 * The guardian who holds a share link: the guardian it was sent to, or the guardian
 * who made it. null for links the person made themselves, and for the old escalation
 * links sent to everyone (no recipient recorded; they expire within 48 h).
 */
export function shareHolder(share: admin.firestore.DocumentData): string | null {
  if (typeof share.recipientGuardianId === "string" && share.recipientGuardianId) return share.recipientGuardianId;
  const creator = share.createdBy;
  if (typeof creator !== "string" || !creator || creator === share.protectedPersonId || creator === "system_escalation") {
    return null;
  }
  return creator;
}

/**
 * Delete every share link of this person that a guardian made or was sent (the person
 * removed the guardian, or hid her location from them). Batched; the person's own
 * links and other guardians' links stay.
 */
export async function revokeGuardianShares(guardianId: string, personId: string): Promise<number> {
  // One equality query (no composite index); a person has few live links (48 h max)
  const snap = await db.collection("evidence_shares").where("protectedPersonId", "==", personId).get();
  const docs = snap.docs.filter((d) => {
    const x = d.data();
    return x.createdBy === guardianId || x.recipientGuardianId === guardianId;
  });
  for (let i = 0; i < docs.length; i += 400) {
    const batch = db.batch();
    docs.slice(i, i + 400).forEach((d) => batch.delete(d.ref));
    await batch.commit();
  }
  return docs.length;
}

// ---------------------------------------------------------------------------
// Share link read path (GET /v1/evidence/share/:token)
// ---------------------------------------------------------------------------

/**
 * A share link is opened by whoever got the SMS — during an SOS that can be several
 * people refreshing at once. The 24 h trail and battery history (two BigQuery
 * queries) are kept per link for SHARE_HISTORY_CACHE_MS; the live position, SOS and
 * permissions are still read fresh on every open.
 */
export const SHARE_HISTORY_CACHE_MS = 45_000;
/** A share-link query is cancelled after this long */
export const SHARE_QUERY_TIMEOUT_MS = 10_000;
/** …and refused if it would bill more than this (24 h of one person is far less) */
export const SHARE_QUERY_MAX_BYTES = String(2 * 1024 * 1024 * 1024);

interface ShareHistory {
  locations: Record<string, unknown>[];
  heartbeats: Record<string, unknown>[];
}

const shareHistoryCache = new TtlCache<ShareHistory>(SHARE_HISTORY_CACHE_MS, 2000);
const shareHistoryInflight = singleFlight<ShareHistory>();

/** Tests only */
export function __clearShareHistoryCache(): void {
  shareHistoryCache.clear();
}

/**
 * The last 24 h of locations and (when the holder may see phone activity) heartbeats
 * for a share link, cached per link and per what the holder may see.
 */
export async function shareHistory(
  token: string,
  personId: string,
  see: { battery: boolean; activity: boolean },
  now = new Date()
): Promise<ShareHistory> {
  const key = `${token}|${see.battery ? 1 : 0}${see.activity ? 1 : 0}`;
  const hit = shareHistoryCache.get(key);
  if (hit) return hit;
  return shareHistoryInflight(key, async () => {
    const from = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString();
    const to = now.toISOString();
    const limits = { jobTimeoutMs: SHARE_QUERY_TIMEOUT_MS, maximumBytesBilled: SHARE_QUERY_MAX_BYTES };
    const [locations, heartbeats] = await Promise.all([
      queryLocations(personId, from, to, limits).catch(() => [] as Record<string, unknown>[]),
      // Battery history is phone activity (when the phone was in use) and battery:
      // a holder gets only what the person lets them see
      see.activity
        ? queryHeartbeats(personId, from, to, limits)
          .then((rows) => redactHeartbeats(rows, see.battery))
          .catch(() => [] as Record<string, unknown>[])
        : Promise.resolve([] as Record<string, unknown>[]),
    ]);
    const history = { locations, heartbeats };
    shareHistoryCache.set(key, history);
    return history;
  });
}

/**
 * Count one open of a share link, atomically: "expired" when it has run out of
 * opens (or vanished / expired meanwhile), else "ok" with the open counted. Two
 * people opening the last allowed view at once can no longer both get in.
 */
export async function claimShareAccess(ref: admin.firestore.DocumentReference, now = new Date()): Promise<"ok" | "gone" | "expired" | "limit"> {
  return db.runTransaction(async (t) => {
    const snap = await t.get(ref);
    if (!snap.exists) return "gone";
    const d = snap.data()!;
    if (!d.expiresAt?.toDate || d.expiresAt.toDate() < now) return "expired";
    const count = typeof d.accessCount === "number" ? d.accessCount : 0;
    if (typeof d.maxAccess === "number" && count >= d.maxAccess) return "limit";
    t.update(ref, { accessCount: count + 1 });
    return "ok";
  });
}
