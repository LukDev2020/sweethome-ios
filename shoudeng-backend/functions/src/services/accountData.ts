import * as admin from "firebase-admin";
import { bigquery } from "./bigqueryClient";
import { mapLimit } from "./concurrency";
import { PLANS, paidPlanOf, SUBSCRIPTION_OWNERS } from "./payment";
import { leaveCrew } from "./crew";
import { eraseIncidentReportsOf, incidentReportsFor } from "./incidentReport";
import { EVIDENCE_PREFIX } from "./storage";
import { visibleToSelf, sosEventForSelf, sosShownToSelf, safetyCheckForSelf, telemetryForSelf } from "./timelinePrivacy";

// Account data rights: export, erasure, and per-plan retention.
// The in-app privacy policy (iOS LegalView.swift) describes exactly what this does —
// change both together.

const db = admin.firestore();
const DATASET = "shoudeng";


/** BigQuery tables holding personal history, keyed by user_id. consent_audit is kept on purpose. */
export const BIGQUERY_PERSONAL_TABLES = ["location_reports", "heartbeat_signals", "checkins"] as const;
type PersonalTable = typeof BIGQUERY_PERSONAL_TABLES[number];

/** `shoudeng.table` — table names come from the fixed list above, never from input. */
const tableRef = (table: PersonalTable) => "`" + DATASET + "." + table + "`";

type Retention = { heartbeat: number; location: number; checkin: number };

// MARK: - Retention



function longer(a: Retention, b: Retention): Retention {
  const pick = (x: number, y: number) => (x === -1 || y === -1 ? -1 : Math.max(x, y));
  return { heartbeat: pick(a.heartbeat, b.heartbeat), location: pick(a.location, b.location), checkin: pick(a.checkin, b.checkin) };
}

/**
 * Retention for everyone covered by a paid plan: the subscriber, and the people they
 * protect (the guardian pays for the family). Anyone not in the map is on the free plan.
 */
export async function paidRetentionByUser(): Promise<Map<string, Retention>> {
  const result = new Map<string, Retention>();
  // All docs: a lifetime-only doc has no subscription planId. Same rule as feature access
  // (refunded, expired or transferred subscriptions and refunded lifetime purchases don't count).
  const subs = await db.collection("subscriptions").get();
  const paid: { uid: string; ttl: Retention }[] = [];
  for (const doc of subs.docs) {
    const plan = paidPlanOf(doc.data());
    if (plan) paid.push({ uid: doc.id, ttl: PLANS[plan.planId].ttlDays });
  }
  const add = (uid: string, ttl: Retention) => result.set(uid, result.has(uid) ? longer(result.get(uid)!, ttl) : ttl);
  // The subscribers' families, a few at a time (was one query after another)
  const families = await mapLimit(paid, 10, ({ uid }) => db.collection("guardian_links")
    .where("guardianId", "==", uid).where("status", "==", "active").get());
  paid.forEach(({ uid, ttl }, i) => {
    add(uid, ttl);
    families[i].docs.forEach((l) => add(l.data().protectedPersonId, ttl));
  });
  return result;
}

/**
 * One person's retention: their own paid plan, else the longest plan of a guardian
 * who pays for them, else the free plan (same rule as paidRetentionByUser).
 * Cached per instance for a few minutes: it is read on write paths. Each instance has
 * its own cache, so a plan change on one instance is announced to the others through
 * `users/{uid}.retentionChangedAt` (stamped by retentionRecompute.ts for the payer and
 * everyone their plan covers): a cached answer computed before that stamp is dropped.
 * That costs one document read per cache hit — the plan's queries only on a miss.
 */
export const RETENTION_CACHE_MS = 10 * 60_000;
const retentionCache = new Map<string, { at: number; ttl: Retention }>();

/** When this person's retention last changed (ms), or null. Unreadable = unchanged (the cache's own expiry still applies). */
async function retentionChangedAtOf(uid: string): Promise<number | null> {
  try {
    const v = (await db.collection("users").doc(uid).get()).data()?.retentionChangedAt;
    return typeof v?.toMillis === "function" ? v.toMillis() : null;
  } catch (error) {
    console.warn("[Retention] retentionChangedAt not readable:", (error as Error).message);
    return null;
  }
}

export async function retentionOfUser(uid: string, now = Date.now()): Promise<Retention> {
  const hit = retentionCache.get(uid);
  if (hit && now - hit.at < RETENTION_CACHE_MS) {
    const changedAt = await retentionChangedAtOf(uid);
    if (changedAt === null || changedAt < hit.at) return hit.ttl;
    retentionCache.delete(uid); // the plan changed after this answer was worked out
  }
  // `at` = before the plan is read: a change stamped while we read makes this entry stale
  const startedAt = now;
  const links = await db.collection("guardian_links")
    .where("protectedPersonId", "==", uid).where("status", "==", "active").get();
  const payers = [uid, ...links.docs.map((l) => l.data().guardianId).filter((g): g is string => typeof g === "string")];
  const subs = await db.getAll(...[...new Set(payers)].map((id) => db.collection("subscriptions").doc(id)));
  let ttl: Retention | null = null;
  for (const sub of subs) {
    const plan = sub.exists ? paidPlanOf(sub.data() ?? {}) : null;
    if (plan) ttl = ttl ? longer(ttl, PLANS[plan.planId].ttlDays) : PLANS[plan.planId].ttlDays;
  }
  const result = ttl ?? PLANS.free.ttlDays;
  if (retentionCache.size > 5_000) retentionCache.clear();
  retentionCache.set(uid, { at: startedAt, ttl: result });
  return result;
}

