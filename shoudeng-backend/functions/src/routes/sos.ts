import { Router, Request, Response } from "express";
import * as admin from "firebase-admin";
import { authMiddleware } from "../middleware/auth";
import { createRateLimiter, RATE_LIMITS } from "../middleware/rateLimit";
import {
  sendSOSResolvedNotification, sendSOSEndedByPersonNotification, sendSOSRouteNotification, sendSOSCoercionAlert,
} from "../services/fcm";
import { parseRoute, activeGuardianIds } from "../services/sosTracking";
import {
  acknowledgeSOS,
  activeSOSDoc,
  activeGuardianLinks,
  linkSeesLocation,
  RESOLUTIONS,
  Resolution,
  END_METHODS,
  EndMethod,
  MAX_END_FAILURES,
  sosStatus,
} from "../services/escalation";
import { createSOSEvent, SOSRateLimitedError } from "../services/sosTrigger";
import { sameSyntheticWorld } from "../services/synthetic";
import { timelineEntry } from "../services/timelineEntry";
import { answerContention } from "../services/contention";
import { cancelActiveCalls } from "../services/twilio";
import { appendLog, logLength } from "../services/escalationStore";
import { clearActiveSos } from "../services/telemetryState";
import { GUARDIANS_ONLY, DURESS_ESCALATION_AT_END, sosHiddenFromPerson } from "../services/timelinePrivacy";

/** Ends that prove the owner is holding the phone (Face ID / Touch ID / device passcode) */
const STRONG_END_METHODS: readonly EndMethod[] = ["biometric", "passcode", "deviceAuth"];

/**
 * SOS routes. This router is mounted at both /v1/sos and /v1 (for the legacy
 * /v1/voice-call path), so auth is applied PER ROUTE — a router-level
 * `router.use(authMiddleware)` would run for every later /v1 route (Twilio
 * callbacks, public share links) and answer them 401.
 *
 * SOS trigger / resolve / acknowledge never share a rate-limit bucket with
 * anything else.
 */
const router = Router();
const db = admin.firestore();

/**
 * POST /v1/sos/trigger
 * Trigger an SOS event from the protected person's device.
 * Creates a Firestore document which triggers the escalation state machine.
 * Body: { protectedPersonId, triggerMethod?, latitude?, longitude?, batteryLevel?,
 *         clientSOSId?, clientTriggeredAt?, lastVehicleExit?, silent? }
 * `silent` (or the duress trigger): nothing about it shows on the person's own phone,
 * so its timeline entry is for the guardians only.
 */
router.post("/trigger", authMiddleware, async (req: Request, res: Response) => {
  const {
    protectedPersonId,
    triggerMethod,
    latitude,
    longitude,
    batteryLevel,
    clientSOSId,
    clientTriggeredAt,
    lastVehicleExit,
    silent,
  } = req.body;

  if (!protectedPersonId) {
    res.status(400).json({ error: "protectedPersonId is required" });
    return;
  }

  // Only the protected person themselves can trigger their own SOS
  if (protectedPersonId !== req.uid) {
    res.status(403).json({ error: "Cannot trigger SOS for another user" });
    return;
  }

  try {
    const result = await createSOSEvent({
      personId: protectedPersonId,
      triggerMethod, latitude, longitude, batteryLevel, clientSOSId, clientTriggeredAt, lastVehicleExit,
      silent: silent === true,
      // Only a NEW SOS counts (joining the open one never does): see RATE_LIMITS.sosTrigger
      rateLimit: RATE_LIMITS.sosTrigger,
    });
    if (!result.created) {
      res.json({ sosEventId: result.sosEventId, escalationState: result.escalationState, message: "SOS already active" });
      return;
    }
    res.status(201).json({ sosEventId: result.sosEventId, escalationState: "initiated" });
  } catch (error) {
    if (error instanceof SOSRateLimitedError) {
      res.set("Retry-After", String(error.retryAfter));
      res.status(429).json({ error: "Too many requests", code: "rate_limited", retryAfter: error.retryAfter });
      return;
    }
    if (answerContention(res, error, "SOS trigger")) return;
    console.error("[SOS] trigger error:", error);
    res.status(500).json({ error: "Failed to trigger SOS" });
  }
});

