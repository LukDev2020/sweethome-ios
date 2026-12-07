import * as admin from "firebase-admin";
import { forgetRetentionOf, retentionOfUser, markRetentionChanged, EXPIRE_AT_FIELD, RETENTION_CACHE_MS } from "./accountData";

// ---------------------------------------------------------------------------
// expireAt after a plan change
// ---------------------------------------------------------------------------
//
// New check-ins, arrival reports and timeline entries get expireAt from the owner's
// plan when they are written (accountData.retentionFields), and a Firestore TTL policy
// deletes them then. When a plan grants longer retention (purchase, upgrade, renewal
// of a lapsed plan, refund reversed), docs written under the shorter plan must not
// expire early: their expireAt is moved out (or cleared when the plan keeps history).
// The same goes for the people the payer looks after (a guardian's plan covers them).
//
// retention_recompute/{uid}: { userId, requestedAt, family, cursors: { <collection>:
// expireAt ms to resume after | "done" }, rerunAfter? } — server-only. A purchase does
// what it can inline (bounded); ttlCleanup continues whatever is left. Only ever
// extends: a shorter plan is applied by the nightly sweep, never by moving expireAt
// earlier. Idempotent.
//
// Other instances may still hold the old plan in their retention cache (accountData,
// up to RETENTION_CACHE_MS) and stamp new docs with the shorter expireAt meanwhile.
// Two things close that gap: queueing stamps users/{uid}.retentionChangedAt, which
// makes every instance drop a cached answer from before it; and a finished recompute
// keeps its marker with `rerunAfter` = now + RETENTION_CACHE_MS, so ttlCleanup runs it
// once more after every cache has expired, then deletes the marker.

export const RETENTION_RECOMPUTE = "retention_recompute";
/** Collections that follow check-in retention and carry expireAt */
export const RECOMPUTED_COLLECTIONS = ["checkins", "arrival_reports", "timeline_entries"] as const;
/** Time a purchase request spends on it inline; the rest is continued by ttlCleanup */
export const INLINE_RECOMPUTE_BUDGET_MS = 5_000;
const PAGE = 300;
const DAY_MS = 86400_000;

const db = () => admin.firestore();
const millisOf = (v: unknown): number | null => {
  const t = v as { toMillis?: () => number } | null | undefined;
  return typeof t?.toMillis === "function" ? t.toMillis() : null;
};

/**
 * The person's plan may now keep data longer: queue the recompute (them and, unless
 * `family: false`, the people they look after) and run it inline for a few seconds.
 * Never throws.
 */
export async function requestRetentionRecompute(
  uid: string, budgetMs = INLINE_RECOMPUTE_BUDGET_MS, opts: { family?: boolean } = {},
): Promise<void> {
  try {
    await queue(uid, opts.family !== false);
    const deadline = Date.now() + budgetMs;
    await continueRetentionRecompute(uid, deadline);
    // The family it queued, while time is left (ttlCleanup does the rest)
    for (const pid of await familyOf(uid)) {
      if (Date.now() >= deadline) break;
      await continueRetentionRecompute(pid, deadline);
    }
  } catch (error) {
    console.warn(`[Retention] recompute of ${uid} left for ttlCleanup:`, error);
  }
}

/** Time a link activation (invite accept, watch back) spends on it inline */
export const LINK_RECOMPUTE_BUDGET_MS = 2_000;

/**
 * A guardian link became active (invite accepted, watch back started): the person it
 * covers may now keep more history under the guardian's plan, so their docs written
 * under the shorter plan must not expire early. Only that person's retention changes
 * (retentionOfUser = own plan + their guardians' plans), not the people they look
 * after. Never throws; whatever the inline budget leaves, ttlCleanup continues.
 */
export async function recomputeRetentionForNewLink(protectedPersonId: string): Promise<void> {
  await requestRetentionRecompute(protectedPersonId, LINK_RECOMPUTE_BUDGET_MS, { family: false });
}

async function queue(uid: string, family: boolean): Promise<void> {
  await db().collection(RETENTION_RECOMPUTE).doc(uid).set({
    userId: uid,
    requestedAt: admin.firestore.Timestamp.now(),
    family,
    // Start over: docs already passed may have been written under the old plan meanwhile
    cursors: admin.firestore.FieldValue.delete(),
    rerunAfter: admin.firestore.FieldValue.delete(),
  }, { merge: true });
  // Every instance drops its cached retention of this person
  await markRetentionChanged(uid);
}

/** The people `uid` looks after (a guardian's plan covers them). */
async function familyOf(uid: string): Promise<string[]> {
  const links = await db().collection("guardian_links")
    .where("guardianId", "==", uid).where("status", "==", "active").get();
  return [...new Set(links.docs.map((l) => l.data().protectedPersonId)
    .filter((p): p is string => typeof p === "string" && p !== uid))];
}