/**
 * Tell every instance this person's retention changed (their plan, or a payer's
 * plan that covers them): cached answers from before now are dropped. Never throws;
 * an account without a user document has nothing cached worth fixing.
 */
export async function markRetentionChanged(uid: string): Promise<void> {
  forgetRetentionOf(uid);
  await db.collection("users").doc(uid).update({ retentionChangedAt: admin.firestore.Timestamp.now() })
    .catch((error) => {
      if ((error as { code?: unknown })?.code !== 5) console.warn(`[Retention] retentionChangedAt of ${uid} not stamped:`, error);
    });
}

/** Drop one person's cached retention (their plan just changed); no uid = everyone. */
export function forgetRetentionOf(uid?: string): void {
  if (uid === undefined) retentionCache.clear();
  else retentionCache.delete(uid);
}

export function __clearRetentionCacheForTests(): void {
  forgetRetentionOf();
}

/** Firestore TTL field on retention-bound docs (deployer enables a TTL policy on it). */
export const EXPIRE_AT_FIELD = "expireAt";

/**
 * `{ expireAt }` for a new doc owned by `uid` that follows `kind` retention, from the
 * owner's plan when it is written; `{}` when that plan keeps it (paid check-in
 * history) or the plan cannot be read. Docs without expireAt are still removed by
 * the nightly sweep (applyFirestoreRetention), which also applies a later downgrade.
 */
export async function retentionFields(uid: string, kind: keyof Retention, atMs = Date.now())
  : Promise<{ expireAt?: FirebaseFirestore.Timestamp }> {
  try {
    const days = (await retentionOfUser(uid))[kind];
    return days === -1 ? {} : { [EXPIRE_AT_FIELD]: admin.firestore.Timestamp.fromMillis(atMs + days * DAY_MS) };
  } catch (error) {
    console.warn("[Retention] plan lookup failed, no expireAt:", error);
    return {};
  }
}

const TABLE_FIELD: Record<PersonalTable, keyof Retention> = {
  location_reports: "location", heartbeat_signals: "heartbeat", checkins: "checkin",
};

export interface RetentionPlan {
  table: PersonalTable;
  days: number;
  /** Delete rows of exactly these users (paid buckets)… */
  onlyUsers?: string[];
  /** …or of everyone except these (the free bucket). */
  exceptUsers?: string[];
}

/** One DELETE per table and retention length. Pure, so it can be unit-tested. */
export function retentionPlan(paid: Map<string, Retention>): RetentionPlan[] {
  const plans: RetentionPlan[] = [];
  for (const table of BIGQUERY_PERSONAL_TABLES) {
    const field = TABLE_FIELD[table];
    const buckets = new Map<number, string[]>();
    for (const [uid, ttl] of paid) {
      const days = ttl[field];
      if (!buckets.has(days)) buckets.set(days, []);
      buckets.get(days)!.push(uid);
    }
    plans.push({ table, days: PLANS.free.ttlDays[field], exceptUsers: [...paid.keys()] });
    for (const [days, users] of buckets) {
      if (days !== -1) plans.push({ table, days, onlyUsers: users });
    }
  }
  return plans.filter((p) => p.days !== -1);
}

export interface EvidenceHold { protectedPersonId: string; start: Date; end: Date }

function holdClause(holds: EvidenceHold[], params: Record<string, unknown>): string {
  return holds.map((h, i) => {
    params[`hold_uid_${i}`] = h.protectedPersonId;
    params[`hold_start_${i}`] = h.start.toISOString();
    params[`hold_end_${i}`] = h.end.toISOString();
    return ` AND NOT (user_id = @hold_uid_${i} AND timestamp BETWEEN @hold_start_${i} AND @hold_end_${i})`;
  }).join("");
}

/** Apply per-plan retention to BigQuery. Rows under an active evidence hold are kept. */
export async function applyBigQueryRetention(holds: EvidenceHold[]): Promise<void> {
  const plans = retentionPlan(await paidRetentionByUser());
  for (const p of plans) {
    const params: Record<string, unknown> = {
      cutoff: new Date(Date.now() - p.days * 86400_000).toISOString(),
    };
    const types: Record<string, string[]> = {};
    let users = "";
    if (p.onlyUsers) {
      params.users = p.onlyUsers; types.users = ["STRING"];
      users = " AND user_id IN UNNEST(@users)";
    } else if (p.exceptUsers && p.exceptUsers.length > 0) {
      params.users = p.exceptUsers; types.users = ["STRING"];
      users = " AND user_id NOT IN UNNEST(@users)";
    }
    const query = "DELETE FROM " + tableRef(p.table) + " WHERE timestamp < @cutoff" + users + holdClause(holds, params);
    try {
      const [job] = await bigquery.createQueryJob({ query, params, types: types as never });
      await job.getQueryResults();
      console.log(`[Retention] ${p.table}: ${p.days}d for ${p.onlyUsers ? p.onlyUsers.length + " paid users" : "free plan"}`);
    } catch (error) {
      console.error(`[Retention] ${p.table} ${p.days}d failed:`, error);
    }
  }
}

