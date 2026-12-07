import * as admin from "firebase-admin";
import { localTime } from "./localTime";
import { deliverableTo } from "./synthetic";
import { mapLimit } from "./concurrency";

// ---------------------------------------------------------------------------
// Due-at model for the scheduled safety checks
// ---------------------------------------------------------------------------
//
// The scheduled checks used to walk every watched person, one after the other, and
// timed out long before the end of the list at a few thousand people. Instead, each
// check keeps a denormalised "due at" timestamp next to its source data, written
// where that data is written, and the job only reads the documents that are due:
//
//   user_telemetry/{uid}.heartbeatAlertDueAt   lastHeartbeat + 30 min (every heartbeat)
//   user_telemetry/{uid}.checkinOverdueAt      last check-in + 8 h; after a reminder,
//                                              08:00 the next local day
//   silent_alarm_schedules/{uid}.nextPromptAt / .nextWindowCloseAt
//
// Every alert goes through an outbox on the same document:
//
//   1. claim  — one transaction checks the source data, advances the due-at (so the
//               same window is never claimed twice) and writes `<prefix>` = { window,
//               notified: [] } with a lease `<prefix>Until` = now;
//   2. send   — the delivery takes the lease (`<prefix>Until` = now + lease), sends to
//               every recipient not in `notified`, adding each one after its send;
//   3. finish — a transaction clears the outbox (and writes the timeline entry, under
//               a deterministic id so a retry cannot add it twice).
//
// A crash or timeout between 1 and 3 leaves the outbox with an expired lease; the
// next run finds it (`<prefix>Until <= now`) and delivers to whoever is left. Each
// recipient is told at least once and, except for a crash in the instant between a
// send and its `notified` mark, exactly once.

type Data = FirebaseFirestore.DocumentData;
type DocRef = FirebaseFirestore.DocumentReference;
type Query = FirebaseFirestore.Query;
type Snap = FirebaseFirestore.QueryDocumentSnapshot;
type Tx = FirebaseFirestore.Transaction;

const db = () => admin.firestore();
export const tsOf = (ms: number) => admin.firestore.Timestamp.fromMillis(ms);

export const millisOf = (v: unknown): number | null => {
  if (v instanceof Date) return v.getTime();
  const t = v as { toMillis?: () => number } | null | undefined;
  return typeof t?.toMillis === "function" ? t.toMillis() : null;
};

const MIN = 60_000;
const HOUR = 60 * MIN;

/** Guardians are told when the phone has been silent longer than this */
export const HEARTBEAT_MISSING_THRESHOLD_MIN = 30;
export const HEARTBEAT_MISSING_THRESHOLD_MS = HEARTBEAT_MISSING_THRESHOLD_MIN * MIN;
/** Guardians are reminded when the person has not checked in for this long */
export const CHECKIN_OVERDUE_HOURS = 8;
export const CHECKIN_OVERDUE_MS = CHECKIN_OVERDUE_HOURS * HOUR;
/** At most one check-in reminder per local day; a repeat comes no earlier than this local hour */
export const CHECKIN_REPEAT_LOCAL_HOUR = 8;
/** Someone with no active guardian is looked at again after this long */
export const UNWATCHED_RECHECK_MS = 24 * HOUR;

// ---------------------------------------------------------------------------
// Source side: called where heartbeats, check-ins and schedules are written
// ---------------------------------------------------------------------------

/**
 * Fields a heartbeat adds to user_telemetry (inside the heartbeat's transaction,
 * `current` = the stored document). Also arms the first check-in deadline for
 * someone who has none yet (a new account: "never checked in" counts from here).
 */
export function heartbeatDueFields(now: Date, current?: Data | null): Data {
  return {
    heartbeatAlertDueAt: tsOf(now.getTime() + HEARTBEAT_MISSING_THRESHOLD_MS),
    ...(current?.checkinOverdueAt === undefined && { checkinOverdueAt: tsOf(now.getTime() + CHECKIN_OVERDUE_MS) }),
  };
}

