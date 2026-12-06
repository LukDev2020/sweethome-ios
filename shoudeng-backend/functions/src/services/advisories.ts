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
 *    last id), pushes them, then queues the next page. In tests / the emulator, or
 *    when an enqueue fails, the next page runs inline (services/taskDispatch.ts).
 *  - at most once per person: advisory_deliveries/{advisoryId}_{uid} is created
 *    (create() fails if it exists) BEFORE the push; whoever creates it pushes. A
 *    retried page, a duplicate task, and the arrival path below therefore never
 *    push the same advisory to the same person twice. A crash between claim and
 *    push leaves the claim "pending": that person is not pushed (at-most-once), but
 *    still sees the advisory in the app (GET /v1/advisories/current).
 *  - someone who arrives in a country later is pushed its active advisories when
 *    their currentCountry changes (deliverActiveAdvisoriesOnArrival).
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

/** Active advisories for one country (raw docs), most severe / newest first. */
export async function activeAdvisoryDocs(country: string, nowMs: number = Date.now()): Promise<{ id: string; data: Record<string, unknown> }[]> {
  const code = country.toUpperCase();
  let docs = byCountryCache.get(code);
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
export function currentCountryOf(telemetry: Record<string, unknown> | undefined): string | null {
  const c = telemetry?.currentCountry;
  return typeof c === "string" && /^[A-Z]{2}$/.test(c) ? c : null;
}

interface Recipient {
  userId: string;
  /** Last fix time (ms); null = unknown */
  lastSeenMs: number | null;
}

/**
 * Push one advisory to these people, each at most once ever. Returns how many were
 * pushed by this call. Never throws for one person's failure.
 */
export async function deliverAdvisory(
  advisoryId: string, advisory: Record<string, unknown>, recipients: Recipient[], nowMs: number = Date.now(),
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

  const expireAt = admin.firestore.Timestamp.fromMillis((millisOf(advisory.expiresAt) ?? nowMs) + DELIVERY_RETENTION_MS);
  const results = await mapLimit(wanted, ADVISORY_PUSH_PARALLELISM, async (r) => {
    const ref = db().collection(ADVISORY_DELIVERIES).doc(deliveryId(advisoryId, r.userId));
    try {
      // The claim: only one caller ever creates it
      await ref.create({
        advisoryId, userId: r.userId, status: "pending",
        claimedAt: admin.firestore.Timestamp.fromMillis(nowMs), expireAt,
      });
    } catch {
      return false; // already delivered (or being delivered) to this person
    }
    const lang = advisoryLang(users.get(r.userId)?.locale);
    const title = pickLocalized(advisory.title as Record<string, unknown>, lang);
    const body = pushBody(pickLocalized(advisory.body as Record<string, unknown>, lang));
    const country = Array.isArray(advisory.countries) ? String(advisory.countries[0] ?? "") : "";
    let ok = false;
    try {
      const result = await sendPushToUser(r.userId, {
        notification: { title, body },
        priority: advisory.severity === "critical" ? 10 : 5,
        aps: {
          sound: advisory.severity === "info" ? undefined : "default",
          "interruption-level": advisoryInterruptionLevel(advisory.severity),
          category: "TRAVEL_ADVISORY",
          "thread-id": `advisory-${country}`,
        },
        data: { action: "travel_advisory", advisoryId, country },
      }, "travel advisory");
      ok = !result.allFailed;
    } catch (error) {
      console.error(`[Advisory] push ${advisoryId} to ${r.userId} failed:`, error);
    }
    await ref.update({ status: ok ? "sent" : "failed", sentAt: admin.firestore.Timestamp.now() })
      .catch((e) => console.warn(`[Advisory] delivery ${ref.id} not updated:`, (e as Error).message));
    return ok;
  });
  return results.filter(Boolean).length;
}

export interface AdvisoryPageTask {
  advisoryId: string;
  country: string;
  /** Last user_telemetry id of the previous page (null: first page) */
  after: string | null;
  page: number;
}

/** First page of every country of a new advisory (the create trigger). */
export async function startAdvisoryFanout(advisoryId: string, nowMs: number = Date.now()): Promise<void> {
  const ref = db().collection(ADVISORIES).doc(advisoryId);
  const snap = await ref.get();
  const advisory = snap.data();
  if (!advisory) return;
  const status = advisory.fanout?.status;
  if (status === "done" || status === "skipped") return; // a retried trigger
  if (!isAdvisoryActive(advisory, nowMs) || advisory.notify === false) {
    await ref.set({ fanout: { status: "skipped", finishedAt: admin.firestore.Timestamp.now() } }, { merge: true });
    return;
  }
  const countries: string[] = Array.isArray(advisory.countries) ? advisory.countries : [];
  const done = new Set<string>(status === "running" && Array.isArray(advisory.fanout?.countriesDone) ? advisory.fanout.countriesDone : []);
  if (status !== "running") {
    await ref.set({
      fanout: { status: "running", startedAt: admin.firestore.Timestamp.now(), countriesDone: [], sentCount: 0 },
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
  const { advisoryId, country, after, page } = task;
  if (typeof advisoryId !== "string" || !/^[A-Z]{2}$/.test(country ?? "")) return 0;
  const ref = db().collection(ADVISORIES).doc(advisoryId);
  const advisory = (await ref.get()).data();
  if (!advisory || !isAdvisoryActive(advisory, nowMs)) return 0; // withdrawn or expired meanwhile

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
  const sent = await deliverAdvisory(advisoryId, advisory, recipients, nowMs);
  if (sent > 0) await ref.update({ "fanout.sentCount": admin.firestore.FieldValue.increment(sent) });

  if (snap.size === ADVISORY_PAGE) {
    await queueAdvisoryPage({ advisoryId, country, after: snap.docs[snap.docs.length - 1].id, page: page + 1 });
  } else {
    await finishCountry(advisoryId, country);
  }
  return sent;
}

async function finishCountry(advisoryId: string, country: string): Promise<void> {
  const ref = db().collection(ADVISORIES).doc(advisoryId);
  await db().runTransaction(async (t) => {
    const data = (await t.get(ref)).data();
    if (!data) return;
    const done = new Set<string>(Array.isArray(data.fanout?.countriesDone) ? data.fanout.countriesDone : []);
    done.add(country);
    const all = Array.isArray(data.countries) && data.countries.every((c: string) => done.has(c));
    t.update(ref, {
      "fanout.countriesDone": [...done],
      ...(all && { "fanout.status": "done", "fanout.finishedAt": admin.firestore.Timestamp.now() }),
    });
  });
}

/**
 * Someone's currentCountry just changed: push them the country's active advisories
 * they have not had yet. Never throws.
 */
export async function deliverActiveAdvisoriesOnArrival(userId: string, country: string, nowMs: number = Date.now()): Promise<number> {
  try {
    const docs = await activeAdvisoryDocs(country, nowMs);
    let sent = 0;
    for (const d of docs) sent += await deliverAdvisory(d.id, d.data, [{ userId, lastSeenMs: nowMs }], nowMs);
    return sent;
  } catch (error) {
    console.warn(`[Advisory] arrival delivery for ${userId} in ${country} failed:`, (error as Error).message);
    return 0;
  }
}
