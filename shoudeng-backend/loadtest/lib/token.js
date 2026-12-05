"use strict";
const crypto = require("crypto");

const b64url = (buf) => Buffer.from(buf).toString("base64url");

/**
 * An access token for `uid`.
 * - LOADTEST_JWT_SECRET set (a staging project): HS256-signed exactly like
 *   services/session.ts signs access tokens ({ uid, type: "access" }).
 * - Unset (the emulator): the emulator's auth middleware only decodes the payload,
 *   so the signature is a placeholder.
 */
function accessToken(uid, secret = process.env.LOADTEST_JWT_SECRET) {
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const payload = b64url(JSON.stringify({ uid, type: "access", iat: now, exp: now + 3600 }));
  const signature = secret
    ? crypto.createHmac("sha256", secret).update(`${header}.${payload}`).digest("base64url")
    : "emulator";
  return `${header}.${payload}.${signature}`;
}

module.exports = { accessToken };