/** Work on one person's recompute until done (true) or the deadline (false, cursor saved). */
export async function continueRetentionRecompute(uid: string, deadlineMs: number, clock: () => number = Date.now): Promise<boolean> {
  const ref = db().collection(RETENTION_RECOMPUTE).doc(uid);
  const marker = (await ref.get()).data();
  if (!marker) return true;
  const requestedAt = millisOf(marker.requestedAt);
  const rerunAfter = millisOf(marker.rerunAfter);
  // Done once; the second pass waits until every instance's cache has expired
  if (rerunAfter !== null && rerunAfter > clock()) return true;

  // The payer's family is covered by the same plan
  if (marker.family !== false) {
    for (const pid of await familyOf(uid)) await queue(pid, false);
    await ref.update({ family: false });
  }

  forgetRetentionOf(uid);
  const days = (await retentionOfUser(uid)).checkin;
  const cursors: Record<string, number | "done"> = { ...(marker.cursors ?? {}) };

  for (const collection of RECOMPUTED_COLLECTIONS) {
    if (cursors[collection] === "done") continue;
    let after: FirebaseFirestore.QueryDocumentSnapshot | number | undefined = cursors[collection] as number | undefined;
    for (;;) {
      if (clock() >= deadlineMs) {
        await ref.update({ cursors });
        return false;
      }
      let q = db().collection(collection).where("userId", "==", uid).orderBy("expireAt").limit(PAGE);
      if (typeof after === "number") q = q.startAfter(admin.firestore.Timestamp.fromMillis(after));
      else if (after) q = q.startAfter(after);
      const page = await q.get();
      const batch = db().batch();
      let writes = 0;
      for (const doc of page.docs) {
        const current = millisOf(doc.get(EXPIRE_AT_FIELD));
        const at = millisOf(doc.get("timestamp"));
        if (days === -1) {
          batch.update(doc.ref, { [EXPIRE_AT_FIELD]: admin.firestore.FieldValue.delete() });
          writes++;
        } else if (at !== null && current !== null && at + days * DAY_MS > current) {
          batch.update(doc.ref, { [EXPIRE_AT_FIELD]: admin.firestore.Timestamp.fromMillis(at + days * DAY_MS) });
          writes++;
        }
      }
      if (writes > 0) await batch.commit();
      if (page.size < PAGE) {
        cursors[collection] = "done";
        break;
      }
      const last = page.docs[page.docs.length - 1];
      after = last;
      // Saved for the next run: 1 ms before, so a doc tied with the last one is re-read (no-op), never skipped
      cursors[collection] = (millisOf(last.get(EXPIRE_AT_FIELD)) ?? 1) - 1;
    }
  }

  // Done — once more after every instance's cache expired (docs another instance may
  // have stamped with the old plan meanwhile), then gone. A newer request starts over.
  await db().runTransaction(async (tx) => {
    const fresh = (await tx.get(ref)).data();
    if (!fresh) return;
    if (millisOf(fresh.requestedAt) !== requestedAt) {
      tx.update(ref, { cursors: admin.firestore.FieldValue.delete() });
    } else if (rerunAfter === null) {
      tx.update(ref, {
        cursors: admin.firestore.FieldValue.delete(),
        rerunAfter: admin.firestore.Timestamp.fromMillis(clock() + RETENTION_CACHE_MS + 60_000),
      });
    } else {
      tx.delete(ref);
    }
  });
  return true;
}

/**
 * ttlCleanup: continue every queued recompute, oldest first, within the budget.
 * `waiting`: finished ones whose second pass (rerunAfter) is not due yet.
 */
export async function continuePendingRetentionRecomputes(budgetMs: number, clock: () => number = Date.now)
  : Promise<{ done: number; left: number; waiting: number }> {
  const deadline = clock() + budgetMs;
  let done = 0;
  let left = 0;
  let waiting = 0;
  let after: FirebaseFirestore.QueryDocumentSnapshot | undefined;
  for (;;) {
    let q = db().collection(RETENTION_RECOMPUTE).orderBy("requestedAt").limit(100);
    if (after) q = q.startAfter(after);
    const page = await q.get();
    for (const doc of page.docs) {
      const rerunAfter = millisOf(doc.get("rerunAfter"));
      if (rerunAfter !== null && rerunAfter > clock()) { waiting++; continue; }
      if (clock() >= deadline) { left++; continue; }
      try {
        if (await continueRetentionRecompute(doc.id, deadline, clock)) done++;
        else left++;
      } catch (error) {
        left++;
        console.error(`[Retention] recompute of ${doc.id} failed:`, error);
      }
    }
    if (page.size < 100) break;
    after = page.docs[page.docs.length - 1];
  }
  return { done, left, waiting };
}
