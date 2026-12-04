/**
 * Synthetic guard (remote verification bots, docs: .claude/audit-2026-12-04/remote-bots.md §5).
 *
 * Bot accounts have a uid starting with "synthbot-" (minted by the runner as a
 * Firebase custom token; real sign-ins never get this prefix). For those uids only:
 *  - pushes are written to synthetic_inbox/{uid}/items instead of going to Apple
 *  - SMS and voice providers are never called (the would-be message is recorded instead)
 *  - the main documents they create carry `synthetic: true`
 *  - BigQuery exports drop their rows
 *  - ttlCleanup purges their data after SYNTHETIC_RETENTION_MS
 *  - they can only link to other bots (invites, crews)
 *
 * For every other uid each helper here is a no-op, so real users' behaviour is unchanged.
 */
import * as admin from "firebase-admin";

export const SYNTHETIC_UID_PREFIX = "synthbot-";
/** First string after every "synthbot-…" uid ('.' follows '-'), for prefix range queries */
const SYNTHETIC_UID_END = "synthbot.";
export const SYNTHETIC_INBOX = "synthetic_inbox";
/** Bot data (inbox items, trips, timeline…) is purged after 2 days */
export const SYNTHETIC_RETENTION_MS = 2 * 24 * 60 * 60 * 1000;

const db = () => admin.firestore();

/** The one test for "is this a bot account". */
export function isSyntheticUid(uid: unknown): uid is string {
  return typeof uid === "string" && uid.startsWith(SYNTHETIC_UID_PREFIX);
}

/**
 * Kill switch for the bots: SYNTHETICS_ENABLED=false (or off / 0) makes every
 * authenticated API call by a synthbot-* account answer 403. Unset = enabled.
 * The guard itself (sink, no SMS/voice) never depends on it.
 */
export function syntheticsEnabled(): boolean {
  const v = (process.env.SYNTHETICS_ENABLED ?? "").trim().toLowerCase();
  return !(v === "false" || v === "off" || v === "0" || v === "no");
}

/** `{ synthetic: true }` for a bot, `{}` for everyone else (spread into new documents). */
export function syntheticTag(uid: unknown): { synthetic?: true } {
  return isSyntheticUid(uid) ? { synthetic: true } : {};
}

/** Bots only link to bots: true when both are bots or both are real. */
export function sameSyntheticWorld(a: unknown, b: unknown): boolean {
  return isSyntheticUid(a) === isSyntheticUid(b);
}

/**
 * Sender-side half of "bots only link to bots": may `actor` (the person whose SOS,
 * check-in, shift… this is) reach `recipient`? Links are only made within one world,
 * but a mixed link that exists anyway (made before the guard, or by hand) must still
 * carry nothing across: a bot's drill never reaches a real phone, and a real person's
 * alert is never swallowed by a bot's inbox. Logs what it drops.
 */
export function deliverableTo(actor: unknown, recipient: unknown, context: string): boolean {
  if (sameSyntheticWorld(actor, recipient)) return true;
  console.warn(`[Synthetic] ${context}: dropped ${String(recipient)} (actor ${String(actor)} is in the other world)`);
  return false;
}

/** `recipients` without anyone outside the actor's world (see deliverableTo). */
export function sameWorldRecipients<T>(actor: unknown, recipients: Iterable<T>, context: string): T[] {
  return [...recipients].filter((r) => deliverableTo(actor, r, context));
}

/**
 * An organisation belongs to the bots' world when it says so, or when every admin is
 * a bot (organisations made by bots before they were tagged).
 */
export function orgIsSynthetic(org: { synthetic?: unknown; adminIds?: unknown } | null | undefined): boolean {
  if (!org) return false;
  if (org.synthetic === true) return true;
  const admins = Array.isArray(org.adminIds) ? org.adminIds : [];
  return admins.length > 0 && admins.every(isSyntheticUid);
}

export type SyntheticChannel = "push" | "sms" | "voice";

export interface SyntheticDelivery {
  channel: SyntheticChannel;
  /** Caller's label (push label, "sos_sms", "voice_round_1"…) */
  label: string;
  title?: string | null;
  body?: string | null;
  data?: Record<string, unknown> | null;
}

