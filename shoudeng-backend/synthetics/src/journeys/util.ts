/**
 * Shared pieces of the journeys: the run's clock / pool / fleet / options, signing a
 * bot in as a recorded step, polling with a deadline, and reading a bot's inbox
 * (GET /v1/synthetic/inbox, WP1).
 */
import type { ApiClient, ApiResponse, InboxItem } from "../api";
import { JourneyRecorder, StepInput } from "../assert";
import { Fleet, guardiansOf, loadFleet } from "../fleet";
import { JourneyOptions, resolveOptions } from "../options";
import { BotPool, SignedIn } from "../pool";
import { Clock, realClock } from "../replay";
import type { JourneyContext } from "./types";

export const OUTSIDER = "synthbot-outsider-1";

/**
 * A timestamp as canonical ISO (`toISOString`), so instants compare equal whatever
 * the spelling: the backend stores Live Track points as ISO with milliseconds
 * ("…:30.000Z") while the app and the traces send "…:30Z". Unreadable: as given.
 */
export function isoInstant(s: string | null | undefined): string | null | undefined {
  if (typeof s !== "string") return s;
  const ms = Date.parse(s);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : s;
}

export function clockOf(ctx: JourneyContext): Clock {
  return ctx.clock ?? realClock;
}

export function poolOf(ctx: JourneyContext): BotPool {
  if (!ctx.pool) ctx.pool = new BotPool(ctx.env, ctx.api, ctx.authDeps, clockOf(ctx));
  return ctx.pool;
}

export function fleetOf(ctx: JourneyContext): Fleet {
  if (!ctx.fleet) ctx.fleet = loadFleet(ctx.env.target);
  return ctx.fleet;
}

/** The (first) guardian the fleet links to this person. */
export function guardianFor(fleet: Fleet, personId: string): string | undefined {
  return guardiansOf(fleet, personId)[0];
}

export function optionsOf(ctx: JourneyContext): JourneyOptions {
  return resolveOptions({}, ctx.options ?? {});
}

export function recorderFor(journey: string, ctx: JourneyContext): JourneyRecorder {
  return new JourneyRecorder(journey, { vantage: ctx.env.vantage, target: ctx.env.target, emit: ctx.emit });
}

export const isoAt = (ms: number) => new Date(ms).toISOString();

/** Sign a bot in (shared per run); recorded as step `sign_in_<label>`. */
export async function signIn(rec: JourneyRecorder, ctx: JourneyContext, uid: string, label: string): Promise<SignedIn | undefined> {
  const t0 = performance.now();
  try {
    const s = await poolOf(ctx).get(uid);
    rec.record(`sign_in_${label}`, {
      latencyMs: Math.round(performance.now() - t0),
      detail: { bot: uid, ...(s.waitedMs ? { auth_limiter_wait_ms: s.waitedMs } : {}) },
    });
    return s;
  } catch (e) {
    rec.record(`sign_in_${label}`, { latencyMs: Math.round(performance.now() - t0), error: (e as Error).message, detail: { bot: uid } });
    return undefined;
  }
}

export interface PollResult<T> {
  value: T;
  met: boolean;
  /** clock time from the first call until the condition held (or the deadline) */
  elapsedMs: number;
  polls: number;
}

/** Call `fn` until `done(value)` or `timeoutMs` passes, sleeping `intervalMs` between calls. */
export async function pollUntil<T>(
  clock: Clock,
  fn: () => Promise<T>,
  done: (v: T) => boolean,
  opts: { timeoutMs: number; intervalMs: number },
): Promise<PollResult<T>> {
  const start = clock.now();
  let polls = 0;
  for (;;) {
    const value = await fn();
    polls++;
    const elapsedMs = clock.now() - start;
    if (done(value)) return { value, met: true, elapsedMs, polls };
    if (elapsedMs + opts.intervalMs > opts.timeoutMs) return { value, met: false, elapsedMs, polls };
    await clock.sleep(opts.intervalMs);
  }
}

/** Inbox items newer than `sinceMs` (pushes / SMS / calls the backend recorded instead of sending). */
export async function inboxSince(client: ApiClient, sinceMs: number): Promise<ApiResponse<{ userId: string; items: InboxItem[] }>> {
  // The inbox `at` is the server time; a second of slack covers clock skew
  return client.syntheticInbox(new Date(sinceMs - 1000).toISOString(), 500);
}

export const itemAction = (i: InboxItem) => (typeof i.data?.action === "string" ? i.data.action : "");

/** Run `fn` and record its outcome as a step; an exception becomes a failed step. */
export async function step<T>(
  rec: JourneyRecorder,
  name: string,
  fn: () => Promise<StepInput & { value?: T }>,
): Promise<T | undefined> {
  return rec.step(name, fn);
}

export function errorText(e: unknown): string {
  return (e as Error)?.message ?? String(e);
}
