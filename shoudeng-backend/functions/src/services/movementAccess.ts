import * as admin from "firebase-admin";

/**
 * Who may see someone's movement history (trips, automatic rides and the places
 * they stayed). Checked when the data is read, never snapshotted at write time:
 * when the person stops sharing, or hides their location from one guardian,
 * that guardian loses the history at once.
 *
 *  - "manual": a trip the person recorded themselves (Live Track)
 *  - "auto":   an automatic ride (exit point included)
 *  - "place":  a place they stayed
 *
 * The person always sees their own. A guardian needs an active link that does not
 * hide location, and sharing must not be paused right now; automatic rides and
 * places also need the person to have chosen "share with guardians who can see my
 * location".
 */
export type MovementKind = "manual" | "auto" | "place";

/** The same message for every denial, so a guardian can't tell which setting hid it. */
export const NOT_SHARED = "Not shared";

export interface AutoTripSettings {
  enabled: boolean;
  recordPlaces: boolean;
  shareWithGuardians: boolean;
  consentVersion: string | null;
  updatedAt: string | null;
}

/** users/{uid}.autoTrips with defaults (off, places on, not shared). */
export function autoTripSettingsOf(user: admin.firestore.DocumentData | undefined): AutoTripSettings {
  const a = (user?.autoTrips ?? {}) as Record<string, unknown>;
  const at = a.updatedAt as { toDate?: () => Date } | undefined;
  return {
    enabled: a.enabled === true,
    recordPlaces: a.recordPlaces !== false,
    shareWithGuardians: a.shareWithGuardians === true,
    consentVersion: typeof a.consentVersion === "string" ? a.consentVersion : null,
    updatedAt: at && typeof at.toDate === "function" ? at.toDate().toISOString() : null,
  };
}

/**
 * The viewer's link to the owner, if it lets them see location (active, not hidden).
 * Exposed so callers that check several kinds read the link only once.
 */
export async function locationLink(viewerUid: string, ownerUid: string): Promise<boolean> {
  const link = await admin.firestore().collection("guardian_links").doc(`${viewerUid}_${ownerUid}`).get();
  if (!link.exists) return false;
  const d = link.data();
  return d?.status === "active" && d?.permissions?.canSeeLocation !== false;
}

/** Whether the owner shares automatic rides and places with their guardians. */
export async function sharesAutoTrips(ownerUid: string): Promise<boolean> {
  const user = await admin.firestore().collection("users").doc(ownerUid).get();
  return user.data()?.autoTrips?.shareWithGuardians === true;
}

/**
 * The owner paused location sharing (POST /v1/location/pause, at most 4 h): while
 * it lasts, guardians see no movement either — the same rule as the watch card
 * (services/watch.ts trackingPaused).
 */
export async function movementPaused(ownerUid: string, nowMs: number = Date.now()): Promise<boolean> {
  const tel = (await admin.firestore().collection("user_telemetry").doc(ownerUid).get()).data();
  if (tel?.trackingPaused !== true) return false;
  const until = tel.trackingPausedUntil as { toMillis?: () => number } | null | undefined;
  return typeof until?.toMillis === "function" && until.toMillis() > nowMs;
}

export async function canViewMovement(viewerUid: string, ownerUid: string, kind: MovementKind): Promise<boolean> {
  if (!viewerUid || !ownerUid) return false;
  if (viewerUid === ownerUid) return true;
  const [link, paused] = await Promise.all([locationLink(viewerUid, ownerUid), movementPaused(ownerUid)]);
  if (!link || paused) return false;
  if (kind === "manual") return true;
  return sharesAutoTrips(ownerUid);
}
