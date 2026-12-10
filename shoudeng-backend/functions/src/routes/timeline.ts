import { Router, Request, Response } from "express";
import * as admin from "firebase-admin";
import { authMiddleware } from "../middleware/auth";
import { toIso } from "../services/time";
import { withoutPlaces, visibleToSelf } from "../services/timelinePrivacy";
import { linkAllows } from "../services/access";
import { cleanParams } from "../services/timelineEntry";

const router = Router();
const db = admin.firestore();

router.use(authMiddleware);

/**
 * GET /v1/timeline
 * Retrieve timeline entries for the authenticated user, or — with ?personId= —
 * for someone they actively guard (member detail screen).
 * Supports pagination via ?limit=N&before=ISO_DATE
 */
router.get("/", async (req: Request, res: Response) => {
  const caller = req.uid!;
  const personId = typeof req.query.personId === "string" ? req.query.personId : "";
  let uid = caller;
  let hideLocation = false;
  let hideAudio = false;
  // Everything below runs inside try: a Firestore error (or a personId Firestore
  // rejects as a document path) must answer 500, never leave the request hanging.
  try {
    if (personId && personId !== caller) {
      if (personId.includes("/") || personId.length > 128) {
        res.status(403).json({ error: "Not authorized to view this person's timeline" });
        return;
      }
      const link = await db.collection("guardian_links").doc(`${caller}_${personId}`).get();
      if (!link.exists || link.data()?.status !== "active") {
        res.status(403).json({ error: "Not authorized to view this person's timeline" });
        return;
      }
      uid = personId;
      // The person hid their location from this guardian: events stay visible,
      // the places in them do not.
      hideLocation = link.data()?.permissions?.canSeeLocation === false;
      // A voice note's entry carries the start of its transcript: only for a
      // guardian the person lets hear their emergency audio
      hideAudio = !linkAllows(link.data(), "audio");
    }
    const limit = Math.min(Math.max(parseInt(req.query.limit as string) || 50, 1), 200);
    const before = typeof req.query.before === "string" ? req.query.before : undefined;

    let query = db
      .collection("timeline_entries")
      .where("userId", "==", uid)
      .orderBy("timestamp", "desc")
      .limit(limit + 1); // one extra row tells us whether there is another page

    if (before) {
      const beforeDate = new Date(before);
      if (!isNaN(beforeDate.getTime())) {
        query = query.where(
          "timestamp",
          "<",
          admin.firestore.Timestamp.fromDate(beforeDate)
        );
      }
    }

    const snapshot = await query.get();
    const hasMore = snapshot.docs.length > limit;

    const entries = snapshot.docs.slice(0, limit).flatMap((doc) => {
      const data = doc.data();
      const timestamp = toIso(data.timestamp);
      // iOS TimelineEntry requires a timestamp — skip malformed rows instead of
      // failing the whole page.
      if (!timestamp || typeof data.type !== "string") return [];
      // My own timeline: never what only my guardians may see (after a duress "end")
      if (uid === caller && !visibleToSelf(data)) return [];
      const params = cleanParams(data.params);
      const entry = {
        id: doc.id,
        type: data.type as string,
        description: typeof data.description === "string" ? data.description : "",
        detail: (data.detail || null) as unknown,
        timestamp,
        // e.g. "home" on an arrival the phone sent by itself: the app words it in the
        // reader's language instead of showing the stored description
        ...(typeof data.kind === "string" ? { kind: data.kind } : {}),
        // Structured values (method, resolution, place…) the app words itself; the
        // description stays the fallback for older apps
        ...(params ? { params } : {}),
      };
      const heard = hideAudio && entry.type === "voiceNote" ? { ...entry, detail: null } : entry;
      return [hideLocation ? withoutPlaces(heard) : heard];
    });

    res.json({
      entries,
      hasMore,
      nextBefore: hasMore && entries.length > 0 ? entries[entries.length - 1].timestamp : null,
    });
  } catch (error) {
    console.error("[Timeline] fetch error:", error);
    res.status(500).json({ error: "Failed to fetch timeline" });
  }
});

export default router;
