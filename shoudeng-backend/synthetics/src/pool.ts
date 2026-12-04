/**
 * Signed-in bots for one run. Each bot signs in once per process and the session is
 * shared by every journey of the run (the sessions refresh themselves).
 *
 * Why: POST /v1/auth/login is behind the auth limiter, 5 requests per minute per IP
 * (app.ts authLimiter, rateLimit.ts RATE_LIMITS.auth). An hourly suite needs about 8
 * bots. A 429 waits for the next limiter window (the limiter counts per wall-clock
 * minute) instead of failing the journey; the wait is reported in the step detail.
 */
import { ApiClient } from "./api";
import { AuthDeps, AuthError, BotSession, loginBot, LoginTiming } from "./auth";
import { assertBotUid } from "./fleet";
import type { RunnerEnv } from "./env";
import { Clock, realClock } from "./replay";

export interface SignedIn {
  uid: string;
  session: BotSession;
  client: ApiClient;
  timing?: LoginTiming;
  /** ms spent waiting for the auth limiter */
  waitedMs: number;
}

/** Time until the next limiter window (per minute) plus a small margin. */
export function msToNextWindow(nowMs: number, windowMs = 60_000, marginMs = 1_500): number {
  return windowMs - (nowMs % windowMs) + marginMs;
}

/**
 * Run an auth call; on HTTP 429 wait for the next window and try again (up to
 * `attempts` times). `isLimited` tells whether a result / error was a 429.
 */
export async function withAuthLimit<T>(
  clock: Clock,
  fn: () => Promise<T>,
  isLimited: (outcome: { value?: T; error?: unknown }) => boolean,
  attempts = 4,
): Promise<{ value: T; waitedMs: number }> {
  let waited = 0;
  for (let i = 1; ; i++) {
    try {
      const value = await fn();
      if (i < attempts && isLimited({ value })) {
        const w = msToNextWindow(clock.now());
        waited += w;
        await clock.sleep(w);
        continue;
      }
      return { value, waitedMs: waited };
    } catch (error) {
      if (i < attempts && isLimited({ error })) {
        const w = msToNextWindow(clock.now());
        waited += w;
        await clock.sleep(w);
        continue;
      }
      throw error;
    }
  }
}

export const authErrorIs429 = (o: { error?: unknown }) => o.error instanceof AuthError && o.error.status === 429;

export class BotPool {
  private bots = new Map<string, Promise<SignedIn>>();

  constructor(
    readonly env: RunnerEnv,
    readonly api: ApiClient,
    readonly deps: AuthDeps = {},
    readonly clock: Clock = realClock,
  ) {}

  /** The bot's session, signing it in on first use. */
  get(uid: string): Promise<SignedIn> {
    assertBotUid(uid, "bot");
    let p = this.bots.get(uid);
    if (!p) {
      p = this.login(uid);
      this.bots.set(uid, p);
      // A failed sign-in is not cached: the next journey tries again
      p.catch(() => this.bots.delete(uid));
    }
    return p;
  }

  /** A session made elsewhere (J0 signs in on its own to time it). */
  adopt(s: SignedIn): void {
    this.bots.set(s.uid, Promise.resolve(s));
  }

  forget(uid: string): void {
    this.bots.delete(uid);
  }

  signedIn(): string[] {
    return [...this.bots.keys()];
  }

  private async login(uid: string): Promise<SignedIn> {
    const { value, waitedMs } = await withAuthLimit(this.clock, () => loginBot(uid, this.env, this.api, this.deps), authErrorIs429);
    return { uid, session: value.session, client: value.client, timing: value.timing, waitedMs };
  }
}
