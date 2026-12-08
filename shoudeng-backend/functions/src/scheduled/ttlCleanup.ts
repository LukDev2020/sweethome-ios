import { onSchedule } from "firebase-functions/v2/scheduler";
import * as admin from "firebase-admin";
import { cleanupRateLimits } from "../middleware/rateLimit";
import { PUSH_SECRETS } from "../config/params";
import { cleanupExpiredEvidence } from "../services/storage";
import { continuePendingRetentionRecomputes } from "../services/retentionRecompute";
import { purgeSyntheticData } from "../services/synthetic";
import { clearActiveSos } from "../services/telemetryState";
import { mapLimit } from "../services/concurrency";
import {
  applyBigQueryRetention, applyFirestoreRetention, applyPlaceVisitRetention, cleanupAutoTripRequests,
  cleanupExpiredCautions, cleanupOperationalLogs, processPendingDeletions,
} from "../services/accountData";

const db = admin.firestore();

/** One cleanup step; a failure is logged and the next step still runs */
async function step(name: string, run: () => Promise<void>): Promise<void> {
  try {
    await run();
  } catch (error) {
    console.error(`[TTL] ${name} failed:`, error);
  }
}

/** Firestore batches hold at most 500 writes */
async function inBatches(
  docs: FirebaseFirestore.QueryDocumentSnapshot[],
  write: (batch: FirebaseFirestore.WriteBatch, doc: FirebaseFirestore.QueryDocumentSnapshot) => void
): Promise<void> {
  for (let i = 0; i < docs.length; i += 400) {
    const batch = db.batch();
    docs.slice(i, i + 400).forEach((doc) => write(batch, doc));
    await batch.commit();
  }
}

/** Time the nightly run gives to expireAt recomputes left over from purchases */
export const RETENTION_RECOMPUTE_BUDGET_MS = 60_000;

/** An SOS nobody closed is treated as over after this long */
export const STALE_SOS_HOURS = 24;

/** The function's timeout */
export const TTL_TIMEOUT_SECONDS = 540;
/** The bots' purge runs last and gets at most this long; what is left waits a day */
export const SYNTHETIC_PURGE_BUDGET_MS = 90_000;
/** …and always stops this long before the function would be killed */
export const TTL_SAFETY_MARGIN_MS = 30_000;

/** When the synthetic purge must stop, given when the run started and when the purge starts. */
export function syntheticPurgeDeadline(runStartedMs: number, purgeStartMs: number): number {
  return Math.min(purgeStartMs + SYNTHETIC_PURGE_BUDGET_MS, runStartedMs + TTL_TIMEOUT_SECONDS * 1000 - TTL_SAFETY_MARGIN_MS);
}

/**
 * Scheduled function: runs daily at 3 AM (Asia/Shanghai).
 * Cleans up expired data from BigQuery, respecting evidence holds.
 */
export const ttlCleanup = onSchedule({
  schedule: "0 3 * * *",
  timeZone: "Asia/Shanghai",
  timeoutSeconds: TTL_TIMEOUT_SECONDS,
  memory: "512MiB",
  // Push secrets: queued account erasures reach the crew/push services
  secrets: PUSH_SECRETS,
  // Every step is idempotent and logs its own failure; a crashed run is retried once
  retryCount: 1,
}, async () => {
  await runTtlCleanup();
});

/**
 * Every cleanup step, real users' first. The remote verification bots' purge is
 * last and on its own time budget, so it can never use up the time the steps that
 * matter for real people (retention, erasures, evidence files) need.
 */
