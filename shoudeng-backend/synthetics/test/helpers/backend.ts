/**
 * The real Functions Express app (functions/src/app.ts, production middleware order)
 * on an ephemeral loopback port, backed by the in-memory fakeAdmin — plus a fake
 * Identity Toolkit that verifies RS256 custom tokens like Google does.
 *
 * Not the emulator: FUNCTIONS_EMULATOR stays unset, so /v1/auth/login really calls
 * admin.auth().verifyIdToken (fakeAdmin's validTokens) and the auth middleware really
 * verifies the session JWT.
 */
import * as crypto from "crypto";
import * as fs from "fs";
import * as http from "http";
import * as os from "os";
import * as path from "path";
import { AddressInfo } from "net";

// eslint-disable-next-line @typescript-eslint/no-var-requires
export const fake = require("../../../functions/src/__tests__/helpers/fakeAdmin");

export interface Backend {
  apiBase: string;
  close(): Promise<void>;
}

export async function startBackend(): Promise<Backend> {
  if (!fs.existsSync(path.join(__dirname, "..", "..", "..", "functions", "node_modules", "express"))) {
    throw new Error("the in-process test mounts ../functions: run `npm ci` in shoudeng-backend/functions first");
  }
  delete process.env.FUNCTIONS_EMULATOR;
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { app } = require("../../../functions/src/app");
  const server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const { port } = server.address() as AddressInfo;
  return {
    apiBase: `http://127.0.0.1:${port}`,
    close: () => new Promise((r) => server.close(() => r())),
  };
}

export interface FakeIdentityToolkit {
  base: string;
  keyFile: string;
  serviceAccount: string;
  apiKey: string;
  calls: Array<{ bundleId?: string; keyOk: boolean; uid?: string; error?: string }>;
  close(): Promise<void>;
}

/** A service-account key file + an Identity Toolkit that only trusts that key. */
export async function startIdentityToolkit(): Promise<FakeIdentityToolkit> {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const serviceAccount = "synthetics-runner@demo-shoudeng.iam.gserviceaccount.com";
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "synth-sa-"));
  const keyFile = path.join(dir, "sa.json");
  fs.writeFileSync(keyFile, JSON.stringify({
    type: "service_account",
    client_email: serviceAccount,
    private_key: privateKey.export({ type: "pkcs8", format: "pem" }),
  }), { mode: 0o600 });
  const apiKey = "test-api-key-" + crypto.randomBytes(6).toString("hex");
  const calls: FakeIdentityToolkit["calls"] = [];

  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      const url = new URL(req.url ?? "/", "http://x");
      const call: FakeIdentityToolkit["calls"][number] = {
        bundleId: req.headers["x-ios-bundle-identifier"] as string | undefined,
        keyOk: url.searchParams.get("key") === apiKey,
      };
      calls.push(call);
      const fail = (status: number, message: string) => {
        call.error = message;
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { code: status, message } }));
      };
      if (req.method !== "POST" || url.pathname !== "/v1/accounts:signInWithCustomToken") return fail(404, "NOT_FOUND");
      if (!call.keyOk) return fail(400, "API key not valid. Please pass a valid API key.");
      const { token, returnSecureToken } = JSON.parse(body || "{}");
      if (!returnSecureToken) return fail(400, "MISSING_RETURN_SECURE_TOKEN");
      const [h, p, s] = String(token).split(".");
      const header = JSON.parse(Buffer.from(h, "base64url").toString());
      const claims = JSON.parse(Buffer.from(p, "base64url").toString());
      const okSig = header.alg === "RS256" &&
        crypto.createVerify("RSA-SHA256").update(`${h}.${p}`).verify(publicKey, Buffer.from(s, "base64url"));
      const now = Date.now() / 1000;
      if (!okSig) return fail(400, "INVALID_CUSTOM_TOKEN");
      if (claims.iss !== serviceAccount || claims.sub !== serviceAccount) return fail(400, "INVALID_CUSTOM_TOKEN : iss");
      if (claims.aud !== "https://identitytoolkit.googleapis.com/google.identity.identitytoolkit.v1.IdentityToolkit") return fail(400, "INVALID_CUSTOM_TOKEN : aud");
      if (!(claims.iat <= now + 5 && claims.exp > now && claims.exp - claims.iat <= 3600)) return fail(400, "INVALID_CUSTOM_TOKEN : time");
      call.uid = claims.uid;
      const idToken = "idt_" + crypto.randomBytes(12).toString("hex");
      // What Firebase puts in an ID token minted from a custom token (the backend
      // accepts custom-token sign-ins for synthbot-* uids only)
      fake.validTokens.set(idToken, { uid: claims.uid, firebase: { sign_in_provider: "custom" } });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ kind: "identitytoolkit#VerifyCustomTokenResponse", idToken, refreshToken: "fb-refresh", expiresIn: "3600" }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const { port } = server.address() as AddressInfo;
  return {
    base: `http://127.0.0.1:${port}/v1`,
    keyFile, serviceAccount, apiKey, calls,
    close: () => new Promise((r) => server.close(() => r())),
  };
}

/** Bots as `synth provision` would leave them (users docs + guardian link), no phone. */
export function seedFleet(): void {
  const createdAt = fake.FakeTimestamp.now();
  const user = (uid: string, role: string, displayName: string, extra: Record<string, unknown> = {}) =>
    fake.seed(`users/${uid}`, { displayName, role, phone: "", countryCode: "CN", timeZone: "Asia/Shanghai", cityName: "Shanghai", createdAt, ...extra });
  user("synthbot-sh-person-1", "protected", "SYNTH 秀兰");
  user("synthbot-sh-guardian-1", "guardian", "SYNTH 守护");
  user("synthbot-outsider-1", "guardian", "SYNTH outsider", { timeZone: "Asia/Tokyo", cityName: "Tokyo", countryCode: "JP" });
  fake.seed("guardian_links/synthbot-sh-guardian-1_synthbot-sh-person-1", {
    guardianId: "synthbot-sh-guardian-1",
    protectedPersonId: "synthbot-sh-person-1",
    status: "active",
    createdAt,
  });
}
