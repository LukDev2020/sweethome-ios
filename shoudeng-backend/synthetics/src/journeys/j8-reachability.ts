/**
 * J8 reachability / `synth travel` (design §6 J8, WP8): can this network reach what
 * the app needs? No account, no credentials, nothing written anywhere.
 *
 * For each target, timed per phase on one connection:
 *   DNS (system resolver, like the phone) → TCP connect → TLS handshake (SNI, ALPN,
 *   certificate check) → one HTTP/1.1 request (only where a GET is harmless: the API's
 *   public /health and public web pages). Google / Apple API hosts get TLS only.
 *
 * Output: a table to paste into chat and a JSON file to bring back. The report holds
 * no secrets and not the local IP address; it does include the target addresses the
 * resolver returned (that is how DNS poisoning shows up).
 */
import * as dns from "dns";
import * as net from "net";
import * as tls from "tls";
import { PROD_API_BASE } from "../env";
import { percentile, renderTable } from "../report";

export type ProbeKind = "http" | "tls";
export type Outcome =
  | "ok" | "dns_fail" | "tcp_fail" | "tcp_timeout" | "tls_fail" | "tls_timeout"
  | "http_timeout" | "http_fail" | "http_unexpected";

export interface ProbeTarget {
  id: string;
  label: string;
  url: string;
  kind: ProbeKind;
  group: "api" | "relay" | "auth" | "apple" | "web" | "control";
  /** HTTP status codes that count as reachable (default 200–499) */
  okStatus?: number[];
  /** Extra body check for http probes */
  bodyCheck?: (body: string) => string | null;
  note?: string;
}

export interface SampleResult {
  outcome: Outcome;
  addresses: string[];
  dns_ms?: number;
  tcp_ms?: number;
  tls_ms?: number;
  ttfb_ms?: number;
  total_ms: number;
  status?: number;
  alpn?: string | false;
  tls_authorized?: boolean;
  tls_error?: string;
  cert_subject?: string;
  cert_issuer?: string;
  error?: string;
}

export interface ProbeResult {
  id: string;
  label: string;
  group: ProbeTarget["group"];
  url: string;
  host: string;
  kind: ProbeKind;
  ok: boolean;
  ok_samples: number;
  samples: number;
  outcome: Outcome;
  addresses: string[];
  dns_ms?: number;
  tcp_ms?: number;
  tls_ms?: number;
  ttfb_ms?: number;
  total_ms?: number;
  status?: number;
  alpn?: string | false;
  tls_error?: string;
  cert_subject?: string;
  cert_issuer?: string;
  error?: string;
  note?: string;
}

export interface TravelReport {
  kind: "synth-travel-report";
  version: 1;
  generated_at: string;
  label: string | null;
  timezone: string;
  utc_offset_minutes: number;
  node: string;
  via: string[];
  results: ProbeResult[];
  verdicts: string[];
}

export interface ProbeDeps {
  lookup?: (host: string) => Promise<string[]>;
  connect?: (host: string, port: number) => net.Socket;
  now?: () => number;
}

const healthCheck = (body: string): string | null => {
  try {
    return JSON.parse(body)?.status === "ok" ? null : `body.status != "ok"`;
  } catch {
    return "body is not JSON";
  }
};

/** What the app (and its sign-in / push / web links) depends on, plus two controls. */
export function defaultTargets(opts: { apiBase?: string; relayBase?: string | null; via?: string[] } = {}): ProbeTarget[] {
  const via = opts.via ?? ["direct", "relay"];
  const api = (opts.apiBase ?? PROD_API_BASE).replace(/\/+$/, "");
  const out: ProbeTarget[] = [];
  if (via.includes("direct")) {
    out.push(
      { id: "api-health", label: "Beaconify API /health (direct)", url: `${api}/health`, kind: "http", group: "api", okStatus: [200], bodyCheck: healthCheck },
      { id: "identitytoolkit", label: "Firebase phone sign-in (identitytoolkit)", url: "https://identitytoolkit.googleapis.com/", kind: "tls", group: "auth" },
      { id: "securetoken", label: "Firebase token refresh (securetoken)", url: "https://securetoken.googleapis.com/", kind: "tls", group: "auth" },
      { id: "appleid", label: "Sign in with Apple (appleid.apple.com)", url: "https://appleid.apple.com/", kind: "http", group: "apple" },
      { id: "apns", label: "APNs gateway (server side, informational)", url: "https://api.push.apple.com/", kind: "tls", group: "apple", note: "the backend's path to Apple, not the phone's" },
      { id: "maps-apple", label: "Apple Maps links (maps.apple.com)", url: "https://maps.apple.com/", kind: "http", group: "apple" },
      { id: "web-beaconify", label: "Privacy / terms / invite pages", url: "https://omni-webb.web.app/beaconify", kind: "http", group: "web" },
      { id: "control-google", label: "Control: Google (blocked in mainland)", url: "https://www.google.com/generate_204", kind: "http", group: "control", okStatus: [204] },
      { id: "control-baidu", label: "Control: Baidu (reachable in mainland)", url: "https://www.baidu.com/", kind: "http", group: "control" },
    );
  }
  if (via.includes("relay") && opts.relayBase) {
    out.push({
      id: "relay-health", label: "HK relay /health", url: `${opts.relayBase.replace(/\/+$/, "")}/health`,
      kind: "http", group: "relay", okStatus: [200], bodyCheck: healthCheck,
    });
  }
  return out;
}

