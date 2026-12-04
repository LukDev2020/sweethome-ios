import { Router, Request, Response } from "express";
import * as admin from "firebase-admin";
import { authMiddleware } from "../middleware/auth";
import { chunk, getDocsById, IN_LIMIT } from "../services/batchRead";
import { sendPushToUser } from "../services/push";
import { deliverableTo, syntheticTag } from "../services/synthetic";

import { partnerCodeFor, previewPartner, joinPartner, riderStats, PartnerError } from "../services/partners";

const router = Router();
const db = admin.firestore();

router.use(authMiddleware);

function partnerFail(res: Response, what: string, e: unknown) {
  if (e instanceof PartnerError) {
    res.status(e.status).json({ error: e.message });
    return;
  }
  console.error(`[Org] ${what} failed:`, e);
  res.status(500).json({ error: `Failed to ${what}` });
}

/**
 * Riders who joined through a partner link were promised the organization sees
 * totals only: never their name, place, check-ins or individual events. They are
 * left out of everything below that names or contacts members one by one.
 */
function isPartnerRider(member: admin.firestore.DocumentData): boolean {
  return member.role === "rider" || member.joinedVia === "partner_link";
}

const text = (v: unknown, max: number): string | null =>
  typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null;

/** Most people one admin request may list (one Firestore batch is 500 writes) */
const MAX_MEMBERS_PER_REQUEST = 200;

/**
 * Partner links for riders (services/partners.ts)
 *   POST /v1/org/partner-code            admin: the org's code (+ link)
 *   GET  /v1/org/partner/:code           a rider signing up: the org's name
 *   POST /v1/org/partner/:code/join      { shareStats }: link me (and whether I'm counted)
 *   GET  /v1/org/riders                  admin: totals over riders who agreed
 */
router.post("/partner-code", async (req: Request, res: Response) => {
  try {
    const r = await partnerCodeFor(req.uid!);
    res.json({ ...r, link: `https://omni-webb.web.app/beaconify/start?for=rider&org=${r.code}` });
  } catch (e) { partnerFail(res, "create the partner code", e); }
});
router.get("/partner/:code", async (req: Request, res: Response) => {
  try { res.json(await previewPartner(req.uid!, req.params.code)); } catch (e) { partnerFail(res, "find the partner", e); }
});
router.post("/partner/:code/join", async (req: Request, res: Response) => {
  try { res.json(await joinPartner(req.uid!, req.params.code, req.body?.shareStats)); } catch (e) { partnerFail(res, "join the partner", e); }
});
router.get("/riders", async (req: Request, res: Response) => {
  try { res.json(await riderStats(req.uid!)); } catch (e) { partnerFail(res, "load rider totals", e); }
});

/**
 * POST /v1/org
 * Create an organization (for B2B institutional clients).
 */
router.post("/", async (req: Request, res: Response) => {
  const uid = req.uid!;
  const name = text(req.body?.name, 100);
  const type = text(req.body?.type, 40);
  const contactEmail = text(req.body?.contactEmail, 120);
  const contactPhone = text(req.body?.contactPhone, 32);

  if (!name || !type) {
    res.status(400).json({ error: "name and type are required" });
    return;
  }

  try {
    const now = admin.firestore.Timestamp.now();
    const orgRef = await db.collection("organizations").add({
      name,
      type,
      contactEmail,
      contactPhone,
      adminIds: [uid],
      memberCount: 0,
      activatedCount: 0,
      createdAt: now,
      updatedAt: now,
      ...syntheticTag(uid),
    });

    res.status(201).json({ orgId: orgRef.id, success: true });
  } catch (error) {
    console.error("[Org] create error:", error);
    res.status(500).json({ error: "Failed to create organization" });
  }
});

/**
 * GET /v1/org/dashboard
 * Compliance dashboard: member status overview.
 */
