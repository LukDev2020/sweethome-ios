/**
 * "Nobody heard from them" — the pieces shared by the routes and the scheduled jobs
 * (docs/design/inactivity-next-stop-api.md, docs/design/inactivity-alert.md §9):
 *
 *  - activity: when the person last did something (heartbeat field, check-in, a move
 *    of more than 200 m), kept on user_telemetry as two times — any activity, and
 *    "real" activity only (steps, motion, a move) for guardians who ignore check-ins;
 *  - repeated offline alerts: +30 min, +4 h, +12 h, then every 24 h;
 *  - settings: the guardian's per person (threshold, ask-first wait, real activity
 *    only) on the guardian link, and the person's own (on/off, sleep time, sharing
 *    the detail) on the user document;
 *  - the sleep-aware threshold clock;
 *  - guardian acknowledgements ("I'm contacting them" / "they're safe");
 *  - the `watch` block of the guardian's list (GET /v1/guardian/protected-persons).
 *
 * user_telemetry/{uid} fields:
 *   lastActiveAt / activitySource       newest activity of any kind (and its source)
 *   lastRealActiveAt                    newest steps | motion | move
 *   activityReportedAt                  first heartbeat that carried lastActiveAt: from
 *                                       then on the phone reports activity, and the
 *                                       inactivity check runs for this person
 *   activityAnchorLat / Lng             where the last "move" was counted from
 *   inactivitySafeAt                    a guardian said "safe": counts as activity
 *   heartbeatAlertedFor / heartbeatAlertLevel   offline period and the level told
 *   inactivity                          the open inactivity episode (scheduled/inactivityCheck.ts)
 *   inactivityDueAt                     when the inactivity check looks at them next
 *   attention / attentionByKind.{kind}  latest acknowledgement (and the latest per kind)
 *   activeTrip                          the trip shared with guardians right now (routes/trip.ts)
 */
import { addDays, localDateOf, millisOf, tsOf, zonedTimeToUtc } from "./dueAt";
import { localTime } from "./localTime";
import { legacyTripMode } from "./tripTrack";

type Data = FirebaseFirestore.DocumentData;

const MIN = 60_000;
const HOUR = 60 * MIN;
const isoOf = (ms: number) => new Date(ms).toISOString();

/** Haversine distance in metres (not telemetryState's: that module imports this one) */
function metersBetween(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const rad = (d: number) => (d * Math.PI) / 180;
  const h = Math.sin(rad(lat2 - lat1) / 2) ** 2 +
    Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(rad(lng2 - lng1) / 2) ** 2;
  return 2 * 6_371_000 * Math.asin(Math.sqrt(h));
}

// ---------------------------------------------------------------------------
// Activity
// ---------------------------------------------------------------------------

export const ACTIVITY_SOURCES = ["steps", "motion", "app", "move", "checkin"] as const;
export type ActivitySource = typeof ACTIVITY_SOURCES[number];
/** What a "real activity only" guardian counts (not a tap: anyone can tap the phone) */
export const REAL_ACTIVITY_SOURCES: ReadonlySet<string> = new Set(["steps", "motion", "move"]);
/** A location report this far from the last counted place is activity ("move") */
export const MOVE_ACTIVITY_METERS = 200;

export const isActivitySource = (v: unknown): v is ActivitySource =>
  typeof v === "string" && (ACTIVITY_SOURCES as readonly string[]).includes(v);

/** States of an inactivity episode in which the person is being looked after */
export const OPEN_INACTIVITY_STATES = ["asking", "alerted", "escalated"];
export const inactivityOpen = (tel: Data | null | undefined): boolean =>
  OPEN_INACTIVITY_STATES.includes((tel?.inactivity as Data | undefined)?.state);

/**
 * user_telemetry fields for one piece of activity (inside the writer's transaction,
 * `current` = the stored doc). Monotonic: lastActiveAt = max(stored, min(at, now)).
 * `fromDevice`: the phone itself reported it (heartbeat): marks the person as
 * reporting activity. An open inactivity episode is looked at again right away.
 */
