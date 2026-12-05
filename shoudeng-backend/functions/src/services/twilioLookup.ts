/**
 * Did a create request that timed out still reach Twilio?
 *
 * A timeout (no HTTP answer) on calls.create / messages.create does not mean the
 * call or text was not created: Twilio may have accepted it just before the socket
 * gave up. Retrying blindly rings a guardian twice (or texts twice); not retrying
 * may lose it. So before a retry we ask Twilio for what it created for this
 * recipient since the attempt started:
 *
 *   calls.list({ to, from })     calls to this number from our number, newest first
 *   messages.list({ to, from })  texts to this number (from our number or Messaging Service)
 *
 * and keep those created on or after `sinceMs` (minus a little clock skew).
 * Twilio's own startTime / dateSent filters are empty until a call is dialled /
 * a text is handed to the carrier (a queued call or text would be missed), so
 * the creation time is compared here instead.
 *
 * Both functions throw when Twilio cannot be asked (the caller decides: a call is
 * then not retried, a text is retried only after the same check succeeds).
 */

/** Our clock vs Twilio's, and the gap between starting the request and Twilio stamping it */
export const LOOKUP_SKEW_MS = 5_000;
/** How many recent calls / texts to that number are looked at */
const LOOKUP_LIMIT = 20;

interface CallLike { sid?: string; dateCreated?: Date | string | null; status?: string; to?: string; from?: string }
interface MessageLike {
  sid?: string; dateCreated?: Date | string | null; body?: string; from?: string; messagingServiceSid?: string | null; to?: string;
}

interface ListingClient {
  calls: { list?: (opts: Record<string, unknown>) => Promise<CallLike[]> };
  messages?: { list?: (opts: Record<string, unknown>) => Promise<MessageLike[]> };
}

function createdMs(v: Date | string | null | undefined): number | null {
  if (v instanceof Date) return v.getTime();
  if (typeof v === "string") {
    const ms = Date.parse(v);
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

/**
 * The text without links: a retry carries a fresh share link, the rest of the
 * text is the same. Whitespace is collapsed (Twilio keeps the body as sent).
 */
export function comparableBody(body: string): string {
  return body.replace(/https?:\/\/\S+/g, "").replace(/\s+/g, " ").trim();
}

/**
 * Calls to `to` from `from` created since `sinceMs`, newest first. `exclude`:
 * sids that belong to something else (another SOS calling the same guardian).
 */
export async function findRecentCalls(
  client: unknown, opts: { to: string; from: string; sinceMs: number; exclude?: (sid: string) => Promise<boolean> },
): Promise<CallLike[]> {
  const c = client as ListingClient;
  if (typeof c?.calls?.list !== "function") throw new Error("Twilio client cannot list calls");
  const calls = await c.calls.list({ to: opts.to, from: opts.from, limit: LOOKUP_LIMIT });
  const out: CallLike[] = [];
  for (const call of calls ?? []) {
    const at = createdMs(call.dateCreated);
    if (!call.sid || at === null || at < opts.sinceMs - LOOKUP_SKEW_MS) continue;
    if (opts.exclude && (await opts.exclude(call.sid))) continue;
    out.push(call);
  }
  return out;
}

/** The newest call to `to` from `from` created since `sinceMs`, or null. */
export async function findRecentCall(
  client: unknown, opts: { to: string; from: string; sinceMs: number; exclude?: (sid: string) => Promise<boolean> },
): Promise<CallLike | null> {
  return (await findRecentCalls(client, opts))[0] ?? null;
}

/**
 * A text to `to` from our sender with the same body (links ignored) created since
 * `sinceMs`, or null.
 */
export async function findRecentMessage(
  client: unknown,
  opts: { to: string; sender: { from: string } | { messagingServiceSid: string }; sinceMs: number; body: string },
): Promise<MessageLike | null> {
  const c = client as ListingClient;
  if (typeof c?.messages?.list !== "function") throw new Error("Twilio client cannot list messages");
  const query: Record<string, unknown> = { to: opts.to, limit: LOOKUP_LIMIT };
  if ("from" in opts.sender) query.from = opts.sender.from;
  const messages = await c.messages.list(query);
  const want = comparableBody(opts.body);
  for (const m of messages ?? []) {
    const at = createdMs(m.dateCreated);
    if (!m.sid || at === null || at < opts.sinceMs - LOOKUP_SKEW_MS) continue;
    if ("messagingServiceSid" in opts.sender && m.messagingServiceSid !== opts.sender.messagingServiceSid) continue;
    if (comparableBody(m.body ?? "") !== want) continue;
    return m;
  }
  return null;
}
