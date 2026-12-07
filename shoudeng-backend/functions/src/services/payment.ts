import * as admin from "firebase-admin";
import * as fs from "fs";
import * as path from "path";
import type { SignedDataVerifier, Environment } from "@apple/app-store-server-library";
import { v5 as uuidv5 } from "uuid";
import { insertConsentAudit } from "./bigquery";
import { SEAT_PRODUCT_IDS, DEFAULT_SEATS, fitSeats, invalidSeatConfig, seatLimits, SeatConfig } from "./seats";
import { requestRetentionRecompute } from "./retentionRecompute";

const db = admin.firestore();

// The App Store library (and its crypto / ASN.1 dependencies) is loaded on first use:
// most requests reach this module only for PLANS / getSubscription, and the api
// function's cold start should not pay for it.
type AppStoreLib = typeof import("@apple/app-store-server-library");
let appStoreLib: AppStoreLib | undefined;
// eslint-disable-next-line @typescript-eslint/no-var-requires
const appStore = (): AppStoreLib => (appStoreLib ??= require("@apple/app-store-server-library") as AppStoreLib);

// Apple App Store Server API configuration
// Must equal PRODUCT_BUNDLE_IDENTIFIER of the ShouDeng target in project.yml.
export const APPLE_BUNDLE_ID = "com.shoudeng.app";

/**
 * Numeric Apple ID of the app (App Store Connect → App Information → Apple ID).
 * Set APPLE_APP_ID in functions/.env (see .env.example / README).
 *
 * TODO(owner): set APPLE_APP_ID before App Store release. Without it, Production
 * transactions still verify (the library only compares the app ID on notifications),
 * but Production Server Notifications are rejected with 401 and Apple retries them
 * until the value is configured.
 */
function configuredAppleAppId(): number | undefined {
  const raw = (process.env.APPLE_APP_ID || "").trim();
  const n = Number(raw);
  return raw && Number.isSafeInteger(n) && n > 0 ? n : undefined;
}

/** Sandbox (TestFlight, App Review, sandbox testers) is accepted unless APPLE_ALLOW_SANDBOX=false. */
function sandboxAllowed(): boolean {
  return process.env.APPLE_ALLOW_SANDBOX !== "false";
}

/** Unverified payload decoding is only ever allowed under jest or the emulator. */
function isLocalDev(): boolean {
  return process.env.FUNCTIONS_EMULATOR === "true" || !!process.env.JEST_WORKER_ID;
}

// Load Apple Root CA certificates (DER-encoded) for JWS signature verification.
// Downloaded from https://www.apple.com/certificateauthority/
function loadAppleRootCerts(): Buffer[] {
  const certsDir = path.join(__dirname, "..", "..", "certs");
  const certFiles = [
    "AppleIncRootCertificate.cer",
    "AppleRootCA-G2.cer",
    "AppleRootCA-G3.cer",
  ];
  const certs: Buffer[] = [];
  for (const file of certFiles) {
    const fullPath = path.join(certsDir, file);
    if (fs.existsSync(fullPath)) {
      certs.push(fs.readFileSync(fullPath));
    }
  }
  return certs;
}

interface AppleVerifiers {
  production: SignedDataVerifier;
  sandbox: SignedDataVerifier | null;
}

// Built lazily (env is read at first use) and reused across requests.
let _verifiers: AppleVerifiers | null | undefined;

function getVerifiers(): AppleVerifiers | null {
  if (_verifiers !== undefined) return _verifiers;
  const certs = loadAppleRootCerts();
  if (certs.length === 0) {
    console.error("[Payment] Apple root certs not found — signature verification unavailable");
    _verifiers = null;
    return null;
  }
  const appId = configuredAppleAppId();
  if (appId === undefined && !isLocalDev()) {
    console.error("[Payment] APPLE_APP_ID is not set — Production App Store notifications will be rejected until it is");
  }
  _verifiers = {
    // Production first (Apple's recommended order), Sandbox as the fallback.
    // appAppleId 0 when unset: the library only compares it on notifications.
    production: new (appStore().SignedDataVerifier)(certs, true, appStore().Environment.PRODUCTION, APPLE_BUNDLE_ID, appId ?? 0),
    sandbox: sandboxAllowed()
      ? new (appStore().SignedDataVerifier)(certs, true, appStore().Environment.SANDBOX, APPLE_BUNDLE_ID)
      : null,
  };
  return _verifiers;
}

/** Tests: re-read APPLE_APP_ID / APPLE_ALLOW_SANDBOX and rebuild the verifiers. */
export function resetAppleVerifiersForTests(): void {
  _verifiers = undefined;
}

/** Thrown when Apple-signed data can't be verified. `retryable` = Apple's OCSP/network check failed. */
export class AppleVerificationError extends Error {
  constructor(message: string, public readonly retryable = false) {
    super(message);
    this.name = "AppleVerificationError";
  }
}

function isWrongEnvironment(error: unknown): boolean {
  return error instanceof appStore().VerificationException &&
    (error.status === appStore().VerificationStatus.INVALID_ENVIRONMENT ||
     // Sandbox notifications carry no appAppleId, so the Production check fails on the app ID
     error.status === appStore().VerificationStatus.INVALID_APP_IDENTIFIER);
}

/**
 * Verify with the Production verifier, then (if the data says it's from another
 * environment) with Sandbox. Returns the decoded value and the environment it verified in.
 */
async function verifyWithFallback<T>(
  label: string,
  verify: (v: SignedDataVerifier) => Promise<T>,
  only?: Environment,
): Promise<{ value: T; environment: Environment }> {
  const verifiers = getVerifiers();
  if (!verifiers) throw new AppleVerificationError("Apple root certificates unavailable");
  const attempts: [Environment, SignedDataVerifier | null][] = [
    [appStore().Environment.PRODUCTION, verifiers.production],
    [appStore().Environment.SANDBOX, verifiers.sandbox],
  ];
  let lastError: unknown;
  for (const [environment, verifier] of attempts) {
    if (!verifier || (only && only !== environment)) continue;
    try {
      return { value: await verify(verifier), environment };
    } catch (error) {
      lastError = error;
      if (isWrongEnvironment(error)) continue;
      break;
    }
  }
  const retryable = lastError instanceof appStore().VerificationException &&
    lastError.status === appStore().VerificationStatus.RETRYABLE_VERIFICATION_FAILURE;
  const status = lastError instanceof appStore().VerificationException ? ` (status ${lastError.status})` : "";
  console.warn(`[Payment] ${label} verification failed${status}`);
  throw new AppleVerificationError(`${label} verification failed`, retryable);
}