export function activityFields(current: Data | null | undefined, at: Date, source: ActivitySource, nowMs: number,
  fromDevice = false): Data {
  const atMs = Math.min(at.getTime(), nowMs);
  if (!Number.isFinite(atMs)) return {};
  const out: Data = {};
  const prev = millisOf(current?.lastActiveAt);
  if (prev === null || atMs > prev) {
    out.lastActiveAt = tsOf(atMs);
    out.activitySource = source;
  }
  if (REAL_ACTIVITY_SOURCES.has(source)) {
    const prevReal = millisOf(current?.lastRealActiveAt);
    if (prevReal === null || atMs > prevReal) out.lastRealActiveAt = tsOf(atMs);
  }
  if (fromDevice && current?.activityReportedAt === undefined) out.activityReportedAt = tsOf(nowMs);
  const changed = Object.keys(out).some((k) => k !== "activityReportedAt");
  // Never looked at yet (a new reporter) or an open episode the activity may end: now
  if ((fromDevice && current?.inactivityDueAt === undefined) || (changed && inactivityOpen(current))) {
    out.inactivityDueAt = tsOf(nowMs);
  }
  return out;
}

/**
 * A location fix as activity: a "move" once the person is MOVE_ACTIVITY_METERS from
 * where the last one was counted. The first fix only sets that place.
 */
export function moveActivityFields(current: Data | null | undefined, fix: { latitude: number; longitude: number; at: Date },
  nowMs: number): Data {
  const lat = current?.activityAnchorLat, lng = current?.activityAnchorLng;
  const anchor = { activityAnchorLat: fix.latitude, activityAnchorLng: fix.longitude };
  if (typeof lat !== "number" || typeof lng !== "number") return anchor;
  if (metersBetween(lat, lng, fix.latitude, fix.longitude) < MOVE_ACTIVITY_METERS) return {};
  return { ...anchor, ...activityFields(current, fix.at, "move", nowMs) };
}

// ---------------------------------------------------------------------------
// Repeated offline alerts
// ---------------------------------------------------------------------------

/** Silence after which level `n` is told: 30 min, 4 h, 12 h, then every 24 h */
export function offlineLevelOffsetMs(level: number): number {
  if (level <= 1) return 30 * MIN;
  if (level === 2) return 4 * HOUR;
  return 12 * HOUR + (level - 3) * 24 * HOUR;
}

