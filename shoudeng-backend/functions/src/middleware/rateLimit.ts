import { Request, Response, NextFunction } from "express";
import * as admin from "firebase-admin";
import { Timestamp, FieldValue } from "firebase-admin/firestore";

const db = admin.firestore();
const RATE_LIMIT_COLLECTION = "rate_limits";

export interface RateLimitConfig {
  /** Namespace for the counter — limits never share a bucket. */
  name: string;
  windowMs: number;     // Time window in milliseconds
  maxRequests: number;  // Max requests per window
  /**
   * If the limiter itself fails (Firestore unavailable): reject when true
   * (brute-force protection on SMS), allow when false (everything else —
   * a safety app must not drop requests because of its own limiter).
   * Memory limits cannot fail.
   */
  failClosed?: boolean;
  /**
   * Where the counter lives:
   *  - "firestore" (default): shared by every instance. Check-then-increment in one
   *    transaction: a burst over the limit lets exactly maxRequests through (the
   *    first ones), and rejected requests don't count. When the transaction can't
   *    get through (contention on one bucket), the request is counted by a blind
   *    increment + read instead (never lets more through than the limit).
   *    For limits that guard a secret or cost money.
   *  - "memory": per server instance, no I/O. For high-volume keys (telemetry) and
   *    per-IP limits, where one Firestore document per carrier-NAT address would be
   *    a hot spot. With N instances a caller can reach up to N × maxRequests.
   */
  store?: "firestore" | "memory";
}

// Rate limit presets
export const RATE_LIMITS = {
  // Sign-in, sign-up, Apple / Alipay: per caller IP, per instance. Every one of
  // them needs a token Google / Apple signed, so this only stops floods; it is
  // generous because carrier NAT puts thousands of phones behind one address.
  auth: { name: "auth", windowMs: 60 * 1000, maxRequests: 30, store: "memory" },

  // Session refresh, the provider list, Alipay's return trip: no secret to guess
  // and everyone refreshes, so a very high per-IP ceiling (and memory: never
  // fails closed, never a hot document).
  authRefresh: { name: "authRefresh", windowMs: 60 * 1000, maxRequests: 600, store: "memory" },

  // Account deletion: rare, destructive
  accountDelete: { name: "accountDelete", windowMs: 60 * 1000, maxRequests: 5 },

  // SMS sending: 3 per 10 minutes (prevent SMS bombing)
  sms: { name: "sms", windowMs: 10 * 60 * 1000, maxRequests: 3, failClosed: true },

  // Evidence share (public): 20 per hour per IP
  publicShare: { name: "publicShare", windowMs: 60 * 60 * 1000, maxRequests: 20 },

  // General API: 100 per minute per user
  general: { name: "general", windowMs: 60 * 1000, maxRequests: 100 },

  // Invite preview / accept: 30 per 10 minutes per user. Codes are short, and
  // the preview shows the inviter's name, so guessing must stay expensive.
  invite: { name: "invite", windowMs: 10 * 60 * 1000, maxRequests: 30 },

  // The same per caller IP, so many accounts can't guess together. Generous:
  // families and carrier NAT share addresses (the China relay is unwrapped by
  // config/relay.ts, so its users don't share one).
  inviteIp: { name: "inviteIp", windowMs: 10 * 60 * 1000, maxRequests: 120 },

  // Creating invites: 20 an hour per user (each one is a live code for 24 h)
  inviteCreate: { name: "inviteCreate", windowMs: 60 * 60 * 1000, maxRequests: 20 },

  // Joining a crew by code: a guessed code shows riders' live positions
  crewJoin: { name: "crewJoin", windowMs: 10 * 60 * 1000, maxRequests: 10 },

  // SOS trigger: its own generous bucket. Not a middleware: counted inside the
  // trigger's own transaction (services/sosTrigger.ts), and only when a press opens
  // a NEW SOS — joining the open one never counts, so a burst of presses (or
  // offline-queue replays) can't use it up, and the first SOS always goes through.
  // It only bounds trigger→resolve→trigger loops (Twilio cost): past it the SOS is
  // still created and pushed to every guardian, it just loses the forced paid floor
  // (first fallback text / first call). A real emergency is never refused.
  sosTrigger: { name: "sosTrigger", windowMs: 60 * 60 * 1000, maxRequests: 20 },

  // Client-requested voice calls (each one costs money and rings a phone)
  voiceCall: { name: "voiceCall", windowMs: 60 * 60 * 1000, maxRequests: 10 },

  // Telemetry: 120 per minute per user (heartbeats at 12/hr + location bursts).
  // The busiest limit by far, so it is counted in memory.
  telemetry: { name: "telemetry", windowMs: 60 * 1000, maxRequests: 120, store: "memory" },

  // Emergency recording chunks (~10 s each, so 6 a minute while recording): room
  // for a backlog sent after a stretch offline. In memory: one hot key per recorder.
  recordingChunk: { name: "recordingChunk", windowMs: 60 * 1000, maxRequests: 120, store: "memory" },

  // Emergency video parts (≤512 kB each; ~4 per 10 s segment while recording, and a
  // lock-screen clip of several minutes is sent in one go after unlocking): 300 a
  // minute is ~150 MB/min. Only for recordings whose kind is video (checked in the route).
  recordingVideoChunk: { name: "recordingVideoChunk", windowMs: 60 * 1000, maxRequests: 300, store: "memory" },

  // Family photo uploads (≤5 MB each, at most 9 per post): bounds storage cost
  familyUpload: { name: "familyUpload", windowMs: 60 * 60 * 1000, maxRequests: 60 },

  // Medical card share links (public, per caller IP): a token is unguessable, this
  // only stops floods of guesses or reads
  medicalShare: { name: "medicalShare", windowMs: 60 * 60 * 1000, maxRequests: 60, store: "memory" },

  // Push tokens: the app registers on launch and when the token changes
  deviceToken: { name: "deviceToken", windowMs: 60 * 60 * 1000, maxRequests: 30 },

  // Tag-separation alerts (each pushes every guardian)
  bleSeparation: { name: "bleSeparation", windowMs: 60 * 60 * 1000, maxRequests: 10 },

  // Feedback from Settings (each may carry a screenshot): bounds storage, stops floods
  feedback: { name: "feedback", windowMs: 60 * 60 * 1000, maxRequests: 10 },

  // Incident reports: heavy (BigQuery + Firestore over up to 7 days), rarely needed
  incidentReport: { name: "incidentReport", windowMs: 60 * 60 * 1000, maxRequests: 10 },

  // Twilio voice callbacks, per CallSid once the signature checked out (Twilio's
  // own addresses are shared by every call, so an IP bucket would throttle an
  // earthquake's worth of guardians pressing 1 at once)
  webhook: { name: "webhook", windowMs: 60 * 1000, maxRequests: 120, store: "memory" },
} as const satisfies Record<string, RateLimitConfig>;

