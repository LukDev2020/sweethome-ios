import { Router, Request, Response } from "express";
import * as admin from "firebase-admin";
import { authMiddleware } from "../middleware/auth";
import { createRateLimiter, RATE_LIMITS } from "../middleware/rateLimit";
import { isSendableDeviceToken } from "../services/apns";
import { sendPushToUser, deviceTokenDocId, LIVE_ACTIVITY_KINDS } from "../services/push";
import { alertCopyFor, nameOr } from "../services/pushCopy";
import { deliverableTo, syntheticTag } from "../services/synthetic";
import { retentionFields } from "../services/accountData";

const router = Router();
const db = admin.firestore();

router.use(authMiddleware);

/** A tag's id (a UUID or MAC-derived): becomes a document id, so no "/" or dots */
const TAG_ID = /^[A-Za-z0-9:_-]{1,128}$/;
const isCoord = (lat: unknown, lng: unknown) =>
  typeof lat === "number" && typeof lng === "number" && Number.isFinite(lat) && Number.isFinite(lng) &&
  Math.abs(lat) <= 90 && Math.abs(lng) <= 180;

/**
 * POST /v1/device/token
 * Register or update an APNs device token for push notifications.
 * Sent straight to Apple by services/apns.ts (not FCM: the app has no Firebase Messaging).
 *
 * One doc per physical token (id = sha256 of the token), owned by whoever registered
 * it last: a phone signed into a new account stops getting the old account's alerts,
 * and a user with several devices (iPhone + iPad) keeps a doc for each. Docs of the
 * same token under other ids (another account, or the old `${uid}_${platform}` id)
 * are deleted.
 */
router.post("/token", createRateLimiter(RATE_LIMITS.deviceToken), async (req: Request, res: Response) => {
  const uid = req.uid!;
  const { token, platform, environment } = req.body;

  if (!token || !platform) {
    res.status(400).json({ error: "token and platform are required" });
    return;
  }
  // Raw APNs device token (hex). It goes into the APNs request path, so nothing else.
  if (!isSendableDeviceToken(token)) {
    res.status(400).json({ error: "token must be an APNs device token" });
    return;
  }

  try {
    const tokenId = deviceTokenDocId(token);
    const sameToken = await db.collection("device_tokens").where("token", "==", token).get();

    const batch = db.batch();
    for (const doc of sameToken.docs) {
      if (doc.id !== tokenId) batch.delete(doc.ref);
    }
    batch.set(db.collection("device_tokens").doc(tokenId), {
      userId: uid,
      token,
      platform: String(platform),
      // "development" = Xcode debug build (APNs sandbox); TestFlight / App Store = production.
      environment: environment === "development" || environment === "sandbox" ? "development" : "production",
      updatedAt: admin.firestore.Timestamp.now(),
    });
    await batch.commit();

    res.json({ success: true });
  } catch (error) {
    console.error("[Device] token registration error:", error);
    res.status(500).json({ error: "Failed to register device token" });
  }
});

/**
 * DELETE /v1/device/token { token, signedOutAt? }
 * Sign-out: this phone stops getting this account's pushes. Removes the token only
 * if it is registered to the caller (any doc id, old ones included); someone else's
 * registration of the same token is left alone. Idempotent.
 *
 * signedOutAt (ISO 8601, when the sign-out started on the phone): only registrations
 * older than that are removed, so a DELETE that arrives late (slow network) can't
 * wipe the registration of a sign-in that came after it. Older apps don't send it:
 * then every registration of the caller is removed, as before.
 */
router.delete("/token", async (req: Request, res: Response) => {
  const uid = req.uid!;
  const token = req.body?.token;
  if (!isSendableDeviceToken(token)) {
    res.status(400).json({ error: "token must be an APNs device token" });
    return;
  }
  const rawSignedOutAt = req.body?.signedOutAt;
  const signedOutAtMs = typeof rawSignedOutAt === "string" ? Date.parse(rawSignedOutAt) : NaN;
  if (rawSignedOutAt !== undefined && rawSignedOutAt !== null && !Number.isFinite(signedOutAtMs)) {
    res.status(400).json({ error: "signedOutAt must be an ISO 8601 date" });
    return;
  }
  const signedOutAt = Number.isFinite(signedOutAtMs) ? signedOutAtMs : null;

  try {
    const sameToken = await db.collection("device_tokens").where("token", "==", token).get();
    const mine = sameToken.docs.filter((doc) => {
      const d = doc.data();
      if (d.userId !== uid) return false;
      if (signedOutAt === null) return true;
      // Registered after the sign-out started: a newer sign-in on this phone, keep it.
      // A doc without updatedAt predates the field: older.
      const updated = d.updatedAt?.toMillis?.();
      return typeof updated !== "number" || updated < signedOutAt;
    });
    if (mine.length > 0) {
      const batch = db.batch();
      for (const doc of mine) batch.delete(doc.ref);
      await batch.commit();
    }
    res.json({ success: true, removed: mine.length });
  } catch (error) {
    console.error("[Device] token removal error:", error);
    res.status(500).json({ error: "Failed to remove device token" });
  }
});

