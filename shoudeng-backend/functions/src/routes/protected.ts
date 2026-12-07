import { Router, Request, Response } from "express";
import { endWatchBackWith } from "../services/watchBack";
import * as admin from "firebase-admin";
import { authMiddleware } from "../middleware/auth";
import { DEFAULT_LINK_PERMISSIONS, guardiansOf } from "../services/guardianList";
import { revokeGuardianShares } from "../services/evidence";
export { isoToCalendarWeekday } from "../services/guardianList";

const router = Router();
const db = admin.firestore();

router.use(authMiddleware);

/**
 * After a successful permission update: a guardian who may no longer see the person's
 * location loses every share link they made or were sent (GET /v1/evidence/share also
 * re-checks on each open; this removes them). Runs once the update handler has written
 * the link and before its response goes out, reading the link as stored — so it holds
 * whatever the handler decided the permissions are.
 */
router.put("/guardians/:guardianId/permissions", (req: Request, res: Response, next) => {
  const send = res.json.bind(res);
  res.json = ((body?: unknown) => {
    if (res.statusCode >= 300) return send(body);
    revokeSharesIfLocationHidden(req.params.guardianId, req.uid!)
      .catch((err) => console.error("[Protected] share link cleanup failed:", err))
      .finally(() => send(body));
    return res;
  }) as Response["json"];
  next();
});

async function revokeSharesIfLocationHidden(guardianId: string, personId: string): Promise<void> {
  const link = (await db.collection("guardian_links").doc(`${guardianId}_${personId}`).get()).data();
  if (link?.protectedPersonId !== personId) return;
  if (link.status !== "active" || link.permissions?.canSeeLocation === false) {
    await revokeGuardianShares(guardianId, personId);
  }
}

/**
 * GET /v1/protected/guardians
 * Get all guardians for the current protected person.
 * This is the data source for ProtectedHomeView guardian list.
 */
router.get("/guardians", async (req: Request, res: Response) => {
  const uid = req.uid!;

  try {
    res.json(await guardiansOf(uid));
  } catch (error) {
    console.error("[Protected] fetch guardians error:", error);
    res.status(500).json({ error: "Failed to fetch guardians" });
  }
});

/**
 * PUT /v1/protected/guardians/:guardianId/permissions
 * Update the permissions a protected person grants to a specific guardian.
 * Each switch is a boolean; one left out keeps its current value (or the default
 * for a new link), so an older app never grants or removes a permission by
 * omission. Health and emergency audio are only ever on when sent as true.
 */
router.put(
  "/guardians/:guardianId/permissions",
  async (req: Request, res: Response) => {
    const uid = req.uid!;
    const { guardianId } = req.params;
    const fields = Object.keys(DEFAULT_LINK_PERMISSIONS) as (keyof typeof DEFAULT_LINK_PERMISSIONS)[];
    const body = (req.body ?? {}) as Record<string, unknown>;
    const invalid = fields.filter((f) => body[f] !== undefined && typeof body[f] !== "boolean");
    if (invalid.length > 0) {
      res.status(400).json({ error: `Permissions must be true or false: ${invalid.join(", ")}` });
      return;
    }

    try {
      const linkId = `${guardianId}_${uid}`;
      const linkRef = db.collection("guardian_links").doc(linkId);
      const linkDoc = await linkRef.get();

      if (!linkDoc.exists || linkDoc.data()!.status !== "active") {
        res.status(404).json({ error: "Guardian link not found" });
        return;
      }

      // Verify the caller is the protected person in this link
      if (linkDoc.data()!.protectedPersonId !== uid) {
        res.status(403).json({ error: "Only the protected person can update permissions" });
        return;
      }

      const current = (linkDoc.data()!.permissions ?? {}) as Record<string, unknown>;
      const permissions = { ...DEFAULT_LINK_PERMISSIONS };
      for (const f of fields) {
        const v = body[f] ?? current[f];
        if (typeof v === "boolean") permissions[f] = v;
      }

      await linkRef.update({
        permissions,
        permissionsUpdatedAt: admin.firestore.Timestamp.now(),
      });

      res.json({ success: true });
    } catch (error) {
      console.error("[Protected] update permissions error:", error);
      res.status(500).json({ error: "Failed to update permissions" });
    }
  }
);

/**
 * DELETE /v1/protected/guardians/:guardianId
 * Remove a guardian. Sets link status to "revoked".
 * The 6-hour delay is enforced client-side (UI shows pending state).
 */
router.delete(
  "/guardians/:guardianId",
  async (req: Request, res: Response) => {
    const uid = req.uid!;
    const { guardianId } = req.params;

    try {
      const linkId = `${guardianId}_${uid}`;
      const linkRef = db.collection("guardian_links").doc(linkId);
      const linkDoc = await linkRef.get();

      if (!linkDoc.exists || linkDoc.data()!.status !== "active") {
        res.status(404).json({ error: "Guardian link not found" });
        return;
      }

      if (linkDoc.data()!.protectedPersonId !== uid) {
        res.status(403).json({ error: "Only the protected person can remove a guardian" });
        return;
      }

      await linkRef.update({
        status: "revoked",
        revokedAt: admin.firestore.Timestamp.now(),
        revokedBy: uid,
      });
      // The link is revoked now: nothing below may turn this into a failure (a retry
      // would get 404). Their share links go too; if that fails they still die on
      // their next open (GET /v1/evidence/share re-checks the link) and expire in 48 h.
      try {
        await revokeGuardianShares(guardianId, uid);
      } catch (error) {
        console.error("[Protected] share link cleanup after removing a guardian failed:", error);
      }
      // Watching that guardian back ends with it
      await endWatchBackWith(guardianId, uid);

      res.json({ success: true });
    } catch (error) {
      console.error("[Protected] remove guardian error:", error);
      res.status(500).json({ error: "Failed to remove guardian" });
    }
  }
);

export default router;
