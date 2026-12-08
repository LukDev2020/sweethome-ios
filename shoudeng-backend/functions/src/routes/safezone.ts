import { Router, Request, Response } from "express";
import * as admin from "firebase-admin";
import { v4 as uuidv4 } from "uuid";
import { authMiddleware } from "../middleware/auth";
import { syntheticTag } from "../services/synthetic";
import { answerContention } from "../services/contention";

const router = Router();
const db = admin.firestore();

router.use(authMiddleware);

const NAME_MAX = 100;
/** Zones one person may have (iOS monitors at most 20 regions per app; room for inactive ones) */
export const MAX_SAFE_ZONES = 50;
/** Zone ids are UUIDs made here; older clients may hold other plain ids */
const ZONE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * The person's home for "tell my family when I get home": one doc per person,
 * safe_zones/{uid}_home, so a new phone gets it back. Guardians never read it.
 */
const HOME_TYPE = "home";
export const HOME_RADIUS_MIN = 100;
export const HOME_RADIUS_MAX = 1000;
const homeRef = (uid: string) => db.collection("safe_zones").doc(`${uid}_home`);

/**
 * The radius a request sent: `radius` (what the app sends) or `radiusMeters` (the
 * stored name, which some clients echo back). Undefined when neither was sent.
 */
function requestRadius(body: Record<string, unknown> | undefined): unknown {
  return body?.radius ?? body?.radiusMeters;
}

/** A stored zone's radius: radiusMeters, or `radius` on docs written by hand / older code */
function storedRadius(data: admin.firestore.DocumentData | undefined): number | null {
  const r = data?.radiusMeters ?? data?.radius;
  return typeof r === "number" && Number.isFinite(r) ? r : null;
}

/**
 * POST /v1/safe-zone/save
 * Create or update a safe zone for the current user.
 */
router.post("/save", async (req: Request, res: Response) => {
  const uid = req.uid!;
  const { name, latitude, longitude, id: existingId } = req.body;
  const radius = requestRadius(req.body);

  if (!name || latitude === undefined || longitude === undefined) {
    res
      .status(400)
      .json({ error: "name, latitude, and longitude are required" });
    return;
  }

  if (typeof name !== "string" || name.trim().length === 0 || name.length > NAME_MAX) {
    res.status(400).json({ error: `name must be text of at most ${NAME_MAX} characters` });
    return;
  }

  if (existingId !== undefined && existingId !== null &&
      (typeof existingId !== "string" || !ZONE_ID_RE.test(existingId))) {
    res.status(400).json({ error: "Invalid zone id" });
    return;
  }

  if (typeof latitude !== "number" || latitude < -90 || latitude > 90 ||
      typeof longitude !== "number" || longitude < -180 || longitude > 180) {
    res.status(400).json({ error: "latitude must be -90..90, longitude must be -180..180" });
    return;
  }

  if (radius !== undefined && (typeof radius !== "number" || radius <= 0 || radius > 100000)) {
    res.status(400).json({ error: "radius must be a positive number (max 100km)" });
    return;
  }

  try {
    const zoneId: string = existingId || uuidv4();
    const ref = db.collection("safe_zones").doc(zoneId);
    const now = admin.firestore.Timestamp.now();

    // Update only your own zone: someone who learns a zone id must not be able
    // to move (or take over) another person's zone.
    const owned = await db.runTransaction(async (t): Promise<boolean | "full"> => {
      const existing = await t.get(ref);
      if (existing.exists && existing.data()?.userId !== uid) return false;
      // The home (PUT /home) is not a zone of the list: never turned into one here
      if (existing.exists && existing.data()?.type === HOME_TYPE) return false;
      if (!existing.exists) {
        const count = (await t.get(db.collection("safe_zones").where("userId", "==", uid).count())).data().count;
        if (count >= MAX_SAFE_ZONES) return "full";
      }
      t.set(
        ref,
        {
          userId: uid,
          name: name.trim(),
          latitude,
          longitude,
          radiusMeters: radius || 100,
          type: "custom",
          isActive: true,
          ...(existing.exists ? { updatedAt: now } : { createdAt: now }),
          ...syntheticTag(uid),
        },
        { merge: true }
      );
      return true;
    });
    if (!owned) {
      res.status(404).json({ error: "Safe zone not found" });
      return;
    }
    if (owned === "full") {
      res.status(409).json({ error: `At most ${MAX_SAFE_ZONES} safe zones`, code: "SAFE_ZONE_LIMIT", max: MAX_SAFE_ZONES });
      return;
    }

    res.json({
      id: zoneId,
      name: name.trim(),
      latitude,
      longitude,
      // Both names: `radius` (what the app reads) and `radiusMeters` (the stored name)
      radius: radius || 100,
      radiusMeters: radius || 100,
      isAutoSuggested: false,
    });
  } catch (error) {
    if (answerContention(res, error, "safezone")) return;
    console.error("[SafeZone] save error:", error);
    res.status(500).json({ error: "Failed to save safe zone" });
  }
});