router.get("/dashboard", async (req: Request, res: Response) => {
  const uid = req.uid!;

  try {
    // Find orgs where user is admin
    const orgsSnapshot = await db
      .collection("organizations")
      .where("adminIds", "array-contains", uid)
      .get();

    if (orgsSnapshot.empty) {
      res.status(404).json({ error: "No organization found" });
      return;
    }

    const org = orgsSnapshot.docs[0];
    const orgData = org.data();
    const orgId = org.id;

    // Get all members
    const membersSnapshot = await db
      .collection("org_members")
      .where("orgId", "==", orgId)
      .get();

    let totalMembers = 0;
    let activated = 0;
    let permissionsAbnormal = 0;
    let notInstalled = 0;
    let recentCheckIns = 0;
    let overdueCheckIns = 0;

    const memberDetails = [];
    const cutoff = new Date(Date.now() - 8 * 60 * 60 * 1000);

    const members = membersSnapshot.docs.map((d) => d.data()).filter((m) => !isPartnerRider(m));
    // Every member's profile in one read; then each activated member's last check-in
    // and push token, all at once (was three reads per member, one member at a time)
    const users = await getDocsById("users", members.map((m) => m.userId).filter(Boolean));
    const lookups = await Promise.all(members.map(async (member) => {
      const user = member.userId ? users.get(member.userId) : undefined;
      if (!user) return { member, user: undefined, checkinSnapshot: undefined, tokenSnapshot: undefined };
      const [checkinSnapshot, tokenSnapshot] = await Promise.all([
        db.collection("checkins")
          .where("userId", "==", member.userId)
          .orderBy("timestamp", "desc")
          .limit(1)
          .get(),
        db.collection("device_tokens")
          .where("userId", "==", member.userId)
          .limit(1)
          .get(),
      ]);
      return { member, user, checkinSnapshot, tokenSnapshot };
    }));

    for (const { member, user, checkinSnapshot, tokenSnapshot } of lookups) {
      totalMembers++;

      if (!user || !checkinSnapshot || !tokenSnapshot) {
        notInstalled++;
        memberDetails.push({
          userId: member.userId,
          displayName: member.displayName || "未激活",
          status: "not_installed",
          lastCheckIn: null,
        });
        continue;
      }

      activated++;

      let lastCheckIn = null;
      let memberStatus = "normal";
      if (!checkinSnapshot.empty) {
        lastCheckIn = checkinSnapshot.docs[0]
          .data()
          .timestamp.toDate()
          .toISOString();
        if (checkinSnapshot.docs[0].data().timestamp.toDate() < cutoff) {
          overdueCheckIns++;
          memberStatus = "overdue";
        } else {
          recentCheckIns++;
        }
      } else {
        overdueCheckIns++;
        memberStatus = "overdue";
      }

      // Check permissions
      if (tokenSnapshot.empty) {
        permissionsAbnormal++;
        memberStatus = "permissions_abnormal";
      }

      memberDetails.push({
        userId: member.userId,
        displayName: user.displayName,
        status: memberStatus,
        lastCheckIn,
        cityName: user.cityName,
        countryCode: user.countryCode,
      });
    }

    res.json({
      orgId,
      orgName: orgData.name,
      orgType: orgData.type,
      summary: {
        totalMembers,
        activated,
        permissionsAbnormal,
        notInstalled,
        recentCheckIns,
        overdueCheckIns,
      },
      members: memberDetails,
    });
  } catch (error) {
    console.error("[Org] dashboard error:", error);
    res.status(500).json({ error: "Failed to load dashboard" });
  }
});

/**
 * POST /v1/org/members
 * Add members to organization (batch).
 */
