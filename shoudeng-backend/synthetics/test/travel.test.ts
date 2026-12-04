/**
 * `synth travel` probe engine against loopback servers only (no internet in tests):
 * plain HTTP /health, a closed port, a failing resolver, a self-signed TLS server
 * (= interception: must not count as reachable) and chunked bodies.
 */
import { execFileSync } from "child_process";
import * as fs from "fs";
import * as http from "http";
import * as https from "https";
import * as net from "net";
import * as os from "os";
import * as path from "path";
import { AddressInfo } from "net";
import {
  probeOnce, probeTarget, runTravel, renderTravel, verdicts, defaultTargets, dechunk, ProbeTarget, ProbeResult,
} from "../src/journeys/j8-reachability";
import { main } from "../src/cli";

let httpServer: http.Server;
let httpBase: string;
let closedPort: number;

beforeAll(async () => {
  httpServer = http.createServer((req, res) => {
    if (req.url === "/api/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "ok", service: "shoudeng-backend", timestamp: new Date().toISOString() }));
    } else if (req.url === "/chunked") {
      res.writeHead(200, { "Content-Type": "application/json" }); // no length → chunked
      res.write('{"status":');
      res.end('"ok"}');
    } else if (req.url === "/sick") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end('{"status":"degraded"}');
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise<void>((r) => httpServer.listen(0, "127.0.0.1", () => r()));
  httpBase = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}`;
  const s = net.createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
  closedPort = (s.address() as AddressInfo).port;
  await new Promise<void>((r) => s.close(() => r()));
});
afterAll(() => new Promise<void>((r) => httpServer.close(() => r())));

const localLookup = { lookup: async (host: string) => (host === "localhost" ? ["127.0.0.1"] : Promise.reject(Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: "ENOTFOUND" }))) };

const target = (over: Partial<ProbeTarget>): ProbeTarget => ({
  id: "t", label: "t", url: `${httpBase}/api/health`, kind: "http", group: "api", okStatus: [200],
  bodyCheck: (b) => (JSON.parse(b).status === "ok" ? null : "body.status != ok"), ...over,
});

describe("probeOnce", () => {
  it("times DNS, TCP and HTTP and checks /health's body", async () => {
    const r = await probeOnce(target({ url: `http://localhost:${new URL(httpBase).port}/api/health` }), 2000, localLookup);
    expect(r.outcome).toBe("ok");
    expect(r.addresses).toEqual(["127.0.0.1"]);
    expect(r.status).toBe(200);
    for (const k of ["dns_ms", "tcp_ms", "ttfb_ms", "total_ms"] as const) expect(r[k]).toBeGreaterThanOrEqual(0);
    expect(r.tls_ms).toBeUndefined();
  });

  it("decodes chunked bodies; flags an unhealthy body", async () => {
    expect((await probeOnce(target({ url: `${httpBase}/chunked` }), 2000)).outcome).toBe("ok");
    const sick = await probeOnce(target({ url: `${httpBase}/sick` }), 2000);
    expect(sick).toMatchObject({ outcome: "http_unexpected", error: "body.status != ok" });
    const missing = await probeOnce(target({ url: `${httpBase}/nope` }), 2000);
    expect(missing).toMatchObject({ outcome: "http_unexpected", status: 404 });
    expect(dechunk("4\r\nWiki\r\n5\r\npedia\r\n0\r\n\r\n")).toBe("Wikipedia");
  });

  it("names the failing phase: DNS, then TCP", async () => {
    const dnsFail = await probeOnce(target({ url: "https://identitytoolkit.googleapis.com/" }), 1000, localLookup);
    expect(dnsFail.outcome).toBe("dns_fail");
    expect(dnsFail.error).toMatch(/ENOTFOUND/);
    const tcp = await probeOnce(target({ url: `http://127.0.0.1:${closedPort}/health` }), 1000);
    expect(tcp.outcome).toBe("tcp_fail");
    expect(tcp.error).toMatch(/ECONNREFUSED/);
  });

  it("a TCP connect that hangs is a tcp_timeout", async () => {
    const hang = { connect: () => new net.Socket() }; // never connects
    const r = await probeOnce(target({ url: "http://127.0.0.1:9/health" }), 100, hang);
    expect(r.outcome).toBe("tcp_timeout");
  });

  it("an untrusted certificate (interception, captive portal) is a tls_fail, not reachable", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "synth-tls-"));
    const key = path.join(dir, "key.pem");
    const cert = path.join(dir, "cert.pem");
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert,
      "-days", "1", "-subj", "/CN=localhost"], { stdio: "ignore" });
    const server = https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, (_q, res) => res.end("{}"));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    try {
      const port = (server.address() as AddressInfo).port;
      const r = await probeOnce(target({ url: `https://localhost:${port}/health`, kind: "tls" }), 2000, localLookup);
      expect(r.outcome).toBe("tls_fail");
      expect(r.tls_error).toMatch(/SELF_SIGNED|self.signed/i);
      expect(r.cert_subject).toBe("localhost");
      expect(r.tls_ms).toBeGreaterThanOrEqual(0);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});