const DAY_MS = 86400_000;

/** Server-only bookkeeping: where the last bounded sweep of each collection stopped. */
export const RETENTION_CURSORS = "retention_cursors";

export interface SweepOptions {
  collection: string;
  /** Timestamp field the sweep orders by (ascending). */
  field: string;
  /** Only docs with `field` earlier than this (ms) are looked at. */
  olderThan: number;
  /** Delete this doc? Gets its data and the field's time in ms. */
  expired: (data: FirebaseFirestore.DocumentData, atMs: number) => boolean;
  /** Also delete subcollections (trips/{id}/points). */
  recursive?: boolean;
  pageSize?: number;
  /** Most docs one run may read; the next run continues where this one stopped. */
  maxScan?: number;
  /** Stop (and save the cursor) at this time (ms); the next run continues from there. */
  deadlineMs?: number;
  clock?: () => number;
}

/** Default read cap of one collection's sweep (the time budget usually stops it first) */
export const SWEEP_MAX_SCAN = 200_000;

const millisOf = (v: unknown): number => {
  const t = v as { toMillis?: () => number } | Date | null | undefined;
  if (t instanceof Date) return t.getTime();
  return typeof t?.toMillis === "function" ? t.toMillis() : 0;
};

/**
 * Delete expired docs, oldest first, a page at a time. Docs kept on purpose (a paid
 * plan's longer history) never block the ones behind them: the sweep pages past them
 * instead of re-reading the same first page every night, and a run that hits its read
 * budget saves a cursor so the next run continues from there (then starts over).
 */
export async function sweepExpired(o: SweepOptions): Promise<{ scanned: number; removed: number; complete: boolean }> {
  const pageSize = o.pageSize ?? 500;
  const maxScan = o.maxScan ?? SWEEP_MAX_SCAN;
  const clock = o.clock ?? Date.now;
  const cursorRef = db.collection(RETENTION_CURSORS).doc(o.collection);
  const saved = (await cursorRef.get()).data()?.after;
  let after: unknown = saved && millisOf(saved) < o.olderThan ? saved : undefined;
  let scanned = 0;
  let removed = 0;

  for (;;) {
    let q = db.collection(o.collection)
      .where(o.field, "<", admin.firestore.Timestamp.fromMillis(o.olderThan))
      .orderBy(o.field)
      .limit(pageSize);
    if (after !== undefined) q = q.startAfter(after);
    const page = await q.get();
    scanned += page.size;
    const expired = page.docs.filter((d) => o.expired(d.data(), millisOf(d.get(o.field))));
    if (o.recursive) {
      for (const d of expired) await db.recursiveDelete(d.ref);
    } else {
      for (let i = 0; i < expired.length; i += 400) {
        const batch = db.batch();
        expired.slice(i, i + 400).forEach((d) => batch.delete(d.ref));
        await batch.commit();
      }
    }
    removed += expired.length;

    if (page.size < pageSize) {
      // Reached the cutoff: the next run starts from the oldest doc again
      if (saved !== undefined) await cursorRef.delete();
      return { scanned, removed, complete: true };
    }
    after = page.docs[page.docs.length - 1].get(o.field);
    if (scanned >= maxScan || (o.deadlineMs !== undefined && clock() >= o.deadlineMs)) {
      await cursorRef.set({ after, updatedAt: admin.firestore.Timestamp.now() });
      return { scanned, removed, complete: false };
    }
  }
}

type RetentionOf = (uid: string) => Retention;

async function retentionLookup(): Promise<RetentionOf> {
  const paid = await paidRetentionByUser();
  return (uid: string) => paid.get(uid) ?? PLANS.free.ttlDays;
}

/** Delete docs older than the owner's retention for `kind` (-1 = keep). */
function sweepByPlan(retentionFor: RetentionOf, now: number, kind: keyof Retention,
  collection: string, field: string, extra: Partial<SweepOptions> = {}) {
  return sweepExpired({
    collection, field,
    olderThan: now - PLANS.free.ttlDays[kind] * DAY_MS,
    expired: (data, at) => {
      const days = retentionFor(data.userId)[kind];
      return days !== -1 && at < now - days * DAY_MS;
    },
    ...extra,
  });
}

/** Time the nightly Firestore retention steps may take (ttlCleanup runs 540 s in all) */
export const FIRESTORE_RETENTION_BUDGET_MS = 180_000;
export const PLACE_VISIT_RETENTION_BUDGET_MS = 40_000;
export const OPERATIONAL_LOG_BUDGET_MS = 40_000;

