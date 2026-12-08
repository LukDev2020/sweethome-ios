import { Router, Request, Response } from "express";
import * as admin from "firebase-admin";
import { authMiddleware } from "../middleware/auth";
import { getDocsById } from "../services/batchRead";
import { sendPushToUser } from "../services/push";
import { alertCopyFor, nameOr } from "../services/pushCopy";
import { deliverableTo, syntheticTag } from "../services/synthetic";
import { retentionFields } from "../services/accountData";
import { answerContention } from "../services/contention";

const router = Router();
const db = admin.firestore();

router.use(authMiddleware);

/**
 * POST /v1/home-timer
 * Create or update a home timer. Protected person sets "I'll be home by X".
 * If not dismissed before deadline, escalation chain triggers.
 */
router.post("/", async (req: Request, res: Response) => {
  const uid = req.uid!;
  const { deadline, label, latitude, longitude, destination, routeNotes } = req.body;

  if (!deadline) {
    res.status(400).json({ error: "deadline is required (ISO 8601)" });
    return;
  }

  try {
    const deadlineDate = new Date(deadline);
    if (deadlineDate <= new Date()) {
      res.status(400).json({ error: "deadline must be in the future" });
      return;
    }

    const timerRef = db.collection("home_timers").doc(uid);
    const now = admin.firestore.Timestamp.now();

    await timerRef.set({
      userId: uid,
      deadline: admin.firestore.Timestamp.fromDate(deadlineDate),
      label: label || "回家",
      latitude: latitude || null,
      longitude: longitude || null,
      destination: destination || null,
      routeNotes: routeNotes || null,
      status: "active",
      createdAt: now,
      dismissedAt: null,
      escalatedAt: null,
      ...syntheticTag(uid),
    });

    // Add timeline entry
    await db.collection("timeline_entries").add({
      userId: uid,
      timestamp: now,
      type: "homeTimerSet",
      description: `设置了回家计时：${label || "回家"}`,
      detail: deadlineDate.toISOString(),
      ...(typeof label === "string" && label ? { params: { label: label.slice(0, 200) } } : {}),
      ...syntheticTag(uid),
      ...(await retentionFields(uid, "checkin", now.toMillis())),
    });

    res.status(201).json({
      success: true,
      deadline: deadlineDate.toISOString(),
    });
  } catch (error) {
    if (answerContention(res, error, "homeTimer")) return;
    console.error("[HomeTimer] create error:", error);
    res.status(500).json({ error: "Failed to create home timer" });
  }
});

/**
 * GET /v1/home-timer
 * Get the current active home timer for the user.
 */
router.get("/", async (req: Request, res: Response) => {
  const uid = req.uid!;

  try {
    const timerDoc = await db.collection("home_timers").doc(uid).get();
    if (!timerDoc.exists || timerDoc.data()!.status !== "active") {
      res.json(null);
      return;
    }

    const data = timerDoc.data()!;
    res.json({
      userId: data.userId,
      deadline: data.deadline.toDate().toISOString(),
      label: data.label,
      status: data.status,
      createdAt: data.createdAt.toDate().toISOString(),
    });
  } catch (error) {
    if (answerContention(res, error, "homeTimer")) return;
    console.error("[HomeTimer] get error:", error);
    res.status(500).json({ error: "Failed to get home timer" });
  }
});

/**
 * POST /v1/home-timer/extend  { minutes }
 * "+15 min" on the lock-screen card: moves the deadline of the active timer
 * (from now if it already passed), keeping its destination and notes.
 */
router.post("/extend", async (req: Request, res: Response) => {
  const uid = req.uid!;
  const minutes = Number(req.body?.minutes);
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > 120) {
    res.status(400).json({ error: "minutes must be a whole number from 1 to 120" });
    return;
  }
  try {
    const timerRef = db.collection("home_timers").doc(uid);
    const deadline = await db.runTransaction(async (tx) => {
      const snap = await tx.get(timerRef);
      if (!snap.exists || snap.data()!.status !== "active") return null;
      const current: Date = snap.data()!.deadline.toDate();
      const next = new Date(Math.max(current.getTime(), Date.now()) + minutes * 60_000);
      tx.update(timerRef, { deadline: admin.firestore.Timestamp.fromDate(next) });
      return next;
    });
    if (!deadline) {
      res.status(404).json({ error: "No active home timer" });
      return;
    }
    res.json({ success: true, deadline: deadline.toISOString() });
  } catch (error) {
    if (answerContention(res, error, "homeTimer")) return;
    console.error("[HomeTimer] extend error:", error);
    res.status(500).json({ error: "Failed to extend home timer" });
  }
});

/**
 * POST /v1/home-timer/dismiss
 * Dismiss the timer (user arrived safely).
 */