export function rateLimitDocId(config: RateLimitConfig, key: string, now = Date.now()): string {
  // Firestore doc ids cannot contain "/"
  const safeKey = key.replace(/\//g, "_");
  return `${config.name}:${safeKey}:${Math.floor(now / config.windowMs)}`;
}

/** The key when no keyFn is given: the signed-in user, else the caller's address. */
export function defaultRateLimitKey(req: Request): string {
  if (req.uid) return `uid:${req.uid}`;
  return `ip:${req.ip || req.headers["x-forwarded-for"]?.toString() || "unknown"}`;
}

// ---------------------------------------------------------------------------
// Per-instance counters
// ---------------------------------------------------------------------------

const MEMORY_MAX_KEYS = 100_000;
const memoryCounts = new Map<string, number>();

/** Count this request in the memory bucket; returns the count including it. */
function countInMemory(id: string, window: number): number {
  const n = (memoryCounts.get(id) ?? 0) + 1;
  memoryCounts.set(id, n);
  if (memoryCounts.size > MEMORY_MAX_KEYS) {
    // Drop buckets of earlier windows first; if one window alone is this big, start over
    for (const k of memoryCounts.keys()) {
      if (!k.endsWith(`:${window}`)) memoryCounts.delete(k);
    }
    if (memoryCounts.size > MEMORY_MAX_KEYS) memoryCounts.clear();
  }
  return n;
}

/** Tests only: forget every memory bucket. */
export function __resetMemoryRateLimits(): void {
  memoryCounts.clear();
}

/** The Firestore document of a bucket */
export function rateLimitRef(config: RateLimitConfig, key: string, now = Date.now()) {
  return db.collection(RATE_LIMIT_COLLECTION).doc(rateLimitDocId(config, key, now));
}

/** End of the window `now` falls in (expiresAt of its bucket) */
export function windowEndOf(config: RateLimitConfig, now = Date.now()): number {
  return (Math.floor(now / config.windowMs) + 1) * config.windowMs;
}

/** Seconds until the window ends (at least 1) */
export function retryAfterSeconds(config: RateLimitConfig, now = Date.now()): number {
  return Math.max(1, Math.ceil((windowEndOf(config, now) - now) / 1000));
}

/** The count stored in a bucket snapshot (0 when there is none yet) */
export function storedCount(snap: admin.firestore.DocumentSnapshot): number {
  const count = snap.data()?.count;
  return typeof count === "number" ? count : 0;
}

/** The write that counts one request in a bucket (expiresAt drives the TTL policy) */
export function countWrite(config: RateLimitConfig, now = Date.now()) {
  return { count: FieldValue.increment(1), expiresAt: Timestamp.fromMillis(windowEndOf(config, now)) };
}

/** Blind increment, then read; returns the count including this request. */
async function countByIncrement(ref: admin.firestore.DocumentReference, config: RateLimitConfig, now: number): Promise<number> {
  // A blind increment can't conflict with other requests; the read afterwards
  // always includes this request's own increment, so parallel requests can't all
  // slip under the limit together (but a burst can all land over it).
  await ref.set(countWrite(config, now), { merge: true });
  return Math.max(1, storedCount(await ref.get()));
}

/**
 * Check, then count, in one transaction: returns the count including this request
 * when it is allowed, or maxRequests + 1 when the bucket is already full (a rejected
 * request is not counted, so it doesn't push later windows' callers out).
 */
async function countByTransaction(ref: admin.firestore.DocumentReference, config: RateLimitConfig, now: number): Promise<number> {
  return db.runTransaction(async (tx) => {
    const count = storedCount(await tx.get(ref));
    if (count >= config.maxRequests) return config.maxRequests + 1;
    tx.set(ref, countWrite(config, now), { merge: true });
    return count + 1;
  });
}

/** Count this request in the shared Firestore bucket; returns the count including it. */
async function countInFirestore(config: RateLimitConfig, key: string, now: number): Promise<number> {
  const ref = rateLimitRef(config, key, now);
  try {
    return await countByTransaction(ref, config, now);
  } catch (error) {
    // Too many requests on this bucket at once for the transaction to get through:
    // count the conservative way (never lets more through than the limit)
    console.warn(`[RateLimit] ${config.name} transaction failed, counting by increment:`, (error as Error).message);
    return countByIncrement(ref, config, now);
  }
}

/**
 * Create a rate limiting middleware for a specific config.
 */
export function createRateLimiter(
  config: RateLimitConfig,
  keyFn?: (req: Request) => string
) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const key = keyFn ? keyFn(req) : defaultRateLimitKey(req);
    const now = Date.now();
    const window = Math.floor(now / config.windowMs);
    const windowEndMs = windowEndOf(config, now);
    const id = rateLimitDocId(config, key, now);

    let count: number;
    try {
      count = config.store === "memory" ? countInMemory(id, window) : await countInFirestore(config, key, now);
    } catch (error) {
      if (config.failClosed) {
        console.error(`[RateLimit] ${config.name} check failed, rejecting (fail-closed):`, error);
        res.set("Retry-After", "5");
        res.status(503).json({ error: "Please try again shortly", retryAfter: 5 });
        return;
      }
      // Fail open everywhere else — a safety app must not drop requests
      console.error(`[RateLimit] ${config.name} check failed, allowing request:`, error);
      next();
      return;
    }

    res.set("X-RateLimit-Limit", String(config.maxRequests));
    res.set("X-RateLimit-Remaining", String(Math.max(0, config.maxRequests - count)));
    res.set("X-RateLimit-Reset", String(windowEndMs));

    if (count > config.maxRequests) {
      // Seconds until this window ends (not a whole window): the client may come back then
      const retryAfter = retryAfterSeconds(config, now);
      res.set("Retry-After", String(retryAfter));
      res.status(429).json({
        error: "Too many requests",
        code: "rate_limited",
        retryAfter,
      });
      return;
    }

    next();
  };
}

/**
 * Expired rate-limit documents are deleted by the Firestore TTL policy on
 * rate_limits.expiresAt (firestore.indexes.json fieldOverrides), which keeps up
 * with any volume. expiresAt is also exempt from indexing, so it can't be queried
 * any more: this stays only so the daily TTL job keeps its step, and does nothing.
 */
export async function cleanupRateLimits(): Promise<number> {
  return 0;
}