/** Plain JSON copy: Firestore rejects `undefined` anywhere in a document */
function cleanData(data: Record<string, unknown> | null | undefined): Record<string, unknown> | null {
  if (!data) return null;
  try {
    return JSON.parse(JSON.stringify(data)) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/**
 * Record what would have been delivered to a bot. Returns false if the write failed
 * (never throws). Only ever writes for synthetic uids.
 */
export async function recordSyntheticDelivery(uid: string, item: SyntheticDelivery, now: Date = new Date()): Promise<boolean> {
  if (!isSyntheticUid(uid)) return false;
  const at = admin.firestore.Timestamp.fromDate(now);
  const expireAt = admin.firestore.Timestamp.fromMillis(now.getTime() + SYNTHETIC_RETENTION_MS);
  try {
    const inbox = db().collection(SYNTHETIC_INBOX).doc(uid);
    // Parent document so the purge can list every inbox (also of deleted bots)
    await inbox.set({ uid, synthetic: true, lastAt: at }, { merge: true });
    await inbox.collection("items").add({
      channel: item.channel,
      label: item.label,
      title: item.title ?? null,
      body: item.body ?? null,
      data: cleanData(item.data),
      synthetic: true,
      at,
      expireAt,
    });
    console.log(`[Synthetic] synthetic_${item.channel} ${item.label} → ${uid}`);
    return true;
  } catch (error) {
    console.error(`[Synthetic] inbox write for ${uid} failed:`, error);
    return false;
  }
}

export interface SyntheticInboxItem {
  id: string;
  channel: SyntheticChannel;
  label: string;
  title: string | null;
  body: string | null;
  data: Record<string, unknown> | null;
  at: string;
}

/** A bot's own inbox, oldest first, optionally only items after `since`. */
export async function readSyntheticInbox(uid: string, since: Date | null, limit: number): Promise<SyntheticInboxItem[]> {
  if (!isSyntheticUid(uid)) return [];
  let query: FirebaseFirestore.Query = db().collection(SYNTHETIC_INBOX).doc(uid).collection("items");
  if (since) query = query.where("at", ">", admin.firestore.Timestamp.fromDate(since));
  const snap = await query.orderBy("at", "asc").limit(limit).get();
  return snap.docs.map((d) => {
    const v = d.data();
    return {
      id: d.id,
      channel: v.channel,
      label: v.label,
      title: v.title ?? null,
      body: v.body ?? null,
      data: v.data ?? null,
      at: v.at?.toDate?.().toISOString?.() ?? null,
    };
  });
}

/** Every bot uid we can find: flagged user docs plus inboxes (bots deleted since included). */
async function syntheticUids(): Promise<string[]> {
  const [users, inboxes] = await Promise.all([
    db().collection("users").where("synthetic", "==", true).get(),
    db().collection(SYNTHETIC_INBOX).get(),
  ]);
  const ids = new Set<string>();
  for (const d of [...users.docs, ...inboxes.docs]) if (isSyntheticUid(d.id)) ids.add(d.id);
  return [...ids].sort();
}

const toMillis = (v: unknown): number =>
  (v as { toMillis?: () => number } | null)?.toMillis?.() ?? 0;

/** Owner-scoped collections purged for bots, with the field that dates each doc. */
const PURGE_TARGETS: { collection: string; owner: string; time: string; recursive?: boolean; keep?: (d: FirebaseFirestore.DocumentData) => boolean }[] = [
  { collection: "timeline_entries", owner: "userId", time: "timestamp" },
  // Open SOS stay (ttlCleanup closes them after 24 h; the next run removes them)
  { collection: "sos_events", owner: "protectedPersonId", time: "triggeredAt", keep: (d) => !d.resolvedAt },
  { collection: "checkins", owner: "userId", time: "timestamp" },
  { collection: "trips", owner: "userId", time: "startTime", recursive: true },
];

const PURGE_PAGE = 400;
const PURGE_MAX_PAGES = 25;

export interface PurgeOptions {
  /** Stop (between pages) once the clock passes this; the rest waits for the next run */
  deadlineMs?: number;
  /** For tests */
  clock?: () => number;
}

/**
 * Delete bot data older than SYNTHETIC_RETENTION_MS. Queries are owner == <bot uid>
 * only, so a real user's document can never match. Returns counts per collection;
 * `stoppedEarly` is 1 when the time budget ran out (what is left goes next run, and
 * bots are taken in a rotating order so the same ones are not always first).
 */
export async function purgeSyntheticData(now: Date = new Date(), opts: PurgeOptions = {}): Promise<Record<string, number>> {
  const cutoff = admin.firestore.Timestamp.fromMillis(now.getTime() - SYNTHETIC_RETENTION_MS);
  const counts: Record<string, number> = { bots: 0, botsDone: 0, stoppedEarly: 0, synthetic_inbox: 0, home_timers: 0, cautions: 0 };
  for (const t of PURGE_TARGETS) counts[t.collection] = 0;
  const clock = opts.clock ?? Date.now;
  const outOfTime = (): boolean => {
    if (opts.deadlineMs === undefined || clock() < opts.deadlineMs) return false;
    counts.stoppedEarly = 1;
    return true;
  };

  const sorted = await syntheticUids();
  counts.bots = sorted.length;
  // Start at a different bot each day, so a budget that runs out never starves the same ones
  const start = sorted.length > 0 ? Math.floor(now.getTime() / 86_400_000) % sorted.length : 0;
  const uids = [...sorted.slice(start), ...sorted.slice(0, start)];
  for (const uid of uids) {
    if (!isSyntheticUid(uid)) continue; // never touch a real user
    if (outOfTime()) break;

    // Inbox items
    for (let page = 0; page < PURGE_MAX_PAGES && !outOfTime(); page++) {
      const old = await db().collection(SYNTHETIC_INBOX).doc(uid).collection("items")
        .where("at", "<", cutoff).limit(PURGE_PAGE).get();
      if (old.empty) break;
      const batch = db().batch();
      old.docs.forEach((d) => batch.delete(d.ref));
      await batch.commit();
      counts.synthetic_inbox += old.size;
      if (old.size < PURGE_PAGE) break;
    }

    for (const t of PURGE_TARGETS) {
      // Same shape as the app's own queries (owner ==, time desc): existing indexes
      let last: FirebaseFirestore.QueryDocumentSnapshot | null = null;
      for (let page = 0; page < PURGE_MAX_PAGES && !outOfTime(); page++) {
        let q: FirebaseFirestore.Query = db().collection(t.collection)
          .where(t.owner, "==", uid)
          .where(t.time, "<", cutoff)
          .orderBy(t.time, "desc")
          .limit(PURGE_PAGE);
        if (last) q = q.startAfter(last);
        const snap = await q.get();
        if (snap.empty) break;
        for (const d of snap.docs) {
          const data = d.data();
          if (data[t.owner] !== uid || t.keep?.(data)) continue;
          if (t.recursive) await db().recursiveDelete(d.ref);
          else await d.ref.delete();
          counts[t.collection]++;
        }
        if (snap.size < PURGE_PAGE) break;
        last = snap.docs[snap.docs.length - 1];
      }
    }

    if (outOfTime()) break;

    // Home timer (one doc per user), unless it is still running
    const timerRef = db().collection("home_timers").doc(uid);
    const timer = await timerRef.get();
    if (timer.exists && timer.data()?.status !== "active" && toMillis(timer.data()?.createdAt) < cutoff.toMillis()) {
      await timerRef.delete();
      counts.home_timers++;
    }

    // Caution spots this bot left in a crew made only of bots
    const crewId = (await db().collection("users").doc(uid).get()).data()?.crewId as string | undefined;
    if (crewId) {
      const crewRef = db().collection("crews").doc(crewId);
      const members = ((await crewRef.get()).data()?.memberIds ?? []) as unknown[];
      if (members.length > 0 && members.every(isSyntheticUid)) {
        const old = await crewRef.collection("cautions").where("createdAt", "<", cutoff).limit(PURGE_PAGE).get();
        for (const d of old.docs) {
          if (d.data().userId !== uid) continue;
          await d.ref.delete();
          counts.cautions++;
        }
      }
    }
    counts.botsDone++;
  }
  return counts;
}