/**
 * GET /v1/safe-zones
 * Get all active safe zones for the current user.
 */
router.get("/", async (req: Request, res: Response) => {
  const uid = req.uid!;

  try {
    const snapshot = await db
      .collection("safe_zones")
      .where("userId", "==", uid)
      .where("isActive", "==", true)
      .get();

    // Not the home: the phone keeps it apart (GET /home) and would watch it twice
    const zones = snapshot.docs.filter((doc) => doc.data().type !== HOME_TYPE).map((doc) => {
      const data = doc.data();
      return {
        id: doc.id,
        name: data.name,
        latitude: data.latitude,
        longitude: data.longitude,
        radius: storedRadius(data),
        radiusMeters: storedRadius(data),
        isAutoSuggested: data.type !== "custom",
      };
    });

    res.json(zones);
  } catch (error) {
    if (answerContention(res, error, "safezone")) return;
    console.error("[SafeZone] fetch error:", error);
    res.status(500).json({ error: "Failed to fetch safe zones" });
  }
});

/** The stored home as the app reads it, or null when there is none */
function homeJson(data: admin.firestore.DocumentData | undefined, uid: string) {
  if (!data || data.userId !== uid || data.type !== HOME_TYPE) return null;
  const updated = data.updatedAt ?? data.createdAt;
  return {
    latitude: data.latitude,
    longitude: data.longitude,
    radius: storedRadius(data),
    radiusMeters: storedRadius(data),
    enabled: data.enabled === true,
    updatedAt: typeof updated?.toDate === "function" ? updated.toDate().toISOString() : null,
  };
}

/**
 * GET /v1/safe-zone/home → { home: null | { latitude, longitude, radius, enabled, updatedAt } }
 */
router.get("/home", async (req: Request, res: Response) => {
  const uid = req.uid!;
  try {
    const doc = await homeRef(uid).get();
    res.json({ home: doc.exists ? homeJson(doc.data(), uid) : null });
  } catch (error) {
    if (answerContention(res, error, "safezone")) return;
    console.error("[SafeZone] home fetch error:", error);
    res.status(500).json({ error: "Failed to fetch home" });
  }
});

/**
 * PUT /v1/safe-zone/home
 * Body: { latitude, longitude, radius (100-1000 m), enabled } → { home }
 */
router.put("/home", async (req: Request, res: Response) => {
  const uid = req.uid!;
  const { latitude, longitude, enabled } = req.body ?? {};
  const radius = requestRadius(req.body);

  if (typeof latitude !== "number" || !Number.isFinite(latitude) || latitude < -90 || latitude > 90 ||
      typeof longitude !== "number" || !Number.isFinite(longitude) || longitude < -180 || longitude > 180) {
    res.status(400).json({ error: "latitude must be -90..90, longitude must be -180..180" });
    return;
  }
  if (typeof radius !== "number" || !Number.isFinite(radius) || radius < HOME_RADIUS_MIN || radius > HOME_RADIUS_MAX) {
    res.status(400).json({ error: `radius must be ${HOME_RADIUS_MIN}-${HOME_RADIUS_MAX} metres` });
    return;
  }
  if (typeof enabled !== "boolean") {
    res.status(400).json({ error: "enabled (boolean) is required" });
    return;
  }

  try {
    const ref = homeRef(uid);
    const now = admin.firestore.Timestamp.now();
    const existing = await ref.get();
    const mine = existing.exists && homeJson(existing.data(), uid) !== null;
    // Replaced whole (not merged): only the spot, no name or address text
    await ref.set({
      userId: uid,
      type: HOME_TYPE,
      latitude,
      longitude,
      radiusMeters: radius,
      enabled,
      isActive: enabled,
      createdAt: mine ? existing.data()?.createdAt ?? now : now,
      updatedAt: now,
      ...syntheticTag(uid),
    });
    res.json({ home: { latitude, longitude, radius, radiusMeters: radius, enabled, updatedAt: now.toDate().toISOString() } });
  } catch (error) {
    if (answerContention(res, error, "safezone")) return;
    console.error("[SafeZone] home save error:", error);
    res.status(500).json({ error: "Failed to save home" });
  }
});

/**
 * DELETE /v1/safe-zone/home → { success: true } (also when there was none)
 */
router.delete("/home", async (req: Request, res: Response) => {
  const uid = req.uid!;
  try {
    await homeRef(uid).delete();
    res.json({ success: true });
  } catch (error) {
    if (answerContention(res, error, "safezone")) return;
    console.error("[SafeZone] home delete error:", error);
    res.status(500).json({ error: "Failed to delete home" });
  }
});

export default router;
