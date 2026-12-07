"use strict";
/**
 * Where a load test may go. Only this machine (the Firebase emulator) by default:
 * anything else — *.cloudfunctions.net, *.run.app, a custom domain, the relay —
 * could be production, and a load test there pages real families' guardians with
 * nothing, but costs real money and can starve real SOS requests of instances.
 * A remote target needs LOADTEST_ALLOW_PROD=1, set deliberately for a staging project.
 */

const fs = require("fs");
const path = require("path");

const DEFAULT_TARGET = "http://127.0.0.1:5001/demo-loadtest/us-central1/api";
/** The production project: never seeded, and named in every refusal. */
const PRODUCTION_PROJECT = "sweethome-b4e82";

const LOOPBACK = new Set(["localhost", "127.0.0.1", "::1", "0.0.0.0"]);

/**
 * Cloud Run hosts of the api / apiCritical functions (gen 2), in both URL forms:
 * api-<hash>-uc.a.run.app and api-<project number>.<region>.run.app. A staging
 * project is load-tested through its cloudfunctions.net URL (it names the project).
 */
const API_RUN_APP_HOSTS = [
  /^api(critical)?-[a-z0-9]+-[a-z]{2,4}\.a\.run\.app$/i,
  /^api(critical)?-\d+\.[a-z0-9-]+\.run\.app$/i,
];

/** Production deploy settings whose hosts are never a load-test target (the relay among them). */
const PRODUCTION_ENV_FILES = [".env", `.env.${PRODUCTION_PROJECT}`];
const PRODUCTION_URL_KEYS = ["PUBLIC_API_BASE_URL", "PUBLIC_LINK_BASE_URL"];
const FUNCTIONS_DIR = path.resolve(__dirname, "../../functions");

/** "https://api.x.com/v1", "api.x.com", " a.com , b.com " → host names */
function hostsOf(raw) {
  const out = [];
  for (const item of String(raw ?? "").split(/[\s,]+/)) {
    if (!item) continue;
    let host = item;
    try {
      if (/^[a-z][a-z0-9+.-]*:\/\//i.test(item)) host = new URL(item).hostname;
    } catch {
      continue;
    }
    host = host.toLowerCase().replace(/^\[|\]$/g, "").replace(/^\*\./, "").replace(/\.$/, "").split("/")[0];
    if (host) out.push(host);
  }
  return out;
}

/** KEY=value lines of a dotenv file, or {} when it is missing / unreadable */
function readEnvFile(file) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return {};
  }
  const out = {};
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Z0-9_]+)\s*=\s*(.*)$/.exec(line);
    if (m) out[m[1]] = m[2].replace(/^(['"])(.*)\1$/, "$2").trim();
  }
  return out;
}

/**
 * Hosts refused even with LOADTEST_ALLOW_PROD=1: LOADTEST_DENY_HOSTS (comma /
 * space separated hosts or URLs; a host also covers its subdomains) and the
 * production public URLs (PUBLIC_API_BASE_URL / PUBLIC_LINK_BASE_URL — the custom
 * domain and the HK relay) from the environment and from functions/.env and
 * functions/.env.<production project>.
 */
function deniedHosts(env = process.env, opts = {}) {
  const dir = opts.functionsDir ?? FUNCTIONS_DIR;
  const hosts = new Set(hostsOf(env.LOADTEST_DENY_HOSTS));
  const sources = [env, ...PRODUCTION_ENV_FILES.map((f) => readEnvFile(path.join(dir, f)))];
  for (const src of sources) {
    for (const key of PRODUCTION_URL_KEYS) for (const h of hostsOf(src[key])) hosts.add(h);
  }
  return hosts;
}

/** Why this URL is production no matter what, or null */
function productionReason(u, url, env, opts) {
  const host = u.hostname.toLowerCase();
  if (url.toLowerCase().includes(PRODUCTION_PROJECT)) return `${PRODUCTION_PROJECT} is PRODUCTION`;
  if (API_RUN_APP_HOSTS.some((re) => re.test(host))) return `${host} is the api's Cloud Run host`;
  for (const d of deniedHosts(env, opts)) {
    if (host === d || host.endsWith(`.${d}`)) return `${host} is on the deny list (${d})`;
  }
  return null;
}

function isLoopback(hostname) {
  const h = String(hostname).toLowerCase().replace(/^\[|\]$/g, "");
  return LOOPBACK.has(h) || h.endsWith(".localhost") || /^127\.\d+\.\d+\.\d+$/.test(h);
}

/**
 * { ok: true, local } or { ok: false, reason }.
 * Production (the project id anywhere in the URL, the api's *.run.app hosts, the
 * deny list) is refused always — LOADTEST_ALLOW_PROD=1 opens staging only.
 * @param {string} url
 * @param {Record<string, string | undefined>} env
 * @param {{ functionsDir?: string }} opts
 */
function checkTarget(url, env = process.env, opts = {}) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return { ok: false, reason: `not a URL: ${JSON.stringify(url)}` };
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    return { ok: false, reason: `not an http(s) URL: ${url}` };
  }
  if (isLoopback(u.hostname)) return { ok: true, local: true };
  const production = productionReason(u, url, env, opts);
  if (production) {
    return {
      ok: false,
      reason: `refusing to load-test ${u.host}: ${production}. Never load-test production, ` +
        "LOADTEST_ALLOW_PROD=1 or not (see loadtest/README.md).",
    };
  }
  if (env.LOADTEST_ALLOW_PROD === "1") return { ok: true, local: false };
  return {
    ok: false,
    reason:
      `refusing to load-test ${u.host}: only the local emulator is allowed by default. ` +
      "For a staging project set LOADTEST_ALLOW_PROD=1 deliberately (see loadtest/README.md).",
  };
}

module.exports = { DEFAULT_TARGET, PRODUCTION_PROJECT, checkTarget, isLoopback, deniedHosts };
