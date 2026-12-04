import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  KeyFileSigner, IamSigner, EmulatorSigner, customTokenClaims, CUSTOM_TOKEN_AUDIENCE, readFirebaseApiKey,
  signInWithCustomToken, RefreshTokenStore, BotSession, loginBot, emulatorIdToken, decodeJwtPayload,
  checkIamSigning, makeSigner, AuthError, describeLoginPath,
} from "../src/auth";
import { ApiClient } from "../src/api";
import { resolveEnv } from "../src/env";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "synth-auth-"));

/** fetch stub: route by URL substring, record calls */
function stubFetch(routes: Array<[RegExp, (url: string, init: RequestInit) => { status: number; body: unknown }]>) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const f = (async (input: any, init: RequestInit = {}) => {
    const url = String(input);
    calls.push({ url, init });
    for (const [re, h] of routes) {
      if (re.test(url)) {
        const { status, body } = h(url, init);
        return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
      }
    }
    return new Response("{}", { status: 404 });
  }) as typeof fetch;
  return { f, calls };
}

function jwt(payload: object, secret = "s"): string {
  const h = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const p = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const sig = crypto.createHmac("sha256", secret).update(`${h}.${p}`).digest("base64url");
  return `${h}.${p}.${sig}`;
}

describe("custom tokens", () => {
  it("claims follow Firebase's custom-token format and only bots get one", () => {
    const c = customTokenClaims("sa@p.iam.gserviceaccount.com", "synthbot-sh-person-1", 1000);
    expect(c).toEqual({
      iss: "sa@p.iam.gserviceaccount.com", sub: "sa@p.iam.gserviceaccount.com",
      aud: CUSTOM_TOKEN_AUDIENCE, iat: 1000, exp: 4600, uid: "synthbot-sh-person-1",
    });
    expect(() => customTokenClaims("sa", "real-user-uid")).toThrow(/synthbot-/);
  });

  it("KeyFileSigner signs RS256 that the service account's public key verifies", async () => {
    const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
    const dir = tmp();
    const file = path.join(dir, "k.json");
    fs.writeFileSync(file, JSON.stringify({ type: "service_account", client_email: "x@y.iam.gserviceaccount.com", private_key: privateKey.export({ type: "pkcs8", format: "pem" }) }));
    const tok = await new KeyFileSigner(file).mint("synthbot-a");
    const [h, p, s] = tok.split(".");
    expect(JSON.parse(Buffer.from(h, "base64url").toString())).toEqual({ alg: "RS256", typ: "JWT" });
    expect(crypto.createVerify("RSA-SHA256").update(`${h}.${p}`).verify(publicKey, Buffer.from(s, "base64url"))).toBe(true);
    expect(decodeJwtPayload(tok)).toMatchObject({ uid: "synthbot-a", iss: "x@y.iam.gserviceaccount.com" });
  });

  it("KeyFileSigner explains that gcloud user credentials cannot sign", () => {
    const file = path.join(tmp(), "adc.json");
    fs.writeFileSync(file, JSON.stringify({ type: "authorized_user", client_id: "c", client_secret: "s", refresh_token: "r" }));
    expect(() => new KeyFileSigner(file)).toThrow(/authorized_user.*SYNTH_SIGNER=iam/);
  });

  it("IamSigner asks IAM Credentials signJwt for the claims, with the caller's access token", async () => {
    const { f, calls } = stubFetch([[/:signJwt$/, () => ({ status: 200, body: { keyId: "k1", signedJwt: "signed.jwt.value" } })]]);
    const signer = new IamSigner("runner@sweethome-b4e82.iam.gserviceaccount.com", async () => "ya29.token", "https://iamcredentials.example/v1", f);
    expect(await signer.mint("synthbot-sh-person-1")).toBe("signed.jwt.value");
    expect(calls[0].url).toBe("https://iamcredentials.example/v1/projects/-/serviceAccounts/runner%40sweethome-b4e82.iam.gserviceaccount.com:signJwt");
    expect((calls[0].init.headers as any).Authorization).toBe("Bearer ya29.token");
    const payload = JSON.parse(JSON.parse(String(calls[0].init.body)).payload);
    expect(payload).toMatchObject({ uid: "synthbot-sh-person-1", iss: "runner@sweethome-b4e82.iam.gserviceaccount.com", aud: CUSTOM_TOKEN_AUDIENCE });
  });

  it("IamSigner: a 403 says which role is missing", async () => {
    const { f } = stubFetch([[/:signJwt$/, () => ({ status: 403, body: { error: { message: "Permission 'iam.serviceAccounts.signJwt' denied" } } })]]);
    const signer = new IamSigner("fb@p.iam.gserviceaccount.com", async () => "t", "https://iam.example/v1", f);
    await expect(signer.mint("synthbot-x")).rejects.toThrow(/HTTP 403.*signJwt.*roles\/iam.serviceAccountTokenCreator on fb@p/);
  });

  it("EmulatorSigner makes an unsigned token; emulatorIdToken carries user_id", async () => {
    const t = await new EmulatorSigner().mint("synthbot-e");
    expect(t.endsWith(".")).toBe(true);
    expect(decodeJwtPayload(t)!.uid).toBe("synthbot-e");
    expect(decodeJwtPayload(emulatorIdToken("synthbot-e"))).toMatchObject({ user_id: "synthbot-e", sub: "synthbot-e" });
  });

  it("checkIamSigning reads permissions without changing anything", async () => {
    const { f, calls } = stubFetch([[/:testIamPermissions$/, () => ({ status: 200, body: { permissions: ["iam.serviceAccounts.signBlob"] } })]]);
    const r = await checkIamSigning("fb@sweethome-b4e82.iam.gserviceaccount.com", async () => "t", f, "https://iam.example/v1");
    expect(r).toEqual({ granted: ["iam.serviceAccounts.signBlob"], canSign: false });
    expect(calls[0].url).toContain("/projects/sweethome-b4e82/serviceAccounts/");
  });
});

