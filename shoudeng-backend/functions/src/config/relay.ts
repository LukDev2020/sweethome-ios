/**
 * The Hong Kong relay (docs/ops/CHINA-RELAY.md): a reverse proxy that people on
 * mainland-China networks reach instead of cloudfunctions.net.
 *
 * Request path:  phone → relay (HK) → Google front end → this function.
 * Google's front end appends the address it saw to X-Forwarded-For, so a request
 * through the relay arrives with  X-Forwarded-For: <phone>, <relay>.
 *
 * `trust proxy` must therefore trust one hop (Google) always, and a second hop only
 * when that hop is one of OUR relays — otherwise everybody in China shares the
 * relay's address and its per-IP limits (sign-in: 30/min per instance; invite
 * preview / accept: 120 per 10 min; public share links: 20/h) lock them all out
 * together. An entry
 * further left is never trusted, so a client cannot choose its own req.ip: going
 * direct, Google appends the client's real address (not a relay → stop there);
 * through the relay, the relay overwrites X-Forwarded-For with the address it saw.
 *
 * TRUSTED_RELAY_IPS: comma-separated public egress addresses of the relay
 * (IPv4 and, if the server has one, IPv6). Empty = no relay, one hop as before.
 */

/** "::ffff:1.2.3.4" (IPv4-mapped) → "1.2.3.4"; lower-case IPv6. */
export function normalizeIp(addr: string): string {
  const a = addr.trim().toLowerCase();
  return a.startsWith("::ffff:") && a.includes(".") ? a.slice(7) : a;
}

let cachedRaw: string | undefined;
let cachedSet = new Set<string>();

/** Parsed TRUSTED_RELAY_IPS (re-parsed only when the value changes). */
export function trustedRelayIps(raw = process.env.TRUSTED_RELAY_IPS ?? ""): Set<string> {
  if (raw !== cachedRaw) {
    cachedRaw = raw;
    cachedSet = new Set(raw.split(/[\s,]+/).map(normalizeIp).filter(Boolean));
  }
  return cachedSet;
}

/**
 * Express `trust proxy` function. proxy-addr calls it with the socket peer first
 * (i = 0, Google's front end), then X-Forwarded-For entries right to left, and
 * stops at the first untrusted one: that address becomes req.ip.
 */
export function trustProxy(addr: string, i: number): boolean {
  if (i === 0) return true;
  return i === 1 && trustedRelayIps().has(normalizeIp(addr));
}


// ---------------------------------------------------------------------------
// Client-address sample log
// ---------------------------------------------------------------------------

/** One request in this many is logged (plus the first one on each instance). */
export const CLIENT_IP_SAMPLE_RATE = 1000;

/**
 * LOG_CLIENT_IP_SAMPLE: on unless "0" / "off" / "false" / "no". Lets the deploy
 * runbook (docs/ops/GEN2-MIGRATION.md §7) confirm req.ip is the phone's address on
 * a new runtime without waiting for an IP-keyed rate-limit doc.
 */
export function clientIpSampleEnabled(raw = process.env.LOG_CLIENT_IP_SAMPLE): boolean {
  return !/^(0|off|false|no)$/i.test((raw ?? "").trim());
}

interface SampledRequest {
  ip?: string;
  method?: string;
  path?: string;
  headers: Record<string, string | string[] | undefined>;
  socket?: { remoteAddress?: string };
}

/**
 * Express middleware (after `trust proxy`): on a sample of requests, one
 * structured log line `[ClientIP] sample` with what req.ip resolved to, the raw
 * X-Forwarded-For and the socket peer. If `ip` is a Google / relay address instead
 * of the right-most public X-Forwarded-For entry, the hop count is wrong and every
 * caller shares the IP-keyed rate limits.
 */
export function clientIpSampler(opts: { random?: () => number; log?: (line: string) => void; enabled?: () => boolean } = {}) {
  const random = opts.random ?? Math.random;
  const log = opts.log ?? ((line: string) => console.log(line));
  const enabled = opts.enabled ?? (() => clientIpSampleEnabled());
  let first = true;
  return (req: SampledRequest, _res: unknown, next: () => void): void => {
    try {
      if (enabled() && (first || random() * CLIENT_IP_SAMPLE_RATE < 1)) {
        const why = first ? "first" : "sampled";
        first = false;
        const xff = req.headers["x-forwarded-for"];
        log(JSON.stringify({
          severity: "INFO",
          message: "[ClientIP] sample",
          why,
          ip: req.ip ?? null,
          xForwardedFor: Array.isArray(xff) ? xff.join(", ") : xff ?? null,
          socketPeer: req.socket?.remoteAddress ?? null,
          relayConfigured: trustedRelayIps().size > 0,
          method: req.method,
          path: req.path,
        }));
      }
    } catch {
      // A log line must never fail a request
    }
    next();
  };
}