/**
 * POST /v1/device/live-activity-token { kind, token, environment?, protectedId? }
 * kind "guardianAlert": the app's push-to-start token for the guardian lock-screen
 * alert (GuardianAlertAttributes); the server starts it at an inactivity alert.
 * kind "guardianAlertActivity" (optional): the token of one running alert activity
 * (protectedId = whose), so the server can end it when someone acknowledges.
 * One doc per token (whoever registered it last owns it).
 */
router.post("/live-activity-token", createRateLimiter(RATE_LIMITS.deviceToken), async (req: Request, res: Response) => {
  const uid = req.uid!;
  const { kind, token, environment, protectedId } = req.body ?? {};
  if (!(LIVE_ACTIVITY_KINDS as readonly unknown[]).includes(kind)) {
    res.status(400).json({ error: `kind must be one of ${LIVE_ACTIVITY_KINDS.join(", ")}` });
    return;
  }
  if (!isSendableDeviceToken(token)) {
    res.status(400).json({ error: "token must be an APNs live activity token (hex)" });
    return;
  }
  if (protectedId !== undefined && protectedId !== null && (typeof protectedId !== "string" || !TAG_ID.test(protectedId))) {
    res.status(400).json({ error: "protectedId must be a user id" });
    return;
  }
  try {
    await db.collection("live_activity_tokens").doc(deviceTokenDocId(token)).set({
      userId: uid,
      kind,
      token,
      environment: environment === "development" || environment === "sandbox" ? "development" : "production",
      ...(typeof protectedId === "string" && { protectedId }),
      updatedAt: admin.firestore.Timestamp.now(),
    });
    res.json({ success: true });
  } catch (error) {
    console.error("[Device] live activity token error:", error);
    res.status(500).json({ error: "Failed to register the live activity token" });
  }
});

/**
 * DELETE /v1/device/live-activity-token { token }
 * Removes the caller's registration of this token (sign-out, activity ended). Idempotent.
 */
router.delete("/live-activity-token", async (req: Request, res: Response) => {
  const token = req.body?.token;
  if (!isSendableDeviceToken(token)) {
    res.status(400).json({ error: "token must be an APNs live activity token (hex)" });
    return;
  }
  try {
    const ref = db.collection("live_activity_tokens").doc(deviceTokenDocId(token));
    const doc = await ref.get();
    const mine = doc.exists && doc.data()?.userId === req.uid;
    if (mine) await ref.delete();
    res.json({ success: true, removed: mine ? 1 : 0 });
  } catch (error) {
    console.error("[Device] live activity token removal error:", error);
    res.status(500).json({ error: "Failed to remove the live activity token" });
  }
});

/**
 * POST /v1/device/ble-tag
 * Sync a paired/unpaired BLE tracker tag.
 */
router.post("/ble-tag", async (req: Request, res: Response) => {
  const uid = req.uid!;
  const { tagId, name, type, action } = req.body;

  if (!tagId || !name || !type || !action) {
    res.status(400).json({ error: "tagId, name, type, and action are required" });
    return;
  }
  if (typeof tagId !== "string" || !TAG_ID.test(tagId)) {
    res.status(400).json({ error: "Invalid tagId" });
    return;
  }
  if (typeof name !== "string" || name.length > 100 || typeof type !== "string" || type.length > 40) {
    res.status(400).json({ error: "name and type must be short texts" });
    return;
  }

  try {
    if (action === "paired") {
      await db.collection("users").doc(uid).collection("ble_tags").doc(tagId).set({
        name,
        type,
        pairedAt: admin.firestore.Timestamp.now(),
        isActive: true,
      });
    } else if (action === "unpaired") {
      await db.collection("users").doc(uid).collection("ble_tags").doc(tagId).delete();
    }
    res.json({ success: true });
  } catch (error) {
    console.error("[Device] BLE tag sync error:", error);
    res.status(500).json({ error: "Failed to sync BLE tag" });
  }
});