async function systemLookup(host: string): Promise<string[]> {
  const res = await dns.promises.lookup(host, { all: true });
  return res.map((r) => r.address);
}

function statusOk(target: ProbeTarget, status: number): boolean {
  const s = target.okStatus;
  if (!s) return status >= 200 && status < 500;
  return s.includes(status);
}

/** One timed attempt. Never throws. */
export async function probeOnce(target: ProbeTarget, timeoutMs: number, deps: ProbeDeps = {}): Promise<SampleResult> {
  const now = deps.now ?? (() => performance.now());
  const lookup = deps.lookup ?? systemLookup;
  const connect = deps.connect ?? ((host: string, port: number) => net.connect({ host, port }));
  const url = new URL(target.url);
  const secure = url.protocol === "https:";
  const port = Number(url.port) || (secure ? 443 : 80);
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const start = now();
  const r: SampleResult = { outcome: "ok", addresses: [], total_ms: 0 };
  const done = (outcome: Outcome, extra: Partial<SampleResult> = {}) => {
    Object.assign(r, extra, { outcome, total_ms: Math.round(now() - start) });
    return r;
  };

  // DNS
  let t = now();
  try {
    r.addresses = net.isIP(host) ? [host] : await withTimeout(lookup(host), timeoutMs, "dns timeout");
    r.dns_ms = Math.round(now() - t);
    if (!r.addresses.length) return done("dns_fail", { error: "no addresses" });
  } catch (e) {
    return done("dns_fail", { dns_ms: Math.round(now() - t), error: errText(e) });
  }

  // TCP
  t = now();
  let sock: net.Socket;
  try {
    sock = await new Promise<net.Socket>((resolve, reject) => {
      const s = connect(r.addresses[0], port);
      const timer = setTimeout(() => { s.destroy(); reject(new TimeoutErr("tcp timeout")); }, timeoutMs);
      s.once("connect", () => { clearTimeout(timer); resolve(s); });
      s.once("error", (e) => { clearTimeout(timer); s.destroy(); reject(e); });
    });
    r.tcp_ms = Math.round(now() - t);
  } catch (e) {
    return done(e instanceof TimeoutErr ? "tcp_timeout" : "tcp_fail", { tcp_ms: Math.round(now() - t), error: errText(e) });
  }

  // TLS
  let stream: net.Socket | tls.TLSSocket = sock;
  if (secure) {
    t = now();
    try {
      const alpn = target.kind === "http" ? ["http/1.1"] : ["h2", "http/1.1"];
      const ts = await new Promise<tls.TLSSocket>((resolve, reject) => {
        const s = tls.connect({ socket: sock, servername: net.isIP(host) ? undefined : host, ALPNProtocols: alpn, rejectUnauthorized: false });
        const timer = setTimeout(() => { s.destroy(); reject(new TimeoutErr("tls timeout")); }, timeoutMs);
        s.once("secureConnect", () => { clearTimeout(timer); resolve(s); });
        s.once("error", (e) => { clearTimeout(timer); s.destroy(); reject(e); });
      });
      r.tls_ms = Math.round(now() - t);
      r.alpn = ts.alpnProtocol ?? false;
      r.tls_authorized = ts.authorized;
      const cert = ts.getPeerCertificate();
      if (cert && cert.subject) {
        r.cert_subject = String(cert.subject.CN ?? "");
        r.cert_issuer = String(cert.issuer?.O ?? cert.issuer?.CN ?? "");
      }
      if (!ts.authorized) {
        // Unverifiable certificate: interception or a captive portal — not "reachable"
        ts.destroy();
        return done("tls_fail", { tls_error: String(ts.authorizationError ?? "certificate not trusted") });
      }
      stream = ts;
    } catch (e) {
      sock.destroy();
      return done(e instanceof TimeoutErr ? "tls_timeout" : "tls_fail", { tls_ms: Math.round(now() - t), error: errText(e) });
    }
  }

  if (target.kind === "tls") {
    stream.destroy();
    return done("ok");
  }

  // HTTP/1.1 GET on the same connection
  t = now();
  try {
    const { status, body, ttfb } = await httpGet(stream, url, timeoutMs, now);
    r.ttfb_ms = Math.round(ttfb - t);
    r.status = status;
    if (!statusOk(target, status)) return done("http_unexpected", { error: `HTTP ${status}` });
    const bodyProblem = target.bodyCheck?.(body);
    if (bodyProblem) return done("http_unexpected", { error: bodyProblem });
    return done("ok");
  } catch (e) {
    stream.destroy();
    return done(e instanceof TimeoutErr ? "http_timeout" : "http_fail", { error: errText(e) });
  }
}

