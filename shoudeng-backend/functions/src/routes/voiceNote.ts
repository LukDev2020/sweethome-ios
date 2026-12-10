import { Router, Request, Response } from "express";
import * as admin from "firebase-admin";
import { authMiddleware } from "../middleware/auth";
import { createRateLimiter, RATE_LIMITS } from "../middleware/rateLimit";
import { v4 as uuidv4 } from "uuid";
import { guardianAccess } from "../services/access";
import { retentionFields } from "../services/accountData";
import { syntheticTag } from "../services/synthetic";
import { GUARDIANS_ONLY, sosHiddenFromPerson } from "../services/timelinePrivacy";

const router = Router();
const db = admin.firestore();

router.use(authMiddleware);

/**
 * POST /v1/sos/:sosId/voice-notes
 * Submit a voice note transcript for an active SOS event.
 * Audio is transcribed on-device; only text + metadata are sent.
 */
router.post("/:sosId/voice-notes", createRateLimiter(RATE_LIMITS.general), async (req: Request, res: Response) => {
  const uid = req.uid!;
  const { sosId } = req.params;
  const { transcript, duration, keywords, senderRole } = req.body;

  if (!sosId) {
    res.status(400).json({ error: "sosId is required" });
    return;
  }

  try {
    // Verify SOS event exists and caller is authorized
    const sosRef = db.collection("sos_events").doc(sosId);
    const sosDoc = await sosRef.get();

    if (!sosDoc.exists) {
      res.status(404).json({ error: "SOS event not found" });
      return;
    }

    const sosData = sosDoc.data()!;
    // Notes are for an active SOS (as acknowledge / respond): a late one after the
    // end used to be accepted and added to the timeline
    if (sosData.resolvedAt) {
      res.status(409).json({ error: "SOS already resolved" });
      return;
    }

    // Check authorization: must be the protected person or a linked guardian
    const isProtected = sosData.protectedPersonId === uid;
    let isGuardian = false;
    if (!isProtected) {
      const linkId = `${uid}_${sosData.protectedPersonId}`;
      const linkDoc = await db.collection("guardian_links").doc(linkId).get();
      isGuardian = linkDoc.exists && linkDoc.data()?.status === "active";
    }

    if (!isProtected && !isGuardian) {
      res.status(403).json({ error: "Not authorized for this SOS event" });
      return;
    }

    const noteId = uuidv4();
    const now = admin.firestore.Timestamp.now();

    // Store voice note as a subcollection of the SOS event
    // Role from the link, never from the client; inputs typed and capped
    const text = typeof transcript === "string" ? transcript.slice(0, 2000) : "";
    await sosRef.collection("voice_notes").doc(noteId).set({
      senderId: uid,
      senderRole: isProtected ? "protected" : "guardian",
      transcript: text,
      duration: typeof duration === "number" && Number.isFinite(duration) ? Math.min(Math.max(duration, 0), 600) : 0,
      keywords: Array.isArray(keywords)
        ? keywords.filter((k: unknown): k is string => typeof k === "string").slice(0, 20).map((k: string) => k.slice(0, 40))
        : [],
      createdAt: now,
    });

    // Add timeline entry
    const senderDoc = await db.collection("users").doc(uid).get();
    const senderName = senderDoc.exists ? senderDoc.data()!.displayName : "Unknown";

    await db.collection("timeline_entries").add({
      userId: sosData.protectedPersonId,
      timestamp: now,
      type: "voiceNote",
      description: `${senderName}: voice message`,
      detail: text ? text.substring(0, 100) : null,
      ...(typeof senderName === "string" && senderName ? { params: { senderName: senderName.slice(0, 200) } } : {}),
      // Who said it: erased with their account (accountData.eraseAccount)
      senderId: uid,
      // A silent / duress SOS leaves no trace on the person's own phone: a guardian's
      // note about it is for guardians only (timelinePrivacy.ts)
      ...(!isProtected && sosHiddenFromPerson(sosData) && { audience: GUARDIANS_ONLY }),
      ...syntheticTag(sosData.protectedPersonId),
      ...(await retentionFields(sosData.protectedPersonId, "checkin", now.toMillis())),
    });

    res.status(201).json({
      noteId,
      createdAt: now.toDate().toISOString(),
    });
  } catch (error) {
    console.error("[VoiceNote] create error:", error);
    res.status(500).json({ error: "Failed to save voice note" });
  }
});

/**
 * GET /v1/sos/:sosId/voice-notes
 * List voice notes for an SOS event. A guardian hears the person's own notes
 * (their transcripts) only with the person's "emergency audio" permission
 * (permissions.canHearEmergencyAudio, opt-in); without it they still see what
 * guardians sent, and `personNotesHidden` says the rest was left out.
 */
router.get("/:sosId/voice-notes", async (req: Request, res: Response) => {
  const uid = req.uid!;
  const { sosId } = req.params;

  try {
    // Verify authorization
    const sosRef = db.collection("sos_events").doc(sosId);
    const sosDoc = await sosRef.get();

    if (!sosDoc.exists) {
      res.status(404).json({ error: "SOS event not found" });
      return;
    }

    const sosData = sosDoc.data()!;
    const isProtected = sosData.protectedPersonId === uid;
    let isGuardian = false;
    let hearsPerson = isProtected;
    if (!isProtected) {
      const access = await guardianAccess(uid, sosData.protectedPersonId);
      isGuardian = access.active;
      hearsPerson = access.can("audio");
    }

    if (!isProtected && !isGuardian) {
      res.status(403).json({ error: "Not authorized for this SOS event" });
      return;
    }

    const notesSnap = await sosRef
      .collection("voice_notes")
      .orderBy("createdAt", "asc")
      .limit(50)
      .get();

    const fromPerson = (d: FirebaseFirestore.DocumentData) =>
      d.senderRole === "protected" || d.senderId === sosData.protectedPersonId;
    // The person's own phone never shows a silent SOS: not the guardians' notes either
    const hiddenFromSelf = isProtected && sosHiddenFromPerson(sosData);
    const shown = notesSnap.docs.filter((doc) =>
      (hearsPerson || !fromPerson(doc.data())) && !(hiddenFromSelf && !fromPerson(doc.data())));
    const notes = shown.map((doc) => ({
      id: doc.id,
      ...doc.data(),
      createdAt: doc.data().createdAt?.toDate().toISOString(),
    }));

    res.json({ notes, ...(!hearsPerson && { personNotesHidden: shown.length < notesSnap.size }) });
  } catch (error) {
    console.error("[VoiceNote] list error:", error);
    res.status(500).json({ error: "Failed to fetch voice notes" });
  }
});

export default router;
