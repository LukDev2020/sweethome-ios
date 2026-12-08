import type { Response } from "express";

/**
 * Firestore gave up on a transaction because other requests held the same
 * documents (gRPC ABORTED, code 10: "Transaction lock timeout", "Too much
 * contention"). Nothing was written; the same request can simply be sent again.
 */
export function isContention(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const e = error as { code?: unknown; message?: unknown };
  if (e.code === 10 || e.code === "aborted" || e.code === "ABORTED") return true;
  if (typeof e.message !== "string") return false;
  // A transaction that expired while it waited for a lock is refused as
  // "3 INVALID_ARGUMENT: Transaction is invalid or closed": nothing was written either
  return /^10 ABORTED\b|Too much contention/.test(e.message) || /Transaction is invalid or closed/.test(e.message);
}

/** Seconds the client waits before sending it again */
export const CONTENTION_RETRY_AFTER_SECONDS = 2;

/**
 * Answer a contention failure with a retryable 503 + Retry-After (not a 500).
 * Returns false (and sends nothing) for any other error.
 */
export function answerContention(res: Response, error: unknown, what: string): boolean {
  if (!isContention(error)) return false;
  console.warn(`[Contention] ${what}: ${(error as Error).message ?? error}`);
  res.set("Retry-After", String(CONTENTION_RETRY_AFTER_SECONDS));
  res.status(503).json({ error: "Busy, please try again", code: "contention", retryAfter: CONTENTION_RETRY_AFTER_SECONDS });
  return true;
}
