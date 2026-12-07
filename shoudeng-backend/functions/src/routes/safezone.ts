import { Router, Request, Response } from "express";
import * as admin from "firebase-admin";
import { v4 as uuidv4 } from "uuid";
import { authMiddleware } from "../middleware/auth";

const router = Router();
const db = admin.firestore();

router.use(authMiddleware);

const NAME_MAX = 100;
/** Zones one person may have (iOS monitors at most 20 regions per app; room for inactive ones) */
export const MAX_SAFE_ZONES = 50;
/** Zone ids are UUIDs made here; older clients may hold other plain ids */
const ZONE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * POST /v1/safe-zone/save
 * Create or update a safe zone for the current user.
 */
router.post("/save", async (req: Request, res: Response) => {
  const uid = req.uid!;
  const { name, latitude, longitude, radius, id: existingId } = req.body;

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
      radius: radius || 100,
      isAutoSuggested: false,
    });
  } catch (error) {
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

    const zones = snapshot.docs.map((doc) => {
      const data = doc.data();
      return {
        id: doc.id,
        name: data.name,
        latitude: data.latitude,
        longitude: data.longitude,
        radius: data.radiusMeters,
        isAutoSuggested: data.type !== "custom",
      };
    });

    res.json(zones);
  } catch (error) {
    console.error("[SafeZone] fetch error:", error);
    res.status(500).json({ error: "Failed to fetch safe zones" });
  }
});

export default router;
