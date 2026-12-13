/**
 * Authorization probe over EVERY route (found at runtime, so new routes are covered
 * the day they are added). Callers outside family A — the outsider, the other family's
 * person and guardian, and nobody (no token) — call each route aimed at family A's ids.
 *
 *   LEAK   a response carries family A's canary or position
 *   WRITE  one of family A's documents changed or disappeared
 *   NEW-A  a new document now names family A (e.g. an SOS raised for pa by a stranger)
 *   5XX    the server failed
 *
 * Routes whose only key is a secret the caller was handed (a medical-card share link,
 * an invite code, a report verification id) are listed apart as BY-SECRET, not leaks.
 * Findings go to $PROBE_OUT (default /tmp/probe-authz.json); the suite fails on any
 * finding not listed in probe/baseline.authz.json.
 */
jest.mock("firebase-admin", () => require("../helpers/fakeAdmin").fakeAdminModule);
jest.mock("firebase-admin/firestore", () => require("../helpers/fakeAdmin").fakeFirestoreSubmodule);
jest.mock("@google-cloud/bigquery", () => ({
  BigQuery: jest.fn().mockImplementation(() => ({
    query: jest.fn(async () => [[]]),
    createQueryJob: jest.fn(async () => [{ getQueryResults: async () => [[]] }]),
    dataset: () => ({ table: () => ({ insert: jest.fn(async () => undefined) }) }),
  })),
}));
jest.mock("../../services/geocoding", () => ({ ...jest.requireActual("../../services/geocoding"), reverseGeocode: jest.fn(async () => "Probe Road, Toronto") }));
jest.mock("../../middleware/subscription", () => ({ requireFeature: () => (_q: unknown, _s: unknown, n: () => void) => n() }));

import * as fs from "fs";
import * as path from "path";
import { catalog, ProbeRoute } from "./routes";
import { buildWorld, call, snapshot, isFamilyA, A_MARKERS, B, OUTSIDER, WorldIds } from "./world";
import { aIdsFor, isIdField, plausible } from "./values";
import { quietOffline, Finding, report } from "./probeMocks";

/** Collections that only count requests or log them: not family data */
const BOOKKEEPING = /^(rate_limits|rateLimits|rate_limit|api_audit|audit_log|client_ip|request_log|fair_use)/;
/** Reached only with a secret the owner shares on purpose */
const BY_SECRET = new Set([
  "get /v1/medical-card/share/:token",
  "get /v1/invite/preview",
  "post /v1/invite/accept",
  "get /v1/insurance/verify/:reportId",
]);
/** Calls a stranger may legitimately make that name family A (asking to watch back, etc.) — none yet */
const CALLERS: (string | null)[] = [OUTSIDER, B.person, B.guardian, null];
const GENERIC_ID_FIELDS = ["personId", "userId", "protectedPersonId", "guardianId"];

interface Variant { url: string; body: Record<string, unknown> | undefined; label: string }

function variants(r: ProbeRoute, ids: WorldIds): Variant[] {
  // path params: every combination of A's ids the names could mean
  let paths = [r.path];
  for (const p of r.params) {
    const vals = aIdsFor(p, ids);
    const fill = vals.length ? vals : [p === "countryCode" ? "CA" : p === "lang" ? "en" : "probe-x"];
    paths = paths.flatMap((u) => fill.map((v) => u.replace(`:${p}`, encodeURIComponent(v))));
  }
  const fields = [...new Set([...r.body, ...GENERIC_ID_FIELDS])];
  const qkeys = [...new Set([...r.query, ...GENERIC_ID_FIELDS])];
  const aimed = (keys: string[]) => {
    const o: Record<string, unknown> = {};
    for (const k of keys) {
      const a = aIdsFor(k, ids);
      o[k] = a.length ? a[0] : isIdField(k) ? "probe-x" : plausible(k);
    }
    return o;
  };
  const out: Variant[] = [];
  for (const p of paths) {
    const q = new URLSearchParams(aimed(qkeys) as Record<string, string>).toString();
    const body = r.method === "get" ? undefined : aimed(fields);
    out.push({ url: r.method === "get" || r.method === "delete" ? `${p}?${q}` : p, body, label: "aimed at A" });
    // A path-only call too: a route keyed on the caller must not fall back to someone else
    if (r.params.length) out.push({ url: p, body: r.method === "get" ? undefined : {}, label: "path only" });
  }
  return out;
}

