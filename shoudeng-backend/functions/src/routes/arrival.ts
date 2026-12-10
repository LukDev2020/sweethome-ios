import { Router, Request, Response } from "express";
import * as admin from "firebase-admin";
import { authMiddleware } from "../middleware/auth";
import { createRateLimiter, RATE_LIMITS } from "../middleware/rateLimit";
import { sendPushToUser } from "../services/push";
import { alertCopyFor, nameOr } from "../services/pushCopy";
import { getDocsById } from "../services/batchRead";
import { deliverableTo, syntheticTag } from "../services/synthetic";
import { timelineEntry } from "../services/timelineEntry";
import { noteCheckIn } from "../services/telemetryState";
import { retentionFields } from "../services/accountData";
import { answerContention } from "../services/contention";
import { parseDate } from "../services/autoTrips";

const router = Router();
const db = admin.firestore();

router.use(authMiddleware);

// Every report writes several docs and pushes every guardian
const arrivalLimit = createRateLimiter(RATE_LIMITS.telemetry);

/** The phone's id for one arrival, so a retried send (lost response) is not told twice */
const CLIENT_ID_RE = /^[A-Za-z0-9-]{1,64}$/;
/** An arrival sent this late (offline queue) is kept, but nobody is woken for it */
export const ARRIVAL_STALE_MS = 60 * 60 * 1000;
/** How far back an arrival may be dated */
const ARRIVAL_MAX_AGE_MS = 24 * 60 * 60 * 1000;
/** At most one "got home" push per person in this window (a flapping home region) */
export const HOME_PUSH_DEDUPE_MS = 10 * 60 * 1000;

const millis = (v: unknown): number | null =>
  v && typeof (v as { toMillis?: unknown }).toMillis === "function" ? (v as { toMillis(): number }).toMillis() : null;

/** Both coordinates when both are real numbers in range, else neither */
function coordinates(latitude: unknown, longitude: unknown): { latitude: number | null; longitude: number | null } {
  const ok = typeof latitude === "number" && Number.isFinite(latitude) && latitude >= -90 && latitude <= 90 &&
    typeof longitude === "number" && Number.isFinite(longitude) && longitude >= -180 && longitude <= 180;
  return ok ? { latitude: latitude as number, longitude: longitude as number } : { latitude: null, longitude: null };
}

type Outcome =
  | { state: "paused" }
  | { state: "duplicate"; data: admin.firestore.DocumentData | undefined }
  | { state: "stored"; push: boolean; recent?: admin.firestore.DocumentData };

/**
 * POST /v1/arrival-report
 * One-tap "I arrived safely" (or, with kind "home", the phone noticed the person got
 * home). Notifies all guardians via push.
 * Body: { latitude?, longitude?, placeName?, kind?: "home", clientId?, arrivedAt?: ISO }
 * → { success, reportId, guardians, notified, duplicate?, skipped?: "paused" | "stale" }
 */
