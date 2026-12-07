/**
 * Travel safety advisories: who is in the country, and pushing them once.
 *
 * Where a person is: user_telemetry/{uid}.currentCountry — written by the location
 * report only when the country changes (routes/telemetry.ts), from the reverse
 * geocoding the report already does (services/geocoding.ts countryCodeAt: no extra
 * Google call). currentCountryAt is when it last changed.
 *
 * Fan-out (a country can hold thousands of users):
 *  - travel_advisories/{id} created → triggers/advisoryFanout.ts → startAdvisoryFanout
 *  - startAdvisoryFanout hands page 0 of every country to the fanOutAdvisoryPage
 *    Cloud Tasks queue (src/tasks); each page task reads ADVISORY_PAGE users
 *    (where currentCountry == XX, ordered by document id, after the previous page's
 *    last id), pushes them, records its progress (fanout.progressAt and the next
 *    page in fanout.cursors.XX), then queues the next page. In tests / the emulator,
 *    or when an enqueue THROWS, the next page runs inline (services/taskDispatch.ts).
 *    A task that is enqueued but can never run (e.g. run.invoker missing on
 *    fanoutadvisorypage: every attempt 403s) is dropped by Cloud Tasks after 5
 *    attempts — then the backstop below picks the fan-out up.
 *  - backstop (runAdvisoryBackstop, every 5 minutes from scheduled/heartbeatCheck.ts):
 *    a fan-out still "running" with no page finished for FANOUT_STALL_MS is resumed
 *    inline from its cursors; a delivery claim still "pending" after CLAIM_STALE_MS
 *    (push crashed between claim and send) is taken over and pushed.
 *  - once per person: advisory_deliveries/{advisoryId}_{uid} is created (create()
 *    fails if it exists) BEFORE the push; whoever creates it pushes, then marks it
 *    "sent" (or "failed": the push service refused). A retried page, a duplicate
 *    task, and the arrival path below therefore never push the same advisory to the
 *    same person twice. A claim left "pending" (crash between claim and push) is
 *    taken over once it is CLAIM_STALE_MS old, at most CLAIM_MAX_ATTEMPTS times in
 *    all; a "sent" claim is never pushed again.
 *  - someone who arrives in a country later is pushed its active advisories when
 *    their currentCountry changes: the location report queues an arrival task on the
 *    same queue (queueArrivalDelivery) before it records the new country.
 *
 * Skipped: users who turned notificationPrefs.advisoryAlerts off (default on), whose
 * last fix is older than PRESENCE_MAX_AGE_MS (no longer reporting: probably not
 * there), deleted accounts, and bot accounts (synthbot-*) unless the advisory is
 * itself synthetic. The app has no quiet hours; severity sets the interruption
 * level instead (info = passive, warning = active, critical = time-sensitive).
 */
import * as admin from "firebase-admin";
import { getDocsById } from "./batchRead";
import { mapLimit, TtlCache } from "./concurrency";
import { sendPushToUser } from "./push";
import { isSyntheticUid } from "./synthetic";
import { dispatch } from "./taskDispatch";
import {
  advisoryInterruptionLevel, advisoryLang, advisoryView, AdvisoryView, compareAdvisories, isAdvisoryActive,
  pickLocalized, pushBody,
} from "./advisoryModel";

const db = () => admin.firestore();

export const ADVISORIES = "travel_advisories";
export const ADVISORY_DELIVERIES = "advisory_deliveries";
export const ADVISORY_PAGE = 200;
export const ADVISORY_PUSH_PARALLELISM = 20;
/** Someone whose phone last reported this long ago is not counted as "in" the country */
export const PRESENCE_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
/** Delivery records are kept this long after the advisory expires (Firestore TTL on expireAt) */
export const DELIVERY_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/** A delivery claim still "pending" this long after it was made is taken to be a push that crashed */
export const CLAIM_STALE_MS = 10 * 60 * 1000;
/** A claim is tried this many times in all; after that it is marked "failed" */
export const CLAIM_MAX_ATTEMPTS = 3;
/** A "running" fan-out with no page finished for this long is resumed by the backstop */
export const FANOUT_STALL_MS = 15 * 60 * 1000;
/** The backstop resumes one fan-out at most this many times, then marks it "failed" */
export const FANOUT_MAX_RECOVERIES = 12;
/** Arrival tasks of one person for one country are de-duplicated within this window */
export const ARRIVAL_TASK_WINDOW_MS = 10 * 60 * 1000;