/** Decode a JWS payload WITHOUT verifying it — jest / emulator only. */
function decodeUnverified<T>(jws: string): T {
  const parts = jws.split(".");
  if (parts.length !== 3) throw new AppleVerificationError("Invalid JWS format");
  return JSON.parse(Buffer.from(parts[1], "base64url").toString("utf-8")) as T;
}

/** Fields of a JWSTransactionDecodedPayload the backend uses. */
export interface AppleTransaction {
  bundleId?: string;
  productId?: string;
  originalTransactionId?: string;
  transactionId?: string;
  purchaseDate?: number;
  expiresDate?: number;
  revocationDate?: number;
  appAccountToken?: string;
  environment?: string;
}

/** Fields of a JWSRenewalInfoDecodedPayload the backend uses. */
interface AppleRenewalInfo {
  autoRenewProductId?: string;
  autoRenewStatus?: number;
  gracePeriodExpiresDate?: number;
}

async function decodeTransaction(jws: string, only?: Environment): Promise<{ tx: AppleTransaction; environment: string }> {
  if (getVerifiers() === null) {
    if (!isLocalDev()) throw new AppleVerificationError("Apple root certificates unavailable");
    console.warn("[Payment] Using payload-only verification (no cert chain)");
    const tx = decodeUnverified<AppleTransaction>(jws);
    if (tx.bundleId !== APPLE_BUNDLE_ID) throw new AppleVerificationError("Bundle ID mismatch");
    return { tx, environment: tx.environment || "Sandbox" };
  }
  const { value, environment } = await verifyWithFallback(
    "Transaction", (v) => v.verifyAndDecodeTransaction(jws), only);
  return { tx: value as unknown as AppleTransaction, environment };
}

async function decodeRenewalInfo(jws: string, only?: Environment): Promise<AppleRenewalInfo> {
  if (getVerifiers() === null) return decodeUnverified<AppleRenewalInfo>(jws);
  const { value } = await verifyWithFallback("Renewal info", (v) => v.verifyAndDecodeRenewalInfo(jws), only);
  return value as unknown as AppleRenewalInfo;
}

// ---------------------------------------------------------------------------
// Account binding (appAccountToken)
// ---------------------------------------------------------------------------

/**
 * Namespace of the per-user appAccountToken (UUID v5 of the uid). The iOS app derives
 * the same value (StoreKitManager.appAccountToken(for:)) — never change one without the other.
 */
export const APP_ACCOUNT_TOKEN_NAMESPACE = "8c5e3f7a-2b1d-4e6f-9a0c-3d7b5e1f4a28";

/** The appAccountToken the app sets on purchases made by this user. */
export function appAccountTokenFor(uid: string): string {
  return uuidv5(uid, APP_ACCOUNT_TOKEN_NAMESPACE);
}

/** Store the user's appAccountToken on the user doc (lets notifications find the user). */
export async function ensureAppAccountToken(uid: string): Promise<string> {
  const token = appAccountTokenFor(uid);
  const ref = db.collection("users").doc(uid);
  const snap = await ref.get();
  if (snap.exists && snap.data()?.appAccountToken !== token) {
    await ref.update({ appAccountToken: token });
  }
  return token;
}

/** Existing user whose appAccountToken this is, or null. */
export async function userForAppAccountToken(token: string | undefined): Promise<string | null> {
  if (!token) return null;
  const normalized = token.toLowerCase();
  const snap = await db.collection("users").where("appAccountToken", "==", normalized).limit(5).get();
  // The stored field is server-written, but re-derive to be sure it is that user's token
  const match = snap.docs.find((d) => appAccountTokenFor(d.id) === normalized);
  return match ? match.id : null;
}

/** originalTransactionId → owning uid. One Apple subscription unlocks one account. */
export const SUBSCRIPTION_OWNERS = "apple_subscription_owners";

export type ClaimResult = { ok: true } | { ok: false; reason: "OWNED_BY_OTHER_ACCOUNT" };

/**
 * Bind the transaction's subscription to `uid`, or refuse if it belongs to another
 * existing account:
 *  - appAccountToken set → it must be this user's (or a deleted account's).
 *  - no token → the originalTransactionId must not already be bound to another user.
 * A purchase made with this user's token takes over a binding made without one.
 */
export async function claimSubscription(uid: string, tx: AppleTransaction): Promise<ClaimResult> {
  const otid = tx.originalTransactionId;
  if (!otid) return { ok: true };
  const token = tx.appAccountToken?.toLowerCase();
  const tokenIsMine = !!token && token === appAccountTokenFor(uid);
  if (token && !tokenIsMine) {
    const owner = await userForAppAccountToken(token);
    if (owner && owner !== uid) return { ok: false, reason: "OWNED_BY_OTHER_ACCOUNT" };
  }

  const ownerRef = db.collection(SUBSCRIPTION_OWNERS).doc(otid);
  return db.runTransaction(async (t) => {
    const snap = await t.get(ownerRef);
    const previous = snap.exists ? (snap.data()?.uid as string | undefined) : undefined;
    let oldSub: FirebaseFirestore.DocumentSnapshot | null = null;
    if (previous && previous !== uid) {
      const previousUser = await t.get(db.collection("users").doc(previous));
      if (previousUser.exists) {
        if (!tokenIsMine) return { ok: false, reason: "OWNED_BY_OTHER_ACCOUNT" } as ClaimResult;
        oldSub = await t.get(db.collection("subscriptions").doc(previous));
      }
    }
    // (all reads above, writes below — Firestore transaction rule)
    const now = admin.firestore.Timestamp.now();
    t.set(ownerRef, { uid, appAccountToken: token ?? null, updatedAt: now });
    if (oldSub?.exists && oldSub.data()?.appleOriginalTransactionId === otid) {
      // Same Apple subscription, now bought into another account with its own token
      t.update(oldSub.ref, { status: "transferred", updatedAt: now });
    }
    return { ok: true } as ClaimResult;
  });
}