export async function runTtlCleanup(clock: () => number = Date.now): Promise<void> {
  const runStartedMs = clock();
  console.log("[Scheduled] Running TTL cleanup");
  const now = () => admin.firestore.Timestamp.now();

  await step("retention", async () => {
    // Get active evidence holds
    const holdsSnapshot = await db
      .collection("evidence_holds")
      .where("expiresAt", ">", now())
      .get();
    const holds = holdsSnapshot.docs.map((doc) => ({
      protectedPersonId: doc.data().protectedPersonId,
      start: doc.data().timeWindowStart.toDate(),
      end: doc.data().timeWindowEnd.toDate(),
    }));
    console.log(`[TTL] Active evidence holds: ${holds.length}`);
    // Per-plan retention (free 7/30 days; paid plans longer — see PLANS.ttlDays)
    await applyBigQueryRetention(holds);
  });

  await step("retention after plan changes", async () => {
    // Before anything is swept: docs of people whose plan now keeps them longer
    const r = await continuePendingRetentionRecomputes(RETENTION_RECOMPUTE_BUDGET_MS);
    console.log(`[TTL] expireAt recomputed for ${r.done} people, ${r.left} left for the next run, ${r.waiting} waiting for their second pass`);
  });

  await step("firestore history", async () => {
    // Check-ins, arrival reports, timeline, trips and safety events, per plan
    await applyFirestoreRetention();
  });

  await step("place visits", async () => {
    // Places stayed: same retention as location history (by arrival time)
    await applyPlaceVisitRetention();
  });

  await step("service logs", async () => {
    // SMS delivery log, SOS call records, crash reports, address cache: fixed time
    const removed = await cleanupOperationalLogs();
    console.log("[TTL] Service logs removed: " + JSON.stringify(removed));
  });

  await step("crew cautions", async () => {
    const removed = await cleanupExpiredCautions();
    console.log(`[TTL] Removed ${removed} expired crew caution spots`);
  });

  await step("auto trip requests", async () => {
    const removed = await cleanupAutoTripRequests();
    console.log(`[TTL] Removed ${removed} old automatic-trip requests`);
  });

  await step("queued erasures", async () => {
    const erased = await processPendingDeletions();
    console.log(`[TTL] Completed ${erased} queued account erasures`);
  });

  await step("evidence holds", async () => {
    const expiredHolds = await db.collection("evidence_holds").where("expiresAt", "<", now()).get();
    await inBatches(expiredHolds.docs, (b, d) => b.delete(d.ref));
    console.log(`[TTL] Removed expired evidence holds: ${expiredHolds.size}`);
  });

  await step("alipay round trips", async () => {
    // Sign in with Alipay round trips nobody finished (10 minutes each)
    const staleAlipay = await db.collection("alipay_logins").where("expiresAt", "<", now()).get();
    await inBatches(staleAlipay.docs, (b, d) => b.delete(d.ref));
  });

  await step("invites", async () => {
    const expiredInvites = await db
      .collection("invites")
      .where("status", "==", "pending")
      .where("expiresAt", "<", now())
      .get();
    await inBatches(expiredInvites.docs, (b, d) => b.update(d.ref, { status: "expired" }));
    console.log(`[TTL] Expired ${expiredInvites.size} invites`);
  });

  await step("share links", async () => {
    const expiredShares = await db.collection("evidence_shares").where("expiresAt", "<", now()).get();
    await inBatches(expiredShares.docs, (b, d) => b.delete(d.ref));
    console.log(`[TTL] Removed ${expiredShares.size} expired share links`);
  });

  await step("stale SOS", async () => {
    // An SOS still open a day later (nobody pressed "she's safe") would show as
    // active to the family forever; close it as timed out
    const cutoff = admin.firestore.Timestamp.fromMillis(Date.now() - STALE_SOS_HOURS * 60 * 60 * 1000);
    const stale = await db
      .collection("sos_events")
      .where("resolvedAt", "==", null)
      .where("triggeredAt", "<", cutoff)
      .limit(400)
      .get();
    const at = now();
    await inBatches(stale.docs, (b, d) => b.update(d.ref, {
      resolvedAt: at, resolvedBy: "system", resolution: "timeout",
      escalationNextStep: null, escalationNextAt: null, escalationLeaseUntil: null,
    }));
    // user_telemetry.activeSosId (the guardian dashboard reads it) is cleared now, not
    // only by the sos_events trigger (never throws)
    const owned = stale.docs.filter((d) => typeof d.data().protectedPersonId === "string" && d.data().protectedPersonId);
    await mapLimit(owned, 10, (d) => clearActiveSos(d.data().protectedPersonId as string, d.id));
    console.log(`[TTL] Closed ${stale.size} SOS open for over ${STALE_SOS_HOURS} h`);
  });

  await step("rate limits", async () => {
    const rateLimitsCleaned = await cleanupRateLimits();
    console.log(`[TTL] Cleaned ${rateLimitsCleaned} rate limit entries`);
  });

  await step("evidence files", async () => {
    // Expired evidence files in Cloud Storage (older than 90 days)
    const evidenceCleaned = await cleanupExpiredEvidence(90);
    console.log(`[TTL] Cleaned ${evidenceCleaned} expired evidence files`);
  });

  // Last, on its own budget: remote verification bots (synthbot-*), data older than 2 days
  await step("synthetic purge", async () => {
    const deadlineMs = syntheticPurgeDeadline(runStartedMs, clock());
    if (clock() >= deadlineMs) {
      console.warn("[TTL] Synthetic purge skipped: no time left in this run");
      return;
    }
    const removed = await purgeSyntheticData(new Date(), { deadlineMs, clock });
    console.log(`[TTL] Synthetic purge: ${JSON.stringify(removed)}`);
  });
}