export const deliveryId = (advisoryId: string, userId: string) => `${advisoryId}_${userId}`;

const millisOf = (v: unknown): number | null => {
  const t = v as { toMillis?: () => number } | null | undefined;
  return typeof t?.toMillis === "function" ? t.toMillis() : null;
};

/** Advisories for a country, per instance for a minute (GET /v1/advisories is on every home screen) */
const byCountryCache = new TtlCache<{ id: string; data: Record<string, unknown> }[]>(60 * 1000, 500);

/** Tests only */
export function __clearAdvisoryCache(): void {
  byCountryCache.clear();
}

/**
 * Active advisories for one country (raw docs), most severe / newest first.
 * `fresh`: read Firestore even if this instance cached the country (and refresh the
 * cache) — for the arrival push, which happens once per country change: a list cached
 * in the minute before a new advisory was created would otherwise make the arrival
 * push nothing, and the person, now recorded as in the country, would never get it.
 */
export async function activeAdvisoryDocs(
  country: string, nowMs: number = Date.now(), opts: { fresh?: boolean } = {},
): Promise<{ id: string; data: Record<string, unknown> }[]> {
  const code = country.toUpperCase();
  let docs = opts.fresh ? undefined : byCountryCache.get(code);
  if (!docs) {
    const snap = await db().collection("travel_advisories")
      .where("countries", "array-contains", code)
      .where("expiresAt", ">", admin.firestore.Timestamp.fromMillis(nowMs))
      .orderBy("expiresAt", "asc")
      .limit(50)
      .get();
    docs = snap.docs.map((d) => ({ id: d.id, data: d.data() as Record<string, unknown> }));
    byCountryCache.set(code, docs);
  }
  return docs.filter((d) => isAdvisoryActive(d.data, nowMs));
}

/** API: active advisories for a country, localised */
export async function activeAdvisories(country: string, lang: unknown, nowMs: number = Date.now()): Promise<AdvisoryView[]> {
  const l = advisoryLang(lang);
  return (await activeAdvisoryDocs(country, nowMs)).map((d) => advisoryView(d.id, d.data, l, nowMs)).sort(compareAdvisories);
}

/** The freshest country we know the person is in (null: unknown) */
/**
 * Where someone is now (user_telemetry.currentCountry). With `nowMs`: null as well
 * when their last location (fixAt, else locationTimestamp, else when the country was
 * set) is older than PRESENCE_MAX_AGE_MS or unknown — a country left long ago.
 */
export function currentCountryOf(telemetry: Record<string, unknown> | undefined, nowMs?: number): string | null {
  const c = telemetry?.currentCountry;
  if (typeof c !== "string" || !/^[A-Z]{2}$/.test(c)) return null;
  if (nowMs === undefined) return c;
  const lastSeenMs = millisOf(telemetry?.fixAt) ?? millisOf(telemetry?.locationTimestamp) ?? millisOf(telemetry?.currentCountryAt);
  return lastSeenMs !== null && nowMs - lastSeenMs <= PRESENCE_MAX_AGE_MS ? c : null;
}

interface Recipient {
  userId: string;
  /** Last fix time (ms); null = unknown */
  lastSeenMs: number | null;
}

/** Firestore's ALREADY_EXISTS (gRPC status 6) */
const alreadyExists = (error: unknown) => (error as { code?: unknown } | null)?.code === 6;

/**
 * Some claims could not be made (Firestore error other than "already claimed"):
 * those people were not pushed. Thrown after everyone else was handled, so the page
 * task is retried; the claims of everyone already pushed keep the retry from pushing
 * them again.
 */
export class AdvisoryClaimError extends Error {
  constructor(readonly sent: number, readonly failed: number, readonly firstError: unknown) {
    super(`${failed} advisory claim(s) failed: ${(firstError as Error)?.message ?? firstError}`);
    this.name = "AdvisoryClaimError";
  }
}