/**
 * Split a time budget between collections, each swept on its own (one failing or
 * slow collection never starves the others): each gets an equal share of what is
 * left when it starts, so time a quick one leaves over goes to the next.
 */
async function sweepEach<T>(items: T[], budgetMs: number, clock: () => number,
  sweep: (item: T, deadlineMs: number) => Promise<void>): Promise<void> {
  const end = clock() + budgetMs;
  for (const [i, item] of items.entries()) {
    const left = end - clock();
    if (left <= 0) {
      console.warn(`[Retention] no time left for ${items.length - i} collection(s); next run continues`);
      return;
    }
    await sweep(item, clock() + left / (items.length - i));
  }
}

/**
 * Firestore copies of history, per plan (same lengths as BigQuery and the policy):
 *  - check-in retention: check-ins, arrival reports and the timeline (place names);
 *  - location retention: trips (manual and automatic, with their points) and
 *    safety events (falls and crashes, with where they happened).
 * The fallback for docs without expireAt (Firestore TTL removes the rest); each
 * collection is paged on its own share of the budget and continues next night.
 */
export async function applyFirestoreRetention(now = Date.now(), budgetMs = FIRESTORE_RETENTION_BUDGET_MS,
  clock: () => number = Date.now): Promise<Record<string, number>> {
  const retentionFor = await retentionLookup();
  const removed: Record<string, number> = {};
  const collections: [string, keyof Retention, string, Partial<SweepOptions>][] = [
    ["checkins", "checkin", "timestamp", {}],
    ["arrival_reports", "checkin", "timestamp", {}],
    ["timeline_entries", "checkin", "timestamp", {}],
    ["trips", "location", "startTime", { recursive: true, maxScan: 20_000 }],
    ["safety_events", "location", "detectedAt", {}],
  ];
  await sweepEach(collections, budgetMs, clock, async ([name, kind, field, extra], deadlineMs) => {
    try {
      removed[name] = (await sweepByPlan(retentionFor, now, kind, name, field, { deadlineMs, clock, ...extra })).removed;
    } catch (error) {
      // One collection failing must not stop the others
      console.error(`[Retention] ${name} failed:`, error);
    }
  });
  console.log("[Retention] Firestore removed: " +
    Object.entries(removed).map(([k, v]) => `${v} ${k}`).join(", "));
  return removed;
}

/**
 * Places stayed (automatic trips) follow location retention like trips, by arrival
 * time: free 7 days; paid plans longer, for the subscriber and the people they look after.
 */
export async function applyPlaceVisitRetention(now = Date.now(), budgetMs = PLACE_VISIT_RETENTION_BUDGET_MS,
  clock: () => number = Date.now): Promise<number> {
  const retentionFor = await retentionLookup();
  const { removed } = await sweepByPlan(retentionFor, now, "location", "place_visits", "arrivalTime",
    { deadlineMs: clock() + budgetMs, clock });
  console.log(`[Retention] Firestore: ${removed} place visits removed`);
  return removed;
}

/**
 * Service logs that hold phone numbers, names or device details. They only serve
 * delivery, billing and debugging, so they are kept a fixed time on every plan.
 */
export const OPERATIONAL_LOG_TTL_DAYS = {
  sms_delivery_log: 30,   // Twilio delivery status (recipient's number)
  voice_calls: 30,        // SOS call status (person's name); SOS itself closes within 24 h
  crash_reports: 90,      // app crash reports
  geocoding_cache: 30,    // coordinates -> address (stale for lookups after 30 days anyway)
} as const;

const OPERATIONAL_LOG_FIELD: Record<keyof typeof OPERATIONAL_LOG_TTL_DAYS, string> = {
  sms_delivery_log: "timestamp", voice_calls: "createdAt", crash_reports: "receivedAt", geocoding_cache: "cachedAt",
};

export async function cleanupOperationalLogs(now = Date.now(), budgetMs = OPERATIONAL_LOG_BUDGET_MS,
  clock: () => number = Date.now): Promise<Record<string, number>> {
  const removed: Record<string, number> = {};
  await sweepEach(Object.entries(OPERATIONAL_LOG_TTL_DAYS), budgetMs, clock, async ([collection, days], deadlineMs) => {
    try {
      const { removed: n } = await sweepExpired({
        collection,
        field: OPERATIONAL_LOG_FIELD[collection as keyof typeof OPERATIONAL_LOG_TTL_DAYS],
        olderThan: now - days * DAY_MS,
        expired: () => true,
        deadlineMs,
        clock,
      });
      removed[collection] = n;
    } catch (error) {
      console.error(`[Retention] ${collection} failed:`, error);
    }
  });
  return removed;
}

/**
 * Crew caution spots (place + note), across all crews. Uses the collection-group
 * index (firestore.indexes.json fieldOverrides); until that is deployed, it walks
 * the crews one by one.
 */