/** uid that owns this originalTransactionId, if known. */
async function ownerOfSubscription(otid: string): Promise<string | null> {
  const owner = await db.collection(SUBSCRIPTION_OWNERS).doc(otid).get();
  if (owner.exists && owner.data()?.uid) return owner.data()!.uid as string;
  const subs = await db.collection("subscriptions").where("appleOriginalTransactionId", "==", otid).limit(1).get();
  return subs.empty ? null : subs.docs[0].id;
}

// Subscription plan definitions — single source of truth for plan IDs.
// Product IDs must match App Store Connect and StoreKitManager.productIds (iOS).
// Prices are reference values only (docs/pricing/PRICING.md, A tier USD / B tier CNY);
// App Store Connect pricing is authoritative.
// SMS fallback and voice escalation are in every plan, within fair use (services/fairUse.ts).
const SAFETY_FLOOR = ["basic_sos", "checkin", "sms_fallback", "voice_call_escalation"] as const;

export const PLANS = {
  free: {
    id: "free",
    name: "免费版",
    prices: { monthly: { CNY: 0, USD: 0 }, yearly: { CNY: 0, USD: 0 } },
    ttlDays: { heartbeat: 7, location: 7, checkin: 30 },
    maxGuardians: 1,
    maxProtected: 1,
    features: [...SAFETY_FLOOR, "1_guardian", "24h_timeline"],
  },
  single: {
    id: "single",
    name: "基础版",
    prices: {
      monthly: { CNY: 8, USD: 2.99 }, yearly: { CNY: 68, USD: 22.99 }, lifetime: { CNY: 168, USD: 59.99 },
    },
    appleProductIds: [
      "com.shoudeng.app.single.monthly",
      "com.shoudeng.app.single.yearly",
      "com.shoudeng.app.single.lifetime",
    ],
    ttlDays: { heartbeat: 90, location: 90, checkin: -1 },
    // Per household (services/household.ts): 2 guardians + 2 protected
    maxGuardians: 2,
    maxProtected: 2,
    features: [...SAFETY_FLOOR, "2_guardians", "90d_timeline", "duty_schedule", "export_pdf"],
  },
  family: {
    id: "family",
    name: "家庭版",
    prices: {
      monthly: { CNY: 18, USD: 5.99 }, yearly: { CNY: 168, USD: 49.99 }, lifetime: { CNY: 398, USD: 129.99 },
    },
    appleProductIds: [
      "com.shoudeng.app.family.monthly",
      "com.shoudeng.app.family.yearly",
      "com.shoudeng.app.family.lifetime",
    ],
    ttlDays: { heartbeat: 180, location: 180, checkin: -1 },
    // Per household: 4 guardians + 6 protected (extra seats come with 1.1)
    maxGuardians: 4,
    maxProtected: 6,
    features: [
      ...SAFETY_FLOOR, "4_guardians", "180d_timeline", "duty_schedule",
      "export_pdf", "family_dashboard", "location_history_export",
    ],
  },
  // Per person (services/seats.ts, docs/pricing/SEATS.md): what is sold from build 63.
  // Single and Family stay for the people who bought them. Limits come from the seats
  // the payer chose (subscriptions/{uid}.seats), not from here.
  seats: {
    id: "seats",
    name: "按人数",
    // "From": one guardian + one person looked after
    prices: { monthly: { CNY: 18, USD: 4.99 }, yearly: { CNY: 180, USD: 49.99 } },
    appleProductIds: SEAT_PRODUCT_IDS,
    ttlDays: { heartbeat: 180, location: 180, checkin: -1 },
    maxGuardians: -1,
    maxProtected: -1,
    features: [
      ...SAFETY_FLOOR, "seat_guardians", "180d_timeline", "duty_schedule",
      "export_pdf", "family_dashboard", "location_history_export",
    ],
  },
  // No longer sold in the app (organisation / community plan, contact us). Kept so an
  // existing App Store purchase of these products still resolves.
  ultimate: {
    id: "ultimate",
    name: "机构 / 社区版",
    prices: { monthly: { CNY: 128, USD: 19.99 }, yearly: { CNY: 1228, USD: 199.99 } },
    appleProductIds: [
      "com.shoudeng.app.ultimate.monthly",
      "com.shoudeng.app.ultimate.yearly",
    ],
    ttlDays: { heartbeat: 365, location: 365, checkin: -1 },
    maxGuardians: -1,
    maxProtected: -1,
    features: [
      ...SAFETY_FLOOR, "unlimited_guardians", "unlimited_protected",
      "365d_timeline", "duty_schedule", "export_pdf", "family_dashboard",
      "location_history_export", "priority_support",
    ],
  },
} as const;

export type PlanId = keyof typeof PLANS;

/** One-time (non-consumable) purchases: lifetime access, no expiry, not in the subscription group. */
export const LIFETIME_PRODUCT_IDS: readonly string[] = [
  "com.shoudeng.app.single.lifetime",
  "com.shoudeng.app.family.lifetime",
];

export function isLifetimeProduct(productId: string | undefined): boolean {
  return !!productId && LIFETIME_PRODUCT_IDS.includes(productId);
}

/** Higher = more. Used to pick the better of a subscription and a lifetime purchase. */
export const PLAN_RANK: Record<PlanId, number> = { free: 0, single: 1, family: 2, seats: 2, ultimate: 3 };

/**
 * Map an App Store product ID to its plan. Returns null for unknown products.
 */
export function mapProductToPlan(productId: string | undefined): PlanId | null {
  if (!productId) return null;
  for (const [planId, plan] of Object.entries(PLANS)) {
    if ("appleProductIds" in plan && (plan.appleProductIds as readonly string[]).includes(productId)) {
      return planId as PlanId;
    }
  }
  return null;
}

export type SubscriptionStatus =
  | "active" | "expired" | "cancelled" | "grace_period" | "billing_retry" | "transferred";