/**
 * A check-in (or an arrival report, which counts as one): the next deadline is 8 h
 * later. Written only by telemetryState.noteCheckIn (the one writer of both fields,
 * monotonic: a replayed older check-in never moves them back).
 */
export function checkinDueFields(at: Date): Data {
  return { lastCheckInAt: tsOf(at.getTime()), checkinOverdueAt: tsOf(at.getTime() + CHECKIN_OVERDUE_MS) };
}

// ---------------------------------------------------------------------------
// Local calendar (the person's time zone, UTC when unknown)
// ---------------------------------------------------------------------------

/** YYYY-MM-DD in the zone. */
export const localDateOf = (ms: number, tz: string | null | undefined): string => localTime(new Date(ms), tz).date;

export function addDays(date: string, days: number): string {
  const [y, m, d] = date.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

/** The instant that is `hour:minute` on local date `date` in the zone. */
export function zonedTimeToUtc(date: string, hour: number, minute: number, tz: string | null | undefined): number {
  const [y, m, d] = date.split("-").map(Number);
  const wanted = Date.UTC(y, m - 1, d, hour, minute);
  let guess = wanted;
  // Two corrections settle the zone offset (and land just after a DST gap)
  for (let i = 0; i < 2; i++) {
    const lt = localTime(new Date(guess), tz);
    const [ly, lm, ld] = lt.date.split("-").map(Number);
    guess -= Date.UTC(ly, lm - 1, ld, lt.hour, lt.minute) - wanted;
  }
  return guess;
}

/** When the next check-in reminder may go out after one on `nowMs`'s local day. */
export function nextCheckinRepeatAt(nowMs: number, tz: string | null | undefined): number {
  return zonedTimeToUtc(addDays(localDateOf(nowMs, tz), 1), CHECKIN_REPEAT_LOCAL_HOUR, 0, tz);
}

// ---------------------------------------------------------------------------
// Silent alarm schedule
// ---------------------------------------------------------------------------

export interface SilentTime { hour: number; minute: number }

/**
 * The first prompt (scheduled time) and the first window close strictly after `afterMs`.
 * `fullWindowsOnly`: only a window that starts after `afterMs` (arming a schedule: a
 * window already under way was never prompted, so it must not count as a miss).
 */
export function nextSilentEvents(times: SilentTime[], windowMinutes: number, tz: string | null | undefined, afterMs: number,
  fullWindowsOnly = false): { promptAt: number | null; closeAt: number | null } {
  let promptAt: number | null = null;
  let closeAt: number | null = null;
  const today = localDateOf(afterMs, tz);
  for (const off of [-1, 0, 1, 2]) {
    const date = addDays(today, off);
    for (const t of times) {
      if (!Number.isInteger(t?.hour) || !Number.isInteger(t?.minute)) continue;
      const at = zonedTimeToUtc(date, t.hour, t.minute, tz);
      if (at > afterMs && (promptAt === null || at < promptAt)) promptAt = at;
      const close = at + windowMinutes * MIN;
      if (fullWindowsOnly && at <= afterMs) continue;
      if (close > afterMs && (closeAt === null || close < closeAt)) closeAt = close;
    }
  }
  return { promptAt, closeAt };
}

export const silentWindowMinutes = (data: Data): number => (typeof data.windowMinutes === "number" && data.windowMinutes > 0 ? data.windowMinutes : 30);

/** Due-at fields for a schedule (null when it is off or has no times). */
export function silentAlarmDueFields(data: Data, tz: string | null | undefined, afterMs: number): Data {
  const times: SilentTime[] = Array.isArray(data.times) ? data.times : [];
  if (data.enabled !== true || times.length === 0) return { nextPromptAt: null, nextWindowCloseAt: null };
  const { promptAt, closeAt } = nextSilentEvents(times, silentWindowMinutes(data), tz, afterMs, true);
  return { nextPromptAt: promptAt === null ? null : tsOf(promptAt), nextWindowCloseAt: closeAt === null ? null : tsOf(closeAt) };
}

/** After the schedule is saved: (re)arm its next prompt and window close. */
export async function armSilentAlarm(userId: string, now: Date = new Date()): Promise<void> {
  const ref = db().collection("silent_alarm_schedules").doc(userId);
  const data = (await ref.get()).data();
  if (!data) return;
  const tz = data.timeZone ?? (await db().collection("users").doc(userId).get()).data()?.timeZone;
  await ref.update(silentAlarmDueFields(data, tz, now.getTime()));
}

// ---------------------------------------------------------------------------
// Backfill (scripts/backfill-due-at.js): due-at fields for data written before them
// ---------------------------------------------------------------------------

export interface BackfillInput {
  /** user_telemetry/{uid} (undefined if none) */
  telemetry?: Data;
  /** users/{uid} */
  user?: Data;
  /** Newest checkins doc's timestamp, if any */
  latestCheckinMs: number | null;
  /** A missedCheckIn timeline entry already exists for the person's local today (old job) */
  remindedToday: boolean;
  nowMs: number;
}

/**
 * Fields a watched person's user_telemetry needs (only fields still missing are set,
 * so a heartbeat or check-in that arrived after the deploy wins) and what was found.
 */
export function backfillDueFields(input: BackfillInput): { set: Data; notes: string[] } {
  const tel = input.telemetry ?? {};
  const set: Data = {};
  const notes: string[] = [];
  if (tel.heartbeatAlertDueAt === undefined) {
    const last = millisOf(tel.lastHeartbeat);
    if (last === null) {
      notes.push("heartbeat_never_seen");
    } else if (tel.heartbeatAlertedFor === new Date(last).toISOString()) {
      notes.push("heartbeat_already_alerted");
    } else {
      set.heartbeatAlertDueAt = tsOf(last + HEARTBEAT_MISSING_THRESHOLD_MS + 1);
      notes.push(last + HEARTBEAT_MISSING_THRESHOLD_MS < input.nowMs ? "heartbeat_alert_on_next_run" : "heartbeat_armed");
    }
  }
  if (tel.checkinOverdueAt === undefined) {
    const own = millisOf(tel.lastCheckInAt) ?? input.latestCheckinMs;
    const last = own ?? millisOf(input.user?.createdAt);
    if (last === null) {
      notes.push("checkin_no_history");
    } else {
      if (own !== null && tel.lastCheckInAt === undefined) set.lastCheckInAt = tsOf(own);
      let due = last + CHECKIN_OVERDUE_MS + 1;
      const tz = input.user?.timeZone;
      if (input.remindedToday) {
        // The old job already reminded today: the next reminder is tomorrow
        set.checkinAlertedFor = localDateOf(input.nowMs, tz);
        due = Math.max(due, nextCheckinRepeatAt(input.nowMs, tz));
        notes.push("checkin_reminded_today");
      }
      set.checkinOverdueAt = tsOf(due);
      notes.push(due <= input.nowMs ? "checkin_reminder_on_next_run" : "checkin_armed");
    }
  }
  return { set, notes };
}

// ---------------------------------------------------------------------------
// Recipients
// ---------------------------------------------------------------------------

/** The person's active guardians that may be told (bots ↔ bots only). */
export async function guardiansToTell(userId: string, label: string): Promise<string[]> {
  const links = await db().collection("guardian_links")
    .where("protectedPersonId", "==", userId)
    .where("status", "==", "active")
    .get();
  const ids = [...new Set(links.docs.map((d) => d.data().guardianId).filter((g): g is string => typeof g === "string"))];
  return ids.filter((g) => deliverableTo(userId, g, label));
}

export async function displayNameOf(userId: string): Promise<string> {
  return ((await db().collection("users").doc(userId).get()).data()?.displayName as string) ?? "";
}

// ---------------------------------------------------------------------------
// Outbox
// ---------------------------------------------------------------------------

export interface Outbox {
  window: string;
  notified: string[];
  attempts: number;
  [key: string]: unknown;
}

/** A delivery that keeps failing is given up (loudly) after this many tries */
export const OUTBOX_MAX_ATTEMPTS = 5;
export const DEFAULT_LEASE_MS = 5 * MIN;

/** Fields that open an outbox for `window` (write them in the claim transaction). */
export function openOutbox(prefix: string, window: string, nowMs: number, extra: Data = {}): Data {
  return {
    [prefix]: { ...extra, window, notified: [], attempts: 0, openedAt: tsOf(nowMs) },
    [`${prefix}Until`]: tsOf(nowMs),
  };
}

export const closedOutbox = (prefix: string): Data => ({ [prefix]: null, [`${prefix}Until`]: null });

/** The same outbox (window and opening), not a later one under the same prefix. */
const sameOutbox = (a: Outbox | null | undefined, b: Outbox): boolean =>
  !!a && a.window === b.window && millisOf(a.openedAt) === millisOf(b.openedAt);

export interface Delivery {
  recipients: string[];
  send: (to: string) => Promise<unknown>;
}

export interface DeliverSpec {
  prefix: string;
  now: number;
  leaseMs?: number;
  concurrency?: number;
  /** Still worth sending? (e.g. the phone came back meanwhile). False closes the outbox unsent. */
  wanted?: (data: Data, outbox: Outbox) => boolean;
  /** Who to tell, and how (runs outside the transaction). */
  prepare: (data: Data, outbox: Outbox) => Promise<Delivery>;
  /** Extra writes when everyone was told (timeline entry, state). */
  finish?: (tx: Tx, data: Data, outbox: Outbox, told: number) => Data | void | Promise<Data | void>;
}

export type DeliverStatus = "sent" | "none" | "held" | "dropped" | "partial" | "gave_up";

/** Longer than any run: a `now` further from the real clock is a test's fixed time */
const MAX_RUN_DRIFT_MS = 15 * MIN;

/**
 * When the lease starts: the claim time, not the run's `now` (read when the run
 * started — a claim made minutes into the run would lease from the past, the lease
 * would run out mid-send and an overlapping run would send again).
 */
function leaseStart(now: number): number {
  const drift = Date.now() - now;
  return drift > 0 && drift <= MAX_RUN_DRIFT_MS ? now + drift : now;
}

/** Take the outbox's lease, send to whoever is left, then close it. */
export async function deliverOutbox(ref: DocRef, spec: DeliverSpec): Promise<{ status: DeliverStatus; sent: number }> {
  const { prefix, now } = spec;
  const leaseMs = spec.leaseMs ?? DEFAULT_LEASE_MS;
  const untilField = `${prefix}Until`;

  const taken = await db().runTransaction(async (tx) => {
    const data = (await tx.get(ref)).data();
    const outbox = data?.[prefix] as Outbox | null | undefined;
    if (!data || !outbox) return { status: "none" as const };
    const until = millisOf(data[untilField]);
    if (until !== null && until > now) return { status: "held" as const };
    if (spec.wanted && !spec.wanted(data, outbox)) {
      tx.update(ref, closedOutbox(prefix));
      return { status: "dropped" as const };
    }
    if ((outbox.attempts ?? 0) >= OUTBOX_MAX_ATTEMPTS) {
      tx.update(ref, closedOutbox(prefix));
      return { status: "gave_up" as const, outbox };
    }
    tx.update(ref, { [untilField]: tsOf(leaseStart(now) + leaseMs), [`${prefix}.attempts`]: (outbox.attempts ?? 0) + 1 });
    return { status: "taken" as const, data, outbox };
  });
  if (taken.status === "gave_up") {
    console.error(`[DueAt] ${ref.path} ${prefix} window ${taken.outbox?.window}: gave up after ${OUTBOX_MAX_ATTEMPTS} attempts`);
    return { status: "gave_up", sent: 0 };
  }
  if (taken.status !== "taken") return { status: taken.status, sent: 0 };

  const { data, outbox } = taken;
  const delivery = await spec.prepare(data, outbox);
  const already = new Set(outbox.notified ?? []);
  const todo = [...new Set(delivery.recipients)].filter((r) => !already.has(r));
  let sent = 0;
  let failed = 0;
  await mapLimit(todo, spec.concurrency ?? 5, async (to) => {
    try {
      await delivery.send(to);
      sent++;
    } catch (error) {
      failed++;
      console.error(`[DueAt] ${ref.path} ${prefix}: send to ${to} failed:`, error);
      return;
    }
    try {
      // Only on the outbox this send was for: it may have been replaced meanwhile (a
      // safety check's "no response" by "duress"), and this guardian has not been told that
      await db().runTransaction(async (tx) => {
        const current = (await tx.get(ref)).data()?.[prefix] as Outbox | null | undefined;
        if (!sameOutbox(current, outbox)) return;
        tx.update(ref, { [`${prefix}.notified`]: admin.firestore.FieldValue.arrayUnion(to) });
      });
    } catch (error) {
      console.warn(`[DueAt] ${ref.path} ${prefix}: could not record ${to} as told:`, error);
    }
  });
  // Someone was not reached: keep the outbox, the lease runs out and a later run retries them
  if (failed > 0) return { status: "partial", sent };

  const told = already.size + sent;
  await db().runTransaction(async (tx) => {
    const fresh = (await tx.get(ref)).data();
    const current = fresh?.[prefix] as Outbox | null | undefined;
    if (!fresh || current?.window !== outbox.window) return;
    const extra = (await spec.finish?.(tx, fresh, current, told)) ?? {};
    tx.update(ref, { ...closedOutbox(prefix), ...extra });
  });
  return { status: "sent", sent };
}

// ---------------------------------------------------------------------------
// Runner: paged, time-budgeted, bounded parallelism, one failure never stops the rest
// ---------------------------------------------------------------------------

export interface Budget { deadlineMs: number; clock: () => number }
export const startBudget = (ms: number, clock: () => number = Date.now): Budget => ({ deadlineMs: clock() + ms, clock });
export const outOfTime = (b: Budget) => b.clock() >= b.deadlineMs;

export type Stats = Record<string, number>;
export const bump = (stats: Stats, key: string, n = 1) => { stats[key] = (stats[key] ?? 0) + n; };

export interface RunOptions {
  budget: Budget;
  pageSize?: number;
  concurrency?: number;
  stats?: Stats;
}

/**
 * Every document of `query` (ordered by its due field), page by page. `handle`
 * returns an outcome name that is counted; a throw is logged and counted as "error",
 * and the document (still due) is retried on a later run. Stops starting new work
 * when the budget runs out; what is left is due on the next run.
 */
export async function forEachDue(label: string, query: Query, handle: (doc: Snap) => Promise<string>, o: RunOptions): Promise<Stats> {
  const stats = o.stats ?? {};
  const pageSize = o.pageSize ?? 200;
  let after: Snap | undefined;
  for (;;) {
    if (outOfTime(o.budget)) { bump(stats, "stoppedEarly"); break; }
    let q = query.limit(pageSize);
    if (after) q = q.startAfter(after);
    const page = await q.get();
    bump(stats, "read", page.size);
    await mapLimit(page.docs, o.concurrency ?? 10, async (doc) => {
      if (outOfTime(o.budget)) { bump(stats, "deferred"); return; }
      try {
        bump(stats, await handle(doc));
      } catch (error) {
        bump(stats, "error");
        console.error(`[${label}] ${doc.ref.path} failed:`, error);
      }
    });
    if (page.size < pageSize) break;
    after = page.docs[page.docs.length - 1];
  }
  return stats;
}

/** One log line per run with what happened. */
export function logStats(label: string, stats: Stats): void {
  const parts = Object.entries(stats).filter(([, n]) => n > 0).map(([k, n]) => `${k}=${n}`);
  if (parts.length) console.log(`[${label}] ${parts.join(" ")}`);
}

/** user_telemetry/{uid} */
export const telemetryRef = (uid: string) => db().collection("user_telemetry").doc(uid);