async function cautionsWhere(field: string, op: FirebaseFirestore.WhereFilterOp, value: unknown)
  : Promise<FirebaseFirestore.QueryDocumentSnapshot[]> {
  try {
    return (await db.collectionGroup("cautions").where(field, op, value).get()).docs;
  } catch (error) {
    const e = error as { code?: number; message?: string };
    if (e.code !== 9 && !/FAILED_PRECONDITION|index/i.test(e.message ?? "")) throw error;
    const crews = await db.collection("crews").get();
    const out: FirebaseFirestore.QueryDocumentSnapshot[] = [];
    for (const crew of crews.docs) {
      out.push(...(await crew.ref.collection("cautions").where(field, op, value).get()).docs);
    }
    return out;
  }
}

/** Caution spots fade from the map after 12 h; delete them a day after that. */
export async function cleanupExpiredCautions(now = Date.now()): Promise<number> {
  const old = await cautionsWhere("expiresAt", "<", admin.firestore.Timestamp.fromMillis(now - DAY_MS));
  for (let i = 0; i < old.length; i += 400) {
    const batch = db.batch();
    old.slice(i, i + 400).forEach((d) => batch.delete(d.ref));
    await batch.commit();
  }
  return old.length;
}

/** "Please turn on automatic trips" requests only rate-limit asking again: kept 30 days. */
export const AUTO_TRIP_REQUEST_TTL_DAYS = 30;

export async function cleanupAutoTripRequests(now = Date.now()): Promise<number> {
  const old = await db.collection("auto_trip_requests")
    .where("requestedAt", "<", admin.firestore.Timestamp.fromMillis(now - AUTO_TRIP_REQUEST_TTL_DAYS * 86400_000))
    .limit(400).get();
  if (old.empty) return 0;
  const batch = db.batch();
  old.docs.forEach((doc) => batch.delete(doc.ref));
  await batch.commit();
  return old.size;
}

// MARK: - Erasure

/**
 * Rows still in BigQuery's streaming buffer (written in the last ~90 minutes) can't be
 * deleted yet; those deletions are queued and retried by the daily cleanup.
 */
export async function deleteBigQueryRows(uid: string): Promise<boolean> {
  let complete = true;
  for (const table of BIGQUERY_PERSONAL_TABLES) {
    try {
      const [job] = await bigquery.createQueryJob({
        query: "DELETE FROM " + tableRef(table) + " WHERE user_id = @uid",
        params: { uid },
      });
      await job.getQueryResults();
    } catch (error) {
      complete = false;
      console.warn(`[Erase] ${table} for ${uid} deferred:`, (error as Error).message);
    }
  }
  if (!complete) {
    await db.collection("pending_deletions").doc(uid).set({
      uid, createdAt: admin.firestore.Timestamp.now(), attempts: 0,
    });
  }
  return complete;
}

/** Retry queued BigQuery erasures (daily). */
export async function processPendingDeletions(): Promise<number> {
  const pending = await db.collection("pending_deletions").limit(200).get();
  let done = 0;
  for (const doc of pending.docs) {
    if (await deleteBigQueryRows(doc.id)) {
      await doc.ref.delete();
      done++;
    } else {
      await doc.ref.update({ attempts: admin.firestore.FieldValue.increment(1) });
    }
  }
  return done;
}

async function deleteWhere(query: FirebaseFirestore.Query): Promise<number> {
  const snap = await query.get();
  for (const doc of snap.docs) await db.recursiveDelete(doc.ref);
  return snap.size;
}

/**
 * Delete someone's comments on family posts. Each post also keeps a copy of its newest
 * comments for the feed; that copy is dropped, so the feed reads the (now cleaned)
 * comments themselves for those posts.
 */
async function eraseComments(uid: string): Promise<number> {
  const snap = await db.collectionGroup("comments").where("authorId", "==", uid).get();
  const posts = new Map<string, FirebaseFirestore.DocumentReference>();
  for (const doc of snap.docs) {
    const post = doc.ref.parent.parent;
    if (post) posts.set(post.path, post);
  }
  await Promise.all([...posts.values()].map((post) =>
    post.update({ recentComments: admin.firestore.FieldValue.delete() }).catch(() => undefined)));
  await Promise.all(snap.docs.map((doc) => db.recursiveDelete(doc.ref)));
  return snap.size;
}

/**
 * Playbacks of other people's recordings: each left an access_log entry (uid + name)
 * and plays.{uid}.name on the recording. The owner keeps that a recording was played
 * and how often; the deleted person's id and name go.
 */
async function anonymizePlays(uid: string): Promise<number> {
  const log = await db.collectionGroup("access_log").where("uid", "==", uid).get();
  const recordings = new Map<string, FirebaseFirestore.DocumentReference>();
  for (const doc of log.docs) {
    const rec = doc.ref.parent.parent;
    if (rec) recordings.set(rec.path, rec);
  }
  await Promise.all(log.docs.map((d) => d.ref.update({ uid: null, name: null }).catch(() => undefined)));
  await Promise.all([...recordings.values()].map((rec) =>
    rec.update({ [`plays.${uid}.name`]: null }).catch(() => undefined)));
  return log.size;
}