/**
 * GET /v1/sos/active
 * The caller's own unresolved SOS with real delivery / escalation state
 * (drives SOSActiveView), or { active: false }.
 */
router.get("/active", authMiddleware, async (req: Request, res: Response) => {
  try {
    const doc = await activeSOSDoc(req.uid!);
    if (!doc) {
      res.json({ active: false, sos: null });
      return;
    }
    res.json({ active: true, sos: await sosStatus(doc) });
  } catch (error) {
    if (answerContention(res, error, "sos")) return;
    console.error("[SOS] active error:", error);
    res.status(500).json({ error: "Failed to load SOS" });
  }
});

/**
 * POST /v1/sos/acknowledge  { sosEventId }
 * A guardian says "I've got it": freezes the escalation (no more pushes, SMS or
 * calls), tells the other guardians and the protected person. Idempotent.
 * Closing the SOS ("Mom is safe") is the separate /resolve.
 */
router.post("/acknowledge", authMiddleware, async (req: Request, res: Response) => {
  const { sosEventId } = req.body;
  if (typeof sosEventId !== "string" || !sosEventId) {
    res.status(400).json({ error: "sosEventId is required" });
    return;
  }
  try {
    const r = await acknowledgeSOS(sosEventId, req.uid!, "app");
    switch (r.status) {
      case "acknowledged":
        res.json({ success: true, acknowledgedBy: r.acknowledgedBy, alreadyAcknowledged: r.alreadyAcknowledged });
        return;
      case "not_found":
        res.status(404).json({ error: "SOS event not found" });
        return;
      case "resolved":
        res.status(409).json({ error: "SOS already resolved" });
        return;
      case "forbidden":
        res.status(403).json({ error: "Only an active guardian can acknowledge this SOS" });
        return;
    }
  } catch (error) {
    if (answerContention(res, error, "sos")) return;
    console.error("[SOS] acknowledge error:", error);
    res.status(500).json({ error: "Failed to acknowledge SOS" });
  }
});

/**
 * The SOS a resolve / end-failed call names. `sosEventId` may be the device-local id
 * of an SOS created while offline: it only maps to a server SOS of this caller that
 * recorded that same client id — never to "whatever SOS is active now", so a stale
 * call replayed from the offline queue cannot touch a newer, real emergency.
 */
async function findSOS(uid: string, sosEventId: string):
    Promise<{ ref: admin.firestore.DocumentReference; doc: admin.firestore.DocumentSnapshot } | null> {
  const ref = db.collection("sos_events").doc(sosEventId);
  const doc = await ref.get();
  if (doc.exists) return { ref, doc };
  const byClientId = await db
    .collection("sos_events")
    .where("protectedPersonId", "==", uid)
    .where("clientSOSIds", "array-contains", sosEventId)
    .limit(1)
    .get();
  if (byClientId.empty) return null;
  return { ref: byClientId.docs[0].ref, doc: byClientId.docs[0] };
}

/** A join this close before the cancel arrived still counts as pressed while cancelling */
export const PRESS_CANCEL_SLACK_MS = 1000;

/**
 * Did a NEW press (another device-side id) join this SOS after the person cancelled
 * the press they name? By id when the cancel names the phone's id (a later id in
 * clientSOSIds is a later press: the phone only sends a new id once its earlier SOS
 * ended on screen); by time when it names the server id (a join recorded after the
 * cancel arrived, lastJoinAt — services/sosTrigger.ts).
 */
export function newerPressJoined(d: admin.firestore.DocumentData, namedClientId: string | null, receivedMs: number): boolean {
  const ids: unknown[] = Array.isArray(d.clientSOSIds) ? d.clientSOSIds : [];
  if (namedClientId) {
    const at = ids.indexOf(namedClientId);
    if (at >= 0) return at < ids.length - 1;
  }
  const joined = d.lastJoinAt as { toMillis?: () => number } | undefined;
  const joinedMs = joined && typeof joined.toMillis === "function" ? joined.toMillis() : null;
  return joinedMs !== null && joinedMs >= receivedMs - PRESS_CANCEL_SLACK_MS;
}

