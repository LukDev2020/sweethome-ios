import type { ApiClient } from "../api";
import type { Emit, JourneyResult } from "../assert";
import type { AuthDeps } from "../auth";
import type { RunnerEnv } from "../env";
import type { Fleet } from "../fleet";
import type { JourneyOptions } from "../options";
import type { BotPool } from "../pool";
import type { Clock } from "../replay";
import type { ProbeDeps, ProbeTarget } from "./j8-reachability";

export interface JourneyContext {
  env: RunnerEnv;
  /** Client without a session (health, auth calls) */
  api: ApiClient;
  emit: Emit;
  /** Test seams: signer, access-token source, API key, fetch */
  authDeps?: AuthDeps;
  /** Bot override (--bot) */
  bot?: string;
  /** Wall clock for waits and timestamps (the sim test passes a simulated one) */
  clock?: Clock;
  /** Shared sign-ins for the run (created on demand) */
  pool?: BotPool;
  /** The fleet (config/bots.<target>.json by default) */
  fleet?: Fleet;
  options?: Partial<JourneyOptions>;
  /** J8: probe targets / socket seams (tests) */
  probe?: { targets?: ProbeTarget[]; deps?: ProbeDeps; samples?: number; timeoutMs?: number };
}

export interface Journey {
  /** CLI name */
  name: string;
  /** Design id (J0…J9) */
  id: string;
  summary: string;
  /** Human plan for --dry-run: one line per step, no network */
  plan(ctx: { env: RunnerEnv; bot?: string }): string[];
  run(ctx: JourneyContext): Promise<JourneyResult>;
}