router.post("/members", async (req: Request, res: Response) => {
  const uid = req.uid!;
  const { orgId, members } = req.body;

  if (typeof orgId !== "string" || !orgId || !Array.isArray(members)) {
    res.status(400).json({ error: "orgId and members array are required" });
    return;
  }
  if (members.length === 0 || members.length > MAX_MEMBERS_PER_REQUEST) {
    res.status(400).json({ error: `members must list 1–${MAX_MEMBERS_PER_REQUEST} people` });
    return;
  }

  try {
    // Verify admin
    const orgDoc = await db.collection("organizations").doc(orgId).get();
    if (
      !orgDoc.exists ||
      !orgDoc.data()!.adminIds.includes(uid)
    ) {
      res.status(403).json({ error: "Not authorized" });
      return;
    }

    const batch = db.batch();
    const now = admin.firestore.Timestamp.now();

    // An admin lists people to invite; it never attaches an existing account.
    // (Attaching by userId would let anyone who creates an organization watch and
    // message any user without their agreement.)
    for (const raw of members) {
      const member = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
      const memberRef = db.collection("org_members").doc();
      batch.set(memberRef, {
        orgId,
        userId: null,
        status: "invited",
        displayName: text(member.displayName, 80) ?? text(member.name, 80) ?? "",
        email: text(member.email, 120),
        phone: text(member.phone, 32),
        role: "member",
        addedAt: now,
        addedBy: uid,
      });
    }

    // Update member count
    batch.update(db.collection("organizations").doc(orgId), {
      memberCount: admin.firestore.FieldValue.increment(members.length),
      updatedAt: now,
    });

    await batch.commit();
    res.json({ success: true, added: members.length });
  } catch (error) {
    console.error("[Org] add members error:", error);
    res.status(500).json({ error: "Failed to add members" });
  }
});

/**
 * POST /v1/org/alert
 * Send a regional alert to all members in a specific area or all members.
 */
router.post("/alert", async (req: Request, res: Response) => {
  const uid = req.uid!;
  const { orgId, countryCode, severity } = req.body;
  const title = text(req.body?.title, 120);
  const body = text(req.body?.body, 1000);

  if (typeof orgId !== "string" || !orgId || !title || !body) {
    res
      .status(400)
      .json({ error: "orgId, title, and body are required" });
    return;
  }

  try {
    // Verify admin
    const orgDoc = await db.collection("organizations").doc(orgId).get();
    if (
      !orgDoc.exists ||
      !orgDoc.data()!.adminIds.includes(uid)
    ) {
      res.status(403).json({ error: "Not authorized" });
      return;
    }

    const now = admin.firestore.Timestamp.now();

    // Log the alert
    const alertRef = await db.collection("org_alerts").add({
      orgId,
      title,
      body,
      countryCode: countryCode || null,
      severity: severity || "warning",
      sentBy: uid,
      sentAt: now,
      confirmedCount: 0,
      noResponseCount: 0,
    });

    // Get target members
    let membersQuery = db
      .collection("org_members")
      .where("orgId", "==", orgId);

    const membersSnapshot = await membersQuery.get();

    // Only needed to filter by country: everyone's profile in one read
    const memberUsers = countryCode
      ? await getDocsById("users", membersSnapshot.docs.map((d) => d.data().userId).filter(Boolean))
      : new Map<string, FirebaseFirestore.DocumentData>();

    let sentCount = 0;
    for (const memberDoc of membersSnapshot.docs) {
      const member = memberDoc.data();
      if (!member.userId || isPartnerRider(member)) continue;
      if (!deliverableTo(uid, member.userId, "org alert")) continue;

      // Filter by country if specified
      if (countryCode) {
        const user = memberUsers.get(member.userId);
        if (user && user.countryCode !== countryCode) {
          continue;
        }
      }

      // Send push notification
      const pushed = await sendPushToUser(member.userId, {
        notification: { title, body },
        priority: severity === "critical" ? 10 : 5,
        aps: {
          sound: "default",
          // Critical Alerts are reserved for personal SOS alerts;
          // urgent organization broadcasts are Time Sensitive.
          "interruption-level":
            severity === "critical"
              ? "time-sensitive"
              : "active",
        },
        data: {
          action: "org_alert",
          alertId: alertRef.id,
          orgId,
        },
      }, "org alert");
      if (!pushed.allFailed) {
        sentCount++;
      }

      // Create a roll call entry for tracking responses
      await db.collection("org_roll_calls").add({
        alertId: alertRef.id,
        orgId,
        userId: member.userId,
        displayName: member.displayName,
        status: "pending",
        sentAt: now,
        respondedAt: null,
      });
    }

    // Update alert with sent count
    await alertRef.update({ sentCount });

    res.json({
      success: true,
      alertId: alertRef.id,
      sentCount,
    });
  } catch (error) {
    console.error("[Org] alert error:", error);
    res.status(500).json({ error: "Failed to send alert" });
  }
});