export interface SubscriptionDoc {
  userId: string;
  planId: PlanId;
  appleOriginalTransactionId: string | null;
  appleProductId: string | null;
  appAccountToken?: string | null;
  environment?: string | null;
  /** "cancelled" = refunded or revoked; "transferred" = the Apple subscription moved to another account */
  status: SubscriptionStatus;
  currentPeriodStart: FirebaseFirestore.Timestamp;
  currentPeriodEnd: FirebaseFirestore.Timestamp;
  /** One-time lifetime purchase, kept apart from the subscription (a user can have both) */
  lifetime?: LifetimePurchase | null;
  gracePeriodEnd?: FirebaseFirestore.Timestamp | null;
  /** Plan of a pending downgrade (takes effect at the next renewal) */
  pendingPlanId?: PlanId | null;
  /** purchaseDate of the newest transaction applied — older ones don't overwrite it */
  latestPurchaseDate?: FirebaseFirestore.Timestamp | null;
  /**
   * signedDate of the newest App Store notification applied to the subscription.
   * Orders the notifications that only change status or renewal settings
   * (STATUS_ONLY); ones carrying a newer transaction are ordered by purchaseDate.
   */
  lastNotificationSignedDate?: FirebaseFirestore.Timestamp | null;
  /** signedDate of the newest REFUND / REVOKE / REFUND_REVERSED applied to the subscription */
  refundNotificationSignedDate?: FirebaseFirestore.Timestamp | null;
  /** signedDate of the newest App Store notification applied to the lifetime purchase */
  lifetimeNotificationSignedDate?: FirebaseFirestore.Timestamp | null;
  cancelledAt: FirebaseFirestore.Timestamp | null;
  autoRenew: boolean;
  createdAt: FirebaseFirestore.Timestamp;
  updatedAt: FirebaseFirestore.Timestamp;
}

export interface LifetimePurchase {
  planId: PlanId;
  appleOriginalTransactionId: string | null;
  appleProductId: string;
  environment: string | null;
  purchasedAt: FirebaseFirestore.Timestamp | null;
  /** Refunded / revoked: no longer grants anything */
  revokedAt: FirebaseFirestore.Timestamp | null;
}

function toDate(v: unknown): Date | null {
  const d = (v as { toDate?: () => Date } | null | undefined)?.toDate?.();
  return d instanceof Date ? d : null;
}

/**
 * Whether a subscription doc grants its paid plan right now. Refunded/revoked
 * ("cancelled"), expired, billing-retry (no grace period) and transferred
 * subscriptions don't; a billing grace period does until it ends.
 */
export function hasPaidAccess(
  data: Partial<SubscriptionDoc> | FirebaseFirestore.DocumentData | undefined,
  now: Date = new Date(),
): boolean {
  if (!data || data.planId === "free" || !(data.planId in PLANS)) return false;
  switch (data.status) {
    case "active": {
      const end = toDate(data.currentPeriodEnd);
      return !end || end > now;
    }
    case "grace_period": {
      const graceEnd = toDate(data.gracePeriodEnd);
      return !graceEnd || graceEnd > now;
    }
    default:
      return false;
  }
}

/**
 * A one-time purchase made with sandbox money (TestFlight, App Review, sandbox testers)
 * unlocks for SANDBOX_LIFETIME_DAYS, not for ever: the backend is shared with the App
 * Store build, so a free test purchase must not become a real lifetime plan.
 */
export const SANDBOX_LIFETIME_DAYS = 30;
function sandboxLifetimeOver(lifetime: LifetimePurchase, now: Date): boolean {
  if (lifetime.environment !== "Sandbox") return false;
  const bought = toDate(lifetime.purchasedAt);
  return !bought || now.getTime() - bought.getTime() > SANDBOX_LIFETIME_DAYS * 24 * 3600 * 1000;
}

/**
 * Plan a subscription doc grants right now: the better of the subscription (if it
 * grants access) and a lifetime purchase (unless refunded/revoked). null = free.
 */
export function paidPlanOf(
  data: Partial<SubscriptionDoc> | FirebaseFirestore.DocumentData | undefined,
  now: Date = new Date(),
): { planId: PlanId; source: "subscription" | "lifetime" } | null {
  if (!data) return null;
  const candidates: { planId: PlanId; source: "subscription" | "lifetime" }[] = [];
  if (hasPaidAccess(data, now)) candidates.push({ planId: data.planId as PlanId, source: "subscription" });
  const lifetime = data.lifetime as LifetimePurchase | null | undefined;
  if (lifetime && !lifetime.revokedAt && lifetime.planId in PLANS && lifetime.planId !== "free" &&
      !sandboxLifetimeOver(lifetime, now)) {
    candidates.push({ planId: lifetime.planId, source: "lifetime" });
  }
  candidates.sort((a, b) => PLAN_RANK[b.planId] - PLAN_RANK[a.planId] || tieOrder(a, b, data));
  return candidates[0] ?? null;
}

/** -1: limit with no cap */
const atLeast = (a: number, b: number) => a === -1 || (b !== -1 && a >= b);

/**
 * Same rank (lifetime Family vs a per-person subscription): the per-person plan wins
 * when its seats give at least the room of the other plan — someone who had lifetime
 * Family and buys more seats gets them. Otherwise the lifetime purchase wins.
 */
function tieOrder(
  a: { planId: PlanId; source: "subscription" | "lifetime" },
  b: { planId: PlanId; source: "subscription" | "lifetime" },
  data: Partial<SubscriptionDoc> | FirebaseFirestore.DocumentData,
): number {
  const seatsSub = [a, b].find((c) => c.source === "subscription" && c.planId === "seats");
  const other = [a, b].find((c) => c !== seatsSub);
  if (seatsSub && other) {
    const raw = (data as FirebaseFirestore.DocumentData).seats;
    const chosen = raw && !invalidSeatConfig(raw) ? raw as SeatConfig : DEFAULT_SEATS;
    const room = seatLimits(fitSeats({ protected: chosen.protected, guardians: chosen.guardians, dual: chosen.dual }, data.appleProductId));
    const plan = PLANS[other.planId];
    const seatsWin = atLeast(room.maxProtected, plan.maxProtected) && atLeast(room.maxGuardians, plan.maxGuardians);
    return (a === seatsSub) === seatsWin ? -1 : 1;
  }
  return a.source === "lifetime" ? -1 : 1;
}

export interface VerifiedReceipt {
  valid: boolean;
  productId?: string;
  originalTransactionId?: string;
  expiresDate?: Date;
  revocationDate?: Date;
  appAccountToken?: string;
  environment?: string;
  transaction?: AppleTransaction;
  error?: string;
  /** Apple's online certificate check failed — the client should try again later */
  retryable?: boolean;
}

/**
 * Verify an Apple App Store signed transaction (JWS): certificate chain, signature,
 * bundle ID and environment (Production first, then Sandbox).
 * Payload-only decoding is used only under jest / the emulator when certs are absent.
 */
