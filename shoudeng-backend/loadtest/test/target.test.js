"use strict";
const test = require("node:test");
const assert = require("node:assert");
const { checkTarget, DEFAULT_TARGET } = require("../lib/target");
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
  assert.deepStrictEqual(checkTarget("https://us-central1-some-staging.cloudfunctions.net/api", { LOADTEST_ALLOW_PROD: "1" }), { ok: true, local: false });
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
