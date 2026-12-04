/**
 * Assertions → step lines. A journey never throws on a failed expectation: it records
 * a step with its checks, so one run reports every broken thing, not just the first.
 *
 * Step line (design §9):
 *   {"synthetic":true,"journey":"canary","step":"health","ok":true,"latency_ms":412,
 *    "status":200,"vantage":"laptop","target":"prod","at":"…","slo_ms":1500,"slo_met":true,
 *    "checks":[…failed checks only…],"detail":{…}}
 * A slow call is not a failure (alerting works on p95, §8): it sets slo_met:false.
 */
import * as fs from "fs";
import * as path from "path";
import type { ApiResponse } from "./api";

export interface Check {
  name: string;
  ok: boolean;
  actual?: unknown;
  expected?: unknown;
}

export interface StepLine {
  synthetic: true;
  journey: string;
  step: string;
  ok: boolean;
  at: string;
  vantage: string;
  target: string;
  latency_ms?: number;
  status?: number;
  attempts?: number;
  slo_ms?: number;
  slo_met?: boolean;
  /** Known product bug: the failure is reported but does not fail the journey */
  known_failing?: string;
  /** Informational (an upstream or an optional dependency): reported, never fails the journey */
  advisory?: string;
  checks?: Check[];
  error?: string;
  detail?: Record<string, unknown>;
}

export interface JourneyResult {
  journey_result: string;
  ok: boolean;
  target: string;
  vantage: string;
  started_at: string;
  duration_ms: number;
  steps: number;
  failed_steps: string[];
  known_failing: string[];
  /** Advisory steps that did not pass */
  advisories: string[];
  slo_breaches: string[];
  detail?: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Checks
// ---------------------------------------------------------------------------

export const check = {
  status(res: Pick<ApiResponse, "status">, expected: number | number[]): Check {
    const want = Array.isArray(expected) ? expected : [expected];
    return { name: "status", ok: want.includes(res.status), actual: res.status, expected: want.length === 1 ? want[0] : want };
  },
  equals(name: string, actual: unknown, expected: unknown): Check {
    return { name, ok: deepEqual(actual, expected), actual, expected };
  },
  truthy(name: string, actual: unknown): Check {
    return { name, ok: !!actual, actual };
  },
  oneOf(name: string, actual: unknown, allowed: unknown[]): Check {
    return { name, ok: allowed.some((a) => deepEqual(a, actual)), actual, expected: allowed };
  },
  /** |actual − expected| ≤ max(abs, pct × |expected|) */
  within(name: string, actual: number, expected: number, tol: { pct?: number; abs?: number }): Check {
    const limit = Math.max(tol.abs ?? 0, (tol.pct ?? 0) * Math.abs(expected));
    const ok = Number.isFinite(actual) && Math.abs(actual - expected) <= limit;
    return { name, ok, actual, expected: `${expected} ± ${round(limit)}` };
  },
  atMost(name: string, actual: number, limit: number): Check {
    return { name, ok: Number.isFinite(actual) && actual <= limit, actual, expected: `<= ${limit}` };
  },
  atLeast(name: string, actual: number, limit: number): Check {
    return { name, ok: Number.isFinite(actual) && actual >= limit, actual, expected: `>= ${limit}` };
  },
  finiteNonNegative(name: string, actual: unknown): Check {
    return { name, ok: typeof actual === "number" && Number.isFinite(actual) && actual >= 0, actual };
  },
  isoTime(name: string, actual: unknown): Check {
    return { name, ok: typeof actual === "string" && Number.isFinite(Date.parse(actual)), actual };
  },
  /** Timestamps (ISO strings) in non-decreasing order */
  ascending(name: string, values: string[]): Check {
    for (let i = 1; i < values.length; i++) {
      if (values[i] < values[i - 1]) return { name, ok: false, actual: `${values[i - 1]} > ${values[i]} at ${i}` };
    }
    return { name, ok: true };
  },
};

const round = (n: number) => Math.round(n * 1000) / 1000;

export function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== "object") return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a as object);
  const kb = Object.keys(b as object);
  if (ka.length !== kb.length) return false;
  return ka.every((k) => deepEqual((a as any)[k], (b as any)[k]));
}

// ---------------------------------------------------------------------------
// SLOs (config/slo.json)
// ---------------------------------------------------------------------------