/** Every active guardian of the person gets the "possible coercion" alert (never throws). */
async function alertCoercion(personId: string, sosId: string, kind: "duress" | "endFailed", attempts = 0): Promise<void> {
  try {
    const name = (await db.collection("users").doc(personId).get()).data()?.displayName ?? "";
    const guardians = await activeGuardianIds(personId);
    await Promise.all(guardians.map((g) =>
      sendSOSCoercionAlert(g, name, sosId, personId, kind, attempts)
        .catch((e) => console.warn(`[SOS] ${kind} alert failed:`, e))));
  } catch (e) {
    console.error(`[SOS] ${kind} alert for ${sosId} failed:`, e);
  }
}

/**
 * POST /v1/sos/resolve
 * Close an active SOS ("Mom is safe" by a guardian, or the person cancelling).
 * Body: { sosEventId, resolution, endedVia? }
 *
 * `endedVia` (the person only): how they proved it was them on the phone — see
 * END_METHODS. `duress` (the duress code) does NOT close the SOS: it is marked
 * `duressCancelled`, the escalation keeps going, and every guardian gets a
 * "possible coercion" alert. The answer and the person's timeline look exactly like a
 * real end, because whoever made them enter the code may be watching the phone.
 *
 * Idempotent: the check and the close are one transaction, so of concurrent resolves
 * exactly one closes it (and writes the timeline entry, sends the pushes); any other
 * resolve of a closed SOS gets 200 with `alreadyResolved: true` and the resolution.
 * Contention (Firestore ABORTED) answers 503 + Retry-After.
 */
