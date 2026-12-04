import * as http from "http";
import { AddressInfo } from "net";
import { ApiClient, redactText, redactUrl, SessionProvider } from "../src/api";

/** A loopback server whose handler a test sets */
let handler: (req: http.IncomingMessage, body: string, res: http.ServerResponse) => void = () => undefined;
let server: http.Server;
let base: string;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => handler(req, body, res));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

const json = (res: http.ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
};

describe("ApiClient", () => {
  it("returns status, parsed body and latency; sends JSON", async () => {
    handler = (req, body, res) => json(res, 201, { method: req.method, got: JSON.parse(body), ua: req.headers["user-agent"] });
    const api = new ApiClient({ baseUrl: base + "/" });
    const r = await api.post("/x", { a: 1 }, { auth: false });
    expect(r).toMatchObject({ status: 201, ok: true, attempts: 1, method: "POST", path: "/x" });
    expect(r.body).toEqual({ method: "POST", got: { a: 1 }, ua: "shoudeng-synthetics/0.1" });
    expect(r.latencyMs).toBeGreaterThanOrEqual(0);
    expect(api.log).toHaveLength(1);
  });

  it("does not throw on HTTP errors", async () => {
    handler = (_q, _b, res) => json(res, 403, { error: "nope" });
    const r = await new ApiClient({ baseUrl: base }).get("/v1/trip/abc", { auth: false });
    expect(r).toMatchObject({ status: 403, ok: false, body: { error: "nope" } });
  });

  it("retries a 503 retryable POST, never a plain 503 POST", async () => {
    let n = 0;
    handler = (_q, _b, res) => (++n < 3 ? json(res, 503, { retryable: true }) : json(res, 200, { ok: 1 }));
    const api = new ApiClient({ baseUrl: base, backoffMs: 1 });
    const r = await api.post("/v1/location/report", {}, { auth: false });
    expect(r).toMatchObject({ status: 200, attempts: 3 });

    n = 0;
    handler = (_q, _b, res) => { n++; json(res, 503, { error: "down" }); };
    const r2 = await api.post("/v1/checkin", {}, { auth: false });
    expect(r2.attempts).toBe(1);
    expect(n).toBe(1);
  });

  it("retries GETs on 503 and on network errors; never repeats a POST lost in transit", async () => {
    let n = 0;
    handler = (_q, _b, res) => (++n < 2 ? json(res, 503, {}) : json(res, 200, { ok: 1 }));
    const api = new ApiClient({ baseUrl: base, backoffMs: 1 });
    expect((await api.get("/health", { auth: false })).attempts).toBe(2);

    let calls = 0;
    const failing = (async () => { calls++; throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET", message: "socket hang up" } }); }) as unknown as typeof fetch;
    const flaky = new ApiClient({ baseUrl: base, backoffMs: 1, retries: 2, fetchImpl: failing });
    const g = await flaky.get("/health", { auth: false });
    expect(g).toMatchObject({ status: 0, ok: false, attempts: 3 });
    expect(g.error).toMatch(/ECONNRESET/);
    calls = 0;
    const p = await flaky.post("/v1/sos/trigger", {}, { auth: false });
    expect(p.attempts).toBe(1);
    expect(calls).toBe(1);
  });

  it("times out", async () => {
    handler = () => undefined; // never answers
    const r = await new ApiClient({ baseUrl: base, timeoutMs: 50, retries: 0 }).get("/slow", { auth: false });
    expect(r.status).toBe(0);
    expect(r.error).toMatch(/timeout after 50 ms/);
  });

  it("sends the session token; on 401 refreshes once and repeats", async () => {
    let token = "t1";
    let refreshed = 0;
    const session: SessionProvider = {
      accessToken: async () => token,
      onUnauthorized: async () => { refreshed++; token = "t2"; return true; },
    };
    handler = (req, _b, res) => (req.headers.authorization === "Bearer t2" ? json(res, 200, { me: 1 }) : json(res, 401, {}));
    const api = new ApiClient({ baseUrl: base, session });
    const r = await api.get("/v1/user/me");
    expect(r).toMatchObject({ status: 200, attempts: 2 });
    expect(refreshed).toBe(1);

    handler = (_q, _b, res) => json(res, 401, {});
    const r2 = await api.get("/v1/user/me");
    expect(r2.status).toBe(401);
    expect(refreshed).toBe(2); // only once per request
  });

  it("query strings and redaction", async () => {
    handler = (req, _b, res) => json(res, 200, { url: req.url });
    const r = await new ApiClient({ baseUrl: base }).get("/v1/trip/list", { auth: false, query: { userId: "synthbot-a", source: undefined } });
    expect(r.body.url).toBe("/v1/trip/list?userId=synthbot-a");
    expect(redactUrl("https://x/v1/a?key=AIza123&userId=u&access_token=t")).toBe("https://x/v1/a?key=REDACTED&userId=u&access_token=REDACTED");
    expect(redactText("fetch https://x/a?key=AIza123&b=1 failed")).toBe("fetch https://x/a?key=REDACTED&b=1 failed");
  });

  it("refuses an authenticated call without a session", async () => {
    await expect(new ApiClient({ baseUrl: base }).request("GET", "/v1/user/me", { auth: true })).rejects.toThrow(/needs a session/);
  });
});