router.post("/dismiss", async (req: Request, res: Response) => {
  const uid = req.uid!;

  try {
    const timerRef = db.collection("home_timers").doc(uid);
    const now = admin.firestore.Timestamp.now();

    // M1 fix: use transaction to prevent race condition
    await db.runTransaction(async (transaction) => {
      const timerDoc = await transaction.get(timerRef);
      // "escalated" too: after the family was told she's late, "I'm home" must
      // still reach them
      const status = timerDoc.data()?.status;
      if (!timerDoc.exists || (status !== "active" && status !== "escalated")) {
        throw new Error("NO_ACTIVE_TIMER");
      }
      transaction.update(timerRef, {
        status: "dismissed",
        dismissedAt: now,
      });
    });

    // Add timeline entry
    await db.collection("timeline_entries").add({
      userId: uid,
      timestamp: now,
      type: "homeTimerDismissed",
      description: "Arrived safely",
      detail: null,
      ...syntheticTag(uid),
      ...(await retentionFields(uid, "checkin", now.toMillis())),
    });

    // Notify guardians that the person arrived safely
    const linksSnapshot = await db
      .collection("guardian_links")
      .where("protectedPersonId", "==", uid)
      .where("status", "==", "active")
      .get();

    const userDoc = await db.collection("users").doc(uid).get();
    const userName = userDoc.data()?.displayName;

    for (const linkDoc of linksSnapshot.docs) {
      const guardianId = linkDoc.data().guardianId;
      if (!deliverableTo(uid, guardianId, "home timer")) continue;
      const copy = await alertCopyFor(guardianId);
      await sendPushToUser(guardianId, {
        notification: {
          title: copy.homeTimerDismissedTitle,
          body: copy.homeTimerDismissedBody(nameOr(userName, copy)),
        },
        data: { action: "home_timer_dismissed" },
      }, "home timer dismissed");
    }

    res.json({ success: true });
  } catch (error: any) {
    if (error.message === "NO_ACTIVE_TIMER") {
      res.status(404).json({ error: "No active timer" });
      return;
    }
    if (answerContention(res, error, "homeTimer")) return;
    console.error("[HomeTimer] dismiss error:", error);
    res.status(500).json({ error: "Failed to dismiss timer" });
  }
});

/**
 * POST /v1/home-timer/expire
 * Client-side escalation: timer expired, notify guardians with trip context.
 */
router.post("/expire", async (req: Request, res: Response) => {
  const uid = req.uid!;
  const { destination, routeNotes } = req.body;

  try {
    const timerRef = db.collection("home_timers").doc(uid);
    const timerDoc = await timerRef.get();
    if (!timerDoc.exists || timerDoc.data()!.status !== "active") {
      res.status(404).json({ error: "No active timer" });
      return;
    }

    const now = admin.firestore.Timestamp.now();
    await timerRef.update({
      status: "expired",
      escalatedAt: now,
    });

    // Add timeline entry
    await db.collection("timeline_entries").add({
      userId: uid,
      timestamp: now,
      type: "homeTimerExpired",
      description: "回家计时器已超时",
      detail: destination || null,
      ...(typeof destination === "string" && destination ? { params: { destination: destination.slice(0, 200) } } : {}),
      ...syntheticTag(uid),
      ...(await retentionFields(uid, "checkin", now.toMillis())),
    });

    // Notify all guardians
    const linksSnapshot = await db
      .collection("guardian_links")
      .where("protectedPersonId", "==", uid)
      .where("status", "==", "active")
      .get();

    const userDoc = await db.collection("users").doc(uid).get();
    const userName = userDoc.data()?.displayName;
    const timerData = timerDoc.data()!;

    for (const linkDoc of linksSnapshot.docs) {
      const guardianId = linkDoc.data().guardianId;
      if (!deliverableTo(uid, guardianId, "home timer")) continue;
      // Where she was going and where she was: only for a guardian she has not hidden
      // her location from (the others get the alert itself)
      const seesPlace = linkDoc.data().permissions?.canSeeLocation !== false;
      const copy = await alertCopyFor(guardianId);
      let body = copy.homeTimerOverdueBody(nameOr(userName, copy));
      if (seesPlace && destination) body += `\n${copy.destinationLine(destination)}`;
      if (seesPlace && routeNotes) body += `\n${copy.routeLine(routeNotes)}`;
      await sendPushToUser(guardianId, {
        notification: {
          title: copy.homeTimerOverdueTitle,
          body,
        },
        data: {
          action: "home_timer_expired",
          protectedPersonId: uid,
          destination: seesPlace ? destination || "" : "",
          routeNotes: seesPlace ? routeNotes || "" : "",
          lastLatitude: seesPlace ? String(timerData.latitude || "") : "",
          lastLongitude: seesPlace ? String(timerData.longitude || "") : "",
        },
      }, "home timer expired");
    }

    res.json({ success: true });
  } catch (error) {
    if (answerContention(res, error, "homeTimer")) return;
    console.error("[HomeTimer] expire error:", error);
    res.status(500).json({ error: "Failed to expire timer" });
  }
});

/**
 * GET /v1/home-timer/guardian
 * Guardian endpoint: get active home timers for all protected persons.
 */
router.get("/guardian", async (req: Request, res: Response) => {
  const uid = req.uid!;

  try {
    const linksSnapshot = await db
      .collection("guardian_links")
      .where("guardianId", "==", uid)
      .where("status", "==", "active")
      .get();

    // Every person's timer in one read, then the names of those with one running
    const personIds = linksSnapshot.docs.map((d) => d.data().protectedPersonId as string);
    const timerDocs = await getDocsById("home_timers", personIds);
    const running = [...new Set(personIds)].filter((id) => timerDocs.get(id)?.status === "active");
    const users = await getDocsById("users", running);

    const timers = [];
    for (const personId of running) {
      const data = timerDocs.get(personId)!;
      const user = users.get(personId);
      timers.push({
        userId: personId,
        displayName: user ? user.displayName : "未知",
        deadline: data.deadline.toDate().toISOString(),
        label: data.label,
        status: data.status,
      });
    }

    res.json(timers);
  } catch (error) {
    if (answerContention(res, error, "homeTimer")) return;
    console.error("[HomeTimer] guardian get error:", error);
    res.status(500).json({ error: "Failed to get timers" });
  }
});

export default router;
