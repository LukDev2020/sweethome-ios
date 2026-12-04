#!/usr/bin/env node
/**
 * synth — remote verification bots (design: .claude/audit-2026-12-04/remote-bots.md)
 *
 *   synth run <journey> [--target emulator|prod] [--dry-run] [--bot <uid>] [--quiet]
 *   synth travel [--via direct,relay] [--relay <url>] [--out <file>] [--label <text>]
 *                [--samples N] [--timeout <ms>] [--json]
 *   synth auth-check [--target prod]      read-only: which custom-token signer works here
 *   synth traces                          GPS traces and their expected values
 *   synth list                            journeys (built and planned)
 *
 * Production needs `--target prod` AND SYNTH_ALLOW_PROD=1 (a dry run only needs the flag).
 * Exit codes: 0 pass, 1 a journey / probe failed, 2 usage or configuration error.
 */
import * as fs from "fs";
import * as path from "path";
import { ApiClient } from "./api";
import { checkIamSigning, describeLoginPath, gcloudAccessToken, readFirebaseApiKey, AuthDeps } from "./auth";
import { StepLine, JourneyResult } from "./assert";
import { ConfigError, resolveEnv, Target, RunnerEnv } from "./env";
import { traceExpectations } from "./expected";
import { JOURNEYS, PLANNED, findJourney } from "./journeys";
import { defaultTargets, renderTravel, runTravel, ProbeDeps } from "./journeys/j8-reachability";
import { parseGpx } from "./replay";
import { jsonLineEmitter, renderSteps } from "./report";

export interface CliIO {
  out: (s: string) => void;
  err: (s: string) => void;
  env: NodeJS.ProcessEnv;
  /** Test seams */
  authDeps?: AuthDeps;
  probeDeps?: ProbeDeps;
  fetchImpl?: typeof fetch;
}

const defaultIO: CliIO = {
  out: (s) => process.stdout.write(s),
  err: (s) => process.stderr.write(s),
  env: process.env,
};

interface Parsed {
  cmd: string;
  args: string[];
  flags: Record<string, string | boolean>;
}

const BOOL_FLAGS = new Set(["dry-run", "json", "quiet", "help"]);

export function parseArgs(argv: string[]): Parsed {
  const args: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (eq > 0) flags[a.slice(2, eq)] = a.slice(eq + 1);
      else if (BOOL_FLAGS.has(a.slice(2))) flags[a.slice(2)] = true;
      else if (i + 1 < argv.length && !argv[i + 1].startsWith("--")) flags[a.slice(2)] = argv[++i];
      else flags[a.slice(2)] = true;
    } else args.push(a);
  }
  return { cmd: args.shift() ?? "help", args, flags };
}

const USAGE = `synth — Beaconify remote verification bots

  synth run <journey> [--target emulator|prod] [--dry-run] [--bot <uid>] [--quiet]
  synth travel [--via direct,relay] [--relay <url>] [--out <file>] [--label <text>] [--samples N] [--timeout <ms>] [--json]
  synth auth-check [--target emulator|prod]
  synth traces
  synth list

Production: --target prod AND SYNTH_ALLOW_PROD=1 (dry runs need only the flag).
Sign-in: SYNTH_SIGNER=iam|keyfile|refresh|emulator (see README.md).
`;

export async function main(argv: string[], io: CliIO = defaultIO): Promise<number> {
  const p = parseArgs(argv);
  try {
    switch (p.cmd) {
      case "run": return await cmdRun(p, io);
      case "travel": return await cmdTravel(p, io);
      case "auth-check": return await cmdAuthCheck(p, io);
      case "traces": return cmdTraces(io);
      case "list": return cmdList(io);
      case "help": case "--help": case "-h":
        io.out(USAGE);
        return 0;
      default:
        io.err(`unknown command "${p.cmd}"\n\n${USAGE}`);
        return 2;
    }
  } catch (e) {
    if (e instanceof ConfigError) {
      io.err(`synth: ${e.message}\n`);
      return 2;
    }
    io.err(`synth: ${(e as Error).message}\n`);
    return 2;
  }
}