class TimeoutErr extends Error {}

function withTimeout<T>(p: Promise<T>, ms: number, msg: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new TimeoutErr(msg)), ms);
    p.then((v) => { clearTimeout(timer); resolve(v); }, (e) => { clearTimeout(timer); reject(e); });
  });
}

function errText(e: unknown): string {
  const err = e as { code?: string; message?: string };
  return [err?.code, err?.message].filter(Boolean).join(": ").slice(0, 160) || String(e);
}

const MAX_BODY = 256 * 1024;

function httpGet(s: net.Socket, url: URL, timeoutMs: number, now: () => number): Promise<{ status: number; body: string; ttfb: number }> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let ttfb = 0;
    const timer = setTimeout(() => { s.destroy(); reject(new TimeoutErr("http timeout")); }, timeoutMs);
    const finish = () => {
      clearTimeout(timer);
      const raw = Buffer.concat(chunks).toString("latin1");
      const headEnd = raw.indexOf("\r\n\r\n");
      const m = /^HTTP\/\d(?:\.\d)?\s+(\d{3})/.exec(raw);
      if (!m) { reject(new Error("no HTTP status line")); return; }
      const head = headEnd >= 0 ? raw.slice(0, headEnd) : raw;
      let body = headEnd >= 0 ? raw.slice(headEnd + 4) : "";
      if (/\r\ntransfer-encoding:\s*chunked/i.test(head)) body = dechunk(body);
      resolve({ status: Number(m[1]), body: Buffer.from(body, "latin1").toString("utf8"), ttfb });
    };
    s.on("data", (d: Buffer) => {
      if (!ttfb) ttfb = now();
      size += d.length;
      if (size <= MAX_BODY) chunks.push(d);
      else { s.destroy(); finish(); }
    });
    s.once("end", finish);
    s.once("error", (e) => { clearTimeout(timer); reject(e); });
    const path = (url.pathname || "/") + url.search;
    s.write(
      `GET ${path} HTTP/1.1\r\nHost: ${url.host}\r\nUser-Agent: shoudeng-synthetics-travel/0.1\r\n` +
      `Accept: application/json, text/html;q=0.9, */*;q=0.8\r\nAccept-Encoding: identity\r\nConnection: close\r\n\r\n`,
    );
  });
}

export function dechunk(s: string): string {
  let out = "";
  let i = 0;
  while (i < s.length) {
    const lineEnd = s.indexOf("\r\n", i);
    if (lineEnd < 0) break;
    const size = parseInt(s.slice(i, lineEnd).split(";")[0], 16);
    if (!Number.isFinite(size) || size === 0) break;
    out += s.slice(lineEnd + 2, lineEnd + 2 + size);
    i = lineEnd + 2 + size + 2;
  }
  return out;
}

const median = (xs: Array<number | undefined>) => percentile(xs.filter((x): x is number => typeof x === "number"), 50);

/** Run `samples` attempts (sequentially) and fold them into one row. */
export async function probeTarget(target: ProbeTarget, opts: { samples: number; timeoutMs: number }, deps: ProbeDeps = {}): Promise<ProbeResult> {
  const runs: SampleResult[] = [];
  for (let i = 0; i < opts.samples; i++) runs.push(await probeOnce(target, opts.timeoutMs, deps));
  const good = runs.filter((r) => r.outcome === "ok");
  const pick = good.length ? good : runs;
  const failures = runs.filter((r) => r.outcome !== "ok");
  const worst = failures[0];
  const outcome: Outcome = good.length > runs.length / 2 ? "ok" : mostCommon(failures.map((f) => f.outcome)) ?? "ok";
  const last = pick[pick.length - 1];
  return {
    id: target.id,
    label: target.label,
    group: target.group,
    url: target.url,
    host: new URL(target.url).hostname,
    kind: target.kind,
    ok: outcome === "ok",
    ok_samples: good.length,
    samples: runs.length,
    outcome,
    addresses: [...new Set(runs.flatMap((r) => r.addresses))].slice(0, 6),
    dns_ms: median(pick.map((r) => r.dns_ms)),
    tcp_ms: median(pick.map((r) => r.tcp_ms)),
    tls_ms: median(pick.map((r) => r.tls_ms)),
    ttfb_ms: median(pick.map((r) => r.ttfb_ms)),
    total_ms: median(pick.map((r) => r.total_ms)),
    ...(last.status != null ? { status: last.status } : {}),
    ...(last.alpn !== undefined ? { alpn: last.alpn } : {}),
    ...(last.cert_subject ? { cert_subject: last.cert_subject, cert_issuer: last.cert_issuer } : {}),
    ...(worst?.tls_error ? { tls_error: worst.tls_error } : {}),
    ...(worst?.error ? { error: worst.error } : {}),
    ...(target.note ? { note: target.note } : {}),
  };
}

