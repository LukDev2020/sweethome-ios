import { Router, Request, Response } from "express";
import * as admin from "firebase-admin";
import { authMiddleware } from "../middleware/auth";
import { createRateLimiter, RATE_LIMITS } from "../middleware/rateLimit";
import { canViewMovement, NOT_SHARED } from "../services/movementAccess";
import { syntheticTag } from "../services/synthetic";
import {
  CLIENT_ITEM_ID_RE, ADDRESS_MAX, PLACE_NAME_MAX,
  isLatitude, isLongitude, isNonNegative, parseDate, optionalText,
} from "../services/autoTrips";

// Places the person stayed (iOS CLVisit), part of automatic trips (1.1).
// Doc id place_visits/{userId}_{clientVisitId}: an arrival is sent first and the
// departure later, both upserting the same doc.

const router = Router();
const db = admin.firestore();

router.use(authMiddleware);
router.use(createRateLimiter(RATE_LIMITS.telemetry));

const MAX_VISITS_PER_UPLOAD = 50;
const SAFE_ZONE_ID_MAX = 128;
const DEFAULT_RANGE_MS = 7 * 86400_000;

interface VisitInput {
  clientVisitId: string;
  arrivalTime: Date;
  departureTime: Date | null;
  latitude: number;
  longitude: number;
  accuracy: number;
  placeName: string | null;
  address: string | null;
  safeZoneId: string | null;
}

function parseVisit(raw: unknown): string | VisitInput {
  if (!raw || typeof raw !== "object") return "Invalid visit";
  const v = raw as Record<string, unknown>;
  if (typeof v.clientVisitId !== "string" || !CLIENT_ITEM_ID_RE.test(v.clientVisitId)) return "Invalid clientVisitId";
  const arrival = parseDate(v.arrivalTime);
  if (!arrival) return "Invalid arrivalTime";
  let departure: Date | null = null;
  if (v.departureTime !== undefined && v.departureTime !== null) {
    const d = parseDate(v.departureTime);
    if (!d) return "Invalid departureTime";
    if (d.getTime() < arrival.getTime()) return "departureTime is before arrivalTime";
    departure = d;
  }
  if (!isLatitude(v.latitude) || !isLongitude(v.longitude) || !isNonNegative(v.accuracy)) return "Invalid location";
  const placeName = optionalText(v.placeName, PLACE_NAME_MAX);
  const address = optionalText(v.address, ADDRESS_MAX);
  const safeZoneId = optionalText(v.safeZoneId, SAFE_ZONE_ID_MAX);
  if (placeName === undefined || address === undefined || safeZoneId === undefined) return "Invalid text field";
  return {
    clientVisitId: v.clientVisitId, arrivalTime: arrival, departureTime: departure,
    latitude: v.latitude, longitude: v.longitude, accuracy: v.accuracy,
    placeName, address, safeZoneId,
  };
}

const iso = (v: unknown): string | null => {
  const t = v as { toDate?: () => Date } | undefined;
  return t && typeof t.toDate === "function" ? t.toDate().toISOString() : null;
};

function visitOut(id: string, d: admin.firestore.DocumentData) {
  return {
    id,
    arrivalTime: iso(d.arrivalTime),
    departureTime: iso(d.departureTime),
    latitude: d.latitude,
    longitude: d.longitude,
    accuracy: typeof d.accuracy === "number" ? d.accuracy : 0,
    placeName: typeof d.placeName === "string" ? d.placeName : null,
    address: typeof d.address === "string" ? d.address : null,
    safeZoneId: typeof d.safeZoneId === "string" ? d.safeZoneId : null,
    hidden: d.hidden === true,
  };
}

/**
 * POST /v1/places/visits  { visits: [...] } (1–50)
 * Needs automatic trips on with "record places" not turned off.
 */
router.post("/visits", async (req: Request, res: Response) => {
  const uid = req.uid!;
  const list = req.body?.visits;
  if (!Array.isArray(list) || list.length === 0 || list.length > MAX_VISITS_PER_UPLOAD) {
    res.status(400).json({ error: `visits: 1 to ${MAX_VISITS_PER_UPLOAD}` });
    return;
  }
  const visits: VisitInput[] = [];
  for (const raw of list) {
    const v = parseVisit(raw);
    if (typeof v === "string") {
      res.status(400).json({ error: v });
      return;
    }
    visits.push(v);
  }

  try {
    const user = await db.collection("users").doc(uid).get();
    const a = user.data()?.autoTrips;
    if (a?.enabled !== true || a?.recordPlaces === false) {
      res.status(403).json({ error: "Places are off" });
      return;
    }

    // Last one wins when the same visit appears twice in one upload
    const byId = new Map(visits.map((v) => [v.clientVisitId, v]));
    const refs = [...byId.keys()].map((id) => db.collection("place_visits").doc(`${uid}_${id}`));
    const snaps = await db.getAll(...refs);
    const now = admin.firestore.Timestamp.now();
    const batch = db.batch();
    snaps.forEach((snap, i) => {
      const v = byId.get(refs[i].id.slice(uid.length + 1))!;
      const old = snap.exists ? snap.data()! : null;
      const fields: Record<string, unknown> = {
        userId: uid,
        clientVisitId: v.clientVisitId,
        arrivalTime: admin.firestore.Timestamp.fromDate(v.arrivalTime),
        latitude: v.latitude,
        longitude: v.longitude,
        accuracy: v.accuracy,
        source: "clvisit",
        updatedAt: now,
      };
      // A later upload without text (no geocode yet) keeps what an earlier one sent
      if (!old || v.address !== null) fields.address = v.address;
      if (!old || v.safeZoneId !== null) fields.safeZoneId = v.safeZoneId;
      // An arrival re-sent after the departure must not erase the departure
      if (v.departureTime) fields.departureTime = admin.firestore.Timestamp.fromDate(v.departureTime);
      else if (!old) fields.departureTime = null;
      // The person's own name for the place wins over the phone's guess
      if (!old || (old.nameEditedByUser !== true && v.placeName !== null)) fields.placeName = v.placeName;
      if (!old) {
        fields.hidden = false;
        fields.nameEditedByUser = false;
        fields.createdAt = now;
      }
      Object.assign(fields, syntheticTag(uid));
      batch.set(refs[i], fields, { merge: true });
    });
    await batch.commit();
    res.json({ saved: refs.length });
  } catch (error) {
    console.error("[Places] upload error:", error);
    res.status(500).json({ error: "Failed to save places" });
  }
});

