import type { ApiClient } from "../api";
import type { Emit, JourneyResult } from "../assert";
import type { AuthDeps } from "../auth";
import type { RunnerEnv } from "../env";

export interface JourneyContext {
  env: RunnerEnv;
  /** Client without a session (health, auth calls) */
  api: ApiClient;
  emit: Emit;
  /** Test seams: signer, access-token source, API key, fetch */
  authDeps?: AuthDeps;
  /** Bot override (--bot) */
  bot?: string;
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