/** Firestore `in` takes at most 30 values. */
async function deleteWhereIn(collection: string, field: string, values: string[]): Promise<number> {
  let n = 0;
  for (let i = 0; i < values.length; i += 30) {
    n += await deleteWhere(db.collection(collection).where(field, "in", values.slice(i, i + 30)));
  }
  return n;
}

/** Storage files under a prefix; a missing bucket or permission error must not stop the erasure. */
async function deleteStoragePrefix(prefix: string): Promise<void> {
  try {
    await admin.storage().bucket().deleteFiles({ prefix });
  } catch (error) {
    console.warn(`[Erase] storage ${prefix}:`, (error as Error).message);
  }
}

/**
 * Erase everything stored about this person. Kept on purpose (and said so in the policy):
 * consent_audit (legal record of consent). evidence_holds would also be kept, but no
 * code creates holds yet, so nothing is held back today.
 */
export async function eraseAccount(uid: string): Promise<{ bigQueryComplete: boolean }> {
  // Read what other collections are keyed by before the profile and SOS records go
  const profile = (await db.collection("users").doc(uid).get()).data() ?? {};
  // Numbers added to an Apple / Alipay account (auth_identities, deleted below) too
  const linkedPhones = (await db.collection("auth_identities").where("uid", "==", uid).get()).docs
    .map((d) => d.data()).filter((d) => d.provider === "phone").map((d) => d.phone);
  const phones = [...new Set([profile.phone, profile.phoneNumber, ...linkedPhones]
    .filter((p): p is string => typeof p === "string" && p.length > 0))];
  const sosIds = (await db.collection("sos_events").where("protectedPersonId", "==", uid).get()).docs.map((d) => d.id);

  // "On my way to …" notes shared with the crew (services/tripShare.ts)
  if (typeof profile.crewId === "string" && profile.crewId) {
    await deleteWhere(db.collection("crews").doc(profile.crewId).collection("departs").where("userId", "==", uid))
      .catch((error) => console.warn(`[Erase] crew notes of ${uid}:`, (error as Error).message));
  }
  // Leave the crew first: it updates the user doc, which is deleted below (and the
  // crew mates must stop getting this person's shift alerts)
  try {
    await leaveCrew(uid);
  } catch (error) {
    console.warn(`[Erase] leaving the crew for ${uid}:`, (error as Error).message);
  }
  // Nobody keeps watching shifts of, or being watched by, a deleted account
  const watching = await db.collection("users").where("riderWatchers", "array-contains", uid).get();
  await Promise.all(watching.docs.map((d) =>
    d.ref.update({ riderWatchers: admin.firestore.FieldValue.arrayRemove(uid) })));
  // Organizations this person ran keep going without them
  const orgs = await db.collection("organizations").where("adminIds", "array-contains", uid).get();
  await Promise.all(orgs.docs.map((d) =>
    d.ref.update({ adminIds: admin.firestore.FieldValue.arrayRemove(uid) })));

  // Docs keyed by uid; recursiveDelete also removes subcollections
  // (users/{uid}/ble_tags, ble_sightings, timeline).
  const byId = ["users", "subscriptions", "home_timers", "safety_timers", "medical_cards", "selected_hotlines",
    "user_telemetry", "emergency_contacts", "silent_alarm_schedules",
    // An open shift would keep sending "shift overdue" alerts for a deleted person
    "rider_shifts", "user_preferences",
    // A queued expireAt recompute (services/retentionRecompute.ts)
    "retention_recompute"];
  await Promise.all(byId.map((c) => db.recursiveDelete(db.collection(c).doc(uid))));

  await Promise.all([
    deleteWhere(db.collection("device_tokens").where("userId", "==", uid)),
    deleteWhere(db.collection("live_activity_tokens").where("userId", "==", uid)),
    deleteWhere(db.collection("guardian_links").where("guardianId", "==", uid)),
    deleteWhere(db.collection("guardian_links").where("protectedPersonId", "==", uid)),
    deleteWhere(db.collection("duty_schedules").where("guardianId", "==", uid)),
    deleteWhere(db.collection("duty_schedules").where("protectedPersonId", "==", uid)),
    deleteWhere(db.collection("checkins").where("userId", "==", uid)),
    deleteWhere(db.collection("timeline_entries").where("userId", "==", uid)),
    deleteWhere(db.collection("safe_zones").where("userId", "==", uid)),
    deleteWhere(db.collection("arrival_reports").where("userId", "==", uid)),
    deleteWhere(db.collection("itineraries").where("userId", "==", uid)),
    deleteWhere(db.collection("invites").where("createdBy", "==", uid)),
    deleteWhere(db.collection("invites").where("acceptedBy", "==", uid)),
    deleteWhere(db.collection("crash_reports").where("userId", "==", uid)),
    deleteWhere(db.collection("feedback").where("userId", "==", uid)),
    // Share links of this person's location, whoever made them (guardian, SOS escalation)
    deleteWhere(db.collection("evidence_shares").where("createdBy", "==", uid)),
    deleteWhere(db.collection("evidence_shares").where("protectedPersonId", "==", uid)),
    deleteWhere(db.collection("medical_card_shares").where("userId", "==", uid)),
    deleteWhere(db.collection("trips").where("userId", "==", uid)),           // + points
    deleteWhere(db.collection("place_visits").where("userId", "==", uid)),    // places stayed (automatic trips)
    deleteWhere(db.collection("auto_trip_requests").where("guardianId", "==", uid)),
    deleteWhere(db.collection("auto_trip_requests").where("personId", "==", uid)),
    deleteWhere(db.collection("sos_events").where("protectedPersonId", "==", uid)), // + voice_notes
    // SOS calls: to this person as a guardian, and about this person's SOS (their name)
    deleteWhere(db.collection("voice_calls").where("guardianId", "==", uid)),
    deleteWhereIn("voice_calls", "sosEventId", sosIds),
    ...phones.map((phone) => deleteWhere(db.collection("sms_delivery_log").where("to", "==", phone))),
    deleteWhere(db.collection("sos_usage").where("personId", "==", uid)),
    deleteWhere(db.collection("family_posts").where("authorId", "==", uid)), // + comments
    deleteWhere(db.collection(SUBSCRIPTION_OWNERS).where("uid", "==", uid)), // frees the Apple subscription
    deleteWhere(db.collection("auth_identities").where("uid", "==", uid)),   // Apple / Alipay / added phone
    deleteWhere(db.collection("safety_events").where("userId", "==", uid)),   // falls, crashes (place, battery)
    deleteWhere(db.collection("safety_checks").where("personId", "==", uid)),  // "Are you safe?" checks (确认平安)
    deleteWhere(db.collection("safety_checks").where("guardianId", "==", uid)),
    deleteWhere(db.collection("emergency_recordings").where("ownerId", "==", uid)), // + audio_chunks (and keys)
    eraseIncidentReportsOf(uid),                                              // + their audit trail
    deleteWhere(db.collection("insurance_reports").where("protectedPersonId", "==", uid)),
    deleteWhere(db.collection("insurance_reports").where("requestedBy", "==", uid)),
    deleteWhere(db.collection("claim_material_exports").where("userId", "==", uid)),
    deleteWhere(db.collection("org_members").where("userId", "==", uid)),
    deleteWhere(db.collection("org_roll_calls").where("userId", "==", uid)),
    deleteWhere(db.collection("advisory_deliveries").where("userId", "==", uid)), // travel advisories pushed
    // Caution spots left on any crew's map (place + note)
    cautionsWhere("userId", "==", uid).then((docs) => Promise.all(docs.map((d) => d.ref.delete()))),
    // Comments left on other people's family posts (name + text), and the feed's copy
    eraseComments(uid),
    // What they said on someone else's SOS: the voice notes, and the timeline copy of each
    deleteWhere(db.collectionGroup("voice_notes").where("senderId", "==", uid)),
    deleteWhere(db.collection("timeline_entries").where("senderId", "==", uid)),
    // Their name on others' recordings they played (the owner keeps the counts)
    anonymizePlays(uid),
    // Organization alerts they sent stay with the organization, without who sent them
    db.collection("org_alerts").where("sentBy", "==", uid).get().then((snap) =>
      Promise.all(snap.docs.map((d) => d.ref.update({ sentBy: null })))),
  ]);

  // Family photos, and evidence bundles generated about this person (by them or a guardian)
  await deleteStoragePrefix(`family/${uid}/`);
  await deleteStoragePrefix(`${EVIDENCE_PREFIX}${uid}/`);
  // Emergency audio recordings (encrypted chunks)
  await deleteStoragePrefix(`recordings/${uid}/`);
  // Screenshots sent with feedback
  await deleteStoragePrefix(`feedback/${uid}/`);

  return { bigQueryComplete: await deleteBigQueryRows(uid) };
}