/**
 * POST /v1/org/roll-call/respond
 * Member responds to a roll call (confirms safe).
 */
router.post("/roll-call/respond", async (req: Request, res: Response) => {
  const uid = req.uid!;
  const { alertId } = req.body;

  if (!alertId || typeof alertId !== "string" || alertId.includes("/")) {
    res.status(400).json({ error: "alertId is required" });
    return;
  }

  try {
    const rollCallSnapshot = await db
      .collection("org_roll_calls")
      .where("alertId", "==", alertId)
      .where("userId", "==", uid)
      .limit(1)
      .get();

    if (rollCallSnapshot.empty) {
      res.status(404).json({ error: "Roll call entry not found" });
      return;
    }

    const rollCallRef = rollCallSnapshot.docs[0].ref;
    const alertRef = db.collection("org_alerts").doc(alertId);

    // Counted once per member: a second tap or a retried request confirms again
    // without raising confirmedCount.
    const counted = await db.runTransaction(async (t) => {
      const [entry, alert] = await Promise.all([t.get(rollCallRef), t.get(alertRef)]);
      if (entry.data()?.status === "confirmed") return false;
      t.update(rollCallRef, {
        status: "confirmed",
        respondedAt: admin.firestore.Timestamp.now(),
      });
      if (alert.exists) {
        t.update(alertRef, { confirmedCount: admin.firestore.FieldValue.increment(1) });
      }
      return true;
    });

    res.json({ success: true, ...(!counted && { alreadyConfirmed: true }) });
  } catch (error) {
    console.error("[Org] roll-call respond error:", error);
    res.status(500).json({ error: "Failed to respond" });
  }
});

/**
 * GET /v1/org/roll-call/:alertId
 * Get roll call status for an alert.
 */
router.get(
  "/roll-call/:alertId",
  async (req: Request, res: Response) => {
    const uid = req.uid!;
    const { alertId } = req.params;

    try {
      const alertDoc = await db
        .collection("org_alerts")
        .doc(alertId)
        .get();
      if (!alertDoc.exists) {
        res.status(404).json({ error: "Alert not found" });
        return;
      }

      // Verify caller is an admin of the org that owns this alert
      const alertOrgId = alertDoc.data()!.orgId;
      const orgDoc = await db.collection("organizations").doc(alertOrgId).get();
      const isAdmin = orgDoc.exists && (orgDoc.data()!.adminIds ?? []).includes(uid);
      if (!isAdmin) {
        // Also allow if caller is a member of the org
        const memberSnap = await db
          .collection("org_members")
          .where("orgId", "==", alertOrgId)
          .where("userId", "==", uid)
          .limit(1)
          .get();
        if (memberSnap.empty) {
          res.status(403).json({ error: "Not authorized to view this roll call" });
          return;
        }
      }

      const rollCallSnapshot = await db
        .collection("org_roll_calls")
        .where("alertId", "==", alertId)
        .get();

      // A member sees only their own answer; the admin sees everyone's
      const visible = isAdmin ? rollCallSnapshot.docs : rollCallSnapshot.docs.filter((d) => d.data().userId === uid);
      const entries = visible.map((d) => {
        const data = d.data();
        return {
          userId: data.userId,
          displayName: data.displayName,
          status: data.status,
          respondedAt: data.respondedAt
            ? data.respondedAt.toDate().toISOString()
            : null,
        };
      });

      const confirmed = entries.filter(
        (e) => e.status === "confirmed"
      ).length;
      const pending = entries.filter(
        (e) => e.status === "pending"
      ).length;

      res.json({
        alertId,
        title: alertDoc.data()!.title,
        totalMembers: entries.length,
        confirmed,
        noResponse: pending,
        entries,
      });
    } catch (error) {
      console.error("[Org] roll-call status error:", error);
      res.status(500).json({ error: "Failed to get roll call status" });
    }
  }
);

