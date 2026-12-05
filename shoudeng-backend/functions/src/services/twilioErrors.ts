/**
 * Twilio failures: which are worth retrying.
 *
 * permanent  the request itself is wrong and will fail again (invalid / unreachable
 *            number 21211, 21214, 21614, unsubscribed 21610, region not enabled
 *            21408, bad credentials …): record the target as failed, never retry.
 * transient  Twilio or the network is busy or down (HTTP 429 / 20429, 5xx, queue
 *            overflow, timeouts, connection resets): leave the target retryable.
 *
 * The client itself already retries 429s (autoRetry); what reaches us is what is
 * left after that.
 */

/** Settings for every Twilio client: retry 429s, never hang an SOS on a slow request. */
export const TWILIO_CLIENT_OPTIONS = { autoRetry: true, maxRetries: 3, timeout: 10_000 } as const;

/** Twilio error codes that mean "busy, try again" even on a 4xx status. */
const TRANSIENT_CODES = new Set([
  20429, // Too many requests
  20500, // Internal server error
  20503, // Service unavailable
  14107, // SMS send rate limit exceeded
  21611, // From number has too many queued messages
  30001, // Queue overflow
]);

const NETWORK_CODES = new Set([
  "ETIMEDOUT", "ECONNRESET", "ECONNABORTED", "ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EPIPE", "ESOCKETTIMEDOUT",
]);

export type TwilioFailure = "permanent" | "transient";

export function classifyTwilioError(error: unknown): TwilioFailure {
  const e = (error ?? {}) as { status?: unknown; code?: unknown; name?: unknown; message?: unknown };
  const code = typeof e.code === "number" ? e.code : typeof e.code === "string" && /^\d+$/.test(e.code) ? Number(e.code) : null;
  if (code !== null && TRANSIENT_CODES.has(code)) return "transient";
  if (typeof e.code === "string" && NETWORK_CODES.has(e.code)) return "transient";
  const status = typeof e.status === "number" ? e.status : null;
  if (status !== null) {
    if (status === 408 || status === 429 || status >= 500) return "transient";
    if (status >= 400) return "permanent";
  }
  // No HTTP answer at all (timeout, DNS, socket): the request may never have reached Twilio
  return "transient";
}

/**
 * No HTTP answer at all (timeout, socket reset, DNS): the create request may have
 * reached Twilio and the text / call may exist although we never heard back. An
 * answered 429 / 5xx is not ambiguous: Twilio said it did not create anything.
 */
export function isAmbiguousTwilioError(error: unknown): boolean {
  const e = (error ?? {}) as { status?: unknown };
  return classifyTwilioError(error) === "transient" && typeof e.status !== "number";
}

/**
 * Thrown (only when the caller asked for it) so a task queue retries the send later.
 * `uncertainSince` (ms): the failed attempt may still have reached Twilio (a
 * timeout); the retry must first look for a text / call created since then
 * (services/twilioLookup.ts) instead of sending a second one.
 */
export class TransientSendError extends Error {
  constructor(
    public readonly channel: "sms" | "voice",
    public readonly cause?: unknown,
    public readonly uncertainSince?: number,
  ) {
    super(`${channel} send failed transiently: ${describeTwilioError(cause)}`);
    this.name = "TransientSendError";
  }
}

/** Short, PII-free description for logs (no phone numbers, no message body). */
export function describeTwilioError(error: unknown): string {
  const e = (error ?? {}) as { status?: unknown; code?: unknown; message?: unknown };
  const parts = [e.status, e.code].filter((v) => v !== undefined && v !== null).map(String);
  return parts.length > 0 ? parts.join("/") : String(e.message ?? error).slice(0, 120);
}