/** The highest level a silence of `silenceMs` has passed (0: not even the first) */
export function offlineLevelFor(silenceMs: number): number {
  if (!(silenceMs > offlineLevelOffsetMs(1))) return 0;
  if (!(silenceMs > offlineLevelOffsetMs(2))) return 1;
  if (!(silenceMs > offlineLevelOffsetMs(3))) return 2;
  return 3 + Math.floor((silenceMs - offlineLevelOffsetMs(3) - 1) / (24 * HOUR));
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

export const THRESHOLD_HOURS = [6, 12, 24, 48] as const;
export const ASK_FIRST_MINUTES = [0, 15, 30, 60] as const;
/** L3: this long after L2 with no activity and nobody "contacting" */
export const L3_AFTER_MS = 6 * HOUR;

export interface GuardianWatchSettings {
  enabled: boolean;
  thresholdHours: number;
  askFirstMinutes: number;
  realActivityOnly: boolean;
}

export const DEFAULT_GUARDIAN_WATCH: GuardianWatchSettings = {
  enabled: true, thresholdHours: 12, askFirstMinutes: 30, realActivityOnly: false,
};

/** guardian_links/{g}_{p}.watchSettings with defaults */
export function guardianWatchSettingsOf(link: Data | null | undefined): GuardianWatchSettings {
  const w = (link?.watchSettings ?? {}) as Data;
  return {
    enabled: typeof w.enabled === "boolean" ? w.enabled : DEFAULT_GUARDIAN_WATCH.enabled,
    thresholdHours: (THRESHOLD_HOURS as readonly unknown[]).includes(w.thresholdHours) ? w.thresholdHours : DEFAULT_GUARDIAN_WATCH.thresholdHours,
    askFirstMinutes: (ASK_FIRST_MINUTES as readonly unknown[]).includes(w.askFirstMinutes) ? w.askFirstMinutes : DEFAULT_GUARDIAN_WATCH.askFirstMinutes,
    realActivityOnly: typeof w.realActivityOnly === "boolean" ? w.realActivityOnly : DEFAULT_GUARDIAN_WATCH.realActivityOnly,
  };
}

/** The fields of a PUT body that are valid (all optional); an error message for a bad one */
export function parseGuardianWatchSettings(body: Data): { ok: Partial<GuardianWatchSettings> } | { error: string } {
  const out: Partial<GuardianWatchSettings> = {};
  if (body.enabled !== undefined) {
    if (typeof body.enabled !== "boolean") return { error: "enabled must be a boolean" };
    out.enabled = body.enabled;
  }
  if (body.thresholdHours !== undefined) {
    if (!(THRESHOLD_HOURS as readonly unknown[]).includes(body.thresholdHours)) return { error: "thresholdHours must be 6, 12, 24 or 48" };
    out.thresholdHours = body.thresholdHours;
  }
  if (body.askFirstMinutes !== undefined) {
    if (!(ASK_FIRST_MINUTES as readonly unknown[]).includes(body.askFirstMinutes)) return { error: "askFirstMinutes must be 0, 15, 30 or 60" };
    out.askFirstMinutes = body.askFirstMinutes;
  }
  if (body.realActivityOnly !== undefined) {
    if (typeof body.realActivityOnly !== "boolean") return { error: "realActivityOnly must be a boolean" };
    out.realActivityOnly = body.realActivityOnly;
  }
  return { ok: out };
}

export interface PersonInactivitySettings {
  enabled: boolean;
  sleepStart: string;
  sleepEnd: string;
  shareActivityDetail: boolean;
}

export const DEFAULT_PERSON_INACTIVITY: PersonInactivitySettings = {
  enabled: true, sleepStart: "23:00", sleepEnd: "07:00", shareActivityDetail: false,
};

const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;
export const isHhmm = (v: unknown): v is string => typeof v === "string" && HHMM.test(v);

/** users/{uid}.inactivitySettings with defaults */
export function personInactivitySettingsOf(user: Data | null | undefined): PersonInactivitySettings {
  const s = (user?.inactivitySettings ?? {}) as Data;
  return {
    enabled: typeof s.enabled === "boolean" ? s.enabled : DEFAULT_PERSON_INACTIVITY.enabled,
    sleepStart: isHhmm(s.sleepStart) ? s.sleepStart : DEFAULT_PERSON_INACTIVITY.sleepStart,
    sleepEnd: isHhmm(s.sleepEnd) ? s.sleepEnd : DEFAULT_PERSON_INACTIVITY.sleepEnd,
    shareActivityDetail: typeof s.shareActivityDetail === "boolean" ? s.shareActivityDetail : DEFAULT_PERSON_INACTIVITY.shareActivityDetail,
  };
}

export function parsePersonInactivitySettings(body: Data): { ok: Partial<PersonInactivitySettings> } | { error: string } {
  const out: Partial<PersonInactivitySettings> = {};
  for (const k of ["enabled", "shareActivityDetail"] as const) {
    if (body[k] === undefined) continue;
    if (typeof body[k] !== "boolean") return { error: `${k} must be a boolean` };
    out[k] = body[k];
  }
  for (const k of ["sleepStart", "sleepEnd"] as const) {
    if (body[k] === undefined) continue;
    if (!isHhmm(body[k])) return { error: `${k} must be HH:MM (24 h)` };
    out[k] = body[k];
  }
  return { ok: out };
}

/** Guardian notification prefs: `deviceOffline` defaults to their `checkinOverdue`, else on */
export function deviceOfflinePrefOn(user: Data | null | undefined): boolean {
  const prefs = (user?.notificationPrefs ?? {}) as Data;
  if (typeof prefs.deviceOffline === "boolean") return prefs.deviceOffline;
  if (typeof prefs.checkinOverdue === "boolean") return prefs.checkinOverdue;
  return true;
}

export function inactivityPrefOn(user: Data | null | undefined): boolean {
  const v = (user?.notificationPrefs as Data | undefined)?.inactivity;
  return typeof v === "boolean" ? v : true;
}

// ---------------------------------------------------------------------------
// The threshold clock: waking hours only
// ---------------------------------------------------------------------------

const hm = (s: string) => ({ h: Number(s.slice(0, 2)), m: Number(s.slice(3, 5)) });

/**
 * `startMs` plus `needMs` of time spent outside the sleep window (local times in
 * `tz`). A start inside the window counts from its end. Same start and end = no window.
 */
export function addAwakeMs(startMs: number, needMs: number, sleepStart: string, sleepEnd: string, tz: string | null | undefined): number {
  if (!isHhmm(sleepStart) || !isHhmm(sleepEnd) || sleepStart === sleepEnd) return startMs + needMs;
  const s = hm(sleepStart), e = hm(sleepEnd);
  const overnight = sleepEnd < sleepStart;
  let t = startMs;
  let need = needMs;
  let date = addDays(localDateOf(startMs, tz), -1);
  // One sleep window per local day; 60 days is far beyond the longest threshold
  for (let i = 0; i < 60; i++) {
    const from = zonedTimeToUtc(date, s.h, s.m, tz);
    const to = zonedTimeToUtc(overnight ? addDays(date, 1) : date, e.h, e.m, tz);
    date = addDays(date, 1);
    if (to <= t) continue;
    if (from <= t) { t = to; continue; }
    if (t + need <= from) return t + need;
    need -= from - t;
    t = to;
  }
  return t + need;
}

/** Inside the person's sleep window right now? */
export function inSleepWindow(nowMs: number, sleepStart: string, sleepEnd: string, tz: string | null | undefined): boolean {
  if (!isHhmm(sleepStart) || !isHhmm(sleepEnd) || sleepStart === sleepEnd) return false;
  const lt = localTime(new Date(nowMs), tz);
  const now = `${String(lt.hour).padStart(2, "0")}:${String(lt.minute).padStart(2, "0")}`;
  return sleepEnd < sleepStart ? now >= sleepStart || now < sleepEnd : now >= sleepStart && now < sleepEnd;
}

/**
 * The time from which a guardian's threshold counts: the newest activity they count
 * (any, or real only), a "safe" acknowledgement, and at the earliest the moment the
 * phone started reporting activity. Null: the phone never reported any.
 */
export function baselineFor(tel: Data | null | undefined, realActivityOnly: boolean): number | null {
  const reported = millisOf(tel?.activityReportedAt);
  if (reported === null) return null;
  const activity = millisOf(realActivityOnly ? tel?.lastRealActiveAt : tel?.lastActiveAt);
  const safe = millisOf(tel?.inactivitySafeAt);
  return Math.max(reported, activity ?? 0, safe ?? 0);
}

// ---------------------------------------------------------------------------
// Acknowledgements
// ---------------------------------------------------------------------------

export const ACK_KINDS = ["offline", "inactivity", "overdue", "late"] as const;
export type AckKind = typeof ACK_KINDS[number];
export const ACK_ACTIONS = ["contacting", "safe"] as const;
export type AckAction = typeof ACK_ACTIONS[number];

/** The phone has been silent this long: offline (same as the first offline alert) */
export const OFFLINE_AFTER_MS = 30 * MIN;

/** The offline period now (ISO of the last heartbeat), when the phone is silent */
export function offlinePeriod(tel: Data | null | undefined, nowMs: number): string | null {
  const last = millisOf(tel?.lastHeartbeat);
  return last !== null && nowMs - last > OFFLINE_AFTER_MS ? isoOf(last) : null;
}

/**
 * What an acknowledgement of `kind` belongs to right now: the offline period, the
 * inactivity episode, the missed check-in day, the shared trip. Null: nothing open.
 */
export function periodFor(kind: AckKind, tel: Data | null | undefined, nowMs: number): string | null {
  switch (kind) {
  case "offline": return offlinePeriod(tel, nowMs);
  case "inactivity": return inactivityOpen(tel) ? String((tel!.inactivity as Data).episode ?? "") || null : null;
  case "overdue": return typeof tel?.checkinAlertedFor === "string" ? tel.checkinAlertedFor : null;
  case "late": {
    const trip = tel?.activeTrip as Data | undefined;
    return typeof trip?.tripId === "string" ? trip.tripId : null;
  }
  }
  return null;
}

/** The stored acknowledgement of `kind` for its current period, if any */
export function currentAck(tel: Data | null | undefined, kind: AckKind, nowMs: number): Data | null {
  const a = ((tel?.attentionByKind ?? {}) as Data)[kind] as Data | undefined;
  const period = periodFor(kind, tel, nowMs);
  return a && period !== null && a.period === period ? a : null;
}

// ---------------------------------------------------------------------------
// Location privacy
// ---------------------------------------------------------------------------

/** The person paused location sharing (POST /v1/location/pause), still in force */
export function trackingPaused(tel: Data | null | undefined, nowMs: number): boolean {
  return tel?.trackingPaused === true && (millisOf(tel.trackingPausedUntil) ?? 0) > nowMs;
}

// ---------------------------------------------------------------------------
// watch: the guardian's view of one person (§5)
// ---------------------------------------------------------------------------

export interface WatchStatus {
  lastHeartbeatAt: string | null;
  offlineSince: string | null;
  activeToday: boolean;
  longInactive: boolean;
  lastActiveAt?: string | null;
  activitySource?: string | null;
  inactivity: { state: "ok" | "asking" | "alerted" | "escalated" | "off"; since: string | null; turnedOffBy?: string | null };
  attention: { kind: string; action: string; byName: string; at: string | null } | null;
  settings: GuardianWatchSettings;
  activeTrip: {
    tripId: string; destinationName: string | null; eta: string | null; startedAt: string | null;
    mode: string | null; arrivedAt: string | null; timeZone: string | null; latitude?: number; longitude?: number;
  } | null;
}

/** A shared trip is shown at most this long after its start (the server closes it at 12.5 h) */
export const ACTIVE_TRIP_SHOWN_MS = 12.5 * HOUR;

/** How long the guardians' list shows an acknowledgement */
export const ATTENTION_SHOWN_MS = 24 * HOUR;

const iso = (v: unknown): string | null => {
  const ms = millisOf(v);
  return ms === null ? null : isoOf(ms);
};

/**
 * The `watch` block for guardian `guardianId` (link = their guardian link). Activity
 * times and sources only when the person shares the detail; the trip's coordinates
 * only while this guardian may see the location and it isn't paused.
 */
export function buildWatch(input: {
  guardianId: string;
  link: Data | null | undefined;
  person: Data | null | undefined;
  tel: Data | null | undefined;
  nowMs: number;
}): WatchStatus {
  const { tel, person, link, nowMs, guardianId } = input;
  const settings = guardianWatchSettingsOf(link);
  const own = personInactivitySettingsOf(person);
  const tz = person?.timeZone as string | undefined;

  const lastActive = Math.max(millisOf(tel?.lastActiveAt) ?? 0, millisOf(tel?.lastCheckInAt) ?? 0, millisOf(tel?.inactivitySafeAt) ?? 0);
  const midnight = zonedTimeToUtc(localDateOf(nowMs, tz), 0, 0, tz);

  const ep = (inactivityOpen(tel) ? tel!.inactivity : null) as Data | null;
  let state: WatchStatus["inactivity"]["state"] = "ok";
  if (!own.enabled || !settings.enabled) {
    state = "off";
  } else if (ep) {
    const told = (ep.told ?? {}) as Record<string, number>;
    const baseline = baselineFor(tel, settings.realActivityOnly);
    if (typeof told[guardianId] === "number" && (baseline === null || baseline <= told[guardianId])) {
      state = ep.l3At ? "escalated" : "alerted";
    } else if (ep.askedAt || ep.l2At) {
      state = "asking";
    }
  }
  const longInactive = state === "alerted" || state === "escalated";

  const attentionRaw = tel?.attention as Data | undefined;
  // The latest acknowledgement for a day, unless something new of its kind started since
  const attentionShown = !!attentionRaw && (ACK_KINDS as readonly string[]).includes(attentionRaw.kind) &&
    nowMs - (millisOf(attentionRaw.at) ?? 0) < ATTENTION_SHOWN_MS &&
    [null, attentionRaw.period].includes(periodFor(attentionRaw.kind as AckKind, tel, nowMs));
  const attention = attentionShown
    ? { kind: String(attentionRaw!.kind), action: String(attentionRaw!.action), byName: String(attentionRaw!.byName ?? ""), at: iso(attentionRaw!.at) }
    : null;

  const trip = tel?.activeTrip as Data | undefined;
  // Place names follow the link permission only (as the trip pushes, tripShare.ts);
  // a pause hides coordinates but keeps "where to" (the person chose to share the trip)
  const mayKnowPlaces = link?.permissions?.canSeeLocation !== false;
  const canSeeLocation = mayKnowPlaces && !trackingPaused(tel, nowMs);
  const dest = (trip?.destination ?? {}) as Data;
  // A trip still listed long past the phone's 12 h limit was never closed (the phone
  // was killed or lost): not shown; the server closes it (services/tripFinalize.ts)
  const startedMs = millisOf(trip?.startedAt);
  const stale = startedMs !== null && nowMs - startedMs > ACTIVE_TRIP_SHOWN_MS;
  const activeTrip = trip && typeof trip.tripId === "string" && !stale ? {
    tripId: trip.tripId as string,
    // Where to: not for a guardian the person hides their location from (as the arrival push)
    destinationName: mayKnowPlaces && typeof dest.name === "string" ? dest.name : null,
    eta: iso(trip.eta),
    startedAt: iso(trip.startedAt),
    mode: legacyTripMode(trip.mode),
    arrivedAt: iso(trip.arrivedAt),
    // The person's zone: the card shows the ETA as their clock reads it when it differs
    timeZone: typeof tz === "string" && tz ? tz : null,
    ...(canSeeLocation && typeof dest.latitude === "number" && typeof dest.longitude === "number" &&
      { latitude: dest.latitude as number, longitude: dest.longitude as number }),
  } : null;

  return {
    lastHeartbeatAt: iso(tel?.lastHeartbeat),
    offlineSince: offlinePeriod(tel, nowMs),
    activeToday: lastActive >= midnight,
    longInactive,
    ...(own.shareActivityDetail
      ? { lastActiveAt: iso(tel?.lastActiveAt), activitySource: typeof tel?.activitySource === "string" ? tel.activitySource : null }
      : {}),
    inactivity: {
      state,
      since: ep && state !== "off" && state !== "ok" ? (ep.since ?? null) : null,
      ...(!own.enabled && { turnedOffBy: typeof person?.displayName === "string" ? person.displayName : null }),
    },
    attention,
    settings,
    activeTrip,
  };
}