describe("Identity Toolkit + API key", () => {
  it("reads API_KEY from GoogleService-Info.plist (XML) and prefers SYNTH_FIREBASE_API_KEY", () => {
    const file = path.join(tmp(), "GoogleService-Info.plist");
    fs.writeFileSync(file, `<?xml version="1.0"?><plist version="1.0"><dict>
      <key>CLIENT_ID</key><string>abc</string>
      <key>API_KEY</key>
      <string>AIzaTEST-not-real_123</string>
      <key>PROJECT_ID</key><string>p</string></dict></plist>`);
    expect(readFirebaseApiKey(file, {})).toBe("AIzaTEST-not-real_123");
    expect(readFirebaseApiKey(file, { SYNTH_FIREBASE_API_KEY: "override" })).toBe("override");
    expect(() => readFirebaseApiKey(path.join(tmp(), "missing.plist"), {})).toThrow(/SYNTH_GOOGLE_SERVICE_INFO/);
  });

  it("sends the iOS bundle header and keeps the key out of errors", async () => {
    const { f, calls } = stubFetch([[/signInWithCustomToken/, () => ({ status: 400, body: { error: { message: "INVALID_CUSTOM_TOKEN" } } })]]);
    const err = await signInWithCustomToken("ct", { base: "https://idt.example/v1", apiKey: "SECRETKEY", iosBundleId: "com.shoudeng.app", fetchImpl: f }).catch((e) => e);
    expect(err.message).toBe("signInWithCustomToken HTTP 400: INVALID_CUSTOM_TOKEN");
    expect((calls[0].init.headers as any)["X-Ios-Bundle-Identifier"]).toBe("com.shoudeng.app");
    expect(JSON.parse(String(calls[0].init.body))).toEqual({ token: "ct", returnSecureToken: true });

    const boom = (async () => { throw new Error("getaddrinfo ENOTFOUND"); }) as unknown as typeof fetch;
    const e2 = await signInWithCustomToken("ct", { base: "https://idt.example/v1", apiKey: "SECRETKEY", iosBundleId: null, fetchImpl: boom }).catch((e) => e);
    expect(e2.message).toMatch(/unreachable/);
    expect(e2.message).not.toContain("SECRETKEY");
  });

  it("omits the bundle header when SYNTH_IOS_BUNDLE_ID is empty", async () => {
    const { f, calls } = stubFetch([[/signInWithCustomToken/, () => ({ status: 200, body: { idToken: "id" } })]]);
    await signInWithCustomToken("ct", { base: "https://idt.example/v1", apiKey: "k", iosBundleId: null, fetchImpl: f });
    expect((calls[0].init.headers as any)["X-Ios-Bundle-Identifier"]).toBeUndefined();
  });
});

