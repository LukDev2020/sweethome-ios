import { Router, Request, Response } from "express";
import * as admin from "firebase-admin";
import { authMiddleware } from "../middleware/auth";
import { requireFeature } from "../middleware/subscription";

const router = Router();
const db = admin.firestore();

router.use(authMiddleware);

/**
 * PUT /v1/duty-schedule
 * Update duty schedule for a guardian-protected pair.
 * Called by the protected person to assign schedule to a guardian.
 * Requires: duty_schedule feature (single+ plan)
 */
router.put("/", requireFeature("duty_schedule"), async (req: Request, res: Response) => {
  const uid = req.uid!;
  const { guardianId, slots } = req.body;

  if (!guardianId || !slots) {
    res.status(400).json({ error: "guardianId and slots are required" });
    return;
  }
  if (typeof guardianId !== "string" || !Array.isArray(slots) || slots.length > 50) {
    res.status(400).json({ error: "guardianId must be a string and slots a list of at most 50 entries" });
    return;
  }
  for (const slot of slots) {
    if (!slot || typeof slot !== "object" || Array.isArray(slot) ||
        (slot.dayOfWeek !== undefined && slot.dayOfWeek !== null &&
         (!Array.isArray(slot.dayOfWeek) || slot.dayOfWeek.length > 7))) {
      res.status(400).json({ error: "each slot must be an object; dayOfWeek, if given, a list of 1-7" });
      return;
    }
  }

  try {
    // Verify the guardian link exists
    const linkId = `${guardianId}_${uid}`;
    const linkDoc = await db.collection("guardian_links").doc(linkId).get();

    if (!linkDoc.exists || linkDoc.data()?.status !== "active") {
      res.status(403).json({ error: "No active guardian link found" });
      return;
    }

    // Resolve user timezone
    const userDoc = await db.collection("users").doc(uid).get();
    const userTimezone = userDoc.exists ? userDoc.data()!.timeZone || "UTC" : "UTC";

    // Delete existing schedules for this pair
    const existingSnapshot = await db
      .collection("duty_schedules")
      .where("guardianId", "==", guardianId)
      .where("protectedPersonId", "==", uid)
      .get();

    const batch = db.batch();
    existingSnapshot.docs.forEach((doc) => batch.delete(doc.ref));

    // Create new schedule entries
    for (const slot of slots) {
      const start = slot.startHour;
      const end = slot.endHour;
      // startHour 0-23, endHour 1-24 (24 = midnight). endHour < startHour is an
      // overnight shift (e.g. 22 → 6) that continues into the next day.
      if (!Number.isInteger(start) || !Number.isInteger(end) ||
          start < 0 || start > 23 || end < 1 || end > 24 || start === end) {
        res.status(400).json({ error: "startHour must be 0-23 and endHour 1-24 (endHour < startHour = overnight); they cannot be equal" });
        return;
      }
      const days: number[] = slot.dayOfWeek || [1, 2, 3, 4, 5, 6, 7];
      for (const day of days) {
        if (!Number.isInteger(day) || day < 1 || day > 7) {
          res.status(400).json({ error: "dayOfWeek values must be integers 1-7" });
          return;
        }
        const scheduleRef = db.collection("duty_schedules").doc();
        batch.set(scheduleRef, {
          protectedPersonId: uid,
          guardianId,
          dayOfWeek: day,
          startHour: start,
          endHour: end,
          timeZone: userTimezone,
          isActive: true,
        });
      }
    }

    await batch.commit();

    res.json({ success: true });
  } catch (error) {
    console.error("[DutySchedule] update error:", error);
    res.status(500).json({ error: "Failed to update duty schedule" });
  }
});

export default router;
