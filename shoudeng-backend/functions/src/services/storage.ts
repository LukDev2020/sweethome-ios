import * as admin from "firebase-admin";

// Looked up on use: importing this module (account erasure does) needs no Storage set-up
const storage = () => admin.storage();

/**
 * Evidence files live under evidence/{protectedPersonId}/, so erasing an account can
 * delete every bundle about that person (whoever generated it) by prefix.
 * Files written before this layout (evidence/{bundleId}.json) expire after 90 days.
 */
export const EVIDENCE_PREFIX = "evidence/";

/** Storage path of a bundle; ids are checked so a crafted id can't climb out of the folder. */
export function evidencePath(protectedPersonId: string, bundleId: string, ext: "json" | "gpx"): string {
  const safe = /^[A-Za-z0-9_-]{1,128}$/;
  if (!safe.test(protectedPersonId) || !safe.test(bundleId)) throw new Error("invalid evidence path");
  return `${EVIDENCE_PREFIX}${protectedPersonId}/${bundleId}.${ext}`;
}

/**
 * Upload evidence bundle JSON to Cloud Storage.
 * Returns a signed download URL valid for 48 hours.
 */
export async function uploadEvidenceBundle(
  protectedPersonId: string,
  bundleId: string,
  data: Record<string, unknown>,
  format: "json" | "gpx"
): Promise<string> {
  const bucket = storage().bucket();
  const ext = format === "gpx" ? "gpx" : "json";
  const contentType = format === "gpx" ? "application/gpx+xml" : "application/json";
  const file = bucket.file(evidencePath(protectedPersonId, bundleId, ext));
  const content =
    format === "json" ? JSON.stringify(data, null, 2) : String(data);

  await file.save(content, {
    contentType,
    metadata: {
      metadata: {
        bundleId,
        generatedAt: new Date().toISOString(),
      },
    },
  });

  // Privacy policy: links to someone's location data live at most 48 hours
  const [url] = await file.getSignedUrl({
    action: "read",
    expires: Date.now() + 48 * 60 * 60 * 1000,
  });

  return url;
}

/**
 * Delete expired evidence files from Cloud Storage.
 * Called by TTL cleanup scheduled function.
 */
export async function cleanupExpiredEvidence(olderThanDays: number): Promise<number> {
  const bucket = storage().bucket();
  const cutoff = new Date(Date.now() - olderThanDays * 24 * 60 * 60 * 1000);

  const [files] = await bucket.getFiles({ prefix: EVIDENCE_PREFIX });
  let deleted = 0;

  for (const file of files) {
    // The listing already carries the metadata; fetch it only if missing
    const listed = file.metadata?.timeCreated as string | undefined;
    const created = new Date(listed ?? ((await file.getMetadata())[0].timeCreated as string));
    if (created < cutoff) {
      await file.delete();
      deleted++;
    }
  }

  return deleted;
}