export async function verifyAppleReceipt(signedTransaction: string): Promise<VerifiedReceipt> {
  if (typeof signedTransaction !== "string" || signedTransaction.split(".").length !== 3) {
    return { valid: false, error: "Invalid JWS format" };
  }
  try {
    const { tx, environment } = await decodeTransaction(signedTransaction);
    return {
      valid: true,
      productId: tx.productId,
      originalTransactionId: tx.originalTransactionId,
      expiresDate: tx.expiresDate ? new Date(tx.expiresDate) : undefined,
      revocationDate: tx.revocationDate ? new Date(tx.revocationDate) : undefined,
      appAccountToken: tx.appAccountToken,
      environment,
      transaction: tx,
    };
  } catch (error) {
    if (error instanceof AppleVerificationError) {
      return { valid: false, error: error.message === "Bundle ID mismatch" ? error.message : "Failed to verify receipt", retryable: error.retryable };
    }
    console.error("[Payment] Receipt verification failed:", error);
    return { valid: false, error: "Failed to verify receipt" };
  }
}

/**
 * Write the subscription described by a verified transaction to subscriptions/{uid}.
 * Status follows the transaction (revoked → cancelled, past expiry → expired).
 * A transaction older than the one already applied for the same subscription is ignored.
 */
export async function applyTransaction(params: {
  userId: string;
  transaction: AppleTransaction;
  environment?: string | null;
  renewal?: AppleRenewalInfo | null;
  /**
   * The renewal info is older than what is stored (a retried notification): apply
   * the transaction but keep the stored auto-renew and pending-plan settings.
   */
  keepRenewalSettings?: boolean;
  /**
   * Only REFUND_REVERSED: a refunded/revoked purchase is valid again. Anything else
   * (the same signed transaction sent again) leaves a refund in place.
   */
  reinstate?: boolean;
}): Promise<{ applied: boolean; planId: PlanId | null }> {
  const { userId, transaction: tx } = params;
  const planId = mapProductToPlan(tx.productId);
  if (!planId) return { applied: false, planId: null };

  const ref = db.collection("subscriptions").doc(userId);
  const existingSnap = await ref.get();
  const existing = existingSnap.exists ? (existingSnap.data() as SubscriptionDoc) : null;
  const env = params.environment ?? tx.environment ?? null;

  if (isLifetimeProduct(tx.productId)) {
    const prior = existing?.lifetime ?? null;
    const samePurchase = !!prior && prior.appleOriginalTransactionId === (tx.originalTransactionId ?? null);
    if (samePurchase && prior!.revokedAt && !tx.revocationDate && !params.reinstate) {
      return { applied: false, planId }; // a refunded purchase sent again stays refunded
    }
    if (!samePurchase && prior && !prior.revokedAt && prior.environment === "Production" && env === "Sandbox") {
      return { applied: false, planId }; // a test purchase never replaces a real one
    }
    // One-time purchase: no expiry; stored next to (never over) the subscription
    const now = admin.firestore.Timestamp.now();
    const lifetime: LifetimePurchase = {
      planId,
      appleOriginalTransactionId: tx.originalTransactionId ?? null,
      appleProductId: tx.productId!,
      environment: env,
      purchasedAt: tx.purchaseDate ? admin.firestore.Timestamp.fromDate(new Date(tx.purchaseDate)) : now,
      revokedAt: tx.revocationDate ? admin.firestore.Timestamp.fromDate(new Date(tx.revocationDate)) : null,
    };
    await ref.set({ userId, lifetime, updatedAt: now, ...(existing ? {} : { createdAt: now }) }, { merge: true });
    if (!lifetime.revokedAt) await requestRetentionRecompute(userId);   // longer history may now be kept
    if (!lifetime.revokedAt && !(existing?.lifetime && !existing.lifetime.revokedAt)) {
      await insertConsentAudit({
        userId, consentType: "subscription", action: "granted", grantedTo: "system",
        detail: `Lifetime purchase: ${planId}`,
      });
    }
    return { applied: true, planId };
  }
  const sameSubscription = existing?.appleOriginalTransactionId === (tx.originalTransactionId ?? null);
  const appliedPurchase = toDate(existing?.latestPurchaseDate)?.getTime();
  if (sameSubscription && appliedPurchase && tx.purchaseDate && tx.purchaseDate < appliedPurchase) {
    return { applied: false, planId }; // stale (e.g. an old renewal replayed after an upgrade)
  }
  if (sameSubscription && existing?.status === "cancelled" && !tx.revocationDate && !params.reinstate &&
      appliedPurchase && tx.purchaseDate && tx.purchaseDate <= appliedPurchase) {
    return { applied: false, planId }; // refunded: the same period sent again doesn't undo it
  }
  if (!sameSubscription && existing && existing.environment === "Production" && hasPaidAccess(existing) &&
      env === "Sandbox") {
    return { applied: false, planId }; // a test subscription never replaces a paid one
  }

  const nowMs = Date.now();
  const now = admin.firestore.Timestamp.now();
  const expiresMs = tx.expiresDate ?? nowMs + 30 * 24 * 60 * 60 * 1000;
  const status: SubscriptionStatus = tx.revocationDate ? "cancelled" : expiresMs <= nowMs ? "expired" : "active";
  const keepSettings = params.keepRenewalSettings === true && sameSubscription && existing !== null;
  const renewal = keepSettings ? null : params.renewal;
  const pendingPlan = renewal?.autoRenewProductId ? mapProductToPlan(renewal.autoRenewProductId) : null;

  const subDoc: Partial<SubscriptionDoc> = {
    userId,
    planId,
    appleOriginalTransactionId: tx.originalTransactionId ?? null,
    appleProductId: tx.productId ?? null,
    appAccountToken: tx.appAccountToken?.toLowerCase() ?? null,
    environment: params.environment ?? tx.environment ?? null,
    status,
    currentPeriodStart: tx.purchaseDate ? admin.firestore.Timestamp.fromDate(new Date(tx.purchaseDate)) : now,
    currentPeriodEnd: admin.firestore.Timestamp.fromDate(new Date(expiresMs)),
    gracePeriodEnd: null,
    pendingPlanId: keepSettings
      ? (existing!.pendingPlanId && existing!.pendingPlanId !== planId ? existing!.pendingPlanId : null)
      : (pendingPlan && pendingPlan !== planId ? pendingPlan : null),
    latestPurchaseDate: tx.purchaseDate ? admin.firestore.Timestamp.fromDate(new Date(tx.purchaseDate)) : null,
    cancelledAt: tx.revocationDate ? admin.firestore.Timestamp.fromDate(new Date(tx.revocationDate)) : null,
    autoRenew: renewal?.autoRenewStatus !== undefined
      ? renewal.autoRenewStatus === 1
      : (sameSubscription && existing ? existing.autoRenew : true),
    updatedAt: now,
    ...(existing ? {} : { createdAt: now }),
  };
  await ref.set(subDoc, { merge: true });
  if (status === "active") await requestRetentionRecompute(userId);   // longer history may now be kept

  if (status === "active" && !(existing && sameSubscription && hasPaidAccess(existing))) {
    await insertConsentAudit({
      userId,
      consentType: "subscription",
      action: "granted",
      grantedTo: "system",
      detail: `Subscription activated: ${planId}`,
    });
  }
  return { applied: true, planId };
}