// MARK: - Export

const rows = (snap: FirebaseFirestore.QuerySnapshot) => snap.docs.map((d) => ({ id: d.id, ...d.data() }));

async function bigQueryHistory(uid: string, table: PersonalTable): Promise<Record<string, unknown>[]> {
  try {
    const [result] = await bigquery.query({
      query: "SELECT * FROM " + tableRef(table) + " WHERE user_id = @uid ORDER BY timestamp DESC LIMIT 50000",
      params: { uid },
    });
    return result as Record<string, unknown>[];
  } catch (error) {
    console.warn(`[Export] ${table} for ${uid}:`, error);
    return [];
  }
}

/** Everything we hold about this person, as one JSON document. */
export async function exportAccount(uid: string): Promise<Record<string, unknown>> {
  const doc = async (c: string) => {
    const d = await db.collection(c).doc(uid).get();
    return d.exists ? d.data() : null;
  };
  const sub = async (c: string) => rows(await db.collection("users").doc(uid).collection(c).get());
  const where = async (c: string, field: string) => rows(await db.collection(c).where(field, "==", uid).get());

  // Secret tokens (share links) are left out: the file may be shared, the links are live
  const withoutId = (snap: FirebaseFirestore.QuerySnapshot) => snap.docs.map((d) => d.data());

  const [profile, medicalCard, emergencyContacts, homeTimer, silentAlarm, telemetry, hotline,
    subscription, safetyTimer, riderShift, preferences] = await Promise.all(
    ["users", "medical_cards", "emergency_contacts", "home_timers", "silent_alarm_schedules", "user_telemetry", "selected_hotlines",
      "subscriptions", "safety_timers", "rider_shifts", "user_preferences"].map(doc)
  );

  // Comments the person wrote, on their own posts and on family members' posts
  const comments = (await db.collectionGroup("comments").where("authorId", "==", uid).get()).docs
    .map((d) => ({ id: d.id, postId: d.ref.parent.parent?.id ?? null, ...d.data() }));

  const tripsSnap = await db.collection("trips").where("userId", "==", uid).get();
  const trips = await Promise.all(tripsSnap.docs.map(async (t) => ({
    id: t.id, ...t.data(), points: rows(await t.ref.collection("points").get()),
  })));

  const sosSnap = await db.collection("sos_events").where("protectedPersonId", "==", uid).get();
  // The person's own copy: an SOS "ended" with the duress code reads like a real end
  // (see timelinePrivacy.ts); guardians keep the truth
  const sosEvents = await Promise.all(sosSnap.docs.filter((s) => sosShownToSelf(s.data())).map(async (s) => sosEventForSelf({
    id: s.id, ...s.data(), voiceNotes: rows(await s.ref.collection("voice_notes").get()),
    // Every kept point of the SOS's live trail (the document's `trail` is an overview)
    trailPoints: rows(await s.ref.collection("trail").get()),
  })));

  return {
    exportedAt: new Date().toISOString(),
    userId: uid,
    profile, medicalCard, emergencyContacts, homeTimer, silentAlarm,
    lastKnownLocation: telemetryForSelf(telemetry), selectedHotline: hotline,
    guardianLinks: {
      asGuardian: await where("guardian_links", "guardianId"),
      asProtected: await where("guardian_links", "protectedPersonId"),
    },
    dutySchedules: {
      asGuardian: await where("duty_schedules", "guardianId"),
      asProtected: await where("duty_schedules", "protectedPersonId"),
    },
    checkins: await where("checkins", "userId"),
    arrivalReports: await where("arrival_reports", "userId"),
    timeline: (await where("timeline_entries", "userId")).filter(visibleToSelf),
    safeZones: await where("safe_zones", "userId"),
    itineraries: await where("itineraries", "userId"),
    familyPosts: await where("family_posts", "authorId"),
    comments,
    sosEvents,
    trips,
    // Automatic trips: the settings are in profile.autoTrips; rides are in trips (source "auto")
    placeVisits: await where("place_visits", "userId"),
    autoTripRequests: {
      sent: await where("auto_trip_requests", "guardianId"),
      received: await where("auto_trip_requests", "personId"),
    },
    safetyEvents: await where("safety_events", "userId"),
    safetyChecks: {
      aboutMe: (await where("safety_checks", "personId")).map(safetyCheckForSelf),
      askedByMe: await where("safety_checks", "guardianId"),
    },
    // Emergency recordings: what was recorded and when (no key; the audio is played in the app)
    emergencyRecordings: (await db.collection("emergency_recordings").where("ownerId", "==", uid).get()).docs
      .map((d) => {
        const { key: _key, ...rest } = d.data();
        return { id: d.id, ...rest };
      }),
    incidentReports: await incidentReportsFor(uid),
    insuranceReports: {
      aboutMe: await where("insurance_reports", "protectedPersonId"),
      requestedByMe: await where("insurance_reports", "requestedBy"),
    },
    crewCautions: (await cautionsWhere("userId", "==", uid)).map((d) => ({ id: d.id, crewId: d.ref.parent.parent?.id ?? null, ...d.data() })),
    medicalCardShares: withoutId(await db.collection("medical_card_shares").where("userId", "==", uid).get()),
    locationShareLinks: withoutId(await db.collection("evidence_shares").where("protectedPersonId", "==", uid).get()),
    invites: {
      created: await where("invites", "createdBy"),
      accepted: await where("invites", "acceptedBy"),
    },
    subscription, safetyTimer, riderShift, preferences,
    signInMethods: await where("auth_identities", "uid"),   // Apple / Alipay / added phone
    sosUsage: await where("sos_usage", "personId"),
    crashReports: await where("crash_reports", "userId"),
    // What they wrote in Settings → Feedback (screenshot by its storage path)
    feedback: await where("feedback", "userId"),
    // Travel advisories pushed to the person (which advisory, country, when, outcome)
    advisoryDeliveries: await where("advisory_deliveries", "userId"),
    bluetoothTags: await sub("ble_tags"),
    bluetoothSightings: await sub("ble_sightings"),
    locationHistory: await bigQueryHistory(uid, "location_reports"),
    heartbeatHistory: await bigQueryHistory(uid, "heartbeat_signals"),
    checkinHistory: await bigQueryHistory(uid, "checkins"),
    deviceTokenCount: (await db.collection("device_tokens").where("userId", "==", uid).get()).size,
  };
}