describe("refresh-token files (HK box / travel kit)", () => {
  it("requires 0600, rotates atomically", () => {
    const dir = tmp();
    const store = new RefreshTokenStore(dir);
    store.write("synthbot-hk-person-1", "r1");
    const f = path.join(dir, "synthbot-hk-person-1.json");
    expect(fs.statSync(f).mode & 0o777).toBe(0o600);
    expect(store.read("synthbot-hk-person-1")).toBe("r1");
    store.write("synthbot-hk-person-1", "r2");
    expect(store.read("synthbot-hk-person-1")).toBe("r2");
    fs.chmodSync(f, 0o644);
    expect(() => store.read("synthbot-hk-person-1")).toThrow(/chmod 600/);
    expect(() => store.read("../etc/passwd")).toThrow(/bad uid/);
  });

  it("loginBot with SYNTH_SIGNER=refresh: no Google at all, token rotated on disk", async () => {
    const dir = tmp();
    new RefreshTokenStore(dir).write("synthbot-hk-person-1", "old-refresh");
    const access = jwt({ uid: "synthbot-hk-person-1", type: "access", exp: Math.floor(Date.now() / 1000) + 3600 });
    const { f, calls } = stubFetch([[/\/v1\/auth\/refresh$/, (_u, init) => {
      expect(JSON.parse(String(init.body))).toEqual({ refreshToken: "old-refresh" });
      return { status: 200, body: { accessToken: access, refreshToken: "new-refresh", userId: "synthbot-hk-person-1" } };
    }]]);
    const env = resolveEnv({ target: "emulator" }, { SYNTH_SIGNER: "refresh", SYNTH_REFRESH_DIR: dir });
    const api = new ApiClient({ baseUrl: env.apiBase, fetchImpl: f });
    const out = await loginBot("synthbot-hk-person-1", env, api);
    expect(out.timing.path).toBe("refresh-file");
    expect(new RefreshTokenStore(dir).read("synthbot-hk-person-1")).toBe("new-refresh");
    expect(calls.every((c) => c.url.startsWith(env.apiBase))).toBe(true);
  });
});

describe("BotSession", () => {
  it("refreshes ahead of expiry", async () => {
    let n = 0;
    const fresh = () => jwt({ uid: "synthbot-a", type: "access", exp: Math.floor(Date.now() / 1000) + 3600, n: ++n });
    const { f } = stubFetch([[/\/v1\/auth\/refresh$/, () => ({ status: 200, body: { accessToken: fresh(), refreshToken: "r", userId: "synthbot-a" } })]]);
    const s = new BotSession("synthbot-a", new ApiClient({ baseUrl: "http://127.0.0.1:1", fetchImpl: f }));
    s.accept({ accessToken: jwt({ uid: "synthbot-a", exp: Math.floor(Date.now() / 1000) + 30 }), refreshToken: "r0", userId: "synthbot-a" });
    const tok = await s.accessToken(); // expires in 30 s < 60 s margin → refresh
    expect(s.refreshCount).toBe(1);
    expect(decodeJwtPayload(tok)!.n).toBe(1);
  });

  it("onUnauthorized reports a failed refresh as false", async () => {
    const { f } = stubFetch([[/refresh/, () => ({ status: 401, body: { error: "Invalid" } })]]);
    const s = new BotSession("synthbot-a", new ApiClient({ baseUrl: "http://127.0.0.1:1", fetchImpl: f }));
    s.accept({ accessToken: jwt({ exp: Math.floor(Date.now() / 1000) + 3600 }), refreshToken: "r0", userId: "synthbot-a" });
    expect(await s.onUnauthorized()).toBe(false);
  });
});

describe("signer selection", () => {
  it("emulator target defaults to unsigned ID tokens; prod to iam", async () => {
    const em = resolveEnv({ target: "emulator" }, {});
    expect(em.signer).toBe("emulator");
    expect(describeLoginPath(em)[0]).toMatch(/unsigned ID token/);
    const prod = resolveEnv({ target: "prod", dryRun: true }, { SYNTH_SIGNER_SA: "runner@sweethome-b4e82.iam.gserviceaccount.com" });
    expect(prod.signer).toBe("iam");
    const lines = describeLoginPath(prod).join("\n");
    expect(lines).toMatch(/signJwt as runner@/);
    expect(lines).toMatch(/X-Ios-Bundle-Identifier: com.shoudeng.app/);
    expect(lines).toMatch(/key=<API_KEY from GoogleService-Info.plist>/);
  });

  it("iam without a service account is a config error; keyfile without a file too", async () => {
    await expect(makeSigner(resolveEnv({ target: "prod", dryRun: true }, {}), { accessTokenSource: async () => "t" }))
      .rejects.toThrow(/SYNTH_SIGNER_SA/);
    await expect(makeSigner(resolveEnv({ target: "emulator" }, { SYNTH_SIGNER: "keyfile" })))
      .rejects.toThrow(AuthError);
  });

  it("loginBot refuses non-bot uids before any network call", async () => {
    const { f, calls } = stubFetch([]);
    const env = resolveEnv({ target: "emulator" }, {});
    await expect(loginBot("someone-real", env, new ApiClient({ baseUrl: env.apiBase, fetchImpl: f }))).rejects.toThrow(/not a bot uid/);
    expect(calls).toEqual([]);
  });
});