function diff(before: Map<string, string>, after: Map<string, string>) {
  const changed: string[] = [];
  const created: string[] = [];
  for (const [p, j] of before) {
    if (BOOKKEEPING.test(p)) continue;
    const now = after.get(p);
    if (now !== j && isFamilyA(p, j)) changed.push(now === undefined ? `deleted ${p}` : `changed ${p}`);
  }
  for (const [p, j] of after) {
    if (before.has(p) || BOOKKEEPING.test(p)) continue;
    // A new document counts when what it says names family A (not when the caller
    // merely chose an id that looks like one)
    if (isFamilyA("", j)) created.push(`${p} ${j.slice(0, 160)}`);
  }
  const dirty = [...after.keys()].some((p) => !BOOKKEEPING.test(p) && before.get(p) !== after.get(p)) || before.size !== after.size;
  return { changed, created, dirty };
}

describe("authorization probe: every route, aimed at another family", () => {
  const findings: Finding[] = [];
  const bySecret: Finding[] = [];
  let app: any;
  let routes: ProbeRoute[];

  beforeAll(() => {
    quietOffline();
    app = require("../../app").app;
    routes = catalog(app);
  });

  afterAll(() => {
    const out = process.env.PROBE_OUT ?? "/tmp/probe-authz.json";
    report(out, [...findings, ...bySecret]);
  });

  it("finds no leak, foreign write or server error", async () => {
    let world = await buildWorld(app);
    expect(world.failures).toEqual([]);
    let calls = 0;
    for (const r of routes) {
      const key = `${r.method} ${r.local === "/" ? r.path.replace(/\/$/, "") : r.path}`;
      for (const v of variants(r, world.ids)) {
        for (const caller of CALLERS) {
          const before = snapshot();
          const res = await call(app, caller, r.method, v.url, v.body);
          calls++;
          const after = snapshot();
          const text = res.text ?? "";
          const base = { method: r.method.toUpperCase(), path: r.path, caller: caller ?? "anonymous", request: `${v.url} ${v.body ? JSON.stringify(v.body).slice(0, 200) : ""}`, status: res.status };
          const leaked = A_MARKERS.filter((m) => text.includes(m));
          const { changed, created, dirty } = diff(before, after);
          const secret = BY_SECRET.has(`${r.method} ${r.path}`) || BY_SECRET.has(key);
          const sink = secret ? bySecret : findings;
          if (leaked.length && res.status < 400) sink.push({ ...base, kind: secret ? "BY-SECRET" : "LEAK", detail: `${leaked.join(",")}: ${text.slice(0, 300)}` });
          if (changed.length) sink.push({ ...base, kind: secret ? "BY-SECRET" : "WRITE", detail: changed.join("; ").slice(0, 400) });
          if (created.length) sink.push({ ...base, kind: secret ? "BY-SECRET" : "NEW-A", detail: created.join("; ").slice(0, 400) });
          if (process.env.PROBE_TRACE) fs.appendFileSync(process.env.PROBE_TRACE, JSON.stringify({ ...base, text: text.slice(0, 200) }) + "\n");
          if (res.status >= 500 && res.status !== 503) findings.push({ ...base, kind: "5XX", detail: text.slice(0, 300) });
          if (dirty) world = await buildWorld(app);
        }
      }
    }
    const baselineFile = path.join(__dirname, "baseline.authz.json");
    const baseline: string[] = fs.existsSync(baselineFile) ? JSON.parse(fs.readFileSync(baselineFile, "utf8")) : [];
    const fresh = findings.filter((f) => !baseline.includes(`${f.kind} ${f.method} ${f.path} ${f.caller}`));
    // eslint-disable-next-line no-console
    process.stdout.write(`authz probe: ${routes.length} routes, ${calls} calls, ${findings.length} findings (${fresh.length} new), ${bySecret.length} by-secret\n`);
    expect(fresh.map((f) => `${f.kind} ${f.method} ${f.path} ${f.caller} ${f.status}`)).toEqual([]);
  }, 600_000);
});