/**
 * POST /v1/device/ble-sightings
 * Batch upload BLE tag sighting locations.
 */
router.post("/ble-sightings", async (req: Request, res: Response) => {
  const uid = req.uid!;
  const { sightings } = req.body;

  if (!Array.isArray(sightings) || sightings.length === 0) {
    res.status(400).json({ error: "sightings array is required" });
    return;
  }
  // Each one: { tagId, latitude, longitude, rssi?, timestamp? (ISO 8601) }
  const rows = [];
  for (const s of sightings.slice(0, 50)) {
    const at = s?.timestamp === undefined || s?.timestamp === null ? null : typeof s.timestamp === "string" ? Date.parse(s.timestamp) : NaN;
    if (!s || typeof s !== "object" || typeof s.tagId !== "string" || !TAG_ID.test(s.tagId) ||
        !isCoord(s.latitude, s.longitude) || (s.rssi !== undefined && s.rssi !== null && (typeof s.rssi !== "number" || !Number.isFinite(s.rssi))) ||
        (at !== null && !Number.isFinite(at))) {
      res.status(400).json({ error: "each sighting needs tagId, latitude, longitude and an ISO 8601 timestamp" });
      return;
    }
    rows.push({
      tagId: s.tagId,
      latitude: s.latitude,
      longitude: s.longitude,
      rssi: typeof s.rssi === "number" ? s.rssi : null,
      timestamp: at !== null ? admin.firestore.Timestamp.fromMillis(at) : admin.firestore.Timestamp.now(),
    });
  }

  try {
    const batch = db.batch();
    for (const row of rows) {
      batch.set(db.collection("users").doc(uid).collection("ble_sightings").doc(), row);
    }
    await batch.commit();
    res.json({ success: true });
  } catch (error) {
    console.error("[Device] BLE sighting upload error:", error);
    res.status(500).json({ error: "Failed to upload sightings" });
  }
});

/**
 * POST /v1/device/ble-separation
 * Notify guardians that a BLE tag went out of range.
 */
router.post("/ble-separation", createRateLimiter(RATE_LIMITS.bleSeparation), async (req: Request, res: Response) => {
  const uid = req.uid!;
  const { tagName, latitude, longitude } = req.body;

  if (!tagName) {
    res.status(400).json({ error: "tagName is required" });
    return;
  }

  try {
    // Get all guardians linked to this protected person
    const links = await db.collection("guardian_links")
      .where("protectedPersonId", "==", uid)
      .where("status", "==", "active")
      .get();
    const tag = String(tagName).slice(0, 60);

    const placeless: Record<string, string> = {
      type: "ble_separation",
      tagName: tag,
      protectedPersonId: uid,
    };
    const withPlace: Record<string, string> = {
      ...placeless,
      ...(latitude ? { latitude: String(latitude) } : {}),
      ...(longitude ? { longitude: String(longitude) } : {}),
    };
    await Promise.all(links.docs.map(async (link) => {
      const guardianId = link.data().guardianId;
      if (!deliverableTo(uid, guardianId, "BLE separation")) return;
      // Where it happened: only for a guardian the person has not hidden their location from
      const data = link.data().permissions?.canSeeLocation === false ? placeless : withPlace;
      const copy = await alertCopyFor(guardianId);
      return sendPushToUser(guardianId, {
        notification: {
          title: copy.bleSeparationTitle,
          body: copy.bleSeparationBody(tag),
        },
        data,
      }, "BLE separation");
    }));

    // Records timeline (the collection guardians and the person read)
    const own = await alertCopyFor(uid);
    await db.collection("timeline_entries").add({
      userId: uid,
      type: "ble_separation",
      description: own.bleSeparationBody(tag),
      detail: null,
      params: { tag },
      latitude: typeof latitude === "number" ? latitude : null,
      longitude: typeof longitude === "number" ? longitude : null,
      timestamp: admin.firestore.Timestamp.now(),
      ...syntheticTag(uid),
      ...(await retentionFields(uid, "checkin")),
    });

    res.json({ success: true });
  } catch (error) {
    console.error("[Device] BLE separation alert error:", error);
    res.status(500).json({ error: "Failed to send separation alert" });
  }
});

export default router;