router.post("/resolve", authMiddleware, async (req: Request, res: Response) => {
  const uid = req.uid!;
  const { sosEventId, resolution, endedVia } = req.body;

  if (typeof sosEventId !== "string" || !sosEventId || typeof resolution !== "string") {
    res.status(400).json({ error: "sosEventId and resolution are required" });
    return;
  }
  if (!RESOLUTIONS.includes(resolution as Resolution)) {
    res.status(400).json({ error: `resolution must be one of ${RESOLUTIONS.join(", ")}` });
    return;
  }
  if (endedVia !== undefined && endedVia !== null && !END_METHODS.includes(endedVia as EndMethod)) {
    res.status(400).json({ error: `endedVia must be one of ${END_METHODS.join(", ")}` });
    return;
  }

  // When this cancel reached the server: a press that joins the SOS after it was
  // pressed while (or after) cancelling, and must not be closed by it
  const receivedMs = Date.now();
  try {
    const found = await findSOS(uid, sosEventId);
    if (!found) {
      res.status(404).json({ error: "SOS event not found" });
      return;
    }
    const sosRef = found.ref;
    const sosData = found.doc.data()!;
    // The phone's own id for the press being cancelled (null: it named the server id)
    const namedClientId = found.ref.id !== sosEventId ? sosEventId : null;

    // Caller must be the protected person or an active guardian
    const isProtected = sosData.protectedPersonId === uid;
    let isGuardian = false;
    if (!isProtected) {
      const linkDoc = await db.collection("guardian_links").doc(`${uid}_${sosData.protectedPersonId}`).get();
      // Across the bot / real boundary a link does not count (see services/synthetic.ts)
      isGuardian = linkDoc.exists && linkDoc.data()?.status === "active" && sameSyntheticWorld(uid, sosData.protectedPersonId);
    }
    if (!isProtected && !isGuardian) {
      res.status(403).json({ error: "Not authorized to resolve this SOS event" });
      return;
    }
    if (resolution === "protectedCancelled" && !isProtected) {
      res.status(400).json({ error: "Only the protected person can cancel their SOS" });
      return;
    }
    if (endedVia && !isProtected) {
      res.status(400).json({ error: "Only the protected person reports how their SOS ended" });
      return;
    }

    const now = admin.firestore.Timestamp.now();
    const personId = sosData.protectedPersonId as string;
    // The same entry as a real end: the person's own timeline must give nothing away
    const resolvedEntry = {
      userId: personId,
      timestamp: now,
      type: "sosResolved",
      description: `SOS resolved (${resolution})`,
      detail: null,
      params: { resolution },
    };
    // Already closed (by another resolve, a racing one included): the same answer as
    // the winner's, and nothing written or sent again
    const alreadyResolved = (d: admin.firestore.DocumentData) => res.json({
      success: true, sosEventId: sosRef.id, alreadyResolved: true, resolution: d.resolution ?? null,
    });

    if (endedVia === "duress") {
      // Looks ended on the phone; stays open here. Check-and-set in one transaction:
      // concurrent replays (offline queue) alert once, and a duress "end" that arrives
      // after a guardian closed the SOS changes nothing and alerts nobody.
      const marked = await db.runTransaction(async (tx) => {
        const d = (await tx.get(sosRef)).data();
        if (!d || d.resolvedAt) return { kind: "resolved" as const, d: d ?? {} };
        if (d.duressCancelled === true) return { kind: "already" as const };
        tx.update(sosRef, {
          duressCancelled: true, duressCancelledAt: now, endedVia: "duress",
          // What had been sent so far: all the person's own copy (export) ever shows
          [DURESS_ESCALATION_AT_END]: { escalationSent: d.escalationSent ?? {}, escalationSms: d.escalationSms ?? {} },
        });
        tx.set(db.collection("timeline_entries").doc(), timelineEntry(resolvedEntry));
        return { kind: "marked" as const };
      });
      // Closed meanwhile: the same plain "done" (whoever holds the phone sees no difference)
      if (marked.kind === "resolved") return void alreadyResolved(marked.d);
      if (marked.kind === "marked") await alertCoercion(personId, sosRef.id, "duress");
      res.json({ success: true, sosEventId: sosRef.id });
      return;
    }

    // Check and close in one transaction: of concurrent resolves (the person twice and
    // a guardian at once, an offline-queue replay) exactly one wins; only the winner
    // writes the timeline entry, clears the active SOS and sends the pushes.
    const outcome = await db.runTransaction(async (tx) => {
      const d = (await tx.get(sosRef)).data();
      if (!d || d.resolvedAt) return { kind: "already" as const, d: d ?? {} };
      // After a duress "end" the phone may be in someone else's hands: only Face ID /
      // passcode on the device (the real owner) can still close it for the guardians.
      // Any weaker end (typed safe code, confirmation tap, a pre-cancel) looks done on
      // the phone but stays open; a guardian can always close it. Checked here, so a
      // typed-code end racing the duress end can't slip in between.
      if (isProtected && d.duressCancelled === true && !STRONG_END_METHODS.includes(endedVia as EndMethod)) {
        return { kind: "keptOpen" as const };
      }
      // The person pressed SOS again while this cancel was on its way (the new press
      // joined this SOS): the newer press wins, the SOS stays open for it
      if (isProtected && newerPressJoined(d, namedClientId, receivedMs)) {
        return { kind: "pressedAgain" as const };
      }
      tx.update(sosRef, {
        escalationState: "resolved",
        escalationNextStep: null,
        escalationNextAt: null,
        resolvedAt: now,
        resolvedBy: uid,
        resolution,
        endedVia: isProtected ? (endedVia ?? null) : null,
      });
      // After a duress "end" the person's phone already shows the SOS as over (and
      // already has its "resolved" entry), and a silent SOS never showed on it at all:
      // this entry is then for the guardians only
      const hidden = sosHiddenFromPerson(d);
      tx.set(db.collection("timeline_entries").doc(),
        timelineEntry(hidden ? { ...resolvedEntry, audience: GUARDIANS_ONLY } : resolvedEntry));
      return { kind: "won" as const, hidden };
    });
    if (outcome.kind === "already") return void alreadyResolved(outcome.d);
    if (outcome.kind === "pressedAgain") {
      console.warn(`[SOS] ${sosRef.id}: cancel crossed a new press — kept open for the new press`);
      res.json({ success: true, sosEventId: sosRef.id, keptOpenForNewPress: true });
      return;
    }
    if (outcome.kind === "keptOpen") {
      console.warn(`[SOS] ${sosRef.id}: weak end (${endedVia ?? "none"}) from the person's phone after a duress end — kept open for the guardians`);
      res.json({ success: true, sosEventId: sosRef.id });
      return;
    }
    const hidden = outcome.hidden;

    // Location reports stop moving this SOS without waiting for the trigger.
    // Non-fatal: clearActiveSos catches and logs, never throws.
    await clearActiveSos(personId, sosRef.id);
    // Phones still ringing for this SOS stop now (never throws)
    const cancelling = cancelActiveCalls(sosRef.id);

    // The person ended it themselves: tell the family she is safe — unless it was ended
    // with only a typed word (no Face ID / passcode on that phone): then "check on them"
    if (isProtected) {
      const name = (await db.collection("users").doc(uid).get()).data()?.displayName ?? "";
      const guardians = await activeGuardianIds(uid);
      const unverified = endedVia === "confirmation";
      await Promise.all(guardians.map((g) =>
        sendSOSEndedByPersonNotification(g, name, sosRef.id, uid, unverified)
          .catch((e) => console.warn("[SOS] safe notice failed:", e))));
    }

    // Tell the protected person a guardian closed it (silently after a duress cancel
    // or for a silent SOS: the app drops its hidden copy, no banner on the phone)
    if (!isProtected) {
      const resolverDoc = await db.collection("users").doc(uid).get();
      await sendSOSResolvedNotification(
        personId,
        resolverDoc.exists ? resolverDoc.data()!.displayName : "Guardian",
        sosRef.id,
        hidden
      );
    }

    await cancelling;
    res.json({ success: true, sosEventId: sosRef.id });
  } catch (error) {
    if (answerContention(res, error, "SOS resolve")) return;
    console.error("[SOS] resolve error:", error);
    res.status(500).json({ error: "Failed to resolve SOS" });
  }
});

