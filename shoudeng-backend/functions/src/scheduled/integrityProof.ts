import { onSchedule } from "firebase-functions/v2/scheduler";
import * as admin from "firebase-admin";
import { computeDailyMerkleRoot } from "../services/bigquery";

/**
 * Scheduled function: runs daily at 4 AM (Asia/Shanghai).
 * Computes Merkle roots for the previous day's BigQuery data (streamed, hashed as
 * the rows arrive) and stores them in integrity_proofs for tamper detection.
 * Idempotent (one doc per date), so a failed run is retried.
 */
export const computeIntegrityProof = onSchedule({
  schedule: "0 4 * * *",
  timeZone: "Asia/Shanghai",
  timeoutSeconds: 540,
  memory: "1GiB",
  retryCount: 2,
}, async () => {
  await runIntegrityProof();
});

export async function runIntegrityProof(now: number = Date.now()): Promise<void> {
  // Compute for yesterday
  const yesterday = new Date(now - 24 * 60 * 60 * 1000);
  const dateStr = yesterday.toISOString().substring(0, 10);

  console.log(`[Scheduled] Computing integrity proof for ${dateStr}`);

  try {
    // Compute Merkle roots for each table
    const [heartbeatResult, locationResult] = await Promise.all([
      computeDailyMerkleRoot("heartbeat_signals", dateStr),
      computeDailyMerkleRoot("location_reports", dateStr),
    ]);

    const totalRecords = heartbeatResult.count + locationResult.count;

    // Store in Firestore
    await admin.firestore().collection("integrity_proofs").doc(dateStr).set({
      date: dateStr,
      heartbeatMerkleRoot: heartbeatResult.root,
      locationMerkleRoot: locationResult.root,
      recordCount: totalRecords,
      computedAt: admin.firestore.Timestamp.now(),
    });

    console.log(
      `[Scheduled] Integrity proof for ${dateStr}: ` +
        `heartbeats=${heartbeatResult.count} (${heartbeatResult.root.substring(0, 12)}...), ` +
        `locations=${locationResult.count} (${locationResult.root.substring(0, 12)}...)`
    );
  } catch (error) {
    console.error(`[Scheduled] Integrity proof computation failed for ${dateStr}:`, error);
    // Let Cloud Scheduler retry (retryCount)
    throw error;
  }
}
