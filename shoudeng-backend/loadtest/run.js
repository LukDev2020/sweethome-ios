#!/usr/bin/env node
"use strict";
/**
 * node run.js <mix|checkin-spike|sos-burst> [--profile smoke|1k|5k] [--target URL] [--output report.json]
 *
 * Checks the target before Artillery starts: the local emulator by default; anything
 * else needs LOADTEST_ALLOW_PROD=1 (and LOADTEST_JWT_SECRET, so tokens verify).
 */
const path = require("path");
const fs = require("fs");
const { spawnSync } = require("child_process");
const { DEFAULT_TARGET, checkTarget } = require("./lib/target");

const SCENARIOS = ["mix", "checkin-spike", "sos-burst"];
const PROFILES = ["smoke", "1k", "5k"];

function parse(argv) {
  const out = { scenario: argv[0], profile: "smoke", target: process.env.LOADTEST_TARGET || DEFAULT_TARGET, output: undefined };
  for (let i = 1; i < argv.length; i++) {
    const [flag, value] = [argv[i], argv[i + 1]];
    if (flag === "--profile") { out.profile = value; i++; }
    else if (flag === "--target") { out.target = value; i++; }
    else if (flag === "--output") { out.output = value; i++; }
    else throw new Error(`unknown argument ${flag}`);
  }
  return out;
}

function main() {
  let opts;
  try {
    opts = parse(process.argv.slice(2));
  } catch (e) {
    console.error(e.message);
    return 2;
  }
  if (!SCENARIOS.includes(opts.scenario) || !PROFILES.includes(opts.profile)) {
    console.error(`usage: node run.js <${SCENARIOS.join("|")}> [--profile ${PROFILES.join("|")}] [--target URL] [--output file.json]`);
    return 2;
  }
  const verdict = checkTarget(opts.target);
  if (!verdict.ok) {
    console.error(`[loadtest] ${verdict.reason}`);
    return 2;
  }
  if (!verdict.local && !process.env.LOADTEST_JWT_SECRET) {
    console.error("[loadtest] a remote target verifies tokens: set LOADTEST_JWT_SECRET to that project's JWT_SECRET");
    return 2;
  }
  const bin = path.join(__dirname, "node_modules", ".bin", "artillery");
  if (!fs.existsSync(bin)) {
    console.error("[loadtest] Artillery is not installed: run `npm ci` in loadtest/");
    return 2;
  }
  const args = ["run", "--target", opts.target, "-e", opts.profile];
  if (opts.output) args.push("--output", opts.output);
  args.push(path.join(__dirname, "scenarios", `${opts.scenario}.yml`));
  console.log(`[loadtest] ${opts.scenario} / ${opts.profile} → ${opts.target}`);
  const r = spawnSync(bin, args, {
    stdio: "inherit",
    env: { ...process.env, LOADTEST_TARGET: opts.target, ARTILLERY_DISABLE_TELEMETRY: "true" },
  });
  return r.status ?? 1;
}

process.exitCode = main();
