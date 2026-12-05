import { Router, Request, Response } from "express";
import * as admin from "firebase-admin";
import { authMiddleware } from "../middleware/auth";
import { guardianCountOf, lastCheckInIso } from "../services/telemetryState";

const router = Router();
const db = admin.firestore();

router.use(authMiddleware);

/**
 * GET /v1/widget/data
 * Lightweight endpoint for iOS widget data.
 * Returns minimal data to populate lock screen / home screen widgets.
 */
router.get("/data", async (req: Request, res: Response) => {
  const uid = req.uid!;

  try {
    // Profile, telemetry (battery, plus the recorded guardian count / last check-in)
    // and the open SOS in parallel
    const [userDoc, telDoc, sosSnap] = await Promise.all([
      db.collection("users").doc(uid).get(),
      db.collection("user_telemetry").doc(uid).get(),
      // Active SOS: sos_events are keyed by protectedPersonId (there is no userId
      // field, so querying userId always said "no SOS")
      db.collection("sos_events")
        .where("protectedPersonId", "==", uid)
        .where("resolvedAt", "==", null)
        .limit(1)
        .get(),
    ]);
    if (!userDoc.exists) {
      res.status(404).json({ error: "User not found" });
      return;
    }
    const user = userDoc.data()!;
    const tel = telDoc.exists ? telDoc.data() : undefined;
    const hasActiveSOS = !sosSnap.empty;

    const [lastCheckIn, guardianCount] = await Promise.all([
      lastCheckInIso(uid, tel),
      guardianCountOf(uid, tel),
    ]);
    const batteryLevel = tel?.batteryLevel ?? null;

    res.json({
      displayName: user.displayName || "",
      role: user.role || "protected",
      cityName: user.cityName || "",
      lastCheckIn,
      hasActiveSOS,
      guardianCount,
      batteryLevel,
      updatedAt: new Date().toISOString(),
    });
  } catch (error) {
    console.error("[Widget] data error:", error);
    res.status(500).json({ error: "Failed to fetch widget data" });
  }
});

export default router;