/**
 * GET /v1/org/reports
 * Generate a compliance/duty-of-care report for the organization.
 */
router.get("/reports", async (req: Request, res: Response) => {
  const uid = req.uid!;
  const { orgId, startDate, endDate } = req.query;

  if (!orgId) {
    res.status(400).json({ error: "orgId query parameter is required" });
    return;
  }

  try {
    const orgDoc = await db
      .collection("organizations")
      .doc(orgId as string)
      .get();
    if (
      !orgDoc.exists ||
      !orgDoc.data()!.adminIds.includes(uid)
    ) {
      res.status(403).json({ error: "Not authorized" });
      return;
    }

    const start = startDate
      ? admin.firestore.Timestamp.fromDate(new Date(startDate as string))
      : admin.firestore.Timestamp.fromDate(
          new Date(Date.now() - 365 * 24 * 60 * 60 * 1000)
        );
    const end = endDate
      ? admin.firestore.Timestamp.fromDate(new Date(endDate as string))
      : admin.firestore.Timestamp.now();

    // Count check-ins in period
    const membersSnapshot = await db
      .collection("org_members")
      .where("orgId", "==", orgId)
      .get();

    const memberIds = membersSnapshot.docs
      .filter((d) => !isPartnerRider(d.data()))
      .map((d) => d.data().userId)
      .filter(Boolean);

    let totalCheckIns = 0;
    let totalAlerts = 0;
    let totalSOSEvents = 0;

    // Counted 30 members per query (an `in` filter), not one query per member
    const groups = chunk([...new Set(memberIds as string[])], IN_LIMIT);
    const checkinCounts = await Promise.all(groups.map((part) => db
      .collection("checkins")
      .where("userId", "in", part)
      .where("timestamp", ">=", start)
      .where("timestamp", "<=", end)
      .count()
      .get()));
    totalCheckIns = checkinCounts.reduce((sum, c) => sum + c.data().count, 0);

    // Count org alerts
    const alertsSnapshot = await db
      .collection("org_alerts")
      .where("orgId", "==", orgId)
      .where("sentAt", ">=", start)
      .where("sentAt", "<=", end)
      .count()
      .get();
    totalAlerts = alertsSnapshot.data().count;

    // Count SOS events for members
    const sosCounts = await Promise.all(groups.map((part) => db
      .collection("sos_events")
      .where("protectedPersonId", "in", part)
      .where("triggeredAt", ">=", start)
      .where("triggeredAt", "<=", end)
      .count()
      .get()));
    totalSOSEvents = sosCounts.reduce((sum, c) => sum + c.data().count, 0);

    res.json({
      orgId,
      orgName: orgDoc.data()!.name,
      reportPeriod: {
        start: start.toDate().toISOString(),
        end: end.toDate().toISOString(),
      },
      summary: {
        totalMembers: memberIds.length,
        totalCheckIns,
        totalAlerts,
        totalSOSEvents,
        avgCheckInsPerMember:
          memberIds.length > 0
            ? Math.round(totalCheckIns / memberIds.length)
            : 0,
      },
      generatedAt: new Date().toISOString(),
      disclaimer:
        "此报告由守灯安全系统自动生成，仅供合规审计参考。",
    });
  } catch (error) {
    console.error("[Org] reports error:", error);
    res.status(500).json({ error: "Failed to generate report" });
  }
});

export default router;
