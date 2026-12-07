/**
 * Where the runner points and what it may do. Everything comes from the CLI flags
 * and SYNTH_* environment variables; nothing here talks to the network.
 *
 * Safety rails:
 *  - `--target prod` needs SYNTH_ALLOW_PROD=1 as well; otherwise the run is refused.
 *  - the emulator target only accepts loopback URLs (a typo can't hit production).
 *  - the SOS drill stays off unless SYNTH_SOS_DRILL=on (checked by that journey, WP5).
 */
import * as path from "path";

export type Target = "emulator" | "prod";

export type SignerKind = "iam" | "keyfile" | "refresh" | "emulator";

export const PROD_API_BASE = "https://us-central1-sweethome-b4e82.cloudfunctions.net/api";
export const PROD_PROJECT_ID = "sweethome-b4e82";
export const IDENTITY_TOOLKIT_BASE = "https://identitytoolkit.googleapis.com/v1";
export const IAM_CREDENTIALS_BASE = "https://iamcredentials.googleapis.com/v1";
export const IOS_BUNDLE_ID = "com.shoudeng.app";

/** The Functions emulator (firebase.json: functions 5001, auth 9099). */
export const EMULATOR_PROJECT_ID = "demo-shoudeng";

export interface RunnerEnv {
  target: Target;
  projectId: string;
  apiBase: string;
  /** Hong Kong relay base (…/health etc.), when one exists */
  relayBase: string | null;
  /** Identity Toolkit REST base (prod Google, or the Auth emulator) */
  identityToolkitBase: string;
  iamCredentialsBase: string;
  signer: SignerKind;
  /** Service account that signs custom tokens (signer "iam") */
  signerServiceAccount: string | null;
  /** gcloud account whose access token calls signJwt (signer "iam", from a laptop) */
  gcloudAccount: string | null;
  /** Service-account key file (signer "keyfile") */
  keyFile: string | null;
  /** Directory of <uid>.json refresh-token files (signer "refresh") */
  refreshDir: string | null;
  /** Path to the app's GoogleService-Info.plist (API key source); never printed */
  googleServiceInfoPath: string;
  /** Sent as X-Ios-Bundle-Identifier to Identity Toolkit (the iOS key may be bundle-restricted) */
  iosBundleId: string | null;
  vantage: string;
  sosDrill: boolean;
  timeoutMs: number;
  dryRun: boolean;
  /** SYNTH_ALLOW_PROD=1 was given (a prod dry run may lack it) */
  prodAllowed: boolean;
  /**
   * SYNTH_FIREBASE_API_KEY, if set (Cloud Run: from Secret Manager). Non-enumerable,
   * so logging or JSON.stringify of the env never shows it.
   */
  readonly firebaseApiKey?: string;
}

export class ConfigError extends Error {}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

export function isLoopbackUrl(u: string): boolean {
  try {
    return LOOPBACK.has(new URL(u).hostname);
  } catch {
    return false;
  }
}

/** Repo root when the package sits at shoudeng-backend/synthetics. */
export function defaultGoogleServiceInfoPath(): string {
  return path.resolve(__dirname, "..", "..", "..", "ShouDeng", "GoogleService-Info.plist");
}