/**
 * GET /v1/places/visits?userId=&from=&to=&limit=
 * Newest first. Guardians need the person to share automatic trips and never
 * see places the person hid.
 */
router.get("/visits", async (req: Request, res: Response) => {
  const uid = req.uid!;
  const target = typeof req.query.userId === "string" && req.query.userId ? req.query.userId : uid;
  const now = Date.now();
  const to = req.query.to === undefined ? new Date(now) : parseDate(req.query.to);
  const from = req.query.from === undefined ? new Date((to?.getTime() ?? now) - DEFAULT_RANGE_MS) : parseDate(req.query.from);
  if (!from || !to || from.getTime() > to.getTime()) {
    res.status(400).json({ error: "from and to must be ISO-8601 dates, from before to" });
    return;
  }
  const rawLimit = req.query.limit === undefined ? 200 : Number(req.query.limit);
  if (!Number.isFinite(rawLimit) || rawLimit < 1) {
    res.status(400).json({ error: "Invalid limit" });
    return;
  }
  const limit = Math.min(500, Math.floor(rawLimit));

  try {
    if (!(await canViewMovement(uid, target, "place"))) {
      res.status(403).json({ error: NOT_SHARED });
      return;
    }
    const snap = await db.collection("place_visits")
      .where("userId", "==", target)
      .where("arrivalTime", ">=", admin.firestore.Timestamp.fromDate(from))
      .where("arrivalTime", "<=", admin.firestore.Timestamp.fromDate(to))
      .orderBy("arrivalTime", "desc")
      .limit(limit)
      .get();
    const own = target === uid;
    const visits = snap.docs
      .filter((d) => own || d.data().hidden !== true)
      .map((d) => visitOut(d.id, d.data()));
    res.json({ visits });
  } catch (error) {
    console.error("[Places] list error:", error);
    res.status(500).json({ error: "Failed to load places" });
  }
});

/** The caller's own visit doc, or null (someone else's looks the same as missing) */
async function ownVisit(uid: string, id: string) {
  const ref = db.collection("place_visits").doc(id);
  const snap = await ref.get();
  return snap.exists && snap.data()?.userId === uid ? ref : null;
}

/**
 * PUT /v1/places/visits/:id  { hidden?, placeName? }
 * Hide a place from guardians, or rename it.
 */
router.put("/visits/:id", async (req: Request, res: Response) => {
  const uid = req.uid!;
  const body = req.body ?? {};
  const update: Record<string, unknown> = {};
  if (body.hidden !== undefined) {
    if (typeof body.hidden !== "boolean") {
      res.status(400).json({ error: "hidden must be true or false" });
      return;
    }
    update.hidden = body.hidden;
  }
  if ("placeName" in body) {
    const name = optionalText(body.placeName, PLACE_NAME_MAX);
    if (name === undefined) {
      res.status(400).json({ error: "placeName must be a string" });
      return;
    }
    update.placeName = name;
    update.nameEditedByUser = true;
  }
  try {
    const ref = await ownVisit(uid, req.params.id);
    if (!ref) {
      res.status(404).json({ error: "Place not found" });
      return;
    }
    if (Object.keys(update).length > 0) {
      update.updatedAt = admin.firestore.Timestamp.now();
      await ref.update(update);
    }
    res.json({ success: true });
  } catch (error) {
    console.error("[Places] update error:", error);
    res.status(500).json({ error: "Failed to update the place" });
  }
});

/** DELETE /v1/places/visits/:id */
router.delete("/visits/:id", async (req: Request, res: Response) => {
  const uid = req.uid!;
  try {
    const ref = await ownVisit(uid, req.params.id);
    if (!ref) {
      res.status(404).json({ error: "Place not found" });
      return;
    }
    await ref.delete();
    res.json({ success: true });
  } catch (error) {
    console.error("[Places] delete error:", error);
    res.status(500).json({ error: "Failed to delete the place" });
  }
});

export default router;
