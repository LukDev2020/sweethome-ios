/**
 * Bot sign-in (design §4): custom token → Identity Toolkit → POST /v1/auth/login.
 *
 *   1. mint a Firebase custom token for uid "synthbot-…" (a JWT signed by a service
 *      account of the project);
 *   2. POST identitytoolkit …/accounts:signInWithCustomToken?key=<API key> → idToken
 *      (the API key is read at runtime from the app's GoogleService-Info.plist and is
 *      never printed; X-Ios-Bundle-Identifier: com.shoudeng.app is sent with it);
 *   3. POST /v1/auth/login {idToken} → { accessToken (1 h), refreshToken (30 d), userId };
 *   4. within a run, POST /v1/auth/refresh when the access token is about to expire or a
 *      call answers 401.
 *
 * Signers (SYNTH_SIGNER), so the same runner works on Cloud Run, on a laptop and on
 * the Hong Kong box:
 *   iam      sign with IAM Credentials `signJwt` as SYNTH_SIGNER_SA. The caller needs
 *            roles/iam.serviceAccountTokenCreator on that service account. Access token
 *            from the metadata server on Cloud Run, else `gcloud auth print-access-token`
 *            (SYNTH_GCLOUD_ACCOUNT picks the account).
 *   keyfile  sign locally with a service-account key JSON (SYNTH_SA_KEY_FILE or
 *            GOOGLE_APPLICATION_CREDENTIALS).
 *   refresh  no Google credentials at all: SYNTH_REFRESH_DIR/<uid>.json (mode 0600) holds
 *            the bot's backend refresh token; every run rotates it (HK probe, travel kit).
 *   emulator unsigned tokens for the Auth emulator / FUNCTIONS_EMULATOR backend.
 */
import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { execFile } from "child_process";
import { ApiClient, SessionBody, SessionProvider, redactUrl } from "./api";
import { RunnerEnv } from "./env";

export const CUSTOM_TOKEN_AUDIENCE =
  "https://identitytoolkit.googleapis.com/google.identity.identitytoolkit.v1.IdentityToolkit";

/** Bots only: real users can never get this prefix (design §4). */
export const BOT_UID_PREFIX = "synthbot-";

export class AuthError extends Error {
  constructor(message: string, readonly step: string, readonly status?: number) {
    super(message);
  }
}

// ---------------------------------------------------------------------------
// JWT helpers
// ---------------------------------------------------------------------------

export const b64url = (b: Buffer | string) =>
  Buffer.from(b).toString("base64").replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");