export function resolveEnv(
  opts: { target: Target; dryRun?: boolean },
  env: NodeJS.ProcessEnv = process.env,
): RunnerEnv {
  const target = opts.target;
  if (target !== "emulator" && target !== "prod") {
    throw new ConfigError(`unknown target "${target}" (emulator | prod)`);
  }
  const dryRun = !!opts.dryRun;

  // A dry run only prints the plan, so it may look at prod without the second key
  if (target === "prod" && env.SYNTH_ALLOW_PROD !== "1" && !dryRun) {
    throw new ConfigError(
      "refusing --target prod: set SYNTH_ALLOW_PROD=1 as well (production runs need both, on purpose)",
    );
  }

  const projectId = target === "prod" ? PROD_PROJECT_ID : env.SYNTH_EMULATOR_PROJECT || EMULATOR_PROJECT_ID;
  const emulatorHost = env.SYNTH_EMULATOR_HOST || "127.0.0.1";

  let apiBase: string;
  if (target === "prod") {
    if (env.SYNTH_API_BASE && env.SYNTH_API_BASE !== PROD_API_BASE) {
      throw new ConfigError("SYNTH_API_BASE cannot change the production URL (use the relay settings for the HK path)");
    }
    apiBase = PROD_API_BASE;
  } else {
    apiBase = env.SYNTH_API_BASE || `http://${emulatorHost}:5001/${projectId}/us-central1/api`;
    if (!isLoopbackUrl(apiBase)) {
      throw new ConfigError(`emulator target must use a loopback URL, got ${apiBase}`);
    }
  }

  let identityToolkitBase = IDENTITY_TOOLKIT_BASE;
  if (target === "emulator") {
    const authHost = env.SYNTH_AUTH_EMULATOR_HOST || env.FIREBASE_AUTH_EMULATOR_HOST;
    identityToolkitBase = authHost
      ? `http://${authHost}/identitytoolkit.googleapis.com/v1`
      : "";
    if (env.SYNTH_IDENTITY_TOOLKIT_BASE) identityToolkitBase = env.SYNTH_IDENTITY_TOOLKIT_BASE;
    if (identityToolkitBase && !isLoopbackUrl(identityToolkitBase)) {
      throw new ConfigError("emulator target: the Identity Toolkit base must be loopback (Auth emulator)");
    }
  }

  const signerDefault: SignerKind = target === "prod" ? "iam" : "emulator";
  const signer = (env.SYNTH_SIGNER || signerDefault) as SignerKind;
  if (!["iam", "keyfile", "refresh", "emulator"].includes(signer)) {
    throw new ConfigError(`SYNTH_SIGNER must be iam | keyfile | refresh | emulator, got "${signer}"`);
  }
  if (target === "prod" && signer === "emulator") {
    throw new ConfigError("SYNTH_SIGNER=emulator makes unsigned tokens: not for production");
  }

  const relayBase = env.SYNTH_RELAY_BASE || null;
  if (relayBase && !/^https:\/\//.test(relayBase) && !isLoopbackUrl(relayBase)) {
    throw new ConfigError("SYNTH_RELAY_BASE must be https:// (or loopback for tests)");
  }

  const out: RunnerEnv = {
    target,
    projectId,
    apiBase: apiBase.replace(/\/+$/, ""),
    relayBase: relayBase ? relayBase.replace(/\/+$/, "") : null,
    identityToolkitBase,
    iamCredentialsBase: env.SYNTH_IAM_CREDENTIALS_BASE || IAM_CREDENTIALS_BASE,
    signer,
    signerServiceAccount: env.SYNTH_SIGNER_SA || null,
    gcloudAccount: env.SYNTH_GCLOUD_ACCOUNT || null,
    keyFile: env.SYNTH_SA_KEY_FILE || env.GOOGLE_APPLICATION_CREDENTIALS || null,
    refreshDir: env.SYNTH_REFRESH_DIR || null,
    googleServiceInfoPath: env.SYNTH_GOOGLE_SERVICE_INFO || defaultGoogleServiceInfoPath(),
    iosBundleId: env.SYNTH_IOS_BUNDLE_ID === "" ? null : env.SYNTH_IOS_BUNDLE_ID || IOS_BUNDLE_ID,
    vantage: env.SYNTH_VANTAGE || (env.CLOUD_RUN_JOB ? "cloudrun" : "laptop"),
    sosDrill: env.SYNTH_SOS_DRILL === "on",
    timeoutMs: Number(env.SYNTH_TIMEOUT_MS) > 0 ? Number(env.SYNTH_TIMEOUT_MS) : 15_000,
    dryRun,
    prodAllowed: env.SYNTH_ALLOW_PROD === "1",
  };
  if (env.SYNTH_FIREBASE_API_KEY) {
    Object.defineProperty(out, "firebaseApiKey", { value: env.SYNTH_FIREBASE_API_KEY, enumerable: false });
  }
  return out;
}