/**
 * Get the subscription for a user.
 * Returns the plan details, or the free tier when there is no subscription or it
 * no longer grants access (expired, refunded/revoked, billing retry, transferred).
 */
export async function getSubscription(userId: string, reread = false): Promise<{
  planId: PlanId;
  status: string;
  expiresAt: string | null;
  /** The plan comes from a one-time lifetime purchase (no expiry) */
  lifetime?: boolean;
  features: readonly string[];
  ttlDays: { heartbeat: number; location: number; checkin: number };
}> {
  const subDoc = await db.collection("subscriptions").doc(userId).get();

  if (!subDoc.exists) {
    return {
      planId: "free",
      status: "active",
      expiresAt: null,
      features: PLANS.free.features,
      ttlDays: PLANS.free.ttlDays,
    };
  }

  const data = subDoc.data() as SubscriptionDoc;
  const periodEnd = toDate(data.currentPeriodEnd);
  const now = new Date();
  const paid = paidPlanOf(data, now);

  // Period (or grace period) ran out without a notification saying so
  let status: string = data.status ?? "expired";
  if ((data.status === "active" || data.status === "grace_period") && !hasPaidAccess(data, now)) {
    status = "expired";
    try {
      // Only if nothing was written since the read: a renewal landing in between wins
      await subDoc.ref.update({ status: "expired", updatedAt: admin.firestore.Timestamp.now() },
        subDoc.updateTime ? { lastUpdateTime: subDoc.updateTime } : undefined);
    } catch (error) {
      if ((error as { code?: number }).code === 9 && !reread) return getSubscription(userId, true);
      if ((error as { code?: number }).code !== 9) throw error;
    }
  }

  if (!paid) {
    return {
      planId: "free",
      status,
      expiresAt: periodEnd ? periodEnd.toISOString() : null,
      features: PLANS.free.features,
      ttlDays: PLANS.free.ttlDays,
    };
  }

  const plan = PLANS[paid.planId];
  return {
    planId: paid.planId,
    status: paid.source === "lifetime" ? "active" : status,
    expiresAt: paid.source === "lifetime" ? null : (periodEnd ? periodEnd.toISOString() : null),
    lifetime: paid.source === "lifetime",
    features: plan.features,
    ttlDays: plan.ttlDays,
  };
}

// ---------------------------------------------------------------------------
// App Store Server Notifications V2
// ---------------------------------------------------------------------------

/**
 * "duplicate": this notificationUUID was already handled (Apple retries and re-sends);
 * "stale": older than a notification or transaction already applied to the subscription.
 */
export type NotificationOutcome = "applied" | "ignored" | "unmatched" | "duplicate" | "stale";

interface DecodedNotification {
  notificationType?: string;
  subtype?: string;
  notificationUUID?: string;
  /** ms since epoch, when the App Store signed it: the order notifications apply in */
  signedDate?: number;
  data?: { signedTransactionInfo?: string; signedRenewalInfo?: string; environment?: string };
}

async function decodeNotification(signedPayload: string): Promise<{ payload: DecodedNotification; environment?: Environment }> {
  if (getVerifiers() === null) {
    if (!isLocalDev()) throw new AppleVerificationError("Apple root certificates unavailable");
    return { payload: decodeUnverified<DecodedNotification>(signedPayload) };
  }
  const { value, environment } = await verifyWithFallback(
    "Notification", (v) => v.verifyAndDecodeNotification(signedPayload));
  return { payload: value as unknown as DecodedNotification, environment };
}

/**
 * Handle an App Store Server Notification V2.
 * Throws AppleVerificationError when the payload can't be verified (the webhook then
 * answers non-2xx so Apple retries); returns what was done otherwise.
 */
export async function handleAppleNotification(signedPayload: string): Promise<{
  outcome: NotificationOutcome;
  notificationType?: string;
  userId?: string;
}> {
  const { payload, environment } = await decodeNotification(signedPayload);

  // Apple re-sends a notification until it gets a 2xx (and may send it twice):
  // each notificationUUID is applied once.
  const uuid = typeof payload.notificationUUID === "string" && NOTIFICATION_UUID_RE.test(payload.notificationUUID)
    ? payload.notificationUUID : null;
  const seenRef = uuid ? db.collection("apple_notifications").doc(uuid) : null;
  if (seenRef && !(await claimNotification(seenRef))) {
    console.log(`[Payment] Notification ${uuid} already handled`);
    return { outcome: "duplicate", notificationType: payload.notificationType };
  }

  let result: Awaited<ReturnType<typeof applyAppleNotification>>;
  try {
    result = await applyAppleNotification(payload, environment);
  } catch (error) {
    // Not applied: let Apple's retry of this delivery apply it
    if (seenRef) await seenRef.delete().catch(() => undefined);
    throw error;
  }

  if (seenRef) {
    const now = Date.now();
    await seenRef.set({
      notificationType: result.notificationType ?? null,
      outcome: result.outcome,
      processedAt: admin.firestore.Timestamp.fromMillis(now),
      // For a Firestore TTL policy on apple_notifications.expireAt
      expireAt: admin.firestore.Timestamp.fromMillis(now + NOTIFICATION_SEEN_TTL_MS),
    });
  }
  return result;
}

const NOTIFICATION_UUID_RE = /^[A-Za-z0-9-]{1,64}$/;
/** A claim this old was left by a run that died: the next delivery takes it over */
const NOTIFICATION_CLAIM_STALE_MS = 10 * 60 * 1000;

/**
 * Claim a notification UUID in one transaction, so two deliveries arriving together
 * don't both apply it. false: handled already, or being handled right now.
 */
