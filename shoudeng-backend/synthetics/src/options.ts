/**
 * Journey options (SYNTH_* environment variables; the sim test passes them directly).
 * "auto" means: decide from the clock, as the design's cadences say (hourly extras on
 * the first run of the hour, the negative home-timer half every other hour, …).
 */
export interface JourneyOptions {
  /** J1: minutes of the walk (design: ~6) */
  liveMinutes: number;
  /** J2: pause/resume + offline-replay check — "auto" = first run of each hour */
  locationExtras: "auto" | "all" | "none";
  /** J3: which home-timer half — "auto" = expire on even hours, dismiss on odd */
  timerMode: "auto" | "expire" | "dismiss" | "both";
  /** J4: privacy flip (daily) — "auto" = the run in hour 0 UTC */
  autoPrivacyFlip: "auto" | "on" | "off";
  /** J4: guardian's "please turn on automatic trips" request (weekly: Monday 00 UTC) */
  autoRequest: "auto" | "on" | "off";
  /** J6: overdue shift → watcher push (weekly: Monday 00 UTC) */
  crewOverdue: "auto" | "on" | "off";
  /** J7: quiet period after the acknowledgement (design: 3 min) */
  sosQuietMs: number;
  /** J7: who closes the drill — "auto" alternates by hour */
  sosResolver: "auto" | "person" | "guardian";
  /** J9: manual trips kept per bot for debugging */
  keepTrips: number;
  /** J9: JSON-lines results to summarise (cli --results / SYNTH_RESULTS_FILE) */
  resultsFile: string | null;
  /** J9: where summary/YYYY-MM-DD.json is written */
  summaryDir: string | null;
}

export const DEFAULT_OPTIONS: JourneyOptions = {
  liveMinutes: 6,
  locationExtras: "auto",
  timerMode: "auto",
  autoPrivacyFlip: "auto",
  autoRequest: "auto",
  crewOverdue: "auto",
  sosQuietMs: 180_000,
  sosResolver: "auto",
  keepTrips: 3,
  resultsFile: null,
  summaryDir: null,
};

function pick<T extends string>(v: string | undefined, allowed: readonly T[], dflt: T): T {
  return v && (allowed as readonly string[]).includes(v) ? (v as T) : dflt;
}

const num = (v: string | undefined, dflt: number, min: number, max: number) => {
  const n = Number(v);
  return v !== undefined && v !== "" && Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : dflt;
};

export function resolveOptions(env: NodeJS.ProcessEnv = process.env, over: Partial<JourneyOptions> = {}): JourneyOptions {
  const o: JourneyOptions = {
    liveMinutes: num(env.SYNTH_LIVE_MINUTES, DEFAULT_OPTIONS.liveMinutes, 1, 60),
    locationExtras: pick(env.SYNTH_LOCATION_EXTRAS, ["auto", "all", "none"] as const, "auto"),
    timerMode: pick(env.SYNTH_TIMER_MODE, ["auto", "expire", "dismiss", "both"] as const, "auto"),
    autoPrivacyFlip: pick(env.SYNTH_AUTO_PRIVACY_FLIP, ["auto", "on", "off"] as const, "auto"),
    autoRequest: pick(env.SYNTH_AUTO_REQUEST, ["auto", "on", "off"] as const, "auto"),
    crewOverdue: pick(env.SYNTH_CREW_OVERDUE, ["auto", "on", "off"] as const, "auto"),
    sosQuietMs: num(env.SYNTH_SOS_QUIET_MS, DEFAULT_OPTIONS.sosQuietMs, 10_000, 15 * 60_000),
    sosResolver: pick(env.SYNTH_SOS_RESOLVER, ["auto", "person", "guardian"] as const, "auto"),
    keepTrips: num(env.SYNTH_KEEP_TRIPS, DEFAULT_OPTIONS.keepTrips, 0, 50),
    resultsFile: env.SYNTH_RESULTS_FILE || null,
    summaryDir: env.SYNTH_SUMMARY_DIR || null,
  };
  return { ...o, ...over };
}

/** UTC hour / weekday helpers for the "auto" cadences. */
export const utcHour = (ms: number) => new Date(ms).getUTCHours();
export const isWeeklySlot = (ms: number) => new Date(ms).getUTCDay() === 1 && utcHour(ms) === 0;
export const isDailySlot = (ms: number) => utcHour(ms) === 0;
export const isFirstRunOfHour = (ms: number) => new Date(ms).getUTCMinutes() < 5;

export function decide(mode: "auto" | "on" | "off", autoValue: boolean): boolean {
  return mode === "on" ? true : mode === "off" ? false : autoValue;
}