/**
 * Claim the push of one advisory to one person. true: this caller pushes. A claim
 * that exists is skipped — unless it is still "pending" CLAIM_STALE_MS after it was
 * made (the push crashed in between), then it is taken over in a transaction (one
 * taker), up to CLAIM_MAX_ATTEMPTS attempts in all. Errors other than "exists" throw.
 */
async function claimDelivery(
  ref: admin.firestore.DocumentReference, fields: Record<string, unknown>, nowMs: number,
): Promise<boolean> {
  try {
    await ref.create({ ...fields, status: "pending", attempts: 1, claimedAt: admin.firestore.Timestamp.fromMillis(nowMs) });
    return true;
  } catch (error) {
    if (!alreadyExists(error)) throw error;
  }
  return db().runTransaction(async (t) => {
    const data = (await t.get(ref)).data();
    if (!data || data.status !== "pending") return false; // sent, failed, or gone
    const claimedMs = millisOf(data.claimedAt);
    if (claimedMs !== null && nowMs - claimedMs < CLAIM_STALE_MS) return false; // being pushed right now
    const attempts = typeof data.attempts === "number" ? data.attempts : 1;
    if (attempts >= CLAIM_MAX_ATTEMPTS) {
      t.update(ref, { status: "failed", failedReason: "stale_pending" });
      return false;
    }
    t.update(ref, { claimedAt: admin.firestore.Timestamp.fromMillis(nowMs), attempts: attempts + 1 });
    return true;
  });
}

/**
 * Push one advisory to these people, each at most once ever. Returns how many were
 * pushed by this call. A failed push of one person never stops the others; a claim
 * that could not be written throws AdvisoryClaimError once everyone else is done.
 * `country`: the country the push is about (the page's / arrival's country; default
 * the advisory's first).
 */
export async function deliverAdvisory(
  advisoryId: string, advisory: Record<string, unknown>, recipients: Recipient[], nowMs: number = Date.now(),
  country?: string,
): Promise<number> {
  if (!isAdvisoryActive(advisory, nowMs) || advisory.notify === false) return 0;
  const synthetic = advisory.synthetic === true;
  const eligible = recipients.filter((r) =>
    isSyntheticUid(r.userId) === synthetic &&
    (r.lastSeenMs === null || nowMs - r.lastSeenMs <= PRESENCE_MAX_AGE_MS));
  if (eligible.length === 0) return 0;

  const users = await getDocsById("users", eligible.map((r) => r.userId));
  const wanted = eligible.filter((r) => {
    const user = users.get(r.userId);
    return user && user.notificationPrefs?.advisoryAlerts !== false;
  });
  if (wanted.length === 0) return 0;

  const pushCountry = country && /^[A-Z]{2}$/.test(country)
    ? country
    : (Array.isArray(advisory.countries) ? String(advisory.countries[0] ?? "") : "");
  const expireAt = admin.firestore.Timestamp.fromMillis((millisOf(advisory.expiresAt) ?? nowMs) + DELIVERY_RETENTION_MS);
  const claimErrors: unknown[] = [];
  const results = await mapLimit(wanted, ADVISORY_PUSH_PARALLELISM, async (r) => {
    const ref = db().collection(ADVISORY_DELIVERIES).doc(deliveryId(advisoryId, r.userId));
    try {
      // The claim: only one caller ever pushes
      if (!await claimDelivery(ref, { advisoryId, userId: r.userId, country: pushCountry, expireAt }, nowMs)) return false;
    } catch (error) {
      claimErrors.push(error);
      return false;
    }
    const lang = advisoryLang(users.get(r.userId)?.locale);
    const title = pickLocalized(advisory.title as Record<string, unknown>, lang);
    const body = pushBody(pickLocalized(advisory.body as Record<string, unknown>, lang));
    let ok = false;
    try {
      const result = await sendPushToUser(r.userId, {
        notification: { title, body },
        priority: advisory.severity === "critical" ? 10 : 5,
        aps: {
          sound: advisory.severity === "info" ? undefined : "default",
          "interruption-level": advisoryInterruptionLevel(advisory.severity),
          category: "TRAVEL_ADVISORY",
          "thread-id": `advisory-${pushCountry}`,
        },
        data: { action: "travel_advisory", advisoryId, country: pushCountry },
      }, "travel advisory");
      ok = !result.allFailed;
    } catch (error) {
      console.error(`[Advisory] push ${advisoryId} to ${r.userId} failed:`, error);
    }
    await ref.update({ status: ok ? "sent" : "failed", sentAt: admin.firestore.Timestamp.now() })
      .catch((e) => console.warn(`[Advisory] delivery ${ref.id} not updated:`, (e as Error).message));
    return ok;
  });
  const sent = results.filter(Boolean).length;
  if (claimErrors.length) throw new AdvisoryClaimError(sent, claimErrors.length, claimErrors[0]);
  return sent;
}