async function claimNotification(ref: FirebaseFirestore.DocumentReference): Promise<boolean> {
  return db.runTransaction(async (t) => {
    const snap = await t.get(ref);
    if (snap.exists) {
      const d = snap.data() ?? {};
      const claimedAt = toDate(d.claimedAt)?.getTime() ?? 0;
      if (!d.processing || Date.now() - claimedAt < NOTIFICATION_CLAIM_STALE_MS) return false;
    }
    const now = Date.now();
    t.set(ref, {
      processing: true,
      claimedAt: admin.firestore.Timestamp.fromMillis(now),
      expireAt: admin.firestore.Timestamp.fromMillis(now + NOTIFICATION_SEEN_TTL_MS),
    });
    return true;
  });
}
/** Apple retries for up to about 3 days; keep the record well past that */
const NOTIFICATION_SEEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Notifications that take access away. They describe the transaction they were
 * sent for, so one that is older than the transaction already applied (a renewal
 * the app reported first, or a DID_RENEW that overtook it) must not expire the
 * newer period.
 */
const ACCESS_ENDING = new Set(["EXPIRED", "GRACE_PERIOD_EXPIRED", "DID_FAIL_TO_RENEW"]);

/** Refund state: ordered among themselves (a retried REFUND after a REFUND_REVERSED) */
const REFUND_STATE = new Set(["REFUND", "REVOKE", "REFUND_REVERSED"]);

/**
 * Notifications that change status or renewal settings without bringing a newer
 * transaction. Only these are ordered by signedDate: Apple retries a failed
 * notification with its original signedDate, so a DID_RENEW or SUBSCRIBED retried
 * after a later DID_CHANGE_RENEWAL_STATUS must still apply (applyTransaction's
 * purchaseDate check keeps an old transaction from overwriting a newer one).
 */
function isStatusOnly(notificationType: string, subtype: string): boolean {
  if (ACCESS_ENDING.has(notificationType) || notificationType === "DID_CHANGE_RENEWAL_STATUS") return true;
  if (notificationType === "DID_CHANGE_RENEWAL_PREF") return subtype !== "UPGRADE";
  if (notificationType === "OFFER_REDEEMED") return subtype === "DOWNGRADE";
  return false;
}

/** signedDate of the notification, when it carries a usable one */
function signedDateOf(payload: DecodedNotification): number | null {
  return typeof payload.signedDate === "number" && Number.isFinite(payload.signedDate) && payload.signedDate > 0
    ? payload.signedDate : null;
}

type SignedDateField = "lastNotificationSignedDate" | "lifetimeNotificationSignedDate" | "refundNotificationSignedDate";

/** True when a newer notification was already applied to this field */
function isOlderThanApplied(doc: SubscriptionDoc | undefined, field: SignedDateField, signedAt: number | null): boolean {
  if (signedAt === null) return false;
  const applied = toDate(doc?.[field])?.getTime();
  return applied !== undefined && signedAt < applied;
}

/** Records the signedDate (never moves it back: a retried older notification may apply) */
async function markApplied(
  ref: FirebaseFirestore.DocumentReference,
  doc: SubscriptionDoc | undefined,
  fields: SignedDateField[],
  signedAt: number | null
): Promise<void> {
  if (signedAt === null) return;
  const update: Record<string, unknown> = {};
  for (const field of fields) {
    if (!isOlderThanApplied(doc, field, signedAt)) update[field] = admin.firestore.Timestamp.fromMillis(signedAt);
  }
  if (Object.keys(update).length > 0) await ref.set(update, { merge: true });
}