/**
 * POST /v1/sos/end-failed  { sosEventId, attempts }
 * The person's phone saw `attempts` failed tries to end this SOS (Face ID / passcode
 * / code / confirmation). The SOS stays on; the count is recorded, and the first time
 * it reaches MAX_END_FAILURES every guardian gets an alert (once per SOS).
 */
router.post("/end-failed", authMiddleware, async (req: Request, res: Response) => {
  const uid = req.uid!;
  const { sosEventId, attempts } = req.body;
  if (typeof sosEventId !== "string" || !sosEventId ||
      typeof attempts !== "number" || !Number.isInteger(attempts) || attempts < 1 || attempts > 1000) {
    res.status(400).json({ error: "sosEventId and attempts (a positive integer) are required" });
    return;
  }
  try {
    const found = await findSOS(uid, sosEventId);
    if (!found) {
      res.status(404).json({ error: "SOS event not found" });
      return;
    }
    if (found.doc.data()!.protectedPersonId !== uid) {
      res.status(403).json({ error: "Only the protected person reports attempts to end their SOS" });
      return;
    }
    const ref = found.ref;
    // One transaction: a retried report never alerts twice
    const outcome = await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const d = snap.data()!;
      if (d.resolvedAt) return "resolved" as const;
      const count = Math.max(typeof d.endFailedAttempts === "number" ? d.endFailedAttempts : 0, attempts);
      const alert = count >= MAX_END_FAILURES && !d.endFailedAlertedAt;
      const now = admin.firestore.Timestamp.now();
      tx.update(ref, {
        endFailedAttempts: count,
        endFailedAt: now,
        ...(alert ? { endFailedAlertedAt: now } : {}),
      });
      return alert ? { alert: count } : ("recorded" as const);
    });
    if (outcome === "resolved") {
      res.status(409).json({ error: "SOS already resolved" });
      return;
    }
    if (typeof outcome === "object") await alertCoercion(uid, ref.id, "endFailed", outcome.alert);
    res.json({ success: true, sosEventId: ref.id, guardiansAlerted: typeof outcome === "object" });
  } catch (error) {
    if (answerContention(res, error, "sos")) return;
    console.error("[SOS] end-failed error:", error);
    res.status(500).json({ error: "Failed to record attempts" });
  }
});

/**
 * POST /v1/sos/route
 * The person shares where they are heading during their SOS ("hospital, on foot").
 * Body: { name, latitude, longitude, mode: walking | driving | transit }
 * Stored on the open SOS (guardians see it on the map) and pushed to the guardians.
 */