router.post("/", arrivalLimit, async (req: Request, res: Response) => {
  const uid = req.uid!;
  // "home": the phone noticed the person got home (the "tell my family" switch). The
  // push is then worded in each family member's own language, without the place name.
  const isHome = req.body?.kind === "home";
  const placeName = typeof req.body?.placeName === "string" ? req.body.placeName.slice(0, 100) : undefined;
  const { latitude, longitude } = coordinates(req.body?.latitude, req.body?.longitude);
  const clientId = req.body?.clientId;
  const arrivedAt = req.body?.arrivedAt;

  if (clientId !== undefined && clientId !== null && (typeof clientId !== "string" || !CLIENT_ID_RE.test(clientId))) {
    res.status(400).json({ error: "clientId must be 1-64 letters, digits or dashes" });
    return;
  }
  // With a zone, as every trip route (autoTrips.parseDate): "14:25" with no zone was
  // read in the server's zone (UTC), hours off for the family
  const arrivedMs = parseDate(arrivedAt)?.getTime() ?? NaN;
  if (arrivedAt !== undefined && arrivedAt !== null && !Number.isFinite(arrivedMs)) {
    res.status(400).json({ error: "arrivedAt must be an ISO-8601 time with a time zone" });
    return;
  }

  try {
    const nowMs = Date.now();
    // When it happened (a queued report arrives late), never in the future, at most a day back
    const atMs = Number.isFinite(arrivedMs) ? Math.min(nowMs, Math.max(nowMs - ARRIVAL_MAX_AGE_MS, arrivedMs)) : nowMs;
    const at = admin.firestore.Timestamp.fromMillis(atMs);
    const stale = nowMs - atMs > ARRIVAL_STALE_MS;
    // No clientId (older app): a random id, so two reports in the same millisecond
    // are not taken for one
    const reportRef = clientId ?
      db.collection("arrival_reports").doc(`${uid}_${clientId}`) : db.collection("arrival_reports").doc();
    const reportId = reportRef.id;
    const telemetryRef = db.collection("user_telemetry").doc(uid);

    const [keep, linksSnapshot] = await Promise.all([
      retentionFields(uid, "checkin", atMs),
      db.collection("guardian_links")
        .where("protectedPersonId", "==", uid)
        .where("status", "==", "active")
        .get(),
    ]);
    const guardians = linksSnapshot.size;

    const outcome = await db.runTransaction(async (t): Promise<Outcome> => {
      const existing = await t.get(reportRef);
      const tel = isHome ? (await t.get(telemetryRef)).data() : undefined;
      if (existing.exists) return { state: "duplicate", data: existing.data() };
      // Location sharing is paused: a home arrival exists only because of location,
      // so it is neither kept nor sent
      if (isHome && tel?.trackingPaused === true && (millis(tel.trackingPausedUntil) ?? 0) > nowMs) {
        return { state: "paused" };
      }
      let push = !stale;
      // One "got home" push per person per window; the report is still kept
      const lastPush = isHome ? millis(tel?.lastHomeArrivalPushAt) : null;
      const recent = push && lastPush !== null && nowMs - lastPush < HOME_PUSH_DEDUPE_MS;
      if (recent) push = false;

      t.create(reportRef, {
        userId: uid,
        latitude,
        longitude,
        placeName: placeName || null,
        timestamp: at,
        ...(isHome ? { kind: "home" } : {}),
        ...(clientId ? { clientId } : {}),
        guardians,
        ...(stale ? { skipped: "stale" } : {}),
        ...keep,
        ...syntheticTag(uid),
      });
      // An automatic home arrival is not a sign of life the person gave: no check-in,
      // so it never pushes the "missed check-in" alert back
      if (!isHome) {
        t.set(db.collection("checkins").doc(), {
          userId: uid,
          timestamp: at,
          latitude,
          longitude,
          note: `到达报告：${placeName || "当前位置"}`,
          // Not a check-in the person tapped: it came with an arrival report
          source: "arrival",
          arrivalReportId: reportId,
          ...keep,
          ...syntheticTag(uid),
        });
      }
      t.set(db.collection("timeline_entries").doc(), timelineEntry({
        userId: uid,
        timestamp: at,
        type: "arrivalReport",
        // Home: neutral text (no place name in the sender's language); the app shows
        // its own wording for kind "home"
        ...(isHome ? { kind: "home", description: "已安全到家" } :
          { description: `已安全到达${placeName ? "「" + placeName + "」" : ""}` }),
        detail: null,
        params: { placeName: isHome ? undefined : placeName || undefined },
        ...keep,
      }));
      if (isHome && push) {
        // lastHomeArrivalNotified: null until the pushes are out (see below)
        t.set(telemetryRef, {
          lastHomeArrivalPushAt: admin.firestore.Timestamp.fromMillis(nowMs),
          lastHomeArrivalNotified: null,
          ...syntheticTag(uid),
        }, { merge: true });
      }
      return { state: "stored", push, ...(recent ? { recent: tel } : {}) };
    });

    if (outcome.state === "paused") {
      res.status(200).json({ success: true, reportId, guardians: 0, notified: 0, skipped: "paused" });
      return;
    }
    if (outcome.state === "duplicate") {
      // The same arrival sent again (its answer was lost): nothing new is stored or
      // sent; answer what the first send did. Still being sent: its guardians.
      const d = outcome.data ?? {};
      const g = typeof d.guardians === "number" ? d.guardians : guardians;
      res.status(200).json({
        success: true,
        reportId,
        guardians: g,
        notified: typeof d.notified === "number" ? d.notified : (d.skipped ? 0 : g),
        duplicate: true,
        ...(typeof d.skipped === "string" ? { skipped: d.skipped } : {}),
      });
      return;
    }

    if (!isHome) await noteCheckIn(uid, at.toDate());

    let notified = 0;
    if (outcome.recent) {
      // Told a few minutes ago: the family already knows (as many as were told then;
      // still being sent: every guardian)
      const told = outcome.recent.lastHomeArrivalNotified;
      notified = typeof told === "number" ? told : guardians;
    } else if (outcome.push) {
      const userDoc = await db.collection("users").doc(uid).get();
      const userName = userDoc.data()?.displayName;
      for (const linkDoc of linksSnapshot.docs) {
        const link = linkDoc.data();
        const guardianId = link.guardianId;
        if (!deliverableTo(uid, guardianId, "arrival report")) continue;
        // One guardian failing must not stop (or fail) the others
        try {
          const copy = await alertCopyFor(guardianId);
          // The place only for a guardian the person shares their location with
          const place = link.permissions?.canSeeLocation === false ? undefined : placeName || undefined;
          const result = await sendPushToUser(guardianId, {
            notification: isHome ? {
              title: copy.arrivedHomeTitle,
              body: copy.arrivedHomeBody(nameOr(userName, copy)),
            } : {
              title: copy.arrivalTitle,
              body: copy.arrivalBody(nameOr(userName, copy), place),
            },
            // A normal sound, grouped per person in Notification Center
            aps: { "sound": "default", "thread-id": `arrival-${uid}` },
            data: {
              action: "arrival_report",
              reportId,
              person_id: uid,
              ...(isHome ? { kind: "home" } : {}),
            },
          }, "arrival report");
          if (result.successCount > 0) notified++;
        } catch (error) {
          console.error(`[Arrival] push to ${guardianId} failed:`, error);
        }
      }
      if (isHome) {
        await telemetryRef.set({ lastHomeArrivalNotified: notified }, { merge: true })
          .catch((error) => console.warn("[Arrival] could not note the home push:", error));
      }
    }
    await reportRef.update({ notified })
      .catch((error) => console.warn("[Arrival] could not note who was told:", error));

    res.status(201).json({
      success: true,
      reportId,
      guardians,
      notified,
      ...(stale ? { skipped: "stale" } : {}),
    });
  } catch (error) {
    if (answerContention(res, error, "arrival")) return;
    console.error("[Arrival] report error:", error);
    res.status(500).json({ error: "Failed to send arrival report" });
  }
});