export interface AdvisoryPageTask {
  advisoryId: string;
  country: string;
  /** Last user_telemetry id of the previous page (null: first page) */
  after: string | null;
  page: number;
}

/** One person just arrived in a country: push them its active advisories (same queue) */
export interface AdvisoryArrivalTask {
  kind: "arrival";
  userId: string;
  country: string;
}

export type AdvisoryTask = AdvisoryPageTask | AdvisoryArrivalTask;

const isArrivalTask = (task: AdvisoryTask): task is AdvisoryArrivalTask =>
  (task as AdvisoryArrivalTask).kind === "arrival";

/** The fanOutAdvisoryPage queue's handler: a page of a fan-out, or one arrival. Throws to be retried. */
export async function runAdvisoryTask(task: AdvisoryTask, nowMs: number = Date.now()): Promise<number> {
  if (isArrivalTask(task)) return deliverArrival(task.userId, task.country, nowMs);
  return runAdvisoryPage(task, nowMs);
}

/** First page of every country of a new advisory (the create trigger). */
export async function startAdvisoryFanout(advisoryId: string, nowMs: number = Date.now()): Promise<void> {
  const ref = db().collection(ADVISORIES).doc(advisoryId);
  const snap = await ref.get();
  const advisory = snap.data();
  if (!advisory) return;
  const status = advisory.fanout?.status;
  if (status && status !== "pending" && status !== "running") return; // a retried trigger (done / skipped / stopped / failed)
  if (!isAdvisoryActive(advisory, nowMs) || advisory.notify === false) {
    await ref.set({ fanout: { status: "skipped", finishedAt: admin.firestore.Timestamp.now() } }, { merge: true });
    return;
  }
  const countries: string[] = Array.isArray(advisory.countries) ? advisory.countries : [];
  const done = new Set<string>(status === "running" && Array.isArray(advisory.fanout?.countriesDone) ? advisory.fanout.countriesDone : []);
  if (status !== "running") {
    const at = admin.firestore.Timestamp.now();
    await ref.set({
      fanout: { status: "running", startedAt: at, progressAt: at, countriesDone: [], sentCount: 0 },
    }, { merge: true });
  }
  // A retry (crashed before every page 0 was queued) queues them again: page tasks
  // are de-duplicated by id and deliveries by claim, so nobody is pushed twice
  for (const country of countries.filter((c) => !done.has(c))) {
    await queueAdvisoryPage({ advisoryId, country, after: null, page: 0 });
  }
}

/** Hand a page to Cloud Tasks (de-duplicated per page), or run it here when there is no queue */
export function queueAdvisoryPage(task: AdvisoryPageTask): Promise<unknown> {
  return dispatch("fanOutAdvisoryPage", { ...task },
    { id: `advisory:${task.advisoryId}:${task.country}:${task.page}` },
    async () => { await runAdvisoryPage(task); });
}

/** One page of one country: push, then queue the next page (or mark the country done). */
export async function runAdvisoryPage(task: AdvisoryPageTask, nowMs: number = Date.now()): Promise<number> {
  const { sent, next } = await runAdvisoryPageOnce(task, nowMs);
  if (next) await queueAdvisoryPage(next);
  return sent;
}

/**
 * One page, without queueing the next: returns the next page (null: the country is
 * finished, or the fan-out stopped). Records progress on the advisory so a stalled
 * fan-out can be resumed where it stopped (runAdvisoryBackstop).
 */