export function decodeJwtPayload(jwt: string): Record<string, any> | null {
  const part = jwt.split(".")[1];
  if (!part) return null;
  try {
    return JSON.parse(Buffer.from(part.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8"));
  } catch {
    return null;
  }
}

export interface CustomTokenClaims {
  iss: string;
  sub: string;
  aud: string;
  iat: number;
  exp: number;
  uid: string;
}

export function customTokenClaims(serviceAccount: string, uid: string, nowSec = Math.floor(Date.now() / 1000)): CustomTokenClaims {
  if (!uid.startsWith(BOT_UID_PREFIX)) {
    throw new AuthError(`refusing to mint a token for "${uid}": bot uids start with ${BOT_UID_PREFIX}`, "mint");
  }
  if (uid.length > 128) throw new AuthError("uid longer than 128 characters", "mint");
  return { iss: serviceAccount, sub: serviceAccount, aud: CUSTOM_TOKEN_AUDIENCE, iat: nowSec, exp: nowSec + 3600, uid };
}

// ---------------------------------------------------------------------------
// Custom-token signers
// ---------------------------------------------------------------------------

export interface CustomTokenSigner {
  readonly kind: "iam" | "keyfile" | "emulator";
  mint(uid: string): Promise<string>;
}

/** Local RS256 signing with a service-account key file. */
export class KeyFileSigner implements CustomTokenSigner {
  readonly kind = "keyfile" as const;
  private email: string;
  private key: string;

  constructor(file: string) {
    let parsed: any;
    try {
      parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch (e) {
      throw new AuthError(`cannot read the service-account key file (${path.basename(file)}): ${(e as Error).message}`, "config");
    }
    if (parsed?.type !== "service_account" || !parsed.client_email || !parsed.private_key) {
      throw new AuthError(
        `${path.basename(file)} is not a service-account key (type "${parsed?.type}"). ` +
          "gcloud user credentials (authorized_user) cannot sign custom tokens: use SYNTH_SIGNER=iam.",
        "config",
      );
    }
    this.email = parsed.client_email;
    this.key = parsed.private_key;
  }

  async mint(uid: string): Promise<string> {
    const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
    const payload = b64url(JSON.stringify(customTokenClaims(this.email, uid)));
    const signer = crypto.createSign("RSA-SHA256");
    signer.update(`${header}.${payload}`);
    return `${header}.${payload}.${b64url(signer.sign(this.key))}`;
  }
}

/** Where an OAuth access token for IAM Credentials comes from. */
export type AccessTokenSource = () => Promise<string>;

/** `gcloud auth print-access-token [--account X]` (a laptop with gcloud logged in). */
export function gcloudAccessToken(account: string | null, gcloudBin = "gcloud"): AccessTokenSource {
  return () =>
    new Promise((resolve, reject) => {
      const args = ["auth", "print-access-token", ...(account ? ["--account", account] : [])];
      execFile(gcloudBin, args, { timeout: 20_000 }, (err, stdout, stderr) => {
        if (err) {
          reject(new AuthError(`gcloud auth print-access-token failed: ${String(stderr || err.message).split("\n")[0]}`, "access-token"));
          return;
        }
        const tok = stdout.trim();
        if (!tok) reject(new AuthError("gcloud returned an empty access token", "access-token"));
        else resolve(tok);
      });
    });
}

const METADATA = "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default";

/** Cloud Run / GCE metadata server (the runner's own service account). */
export function metadataAccessToken(fetchImpl: typeof fetch = fetch): AccessTokenSource {
  return async () => {
    const r = await fetchImpl(`${METADATA}/token`, { headers: { "Metadata-Flavor": "Google" } });
    if (!r.ok) throw new AuthError(`metadata token: HTTP ${r.status}`, "access-token", r.status);
    const j = (await r.json()) as { access_token?: string };
    if (!j.access_token) throw new AuthError("metadata token: no access_token", "access-token");
    return j.access_token;
  };
}

export async function metadataServiceAccountEmail(fetchImpl: typeof fetch = fetch): Promise<string> {
  const r = await fetchImpl(`${METADATA}/email`, { headers: { "Metadata-Flavor": "Google" } });
  if (!r.ok) throw new AuthError(`metadata email: HTTP ${r.status}`, "config", r.status);
  return (await r.text()).trim();
}

/**
 * IAM Credentials signJwt: the service account's Google-managed key signs; no key
 * ever leaves Google. Needs iam.serviceAccounts.signJwt on the service account
 * (roles/iam.serviceAccountTokenCreator). Project Owner alone does NOT include it.
 */
export class IamSigner implements CustomTokenSigner {
  readonly kind = "iam" as const;

  constructor(
    private serviceAccount: string,
    private accessToken: AccessTokenSource,
    private iamBase: string,
    private fetchImpl: typeof fetch = fetch,
  ) {}

  async mint(uid: string): Promise<string> {
    const claims = customTokenClaims(this.serviceAccount, uid);
    const token = await this.accessToken();
    const url = `${this.iamBase.replace(/\/+$/, "")}/projects/-/serviceAccounts/${encodeURIComponent(this.serviceAccount)}:signJwt`;
    const r = await this.fetchImpl(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ payload: JSON.stringify(claims) }),
    });
    const text = await r.text();
    if (!r.ok) {
      let reason = "";
      try { reason = JSON.parse(text)?.error?.message ?? ""; } catch { /* not JSON */ }
      const hint = r.status === 403
        ? ` — the caller needs roles/iam.serviceAccountTokenCreator on ${this.serviceAccount}`
        : "";
      throw new AuthError(`IAM signJwt HTTP ${r.status}${reason ? `: ${reason}` : ""}${hint}`, "mint", r.status);
    }
    const signed = (JSON.parse(text) as { signedJwt?: string }).signedJwt;
    if (!signed) throw new AuthError("IAM signJwt: no signedJwt in the answer", "mint");
    return signed;
  }
}