/**
 * GET /v1/arrival-report/recent
 * Get recent arrival reports for a guardian's protected persons.
 */
router.get("/recent", async (req: Request, res: Response) => {
  const uid = req.uid!;

  try {
    // Get all protected person IDs
    const linksSnapshot = await db
      .collection("guardian_links")
      .where("guardianId", "==", uid)
      .where("status", "==", "active")
      .get();

    const personIds = linksSnapshot.docs.map(
      (d) => d.data().protectedPersonId
    );
    // People who hid their location from this guardian: the arrival, not the place
    const hidesLocation = new Set(linksSnapshot.docs
      .filter((d) => d.data().permissions?.canSeeLocation === false)
      .map((d) => d.data().protectedPersonId));

    if (personIds.length === 0) {
      res.json([]);
      return;
    }

    // Get last 24h of reports
    const cutoff = admin.firestore.Timestamp.fromDate(
      new Date(Date.now() - 24 * 60 * 60 * 1000)
    );

    // Everyone's reports and names at once, not one person after another
    const [snapshots, users] = await Promise.all([
      Promise.all(personIds.map((personId) => db
        .collection("arrival_reports")
        .where("userId", "==", personId)
        .where("timestamp", ">=", cutoff)
        .orderBy("timestamp", "desc")
        .limit(10)
        .get())),
      getDocsById("users", personIds),
    ]);

    const reports = [];
    for (const [i, personId] of personIds.entries()) {
      const snapshot = snapshots[i];
      const displayName = users.get(personId)?.displayName ?? "";
      const hide = hidesLocation.has(personId);

      for (const doc of snapshot.docs) {
        const data = doc.data();
        reports.push({
          id: doc.id,
          userId: personId,
          displayName,
          latitude: hide ? null : data.latitude,
          longitude: hide ? null : data.longitude,
          // Home: the sender's own word for it — each client words "got home" itself
          placeName: hide || data.kind === "home" ? null : data.placeName,
          ...(data.kind === "home" ? { kind: "home" } : {}),
          timestamp: data.timestamp.toDate().toISOString(),
        });
      }
    }

    reports.sort(
      (a, b) =>
        new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime()
    );
    res.json(reports);
  } catch (error) {
    if (answerContention(res, error, "arrival")) return;
    console.error("[Arrival] recent error:", error);
    res.status(500).json({ error: "Failed to fetch recent reports" });
  }
});

export default router;
