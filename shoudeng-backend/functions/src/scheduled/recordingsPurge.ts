import { onSchedule } from "firebase-functions/v2/scheduler";
import * as admin from "firebase-admin";

/**
 * Erases emergency recordings the owner deleted (DELETE /v1/recordings/:id hides one
 * at once and sets `purgeAfter` = 24 h later). The encrypted chunks under
 * `recordings/<owner>/<id>/`, the chunk documents and the recording document (with
 * its key and access log) go for good. The document's `expireAt` (≤ 48 h after the
 * delete) is the TTL backstop should this job not run; the bucket lifecycle rule
 * removes the chunks then.
 *
 * Local constants on purpose: importing the routes here would load the Express app.
 */
const RECORDINGS = "emergency_recordings";
const SAFE_SEGMENT = /^[A-Za-z0-9_-]{1,128}$/;
export const PURGE_BATCH = 100;
export const PURGE_TIMEOUT_SECONDS = 300;

export async function purgeDeletedRecordings(nowMs = Date.now()): Promise<{ purged: number; failed: number }> {
  const db = admin.firestore();
  const bucket = admin.storage().bucket();
  const due = await db.collection(RECORDINGS)
    .where("purgeAfter", "<=", admin.firestore.Timestamp.fromMillis(nowMs))
    .limit(PURGE_BATCH)
    .get();
  let purged = 0;
  let failed = 0;
  for (const doc of due.docs) {
    const d = doc.data();
    if (!d.deletedAt) continue; // never erase one that wasn't deleted
    try {
      const owner = d.ownerId;
      if (typeof owner === "string" && SAFE_SEGMENT.test(owner) && SAFE_SEGMENT.test(doc.id)) {
        await bucket.deleteFiles({ prefix: `recordings/${owner}/${doc.id}/` });
      }
      await db.recursiveDelete(doc.ref);
      purged += 1;
    } catch (error) {
      failed += 1;
      console.error(`[RecordingsPurge] ${doc.id} failed:`, (error as Error).message);
    }
  }
  console.info(`[RecordingsPurge] purged=${purged} failed=${failed} due=${due.size}`);
  return { purged, failed };
}

export const purgeRecordings = onSchedule({
  schedule: "every 60 minutes",
  timeoutSeconds: PURGE_TIMEOUT_SECONDS,
  memory: "512MiB",
  retryCount: 0,
}, async () => {
  await purgeDeletedRecordings();
});