export async function runAdvisoryPageOnce(
  task: AdvisoryPageTask, nowMs: number = Date.now(),
): Promise<{ sent: number; next: AdvisoryPageTask | null }> {
  const { advisoryId, country, after, page } = task;
  if (typeof advisoryId !== "string" || !/^[A-Z]{2}$/.test(country ?? "")) return { sent: 0, next: null };
  const ref = db().collection(ADVISORIES).doc(advisoryId);
  const advisory = (await ref.get()).data();
  if (!advisory) return { sent: 0, next: null };
  if (!isAdvisoryActive(advisory, nowMs)) {
    // Withdrawn or expired meanwhile: the fan-out ends here (not left "running")
    await stopFanout(ref, advisory);
    return { sent: 0, next: null };
  }

  let q = db().collection("user_telemetry")
    .where("currentCountry", "==", country)
    .orderBy(admin.firestore.FieldPath.documentId())
    .limit(ADVISORY_PAGE);
  if (after) q = q.startAfter(after);
  const snap = await q.get();
  const recipients = snap.docs.map((d) => ({
    userId: d.id,
    lastSeenMs: millisOf(d.get("fixAt")) ?? millisOf(d.get("locationTimestamp")) ?? millisOf(d.get("currentCountryAt")),
  }));
  let sent: number;
  try {
    sent = await deliverAdvisory(advisoryId, advisory, recipients, nowMs, country);
  } catch (error) {
    // Count who was pushed before the task is retried
    if (error instanceof AdvisoryClaimError && error.sent > 0) {
      await ref.update({ "fanout.sentCount": admin.firestore.FieldValue.increment(error.sent) }).catch(() => undefined);
    }
    throw error;
  }

  const next = snap.size === ADVISORY_PAGE
    ? { advisoryId, country, after: snap.docs[snap.docs.length - 1].id, page: page + 1 }
    : null;
  if (next) {
    await ref.update({
      "fanout.progressAt": admin.firestore.Timestamp.now(),
      [`fanout.cursors.${country}`]: { after: next.after, page: next.page },
      ...(sent > 0 && { "fanout.sentCount": admin.firestore.FieldValue.increment(sent) }),
    });
  } else {
    if (sent > 0) await ref.update({ "fanout.sentCount": admin.firestore.FieldValue.increment(sent) });
    await finishCountry(advisoryId, country);
  }
  return { sent, next };
}

async function stopFanout(ref: admin.firestore.DocumentReference, advisory: Record<string, unknown>): Promise<void> {
  const fanout = advisory.fanout as { status?: string } | undefined;
  if (fanout?.status !== "running" && fanout?.status !== "pending") return;
  await ref.update({ "fanout.status": "stopped", "fanout.finishedAt": admin.firestore.Timestamp.now() })
    .catch((e) => console.warn(`[Advisory] fan-out ${ref.id} not marked stopped:`, (e as Error).message));
}

async function finishCountry(advisoryId: string, country: string): Promise<void> {
  const ref = db().collection(ADVISORIES).doc(advisoryId);
  await db().runTransaction(async (t) => {
    const data = (await t.get(ref)).data();
    if (!data) return;
    const done = new Set<string>(Array.isArray(data.fanout?.countriesDone) ? data.fanout.countriesDone : []);
    done.add(country);
    const all = Array.isArray(data.countries) && data.countries.every((c: string) => done.has(c));
    const at = admin.firestore.Timestamp.now();
    t.update(ref, {
      "fanout.countriesDone": [...done],
      "fanout.progressAt": at,
      // "failed" too: a page that finally ran after the backstop gave up
      ...(all && (data.fanout?.status === "running" || data.fanout?.status === "failed") &&
        { "fanout.status": "done", "fanout.finishedAt": at }),
    });
  });
}

/**
 * Someone's currentCountry is about to change (location report): queue the push of
 * the country's active advisories they have not had yet. Queued (not awaited in the
 * background of the report, which gen-2 may freeze after the response); nothing is
 * queued when the country has no active advisory. Runs inline without a queue / when
 * the enqueue fails. Never throws.
 */