function targetOf(p: Parsed): Target {
  const t = (p.flags.target as string) ?? "emulator";
  if (t !== "emulator" && t !== "prod") throw new ConfigError(`--target must be emulator or prod, got "${t}"`);
  return t;
}

async function cmdRun(p: Parsed, io: CliIO): Promise<number> {
  const name = p.args[0];
  if (!name) throw new ConfigError("usage: synth run <journey> (see `synth list`)");
  const journey = findJourney(name);
  if (!journey) {
    const planned = PLANNED[name];
    throw new ConfigError(planned ? `journey "${name}" is not built yet: ${planned}` : `unknown journey "${name}" (see \`synth list\`)`);
  }
  const dryRun = p.flags["dry-run"] === true;
  const env = resolveEnv({ target: targetOf(p), dryRun }, io.env);
  const bot = typeof p.flags.bot === "string" ? p.flags.bot : undefined;

  if (dryRun) {
    io.out(`DRY RUN — nothing is sent\n`);
    io.out(`journey: ${journey.name} (${journey.id}) — ${journey.summary}\n`);
    io.out(`target:  ${env.target}  api ${env.apiBase}  vantage ${env.vantage}\n`);
    if (env.target === "prod" && !env.prodAllowed) io.out(`note:    a real prod run also needs SYNTH_ALLOW_PROD=1\n`);
    journey.plan({ env, bot }).forEach((l, i) => io.out(`  ${i + 1}. ${l}\n`));
    return 0;
  }

  const api = new ApiClient({ baseUrl: env.apiBase, timeoutMs: env.timeoutMs, fetchImpl: io.fetchImpl });
  const lines: Array<StepLine | JourneyResult> = [];
  const emitJson = jsonLineEmitter(io.out);
  const emit = (l: StepLine | JourneyResult) => {
    lines.push(l);
    if (!p.flags.quiet) emitJson(l);
  };
  const result = await journey.run({ env, api, emit, authDeps: io.authDeps, bot });
  const steps = lines.filter((l): l is StepLine => "step" in l);
  io.err(`\n${journey.name} on ${env.target}: ${result.ok ? "PASS" : "FAIL"} in ${result.duration_ms} ms\n${renderSteps(steps)}\n`);
  return result.ok ? 0 : 1;
}

async function cmdTravel(p: Parsed, io: CliIO): Promise<number> {
  const via = String(p.flags.via ?? "direct,relay").split(",").map((s) => s.trim()).filter(Boolean);
  for (const v of via) if (v !== "direct" && v !== "relay") throw new ConfigError(`--via takes direct and/or relay, got "${v}"`);
  const relay = (p.flags.relay as string) || io.env.SYNTH_RELAY_BASE || null;
  if (relay && !/^https:\/\//.test(relay) && !/^http:\/\/(127\.0\.0\.1|localhost)/.test(relay)) {
    throw new ConfigError("--relay must be an https:// URL");
  }
  const samples = Number(p.flags.samples ?? 3);
  const timeoutMs = Number(p.flags.timeout ?? 8000);
  if (!(samples >= 1 && samples <= 10)) throw new ConfigError("--samples must be 1–10");
  // The API base is fixed to production on purpose: only its public GET /health is used
  const targets = defaultTargets({ relayBase: relay, via, apiBase: io.env.SYNTH_TRAVEL_API_BASE });
  if (!targets.length) throw new ConfigError("nothing to probe (relay requested but no --relay URL)");

  const report = await runTravel({
    targets, samples, timeoutMs, via,
    label: typeof p.flags.label === "string" ? p.flags.label : null,
    deps: io.probeDeps,
  });
  if (via.includes("relay") && !relay) report.verdicts.push("Relay not probed: no --relay URL (or SYNTH_RELAY_BASE) given.");

  if (p.flags.json) io.out(JSON.stringify(report, null, 2) + "\n");
  else io.out(renderTravel(report));
  if (typeof p.flags.out === "string") {
    const file = expandHome(p.flags.out, io.env);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(report, null, 2) + "\n");
    io.err(`report written to ${file}\n`);
  }
  // Exit 1 only when the API is unreachable by every path that was tried
  const paths = report.results.filter((r) => r.group === "api" || r.group === "relay");
  return paths.length && !paths.some((r) => r.ok) ? 1 : 0;
}