describe("aggregation and verdicts", () => {
  it("majority of samples decides; medians come from the good samples", async () => {
    const r = await probeTarget(target({}), { samples: 3, timeoutMs: 2000 });
    expect(r).toMatchObject({ ok: true, ok_samples: 3, samples: 3, outcome: "ok", status: 200, host: "127.0.0.1" });
  });

  const row = (id: string, ok: boolean, extra: Partial<ProbeResult> = {}): ProbeResult => ({
    id, label: id, group: "api", url: "", host: "", kind: "http", ok, ok_samples: ok ? 3 : 0, samples: 3,
    outcome: ok ? "ok" : "tcp_timeout", addresses: [], total_ms: 100, ...extra,
  });

  it("reads a mainland-style network correctly", () => {
    const v = verdicts([row("api-health", false), row("identitytoolkit", false), row("control-google", false), row("control-baidu", true), row("appleid", true)]);
    expect(v).toEqual([
      "Network filters Google (mainland-China style): Google control blocked, Baidu reachable.",
      "API NOT reachable directly (tcp_timeout): sign-in, check-in and SOS fail without the relay.",
      "No relay configured (--relay): the app has no fallback path on this network.",
      "Firebase phone sign-in host blocked: phone-number login cannot work here; use Sign in with Apple / Alipay.",
    ]);
    const withRelay = verdicts([row("api-health", false), row("relay-health", true), row("control-google", false), row("control-baidu", true)]);
    expect(withRelay).toContain("HK relay reachable (median 100 ms).");
  });

  it("reads an open network and a dead one", () => {
    expect(verdicts([row("control-google", true), row("control-baidu", true), row("api-health", true)])[0]).toMatch(/Open internet/);
    expect(verdicts([row("control-google", false), row("control-baidu", false)])[0]).toMatch(/network itself is down/);
  });

  it("default targets: what the app needs, the relay only when given, API GET /health only", () => {
    const t = defaultTargets({ relayBase: "https://api.example.com/" });
    expect(t.map((x) => x.id)).toEqual([
      "api-health", "identitytoolkit", "securetoken", "appleid", "apns", "maps-apple", "web-beaconify",
      "control-google", "control-baidu", "relay-health",
    ]);
    expect(t.find((x) => x.id === "relay-health")!.url).toBe("https://api.example.com/health");
    // The production API is only ever hit at /health; Google/Apple API hosts are TLS-only
    for (const x of t.filter((x) => x.url.includes("cloudfunctions.net"))) expect(x.url.endsWith("/api/health")).toBe(true);
    for (const id of ["identitytoolkit", "securetoken", "apns"]) expect(t.find((x) => x.id === id)!.kind).toBe("tls");
    expect(defaultTargets({ via: ["relay"], relayBase: null })).toEqual([]);
  });

  it("report renders a table and verdicts, with no local address in it", async () => {
    const rep = await runTravel({ targets: [target({ label: "Beaconify API /health (direct)", id: "api-health" })], samples: 1, label: "hotel wifi" });
    const text = renderTravel(rep);
    expect(text).toMatch(/Network: hotel wifi/);
    expect(text).toMatch(/Beaconify API \/health \(direct\)\s+OK/);
    expect(text).toMatch(/- API reachable directly/);
    expect(rep.kind).toBe("synth-travel-report");
    expect(Object.keys(rep)).not.toContain("hostname");
  });
});

describe("synth travel (CLI)", () => {
  it("probes, prints, writes the JSON report; exit 0 when the API is reachable", async () => {
    const out: string[] = [];
    const err: string[] = [];
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "synth-travel-")), "probe.json");
    const code = await main(["travel", "--via", "direct", "--samples", "1", "--timeout", "500", "--out", file, "--label", "test"], {
      out: (s) => out.push(s), err: (s) => err.push(s),
      env: { SYNTH_TRAVEL_API_BASE: `${httpBase}/api` },
      probeDeps: { lookup: async () => { throw Object.assign(new Error("offline in tests"), { code: "ENOTFOUND" }); } },
    });
    expect(code).toBe(0);
    const rep = JSON.parse(fs.readFileSync(file, "utf8"));
    expect(rep.results.find((r: any) => r.id === "api-health").ok).toBe(true);
    expect(rep.results.filter((r: any) => r.id !== "api-health").every((r: any) => r.outcome === "dns_fail")).toBe(true);
    expect(out.join("")).toMatch(/Network: test/);
  });

  it("exit 1 when no path reaches the API; relay without a URL is explained", async () => {
    const out: string[] = [];
    const code = await main(["travel", "--samples", "1", "--timeout", "300", "--json"], {
      out: (s) => out.push(s), err: () => undefined,
      env: { SYNTH_TRAVEL_API_BASE: `http://127.0.0.1:${closedPort}/api` },
      probeDeps: { lookup: async () => { throw new Error("offline"); } },
    });
    expect(code).toBe(1);
    const rep = JSON.parse(out.join(""));
    expect(rep.verdicts).toContain("Relay not probed: no --relay URL (or SYNTH_RELAY_BASE) given.");
  });

  it("rejects bad flags", async () => {
    const io = { out: () => undefined, err: () => undefined, env: {} };
    expect(await main(["travel", "--via", "vpn"], io)).toBe(2);
    expect(await main(["travel", "--relay", "http://api.example.com"], io)).toBe(2);
    expect(await main(["travel", "--samples", "50"], io)).toBe(2);
  });
});