export async function queueArrivalDelivery(userId: string, country: string, nowMs: number = Date.now()): Promise<void> {
  try {
    if ((await activeAdvisoryDocs(country, nowMs, { fresh: true })).length === 0) return;
    const task: AdvisoryArrivalTask = { kind: "arrival", userId, country };
    await dispatch("fanOutAdvisoryPage", { ...task },
      { id: `advisory-arrival:${userId}:${country}:${Math.floor(nowMs / ARRIVAL_TASK_WINDOW_MS)}` },
      async () => { await deliverActiveAdvisoriesOnArrival(userId, country, nowMs); });
  } catch (error) {
    console.warn(`[Advisory] arrival delivery for ${userId} in ${country} not queued:`, (error as Error).message);
  }
}

/** Push someone who just arrived the country's active advisories they have not had. Throws (task retry). */
async function deliverArrival(userId: string, country: string, nowMs: number): Promise<number> {
  if (typeof userId !== "string" || !userId || !/^[A-Z]{2}$/.test(country ?? "")) return 0;
  const docs = await activeAdvisoryDocs(country, nowMs, { fresh: true });
  let sent = 0;
  let failure: unknown = null;
  for (const d of docs) {
    try {
      sent += await deliverAdvisory(d.id, d.data, [{ userId, lastSeenMs: nowMs }], nowMs, country);
    } catch (error) {
      failure = failure ?? error;
    }
  }
  if (failure) throw failure;
  return sent;
}

/**
 * Someone's currentCountry just changed: push them the country's active advisories
 * they have not had yet. Never throws.
 */
export async function deliverActiveAdvisoriesOnArrival(userId: string, country: string, nowMs: number = Date.now()): Promise<number> {
  try {
    return await deliverArrival(userId, country, nowMs);
  } catch (error) {
    console.warn(`[Advisory] arrival delivery for ${userId} in ${country} failed:`, (error as Error).message);
    return 0;
  }
}

// ---------------------------------------------------------------------------
// Backstop (scheduled/heartbeatCheck.ts, every 5 minutes)

export interface AdvisoryBackstopStats {
  resumed: number;
  pages: number;
  stopped: number;
  failed: number;
  claimsRetried: number;
  claimsSent: number;
}

/**
 * Fan-outs that stalled and pushes that crashed mid-way. Cheap when there is nothing
 * to do: one query on travel_advisories (fanout.status == "running", a handful of
 * documents) and one on advisory_deliveries (status == "pending", claimedAt <= now -
 * CLAIM_STALE_MS). Never throws.
 */
export async function runAdvisoryBackstop(
  opts: { nowMs?: number; budgetMs?: number } = {},
): Promise<AdvisoryBackstopStats> {
  const nowMs = opts.nowMs ?? Date.now();
  const deadline = Date.now() + (opts.budgetMs ?? 120_000);
  const stats: AdvisoryBackstopStats = { resumed: 0, pages: 0, stopped: 0, failed: 0, claimsRetried: 0, claimsSent: 0 };
  try {
    await resumeStalledFanouts(nowMs, deadline, stats);
  } catch (error) {
    console.error("[Advisory] backstop (stalled fan-outs) failed:", error);
  }
  try {
    await retryStaleClaims(nowMs, deadline, stats);
  } catch (error) {
    console.error("[Advisory] backstop (stale claims) failed:", error);
  }
  if (stats.resumed || stats.stopped || stats.failed || stats.claimsRetried) console.log("[Advisory] backstop", stats);
  return stats;
}