router.post("/route", authMiddleware, async (req: Request, res: Response) => {
  const uid = req.uid!;
  const route = parseRoute(req.body ?? {});
  if (!route) {
    res.status(400).json({ error: "name, latitude and longitude are required" });
    return;
  }
  try {
    const doc = await activeSOSDoc(uid);
    if (!doc) {
      res.status(404).json({ error: "No active SOS" });
      return;
    }
    await doc.ref.update({ route });
    const name = (await db.collection("users").doc(uid).get()).data()?.displayName ?? "";
    // The destination is location: only guardians allowed to see it are told
    // (the others still have the SOS alert, and see no route on their SOS screen)
    const links = await activeGuardianLinks(uid, "guardians");
    const guardians = [...links.keys()].filter((g) => linkSeesLocation(links.get(g)));
    await Promise.all(guardians.map((g) =>
      sendSOSRouteNotification(g, name, route.name, route.mode, doc.id, uid).catch((e) => console.warn("[SOS] route notice failed:", e))));
    res.json({ success: true, sosEventId: doc.id, route });
  } catch (error) {
    if (answerContention(res, error, "sos")) return;
    console.error("[SOS] route error:", error);
    res.status(500).json({ error: "Failed to share route" });
  }
});

/**
 * POST /v1/voice-call
 * Ask the server to call one of this SOS's guardians now.
 */
router.post("/voice-call", authMiddleware, createRateLimiter(RATE_LIMITS.voiceCall), async (req: Request, res: Response) => {
  const uid = req.uid!;
  const { guardianId, sosEventId } = req.body;

  if (!guardianId || !sosEventId) {
    res.status(400).json({ error: "guardianId and sosEventId are required" });
    return;
  }

  try {
    const sosRef = db.collection("sos_events").doc(sosEventId);
    const sosDoc = await sosRef.get();
    if (!sosDoc.exists) {
      res.status(404).json({ error: "SOS event not found" });
      return;
    }
    const sosData = sosDoc.data()!;
    if (sosData.resolvedAt) {
      res.status(409).json({ error: "SOS already resolved" });
      return;
    }
    const personId = sosData.protectedPersonId;

    // Caller: the protected person or one of their active guardians
    const isProtected = personId === uid;
    if (!isProtected) {
      const callerLink = await db.collection("guardian_links").doc(`${uid}_${personId}`).get();
      if (!callerLink.exists || callerLink.data()?.status !== "active" || !sameSyntheticWorld(uid, personId)) {
        res.status(403).json({ error: "Not authorized for this SOS event" });
        return;
      }
    }
    // Callee: must be an active guardian of THIS SOS's person — never an arbitrary user
    const targetLink = await db.collection("guardian_links").doc(`${guardianId}_${personId}`).get();
    if (!targetLink.exists || targetLink.data()?.status !== "active" || !sameSyntheticWorld(guardianId, personId)) {
      res.status(403).json({ error: "guardianId is not an active guardian of this person" });
      return;
    }

    // Fair use: calls count against the person's monthly minutes
    const { reserveVoiceMinute, releaseVoiceMinute, FAIR_USE } = await import("../services/fairUse");
    const reservation = await reserveVoiceMinute(personId);
    if (!reservation) {
      res.status(429).json({
        error: "This month's SOS call minutes are used up; guardians are still notified by push",
        code: "FAIR_USE_LIMIT",
        voiceMinutesPerMonth: FAIR_USE.voiceMinutesPerMonth,
      });
      return;
    }

    const { initiateVoiceCall } = await import("../services/twilio");
    const personDoc = await db.collection("users").doc(personId).get();
    const callSid = await initiateVoiceCall(guardianId, sosEventId, personDoc.data()?.displayName || "", {
      round: 0,
      isLastRound: false,
      fairUse: reservation,
    });
    if (!callSid) await releaseVoiceMinute(reservation);

    if (callSid) {
      // Bounded: past the cap the entry goes to the SOS's escalation_log subcollection
      await appendLog(sosRef.id, {
        hop: 3,
        round: 0,
        targetId: guardianId,
        channel: "voice",
        callSid,
        requestedBy: uid,
      }, logLength(sosData));
    }

    res.json({ success: !!callSid, callSid });
  } catch (error) {
    if (answerContention(res, error, "sos")) return;
    console.error("[SOS] voice-call error:", error);
    res.status(500).json({ error: "Failed to initiate voice call" });
  }
});

export default router;