function mostCommon<T>(xs: T[]): T | undefined {
  const m = new Map<T, number>();
  for (const x of xs) m.set(x, (m.get(x) ?? 0) + 1);
  return [...m.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
}

/** Plain-language reading of the matrix. */
export function verdicts(results: ProbeResult[]): string[] {
  const by = (id: string) => results.find((r) => r.id === id);
  const v: string[] = [];
  const api = by("api-health");
  const relay = by("relay-health");
  const google = by("control-google");
  const baidu = by("control-baidu");
  const idt = by("identitytoolkit");
  if (google && baidu && !google.ok && baidu.ok) {
    v.push("Network filters Google (mainland-China style): Google control blocked, Baidu reachable.");
  } else if (google && baidu && google.ok && baidu.ok) {
    v.push("Open internet: both controls reachable (no Google filtering on this network).");
  } else if (google && baidu && !google.ok && !baidu.ok) {
    v.push("Both controls failed: the network itself is down or behind a captive portal.");
  }
  if (api) {
    v.push(api.ok
      ? `API reachable directly (median ${api.total_ms} ms).`
      : `API NOT reachable directly (${api.outcome}${api.error ? `: ${api.error}` : ""}): sign-in, check-in and SOS fail without the relay.`);
  }
  if (relay) {
    v.push(relay.ok ? `HK relay reachable (median ${relay.total_ms} ms).` : `HK relay NOT reachable (${relay.outcome}).`);
  } else if (api && !api.ok) {
    v.push("No relay configured (--relay): the app has no fallback path on this network.");
  }
  if (idt && !idt.ok) {
    v.push("Firebase phone sign-in host blocked: phone-number login cannot work here; use Sign in with Apple / Alipay.");
  }
  const appleid = by("appleid");
  if (appleid && !appleid.ok) v.push("appleid.apple.com not reachable: Sign in with Apple will fail on this network.");
  return v;
}

export async function runTravel(opts: {
  targets: ProbeTarget[];
  samples?: number;
  timeoutMs?: number;
  label?: string | null;
  via?: string[];
  concurrency?: number;
  deps?: ProbeDeps;
}): Promise<TravelReport> {
  const samples = opts.samples ?? 3;
  const timeoutMs = opts.timeoutMs ?? 8000;
  const results: ProbeResult[] = new Array(opts.targets.length);
  const queue = opts.targets.map((t, i) => ({ t, i }));
  const workers = Array.from({ length: Math.max(1, opts.concurrency ?? 4) }, async () => {
    for (let job = queue.shift(); job; job = queue.shift()) {
      results[job.i] = await probeTarget(job.t, { samples, timeoutMs }, opts.deps);
    }
  });
  await Promise.all(workers);
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return {
    kind: "synth-travel-report",
    version: 1,
    generated_at: new Date().toISOString(),
    label: opts.label ?? null,
    timezone: tz,
    utc_offset_minutes: -new Date().getTimezoneOffset(),
    node: process.version,
    via: opts.via ?? ["direct"],
    results,
    verdicts: verdicts(results),
  };
}

const ms = (n?: number) => (n != null ? `${n}` : "-");

export function renderTravel(rep: TravelReport): string {
  const head = [
    `Beaconify reachability report  ${rep.generated_at}  (${rep.timezone}, UTC${rep.utc_offset_minutes >= 0 ? "+" : "-"}${Math.abs(rep.utc_offset_minutes / 60)})`,
    rep.label ? `Network: ${rep.label}` : "Network: (no --label given)",
    "",
  ];
  const table = renderTable(
    ["target", "result", "dns", "tcp", "tls", "http", "total ms", "detail"],
    rep.results.map((r) => [
      r.label,
      r.ok ? (r.ok_samples < r.samples ? `OK ${r.ok_samples}/${r.samples}` : "OK") : r.outcome.toUpperCase(),
      ms(r.dns_ms), ms(r.tcp_ms), ms(r.tls_ms), ms(r.ttfb_ms), ms(r.total_ms),
      [r.status != null ? `HTTP ${r.status}` : "", r.error ?? r.tls_error ?? "", r.addresses[0] ?? ""].filter(Boolean).join(" ").slice(0, 70),
    ]),
  );
  return [...head, table, "", ...rep.verdicts.map((v) => `- ${v}`)].join("\n") + "\n";
}