async function resumeStalledFanouts(nowMs: number, deadline: number, stats: AdvisoryBackstopStats): Promise<void> {
  const snap = await db().collection(ADVISORIES).where("fanout.status", "==", "running").limit(50).get();
  for (const doc of snap.docs) {
    if (Date.now() >= deadline) return;
    const advisory = doc.data() as Record<string, unknown>;
    const fanout = (advisory.fanout ?? {}) as Record<string, unknown>;
    const lastMs = millisOf(fanout.progressAt) ?? millisOf(fanout.startedAt);
    if (lastMs !== null && nowMs - lastMs < FANOUT_STALL_MS) continue; // still moving
    if (!isAdvisoryActive(advisory, nowMs) || advisory.notify === false) {
      await stopFanout(doc.ref, advisory);
      stats.stopped++;
      continue;
    }
    // Take this resume (one backstop run per stall, even if runs overlap)
    const recoveries = await db().runTransaction(async (t) => {
      const cur = (await t.get(doc.ref)).data();
      const f = cur?.fanout ?? {};
      if (f.status !== "running") return -1;
      const curMs = millisOf(f.progressAt) ?? millisOf(f.startedAt);
      if (curMs !== null && nowMs - curMs < FANOUT_STALL_MS) return -1;
      const n = typeof f.recoveries === "number" ? f.recoveries : 0;
      if (n >= FANOUT_MAX_RECOVERIES) {
        t.update(doc.ref, { "fanout.status": "failed", "fanout.finishedAt": admin.firestore.Timestamp.now() });
        return Infinity;
      }
      t.update(doc.ref, { "fanout.recoveries": n + 1, "fanout.progressAt": admin.firestore.Timestamp.now() });
      return n + 1;
    });
    if (recoveries === -1) continue;
    if (recoveries === Infinity) {
      console.error(`[Advisory] fan-out ${doc.id} still stalled after ${FANOUT_MAX_RECOVERIES} resumes: marked failed`);
      stats.failed++;
      continue;
    }
    stats.resumed++;
    console.warn(`[Advisory] fan-out ${doc.id} stalled (no progress since ${lastMs === null ? "?" : new Date(lastMs).toISOString()}): resuming inline (resume ${recoveries})`);
    const countries: string[] = Array.isArray(advisory.countries) ? advisory.countries as string[] : [];
    const done = new Set<string>(Array.isArray(fanout.countriesDone) ? fanout.countriesDone as string[] : []);
    const cursors = (fanout.cursors ?? {}) as Record<string, { after?: string | null; page?: number }>;
    for (const country of countries.filter((c) => !done.has(c))) {
      const cursor = cursors[country];
      // Resume where the last finished page left off; claims make any overlap harmless
      let task: AdvisoryPageTask | null = {
        advisoryId: doc.id, country,
        after: typeof cursor?.after === "string" ? cursor.after : null,
        page: typeof cursor?.page === "number" ? cursor.page : 0,
      };
      while (task) {
        if (Date.now() >= deadline) return; // progressAt is recorded per page: a later run carries on
        task = (await runAdvisoryPageOnce(task, nowMs)).next;
        stats.pages++;
      }
    }
  }
}

async function retryStaleClaims(nowMs: number, deadline: number, stats: AdvisoryBackstopStats): Promise<void> {
  const snap = await db().collection(ADVISORY_DELIVERIES)
    .where("status", "==", "pending")
    .where("claimedAt", "<=", admin.firestore.Timestamp.fromMillis(nowMs - CLAIM_STALE_MS))
    .orderBy("claimedAt", "asc")
    .limit(200)
    .get();
  const advisories = new Map<string, Record<string, unknown> | undefined>();
  for (const doc of snap.docs) {
    if (Date.now() >= deadline) return;
    const claim = doc.data() as Record<string, unknown>;
    const advisoryId = String(claim.advisoryId ?? "");
    const userId = String(claim.userId ?? "");
    if (!advisoryId || !userId) continue;
    if (!advisories.has(advisoryId)) advisories.set(advisoryId, (await db().collection(ADVISORIES).doc(advisoryId).get()).data());
    const advisory = advisories.get(advisoryId);
    if (!advisory || !isAdvisoryActive(advisory, nowMs) || advisory.notify === false) {
      // Nothing to push any more: settle the claim so it is not looked at again
      await doc.ref.update({ status: "failed", failedReason: "advisory_inactive" }).catch(() => undefined);
      continue;
    }
    stats.claimsRetried++;
    try {
      const sent = await deliverAdvisory(advisoryId, advisory, [{ userId, lastSeenMs: null }], nowMs,
        typeof claim.country === "string" ? claim.country : undefined);
      stats.claimsSent += sent;
      if (sent === 0) {
        // Not taken over (account gone, alerts turned off, …): settle it if nobody else did
        const now = (await doc.ref.get()).data();
        if (now?.status === "pending" && millisOf(now.claimedAt) === millisOf(claim.claimedAt)) {
          await doc.ref.update({ status: "failed", failedReason: "not_eligible" });
        }
      }
    } catch (error) {
      console.warn(`[Advisory] stale claim ${doc.id} not retried:`, (error as Error).message);
    }
  }
}