/** Unsigned custom token: the Auth emulator accepts these (alg "none"). */
export class EmulatorSigner implements CustomTokenSigner {
  readonly kind = "emulator" as const;
  async mint(uid: string): Promise<string> {
    const header = b64url(JSON.stringify({ alg: "none", typ: "JWT" }));
    const payload = b64url(JSON.stringify(customTokenClaims("firebase-auth-emulator@example.com", uid)));
    return `${header}.${payload}.`;
  }
}

/**
 * An unsigned ID-token look-alike. Only a backend running with FUNCTIONS_EMULATOR=true
 * accepts it (routes/auth.ts decodeIdToken reads the payload without verifying) — used
 * when no Auth emulator is running.
 */
export function emulatorIdToken(uid: string): string {
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: "none", typ: "JWT" }));
  const payload = b64url(JSON.stringify({ user_id: uid, sub: uid, iat: now, exp: now + 3600 }));
  return `${header}.${payload}.`;
}

// ---------------------------------------------------------------------------
// Identity Toolkit
// ---------------------------------------------------------------------------

/**
 * API_KEY from GoogleService-Info.plist (XML). SYNTH_FIREBASE_API_KEY overrides (Cloud
 * Run reads it from Secret Manager). The value is returned, never logged.
 */
export function readFirebaseApiKey(plistPath: string, env: NodeJS.ProcessEnv = process.env): string {
  if (env.SYNTH_FIREBASE_API_KEY) return env.SYNTH_FIREBASE_API_KEY;
  let xml: string;
  try {
    xml = fs.readFileSync(plistPath, "utf8");
  } catch {
    throw new AuthError(
      `no GoogleService-Info.plist at ${plistPath}: set SYNTH_GOOGLE_SERVICE_INFO to the app's plist ` +
        "(or SYNTH_FIREBASE_API_KEY)",
      "config",
    );
  }
  const m = /<key>\s*API_KEY\s*<\/key>\s*<string>\s*([^<\s]+)\s*<\/string>/.exec(xml);
  if (!m) throw new AuthError(`${path.basename(plistPath)} has no API_KEY`, "config");
  return m[1];
}

export interface IdentityToolkitOptions {
  base: string;
  apiKey: string;
  iosBundleId: string | null;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

/** POST accounts:signInWithCustomToken → Firebase ID token. */
export async function signInWithCustomToken(customToken: string, o: IdentityToolkitOptions): Promise<{ idToken: string; latencyMs: number }> {
  const url = `${o.base.replace(/\/+$/, "")}/accounts:signInWithCustomToken?key=${encodeURIComponent(o.apiKey)}`;
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (o.iosBundleId) headers["X-Ios-Bundle-Identifier"] = o.iosBundleId;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), o.timeoutMs ?? 15_000);
  const t0 = performance.now();
  let r: Response;
  try {
    r = await (o.fetchImpl ?? fetch)(url, {
      method: "POST",
      headers,
      body: JSON.stringify({ token: customToken, returnSecureToken: true }),
      signal: ctrl.signal,
    });
  } catch (e) {
    throw new AuthError(`Identity Toolkit unreachable (${redactUrl(url)}): ${(e as Error).message}`, "idtoken");
  } finally {
    clearTimeout(timer);
  }
  const text = await r.text();
  const latencyMs = Math.round(performance.now() - t0);
  if (!r.ok) {
    let reason = "";
    try { reason = JSON.parse(text)?.error?.message ?? ""; } catch { /* not JSON */ }
    throw new AuthError(`signInWithCustomToken HTTP ${r.status}${reason ? `: ${reason}` : ""}`, "idtoken", r.status);
  }
  const idToken = (JSON.parse(text) as { idToken?: string }).idToken;
  if (!idToken) throw new AuthError("signInWithCustomToken: no idToken", "idtoken");
  return { idToken, latencyMs };
}

