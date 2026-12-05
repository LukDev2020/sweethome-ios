/**
 * Simulated world for `npm run synth:sim`: the real backend in-process (helpers/backend.ts)
 * plus what production adds around it, on one simulated clock (idea from the sim-world
 * suites, functions/src/__tests__/helpers/simWorld.ts on claude/sim-world):
 *
 *   - jest fake Date only (real timers, sockets and performance.now): Date.now() is the
 *     server's clock and the runner's; `SimClock.sleep()` moves it in ≤ 5 s steps and
 *     after each step runs the scheduled jobs on their production cadence:
 *       every step      onSOSCreated for new sos_events (startEscalation: the steps due
 *                       now — first escalation hop, crew alert; step tasks run inline
 *                       here, there is no Cloud Tasks), advanceDueEscalations
 *       every minute    checkSafetyDeadlines (unanswered falls, expired safety timers),
 *                       checkHomeTimerExpiry (home timers, overdue shifts, "Still OK?")
 *       every 5 minutes checkHeartbeatMissing, checkSilentAlarms
 *       every 15 min    checkCheckinOverdue
 *   - fetch: loopback passes through; the nearby-alerts upstreams get canned empty
 *     answers; anything else throws (nothing leaves the machine).
 */
import type { Clock } from "../../src/replay";
import { fake } from "./backend";

/* eslint-disable @typescript-eslint/no-var-requires */
const FN = "../../../functions/src";
const { advanceDueEscalations, startEscalation } = require(`${FN}/services/escalation`);
const { checkSafetyDeadlines } = require(`${FN}/scheduled/safetyChecks`);
const { checkHomeTimerExpiry } = require(`${FN}/scheduled/homeTimerCheck`);
const { checkHeartbeatMissing } = require(`${FN}/scheduled/heartbeatCheck`);
const { checkSilentAlarms } = require(`${FN}/scheduled/silentAlarmCheck`);
const { checkCheckinOverdue } = require(`${FN}/scheduled/checkinOverdue`);
const { clearGdacsCache } = require(`${FN}/services/nearbyAlerts`);
const { clearNearbyCache } = require(`${FN}/routes/nearby`);
/* eslint-enable @typescript-eslint/no-var-requires */

const MIN = 60_000;
const STEP = 5_000;

export class SimClock implements Clock {
  readonly sosSeen = new Set<string>();
  /** Errors thrown by a scheduled job (should stay empty) */
  readonly jobErrors: string[] = [];
  /** Simulated ms spent in sleep() */
  slept = 0;
  private lastMinute = -Infinity;
  private lastFive = -Infinity;
  private lastFifteen = -Infinity;

  constructor(private readonly start: number) {}

  install(): void {
    jest.useFakeTimers({
      now: this.start,
      doNotFake: ["nextTick", "setImmediate", "clearImmediate", "setTimeout", "clearTimeout", "setInterval", "clearInterval",
        "queueMicrotask", "performance", "hrtime"],
    });
  }

  uninstall(): void {
    jest.useRealTimers();
  }

  now(): number {
    return Date.now();
  }

  async sleep(ms: number): Promise<void> {
    const target = Date.now() + Math.max(0, ms);
    this.slept += Math.max(0, ms);
    while (Date.now() < target) {
      jest.setSystemTime(Math.min(target, Date.now() + STEP));
      await this.jobs();
    }
  }

  /** onSOSCreated for every new SOS (triggers/onSOSCreated.ts): the steps due now, crew alert included */
  async triggers(): Promise<void> {
    for (const { id, data } of fake.listDocs("sos_events") as Array<{ id: string; data: Record<string, unknown> }>) {
      if (this.sosSeen.has(id)) continue;
      this.sosSeen.add(id);
      const at = data.triggeredAt as { toMillis?: () => number } | undefined;
      const triggeredMs = typeof at?.toMillis === "function" ? at.toMillis() : Date.now();
      await this.job("onSOSCreated", () => startEscalation(id, triggeredMs));
    }
  }

  async jobs(): Promise<void> {
    const now = Date.now();
    await this.triggers();
    await this.job("advanceEscalations", () => advanceDueEscalations(new Date(now)));
    if (now - this.lastMinute >= MIN) {
      this.lastMinute = now;
      await this.job("checkSafetyDeadlines", () => checkSafetyDeadlines.run({} as never, {} as never));
      await this.job("checkHomeTimerExpiry", () => checkHomeTimerExpiry.run({} as never, {} as never));
      await this.triggers();
    }
    if (now - this.lastFive >= 5 * MIN) {
      this.lastFive = now;
      await this.job("checkHeartbeatMissing", () => checkHeartbeatMissing.run({} as never, {} as never));
      await this.job("checkSilentAlarms", () => checkSilentAlarms.run({} as never, {} as never));
    }
    if (now - this.lastFifteen >= 15 * MIN) {
      this.lastFifteen = now;
      await this.job("checkCheckinOverdue", () => checkCheckinOverdue.run({} as never, {} as never));
    }
  }

  private async job(name: string, fn: () => Promise<unknown>): Promise<void> {
    try {
      await fn();
    } catch (e) {
      this.jobErrors.push(`${name}: ${(e as Error).message}`);
    }
  }
}

/** Canned upstreams for GET /v1/nearby/alerts (empty but well-formed answers). */
const UPSTREAMS: Array<{ host: RegExp; body: unknown }> = [
  { host: /(^|\.)earthquake\.usgs\.gov$/, body: { type: "FeatureCollection", features: [] } },
  { host: /(^|\.)gdacs\.org$/, body: { type: "FeatureCollection", features: [] } },
  { host: /(^|\.)api\.weather\.gov$/, body: { type: "FeatureCollection", features: [] } },
  { host: /(^|\.)data\.police\.uk$/, body: [] },
  { host: /(^|\.)services\.arcgis\.com$/, body: { features: [] } },
];

export interface FetchSandbox {
  /** External URLs the backend tried (host only) */
  external: string[];
  restore(): void;
}

export function sandboxFetch(): FetchSandbox {
  const real = globalThis.fetch;
  const external: string[] = [];
  const wrapped = (async (input: unknown, init?: unknown) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url);
    if (["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) return real(input as never, init as never);
    external.push(url.hostname);
    const canned = UPSTREAMS.find((u) => u.host.test(url.hostname));
    if (!canned) throw new TypeError(`sim: no network (${url.hostname})`);
    return new Response(JSON.stringify(canned.body), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  globalThis.fetch = wrapped;
  clearGdacsCache();
  clearNearbyCache();
  return {
    external,
    restore: () => {
      globalThis.fetch = real;
    },
  };
}