async function applyAppleNotification(payload: DecodedNotification, environment: Environment | undefined): Promise<{
  outcome: NotificationOutcome;
  notificationType?: string;
  userId?: string;
}> {
  const signedAt = signedDateOf(payload);
  const notificationType = payload.notificationType ?? "";
  const subtype = payload.subtype ?? "";
  const transactionInfo = payload.data?.signedTransactionInfo;

  if (!transactionInfo) {
    // TEST, summaries (RENEWAL_EXTENSION), consumption requests…
    console.log(`[Payment] Notification ${notificationType} has no transaction — nothing to do`);
    return { outcome: "ignored", notificationType };
  }

  // Nested JWS: verified in the same environment as the notification
  const { tx } = await decodeTransaction(transactionInfo, environment);
  const renewal = payload.data?.signedRenewalInfo
    ? await decodeRenewalInfo(payload.data.signedRenewalInfo, environment)
    : null;
  const otid = tx.originalTransactionId;
  if (!otid) return { outcome: "ignored", notificationType };

  // Whose subscription is it? Known binding first, else the purchase's appAccountToken
  let userId = await ownerOfSubscription(otid);
  if (!userId) {
    userId = await userForAppAccountToken(tx.appAccountToken);
    if (!userId) {
      console.warn(`[Payment] ${notificationType}: no account for tx ${otid}`);
      return { outcome: "unmatched", notificationType };
    }
    const claim = await claimSubscription(userId, tx);
    if (!claim.ok) return { outcome: "unmatched", notificationType };
  }

  if (!(await db.collection("users").doc(userId).get()).exists) {
    console.warn(`[Payment] ${notificationType}: account of tx ${otid} was deleted`);
    return { outcome: "unmatched", notificationType };
  }

  const subRef = db.collection("subscriptions").doc(userId);
  const envName = environment ?? tx.environment ?? null;
  // Notifications can arrive before the app reports the purchase: start from the transaction
  if (!(await subRef.get()).exists) {
    await applyTransaction({ userId, transaction: tx, environment: envName, renewal });
  }
  const now = admin.firestore.Timestamp.now();
  const current = (await subRef.get()).data() as SubscriptionDoc | undefined;
  if (!current) {
    // Nothing to update (a product this backend doesn't sell): answer 200, or Apple retries for days
    console.warn(`[Payment] ${notificationType} for tx ${otid}: no subscription (product ${tx.productId}) — ignored`);
    return { outcome: "ignored", notificationType, userId };
  }

  if (isLifetimeProduct(tx.productId)) {
    if (isOlderThanApplied(current, "lifetimeNotificationSignedDate", signedAt)) {
      console.log(`[Payment] ${notificationType} for lifetime ${otid} is older than one already applied — ignored`);
      return { outcome: "stale", notificationType, userId };
    }
    switch (notificationType) {
      case "ONE_TIME_CHARGE":
        await applyTransaction({ userId, transaction: tx, environment: envName });
        break;
      case "REFUND":
      case "REVOKE":
        await subRef.update({
          "lifetime.revokedAt": tx.revocationDate
            ? admin.firestore.Timestamp.fromDate(new Date(tx.revocationDate)) : now,
          updatedAt: now,
        });
        break;
      case "REFUND_REVERSED":
        await applyTransaction({ userId, transaction: { ...tx, revocationDate: undefined }, environment: envName, reinstate: true });
        break;
      default:
        console.log(`[Payment] Lifetime purchase: unhandled notification ${notificationType}`);
        return { outcome: "ignored", notificationType, userId };
    }
    await markApplied(subRef, current, ["lifetimeNotificationSignedDate"], signedAt);
    console.log(`[Payment] ${notificationType} applied to lifetime purchase ${otid}`);
    return { outcome: "applied", notificationType, userId };
  }

  const statusOnly = isStatusOnly(notificationType, subtype);
  if (statusOnly && current.appleOriginalTransactionId && current.appleOriginalTransactionId !== otid) {
    // e.g. an old TestFlight (sandbox) subscription expiring must not end the paid one on file
    console.log(`[Payment] ${notificationType} for ${otid}, not the subscription on file — ignored`);
    return { outcome: "ignored", notificationType, userId };
  }
  const refundState = REFUND_STATE.has(notificationType);
  const olderThanApplied = isOlderThanApplied(current, "lastNotificationSignedDate", signedAt);
  if ((statusOnly && olderThanApplied) ||
      (refundState && isOlderThanApplied(current, "refundNotificationSignedDate", signedAt))) {
    console.log(`[Payment] ${notificationType} for tx ${otid} is older than one already applied — ignored`);
    return { outcome: "stale", notificationType, userId };
  }
  const appliedPurchase = toDate(current?.latestPurchaseDate)?.getTime();
  if (ACCESS_ENDING.has(notificationType) &&
      current?.appleOriginalTransactionId === otid &&
      appliedPurchase !== undefined && typeof tx.purchaseDate === "number" && tx.purchaseDate < appliedPurchase) {
    console.log(`[Payment] ${notificationType} for an earlier period of ${otid} — a newer one is applied, ignored`);
    return { outcome: "stale", notificationType, userId };
  }

  // A retried notification carrying a transaction still applies (purchaseDate
  // decides), but its renewal info is older than settings already stored
  const fromTransaction = () => applyTransaction({
    userId: userId!, transaction: tx, environment: envName, renewal, keepRenewalSettings: olderThanApplied,
  });
  const pendingFromRenewal = (): PlanId | null =>
    renewal?.autoRenewProductId ? mapProductToPlan(renewal.autoRenewProductId) : null;

  switch (notificationType) {
    case "SUBSCRIBED":      // INITIAL_BUY / RESUBSCRIBE
    case "DID_RENEW":
      await fromTransaction();
      break;

    case "REFUND_REVERSED": // the refunded transaction is valid again
      await applyTransaction({
        userId, transaction: { ...tx, revocationDate: undefined }, environment: envName, renewal,
        keepRenewalSettings: olderThanApplied, reinstate: true,
      });
      break;

    case "OFFER_REDEEMED":
      if (subtype === "DOWNGRADE") {
        await subRef.update({ pendingPlanId: pendingFromRenewal(), updatedAt: now });
      } else {
        await fromTransaction();
      }
      break;

    case "DID_CHANGE_RENEWAL_PREF":
      if (subtype === "UPGRADE") {
        // Upgrades take effect immediately; the transaction is for the new product
        await fromTransaction();
      } else if (subtype === "DOWNGRADE") {
        // Takes effect at the next renewal; keep the current plan until then
        await subRef.update({ pendingPlanId: pendingFromRenewal(), updatedAt: now });
      } else {
        // No subtype: the user cancelled a pending downgrade
        await subRef.update({ pendingPlanId: null, updatedAt: now });
      }
      break;

    case "DID_CHANGE_RENEWAL_STATUS":
      await subRef.update({
        autoRenew: subtype !== "AUTO_RENEW_DISABLED",
        updatedAt: now,
      });
      break;

    case "EXPIRED":
    case "GRACE_PERIOD_EXPIRED":
      await subRef.update({ status: "expired", gracePeriodEnd: null, updatedAt: now });
      break;

    case "DID_FAIL_TO_RENEW":
      await subRef.update({
        status: subtype === "GRACE_PERIOD" ? "grace_period" : "billing_retry",
        gracePeriodEnd: subtype === "GRACE_PERIOD" && renewal?.gracePeriodExpiresDate
          ? admin.firestore.Timestamp.fromDate(new Date(renewal.gracePeriodExpiresDate))
          : null,
        updatedAt: now,
      });
      break;

    case "REFUND":
    case "REVOKE":          // Family Sharing access revoked
      // Always applied when it is for the subscription on file (whatever its
      // signedDate); a refund of an older, replaced subscription changes nothing
      if (current?.appleOriginalTransactionId && current.appleOriginalTransactionId !== otid) {
        console.log(`[Payment] ${notificationType} for ${otid}, not the subscription on file — ignored`);
        return { outcome: "ignored", notificationType, userId };
      }
      if (notificationType === "REFUND" && appliedPurchase !== undefined &&
          typeof tx.purchaseDate === "number" && tx.purchaseDate < appliedPurchase) {
        // An earlier period was refunded; the current, later period is still paid for
        console.log(`[Payment] REFUND of an earlier period of ${otid} — the current period stays`);
        return { outcome: "ignored", notificationType, userId };
      }
      await subRef.update({
        status: "cancelled",
        cancelledAt: tx.revocationDate ? admin.firestore.Timestamp.fromDate(new Date(tx.revocationDate)) : now,
        updatedAt: now,
      });
      break;

    default:
      console.log(`[Payment] Unhandled notification: ${notificationType}`);
      return { outcome: "ignored", notificationType, userId };
  }

  await markApplied(
    subRef, current,
    refundState ? ["lastNotificationSignedDate", "refundNotificationSignedDate"] : ["lastNotificationSignedDate"],
    signedAt);
  console.log(`[Payment] ${notificationType}${subtype ? `/${subtype}` : ""} applied for tx ${otid}`);
  return { outcome: "applied", notificationType, userId };
}