// ---------------------------------------------------------------------------
// Refresh-token files (HK box / travel kit: no Google credentials)
// ---------------------------------------------------------------------------

export class RefreshTokenStore {
  constructor(private dir: string) {}

  private file(uid: string): string {
    if (!/^[A-Za-z0-9_-]+$/.test(uid)) throw new AuthError(`bad uid "${uid}"`, "config");
    return path.join(this.dir, `${uid}.json`);
  }

  read(uid: string): string {
    const f = this.file(uid);
    let st: fs.Stats;
    try {
      st = fs.statSync(f);
    } catch {
      throw new AuthError(`no refresh-token file for ${uid} in ${this.dir}`, "config");
    }
    if (process.platform !== "win32" && (st.mode & 0o077) !== 0) {
      throw new AuthError(`${path.basename(f)} is readable by others (mode ${(st.mode & 0o777).toString(8)}): chmod 600`, "config");
    }
    const j = JSON.parse(fs.readFileSync(f, "utf8")) as { refreshToken?: string };
    if (!j.refreshToken) throw new AuthError(`${path.basename(f)} has no refreshToken`, "config");
    return j.refreshToken;
  }

  /** Atomic replace, mode 0600. */
  write(uid: string, refreshToken: string): void {
    const f = this.file(uid);
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const tmp = `${f}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ refreshToken, rotatedAt: new Date().toISOString() }) + "\n", { mode: 0o600 });
    fs.renameSync(tmp, f);
    fs.chmodSync(f, 0o600);
  }
}

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

export interface LoginTiming {
  mintMs?: number;
  idTokenMs?: number;
  loginMs: number;
  path: "custom-token" | "emulator-idtoken" | "refresh-file";
}

/** A signed-in bot: hands out a fresh access token, refreshes before expiry or on 401. */
export class BotSession implements SessionProvider {
  private access = "";
  private refreshTok = "";
  private accessExp = 0;
  userId = "";
  role?: string;
  refreshCount = 0;

  constructor(readonly uid: string, private api: ApiClient, private store?: RefreshTokenStore) {}

  /** Take tokens from a /login or /refresh answer. */
  accept(body: SessionBody): void {
    this.access = body.accessToken;
    this.refreshTok = body.refreshToken;
    this.userId = body.userId;
    if (body.role) this.role = body.role;
    const exp = decodeJwtPayload(body.accessToken)?.exp;
    this.accessExp = typeof exp === "number" ? exp * 1000 : Date.now() + 55 * 60_000;
    this.store?.write(this.uid, body.refreshToken);
  }

  async accessToken(): Promise<string> {
    if (!this.access) throw new AuthError(`${this.uid} is not signed in`, "session");
    if (Date.now() > this.accessExp - 60_000) await this.refresh();
    return this.access;
  }

  async onUnauthorized(): Promise<boolean> {
    try {
      await this.refresh();
      return true;
    } catch {
      return false;
    }
  }

  async refresh(): Promise<void> {
    if (!this.refreshTok) throw new AuthError(`${this.uid}: no refresh token`, "refresh");
    const r = await this.api.refresh(this.refreshTok);
    if (!r.ok || !r.body?.accessToken) {
      throw new AuthError(`/v1/auth/refresh HTTP ${r.status}${r.error ? ` (${r.error})` : ""}`, "refresh", r.status);
    }
    this.refreshCount++;
    this.accept(r.body);
  }

  /** The refresh token, for handing to the HK box / travel kit (never logged). */
  get refreshToken(): string {
    return this.refreshTok;
  }
}

export interface AuthDeps {
  fetchImpl?: typeof fetch;
  /** Overrides for tests */
  signer?: CustomTokenSigner;
  accessTokenSource?: AccessTokenSource;
  apiKey?: string;
}

/** Build the signer SYNTH_SIGNER asks for. */
export async function makeSigner(env: RunnerEnv, deps: AuthDeps = {}): Promise<CustomTokenSigner | null> {
  if (deps.signer) return deps.signer;
  switch (env.signer) {
    case "emulator":
      return new EmulatorSigner();
    case "keyfile":
      if (!env.keyFile) throw new AuthError("SYNTH_SIGNER=keyfile needs SYNTH_SA_KEY_FILE (or GOOGLE_APPLICATION_CREDENTIALS)", "config");
      return new KeyFileSigner(env.keyFile);
    case "iam": {
      const onGcp = !!(process.env.K_SERVICE || process.env.CLOUD_RUN_JOB || process.env.SYNTH_TOKEN_SOURCE === "metadata");
      const source = deps.accessTokenSource ?? (onGcp ? metadataAccessToken(deps.fetchImpl) : gcloudAccessToken(env.gcloudAccount));
      let sa = env.signerServiceAccount;
      if (!sa && onGcp) sa = await metadataServiceAccountEmail(deps.fetchImpl);
      if (!sa) throw new AuthError("SYNTH_SIGNER=iam needs SYNTH_SIGNER_SA (the service account that signs)", "config");
      return new IamSigner(sa, source, env.iamCredentialsBase, deps.fetchImpl);
    }
    case "refresh":
      return null;
  }
}

export interface IdTokenResult {
  idToken: string;
  mintMs?: number;
  idTokenMs?: number;
  path: "custom-token" | "emulator-idtoken";
}

/**
 * Steps 1–2 of the sign-in: a Firebase ID token for a bot uid (custom token →
 * Identity Toolkit, or an unsigned emulator token). Used by `loginBot` and by
 * `synth provision`, which needs the ID token for POST /v1/auth/signup.
 * Note: on production, the first signInWithCustomToken for a uid creates its
 * Firebase Auth account, so only provisioning (and runs after it) may call this.
 */
export async function obtainIdToken(uid: string, env: RunnerEnv, deps: AuthDeps = {}): Promise<IdTokenResult> {
  if (!uid.startsWith(BOT_UID_PREFIX)) throw new AuthError(`"${uid}" is not a bot uid`, "config");
  if (env.signer === "refresh") {
    throw new AuthError("SYNTH_SIGNER=refresh has no Google credentials and cannot make an ID token", "config");
  }
  if (env.signer === "emulator" && !env.identityToolkitBase) {
    return { idToken: emulatorIdToken(uid), path: "emulator-idtoken" };
  }
  const signer = await makeSigner(env, deps);
  const t0 = performance.now();
  const customToken = await signer!.mint(uid);
  const mintMs = Math.round(performance.now() - t0);
  const apiKey = deps.apiKey ?? env.firebaseApiKey ??
    (env.signer === "emulator" ? "fake-api-key" : readFirebaseApiKey(env.googleServiceInfoPath, {}));
  const r = await signInWithCustomToken(customToken, {
    base: env.identityToolkitBase,
    apiKey,
    iosBundleId: env.iosBundleId,
    fetchImpl: deps.fetchImpl,
    timeoutMs: env.timeoutMs,
  });
  return { idToken: r.idToken, mintMs, idTokenMs: r.latencyMs, path: "custom-token" };
}

/**
 * Sign a bot in and return a session-carrying client. The plain client (no session)
 * is used for the auth calls themselves.
 */
export async function loginBot(
  uid: string,
  env: RunnerEnv,
  api: ApiClient,
  deps: AuthDeps = {},
): Promise<{ session: BotSession; client: ApiClient; timing: LoginTiming }> {
  if (!uid.startsWith(BOT_UID_PREFIX)) throw new AuthError(`"${uid}" is not a bot uid`, "config");
  const store = env.refreshDir ? new RefreshTokenStore(env.refreshDir) : undefined;
  const session = new BotSession(uid, api, env.signer === "refresh" ? store : undefined);

  if (env.signer === "refresh") {
    if (!store) throw new AuthError("SYNTH_SIGNER=refresh needs SYNTH_REFRESH_DIR", "config");
    const t0 = performance.now();
    const r = await api.refresh(store.read(uid));
    if (!r.ok || !r.body?.accessToken) {
      throw new AuthError(`/v1/auth/refresh HTTP ${r.status}${r.error ? ` (${r.error})` : ""}`, "login", r.status);
    }
    session.accept(r.body);
    return { session, client: api.withSession(session), timing: { loginMs: Math.round(performance.now() - t0), path: "refresh-file" } };
  }

  const { idToken, mintMs, idTokenMs, path: pathKind } = await obtainIdToken(uid, env, deps);
  const login = await api.login(idToken);
  if (!login.ok || !login.body?.accessToken) {
    const why = login.status === 404 ? " (bot not provisioned: run `synth provision` first)" : "";
    throw new AuthError(`/v1/auth/login HTTP ${login.status}${login.error ? ` (${login.error})` : ""}${why}`, "login", login.status);
  }
  session.accept(login.body);
  if (session.userId !== uid) {
    throw new AuthError(`/v1/auth/login returned user ${session.userId}, expected ${uid}`, "login");
  }
  return {
    session,
    client: api.withSession(session),
    timing: { mintMs, idTokenMs, loginMs: login.latencyMs, path: pathKind },
  };
}

/** Human description of the login path (dry run / auth-check); no secrets. */
export function describeLoginPath(env: RunnerEnv): string[] {
  const lines: string[] = [];
  switch (env.signer) {
    case "iam":
      lines.push(`mint custom token: IAM Credentials signJwt as ${env.signerServiceAccount ?? "(SYNTH_SIGNER_SA unset)"}` +
        ` using ${process.env.K_SERVICE || process.env.CLOUD_RUN_JOB ? "the metadata server" : `gcloud${env.gcloudAccount ? ` --account ${env.gcloudAccount}` : " (active account)"}`}`);
      break;
    case "keyfile":
      lines.push(`mint custom token: local RS256 with key file ${env.keyFile ? path.basename(env.keyFile) : "(unset)"}`);
      break;
    case "emulator":
      lines.push(env.identityToolkitBase ? "mint custom token: unsigned (Auth emulator)" : "no custom token: unsigned ID token (backend FUNCTIONS_EMULATOR=true)");
      break;
    case "refresh":
      lines.push(`no Google credentials: POST /v1/auth/refresh with ${env.refreshDir ?? "(SYNTH_REFRESH_DIR unset)"}/<uid>.json, rotated each run`);
      return lines;
  }
  if (env.identityToolkitBase) {
    lines.push(`exchange: POST ${env.identityToolkitBase}/accounts:signInWithCustomToken?key=<API_KEY from ${path.basename(env.googleServiceInfoPath)}>` +
      (env.iosBundleId ? ` with X-Ios-Bundle-Identifier: ${env.iosBundleId}` : ""));
  }
  lines.push(`login: POST ${env.apiBase}/v1/auth/login {idToken} → session JWT (1 h) + refresh (30 d)`);
  return lines;
}

/**
 * Read-only check of the iam signer: can the caller sign as the service account?
 * Uses iam.googleapis.com testIamPermissions (changes nothing).
 */
export async function checkIamSigning(
  serviceAccount: string,
  accessToken: AccessTokenSource,
  fetchImpl: typeof fetch = fetch,
  iamBase = "https://iam.googleapis.com/v1",
): Promise<{ granted: string[]; canSign: boolean }> {
  const token = await accessToken();
  const project = /@([^.]+)\.iam\.gserviceaccount\.com$/.exec(serviceAccount)?.[1] ?? "-";
  const r = await fetchImpl(`${iamBase}/projects/${project}/serviceAccounts/${encodeURIComponent(serviceAccount)}:testIamPermissions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ permissions: ["iam.serviceAccounts.signJwt", "iam.serviceAccounts.signBlob"] }),
  });
  if (!r.ok) throw new AuthError(`testIamPermissions HTTP ${r.status}`, "check", r.status);
  const granted = ((await r.json()) as { permissions?: string[] }).permissions ?? [];
  return { granted, canSign: granted.includes("iam.serviceAccounts.signJwt") };
}