export type SloName =
  | "health" | "auth" | "write" | "guardian_read" | "live_track_freshness" | "trip_discovery"
  | "location_freshness" | "home_timer_overdue" | "sos_trigger_to_guardian" | "sos_push_recorded" | "nearby";

let sloCache: Record<string, any> | null = null;

export function loadSlo(file = path.join(__dirname, "..", "config", "slo.json")): Record<string, any> {
  if (!sloCache) sloCache = JSON.parse(fs.readFileSync(file, "utf8"));
  return sloCache!;
}

/** Per-call latency budget for an SLO name (p95 or max). */
export function sloMs(name: SloName): number {
  const s = loadSlo()[name];
  return s?.p95_ms ?? s?.max_ms;
}

// ---------------------------------------------------------------------------
// Recorder
// ---------------------------------------------------------------------------

export type Emit = (line: StepLine | JourneyResult) => void;

export interface StepInput {
  res?: ApiResponse;
  checks?: Check[];
  slo?: SloName | number;
  /** Measured latency when there is no single response (e.g. freshness) */
  latencyMs?: number;
  knownFailing?: string;
  advisory?: string;
  detail?: Record<string, unknown>;
  error?: string;
}

export class JourneyRecorder {
  readonly steps: StepLine[] = [];
  private started = Date.now();

  constructor(
    readonly journey: string,
    private ctx: { vantage: string; target: string; emit?: Emit },
  ) {}

  record(step: string, input: StepInput): StepLine {
    const checks = input.checks ?? (input.res ? [check.status(input.res, 200)] : []);
    const failed = checks.filter((c) => !c.ok);
    const latency = input.latencyMs ?? input.res?.latencyMs;
    const sloLimit = typeof input.slo === "number" ? input.slo : input.slo ? sloMs(input.slo) : undefined;
    const transportError = input.res?.status === 0 ? input.res.error : undefined;
    const line: StepLine = {
      synthetic: true,
      journey: this.journey,
      step,
      ok: failed.length === 0 && !input.error,
      at: new Date().toISOString(),
      vantage: this.ctx.vantage,
      target: this.ctx.target,
      ...(latency != null ? { latency_ms: latency } : {}),
      ...(input.res ? { status: input.res.status, attempts: input.res.attempts } : {}),
      ...(sloLimit != null && latency != null ? { slo_ms: sloLimit, slo_met: latency <= sloLimit } : {}),
      ...(input.knownFailing ? { known_failing: input.knownFailing } : {}),
      ...(input.advisory ? { advisory: input.advisory } : {}),
      ...(failed.length ? { checks: failed } : {}),
      ...(input.error || transportError ? { error: input.error ?? transportError } : {}),
      ...(input.detail ? { detail: input.detail } : {}),
    };
    this.steps.push(line);
    this.ctx.emit?.(line);
    return line;
  }

  /** Run a step body; an exception becomes a failed step instead of ending the run. */
  async step<T>(step: string, fn: () => Promise<{ value?: T } & StepInput>): Promise<T | undefined> {
    try {
      const out = await fn();
      this.record(step, out);
      return out.value;
    } catch (e) {
      this.record(step, { error: (e as Error).message ?? String(e) });
      return undefined;
    }
  }

  get failed(): boolean {
    return this.steps.some((s) => !s.ok && !s.known_failing && !s.advisory);
  }

  finish(detail?: Record<string, unknown>): JourneyResult {
    const result: JourneyResult = {
      journey_result: this.journey,
      ok: !this.failed,
      target: this.ctx.target,
      vantage: this.ctx.vantage,
      started_at: new Date(this.started).toISOString(),
      duration_ms: Date.now() - this.started,
      steps: this.steps.length,
      failed_steps: this.steps.filter((s) => !s.ok && !s.known_failing && !s.advisory).map((s) => s.step),
      known_failing: this.steps.filter((s) => !s.ok && s.known_failing).map((s) => s.step),
      advisories: this.steps.filter((s) => !s.ok && s.advisory && !s.known_failing).map((s) => s.step),
      slo_breaches: this.steps.filter((s) => s.slo_met === false).map((s) => s.step),
      ...(detail ? { detail } : {}),
    };
    this.ctx.emit?.(result);
    return result;
  }
}
