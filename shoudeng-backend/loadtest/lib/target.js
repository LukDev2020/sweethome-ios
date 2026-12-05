"use strict";
/**
 * Where a load test may go. Only this machine (the Firebase emulator) by default:
 * anything else — *.cloudfunctions.net, *.run.app, a custom domain, the relay —
 * could be production, and a load test there pages real families' guardians with
 * nothing, but costs real money and can starve real SOS requests of instances.
 * A remote target needs LOADTEST_ALLOW_PROD=1, set deliberately for a staging project.
 */

const DEFAULT_TARGET = "http://127.0.0.1:5001/demo-loadtest/us-central1/api";
/** The production project: never seeded, and named in every refusal. */
const PRODUCTION_PROJECT = "sweethome-b4e82";

const LOOPBACK = new Set(["localhost", "127.0.0.1", "::1", "0.0.0.0"]);

function isLoopback(hostname) {
  const h = String(hostname).toLowerCase().replace(/^\[|\]$/g, "");
  return LOOPBACK.has(h) || h.endsWith(".localhost") || /^127\.\d+\.\d+\.\d+$/.test(h);
}

/**
 * { ok: true, local } or { ok: false, reason }.
 * @param {string} url
 * @param {Record<string, string | undefined>} env
 */
function checkTarget(url, env = process.env) {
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
  if (env.LOADTEST_ALLOW_PROD === "1") return { ok: true, local: false };
  const prodHint = url.includes(PRODUCTION_PROJECT) ? ` (${PRODUCTION_PROJECT} is PRODUCTION)` : "";
  return {
    ok: false,
    reason:
      `refusing to load-test ${u.host}${prodHint}: only the local emulator is allowed by default. ` +
      "For a staging project set LOADTEST_ALLOW_PROD=1 deliberately (see loadtest/README.md).",
  };
}

module.exports = { DEFAULT_TARGET, PRODUCTION_PROJECT, checkTarget, isLoopback };