function expandHome(f: string, env: NodeJS.ProcessEnv): string {
  return f.startsWith("~/") ? path.join(env.HOME ?? "", f.slice(2)) : path.resolve(f);
}

async function cmdAuthCheck(p: Parsed, io: CliIO): Promise<number> {
  const env = resolveEnv({ target: targetOf(p), dryRun: true }, io.env);
  io.out(`target ${env.target}, signer ${env.signer}\n`);
  describeLoginPath(env).forEach((l) => io.out(`  ${l}\n`));
  let ok = true;

  if (env.target === "prod" || env.signer !== "emulator") {
    try {
      const key = readFirebaseApiKey(env.googleServiceInfoPath, io.env);
      io.out(`  API key: found (${key.length} chars, not shown)\n`);
    } catch (e) {
      ok = false;
      io.out(`  API key: MISSING — ${(e as Error).message}\n`);
    }
  }
  if (env.signer === "iam") {
    if (!env.signerServiceAccount) {
      io.out("  signer: SYNTH_SIGNER_SA is not set\n");
      return 1;
    }
    try {
      const source = io.authDeps?.accessTokenSource ?? gcloudAccessToken(env.gcloudAccount);
      const r = await checkIamSigning(env.signerServiceAccount, source, io.fetchImpl ?? fetch);
      io.out(`  IAM: caller holds [${r.granted.join(", ") || "none"}] on ${env.signerServiceAccount}\n`);
      if (!r.canSign) {
        ok = false;
        io.out(`  → cannot sign. Needs roles/iam.serviceAccountTokenCreator on ${env.signerServiceAccount} (owner's OK; see README "Signing").\n`);
      } else io.out("  → can sign custom tokens.\n");
    } catch (e) {
      ok = false;
      io.out(`  IAM check failed: ${(e as Error).message}\n`);
    }
  }
  if (env.signer === "keyfile") {
    io.out(`  key file: ${env.keyFile ? (fs.existsSync(env.keyFile) ? "present" : "MISSING") : "not set"}\n`);
    if (!env.keyFile || !fs.existsSync(env.keyFile)) ok = false;
  }
  if (env.signer === "refresh") {
    io.out(`  refresh dir: ${env.refreshDir ?? "not set"}\n`);
    if (!env.refreshDir) ok = false;
  }
  return ok ? 0 : 1;
}

function cmdTraces(io: CliIO): number {
  const dir = path.join(__dirname, "..", "traces");
  const rows = fs.readdirSync(dir).filter((f) => f.endsWith(".gpx")).sort();
  for (const f of rows) {
    const t = parseGpx(fs.readFileSync(path.join(dir, f), "utf8"));
    const e = traceExpectations(t);
    io.out(`${f}\n  ${(e.lengthMeters / 1000).toFixed(2)} km, ${(e.durationSeconds / 60).toFixed(1)} min, max ${e.maxSpeed.toFixed(1)} m/s, ` +
      `${e.fixCount} fixes at 1 Hz, server band "${e.mode}"\n`);
  }
  return 0;
}

function cmdList(io: CliIO): number {
  io.out("built:\n");
  for (const j of JOURNEYS) io.out(`  ${j.name.padEnd(10)} ${j.id}  ${j.summary}\n`);
  io.out("  travel     J8  reachability matrix (synth travel), no account\n");
  io.out("planned:\n");
  for (const [k, v] of Object.entries(PLANNED)) io.out(`  ${k.padEnd(10)} ${v}\n`);
  return 0;
}

export type { RunnerEnv };

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => process.exit(code));
}
