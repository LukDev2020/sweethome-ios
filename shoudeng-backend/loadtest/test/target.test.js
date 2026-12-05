"use strict";
const test = require("node:test");
const assert = require("node:assert");
const { checkTarget, DEFAULT_TARGET, deniedHosts } = require("../lib/target");
const fs = require("fs");
const os = require("os");
const path = require("path");

/** A functions dir with no .env files (the tests must not depend on this machine's) */
const noEnvFiles = { functionsDir: fs.mkdtempSync(path.join(os.tmpdir(), "lt-noenv-")) };
const { accessToken } = require("../lib/token");
const crypto = require("crypto");

test("the emulator is the default and is allowed", () => {
  assert.ok(DEFAULT_TARGET.startsWith("http://127.0.0.1:5001/"));
  assert.deepStrictEqual(checkTarget(DEFAULT_TARGET, {}), { ok: true, local: true });
  assert.ok(checkTarget("http://localhost:5001/x/us-central1/api", {}).ok);
  assert.ok(checkTarget("http://[::1]:5001/api", {}).ok);
});

test("production and any remote host are refused without LOADTEST_ALLOW_PROD=1", () => {
  for (const url of [
    "https://us-central1-sweethome-b4e82.cloudfunctions.net/api",
    "https://us-central1-some-staging.cloudfunctions.net/api",
    "https://api-abc123-uc.a.run.app",
    "https://api.example.com",
    "http://localhost.evil.com/api",
  ]) {
    assert.strictEqual(checkTarget(url, {}).ok, false, url);
    assert.strictEqual(checkTarget(url, { LOADTEST_ALLOW_PROD: "true" }).ok, false, url); // only "1"
  }
  assert.match(checkTarget("https://us-central1-sweethome-b4e82.cloudfunctions.net/api", {}).reason, /PRODUCTION/);
  assert.deepStrictEqual(checkTarget("https://us-central1-some-staging.cloudfunctions.net/api", { LOADTEST_ALLOW_PROD: "1" }, noEnvFiles), { ok: true, local: false });
  assert.strictEqual(checkTarget("not a url", {}).ok, false);
  assert.strictEqual(checkTarget("file:///etc/passwd", {}).ok, false);
});

test("tokens: HS256 like services/session.ts when a secret is set", () => {
  const t = accessToken("lt-p-1", "s3cret");
  const [h, p, s] = t.split(".");
  assert.deepStrictEqual(JSON.parse(Buffer.from(p, "base64url")).uid, "lt-p-1");
  assert.strictEqual(JSON.parse(Buffer.from(p, "base64url")).type, "access");
  assert.strictEqual(s, crypto.createHmac("sha256", "s3cret").update(`${h}.${p}`).digest("base64url"));
});

test("production is refused even with LOADTEST_ALLOW_PROD=1", () => {
  const allow = { LOADTEST_ALLOW_PROD: "1" };
  for (const url of [
    "https://us-central1-sweethome-b4e82.cloudfunctions.net/api",
    "https://us-central1-SWEETHOME-B4E82.cloudfunctions.net/api",
    "https://sweethome-b4e82.web.app/x",
    "https://staging.example.com/?project=sweethome-b4e82",
    "https://api-abc123xyz-uc.a.run.app",
    "https://apicritical-abc123xyz-uc.a.run.app/v1/sos",
    "https://api-123456789012.us-central1.run.app",
  ]) {
    const v = checkTarget(url, allow, noEnvFiles);
    assert.strictEqual(v.ok, false, url);
    assert.match(v.reason, /Never load-test production/, url);
  }
  // A staging project's own functions URL and other run.app services stay possible
  assert.ok(checkTarget("https://us-central1-shoudeng-staging.cloudfunctions.net/api", allow, noEnvFiles).ok);
  assert.ok(checkTarget("https://loadsink-abc123-uc.a.run.app", allow, noEnvFiles).ok);
});

test("LOADTEST_DENY_HOSTS and the production public URLs are refused, subdomains too", () => {
  const env = {
    LOADTEST_ALLOW_PROD: "1",
    LOADTEST_DENY_HOSTS: "api.shoudeng.example, https://hk-relay.example.net/v1",
  };
  for (const url of [
    "https://api.shoudeng.example/v1/health",
    "https://eu.api.shoudeng.example/v1/health",
    "https://hk-relay.example.net/api",
    "https://HK-RELAY.example.net:8443/api",
  ]) assert.strictEqual(checkTarget(url, env, noEnvFiles).ok, false, url);
  assert.ok(checkTarget("https://notapi.shoudeng.example.org/v1", env, noEnvFiles).ok);
  // From the environment
  const relayEnv = { LOADTEST_ALLOW_PROD: "1", PUBLIC_LINK_BASE_URL: "https://relay.example.cn" };
  assert.strictEqual(checkTarget("https://relay.example.cn/api", relayEnv, noEnvFiles).ok, false);
});

test("the relay / custom domain configured in functions/.env files is refused", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lt-env-"));
  fs.writeFileSync(path.join(dir, ".env"), "# prod\nPUBLIC_LINK_BASE_URL=https://hk.relay.example/\nOTHER=x\n");
  fs.writeFileSync(path.join(dir, ".env.sweethome-b4e82"), 'PUBLIC_API_BASE_URL="https://api.custom.example"\n');
  fs.writeFileSync(path.join(dir, ".env.shoudeng-staging"), "PUBLIC_API_BASE_URL=https://api.staging.example\n");
  const opts = { functionsDir: dir };
  assert.deepStrictEqual([...deniedHosts({}, opts)].sort(), ["api.custom.example", "hk.relay.example"]);
  const allow = { LOADTEST_ALLOW_PROD: "1" };
  assert.strictEqual(checkTarget("https://hk.relay.example/api", allow, opts).ok, false);
  assert.strictEqual(checkTarget("https://api.custom.example/v1", allow, opts).ok, false);
  // The staging project's own settings do not deny staging
  assert.ok(checkTarget("https://api.staging.example/v1", allow, opts).ok);
});
