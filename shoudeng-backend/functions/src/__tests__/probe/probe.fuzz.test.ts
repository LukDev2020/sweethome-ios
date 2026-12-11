/**
 * Input probe over EVERY route: the account's own owner (and its guardian) send each
 * field every hostile value in HOSTILE — wrong types, huge, empty, Unicode, operators.
 *
 *   5XX     the server failed on the input
 *   TRACE   a response shows a stack trace or a JS error name
 *   POISON  the input was stored, and now a read the app makes fails (5xx)
 *
 * After each route's inputs, every parameterless GET is replayed as the owner and the
 * guardian; a failure there is pinned to the single input that causes it.
 * Findings go to $PROBE_FUZZ_OUT (default /tmp/probe-fuzz.json); the suite fails on any
 * finding not listed in probe/baseline.fuzz.json.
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
import { buildWorld, call, snapshot, A, WorldIds } from "./world";
import { aIdsFor, isIdField, plausible } from "./values";
import { quietOffline, Finding, report } from "./probeMocks";
import { solveRoute, Home } from "./solver";

const deep = (n: number): unknown => (n === 0 ? "x" : { a: deep(n - 1) });
export const HOSTILE: [string, unknown][] = [
  ["null", null], ["true", true], ["0", 0], ["-1", -1], ["huge", 1e308], ["fraction", 1.5],
  ["empty", ""], ["blank", "   "], ["long", "x".repeat(5000)], ["emoji", "😀𠮷👨‍👩‍👧"], ["control", "a\u0000b‮c"],
  ["NaN", "NaN"], ["bad date", "2026-02-30T25:61:00Z"], ["empty array", []], ["mixed array", ["a", 1, null, {}]],
  ["object", {}], ["operator", { $gt: "" }], ["proto", JSON.parse('{"__proto__":{"polluted":1}}')],
  ["path", "../../x/y"], ["html", "<script>alert(1)</script>"], ["deep", deep(40)],
];
/** Whole-body shapes */
const BODIES: [string, unknown][] = [["array body", [1, 2]], ["empty body", {}], ["deep body", deep(60)]];

const TRACE = /\bat [\w.<>]+ \(.*:\d+:\d+\)|(TypeError|ReferenceError|RangeError|SyntaxError):|\.ts:\d+:\d+/;
/** Leave the account alone: these end it or its sign-in */
const SKIP = new Set(["post /v1/user/delete", "post /v1/delete"]);

function ownValue(name: string, ids: WorldIds): unknown {
  const a = aIdsFor(name, ids);
  return a.length ? a[0] : isIdField(name) ? "probe-x" : plausible(name);
}

function ownPath(r: ProbeRoute, ids: WorldIds, hostile?: [string, string]): string {
  let p = r.path;
  for (const name of r.params) {
    const v = hostile && hostile[0] === name ? hostile[1] : (aIdsFor(name, ids)[0] ?? (name === "countryCode" ? "CA" : name === "lang" ? "en" : "probe-x"));
    p = p.replace(`:${name}`, encodeURIComponent(v));
  }
  return p;
}

interface Input { label: string; url: string; body: unknown }

function inputs(r: ProbeRoute, ids: WorldIds, home: Home): Input[] {
  const base: Record<string, unknown> = home.body ?? Object.fromEntries((r.body.length ? r.body : ["text", "id"]).map((f) => [f, ownValue(f, ids)]));
  const fields = [...new Set([...Object.keys(base), ...r.body])];
  const qbase: Record<string, string> = { ...Object.fromEntries(r.query.map((q) => [q, String(ownValue(q, ids))])), ...home.query };
  const url = (q: Record<string, string>, p = ownPath(r, ids)) => {
    const s = new URLSearchParams(q).toString();
    return s ? `${p}?${s}` : p;
  };
  const out: Input[] = [];
  if (r.method !== "get") {
    for (const f of fields) for (const [hl, hv] of HOSTILE) out.push({ label: `body.${f}=${hl}`, url: url(qbase), body: { ...base, [f]: hv } });
    for (const [bl, bv] of BODIES) out.push({ label: bl, url: url(qbase), body: bv });
  }
  for (const q of r.query) {
    for (const [hl, hv] of HOSTILE) {
      if (typeof hv === "object" && hv !== null) continue;
      out.push({ label: `query.${q}=${hl}`, url: url({ ...qbase, [q]: String(hv) }), body: r.method === "get" ? undefined : base });
    }
    out.push({ label: `query.${q}[]`, url: `${url(qbase)}&${q}=a&${q}=b`, body: r.method === "get" ? undefined : base });
    out.push({ label: `query.${q}[$gt]`, url: `${url(qbase)}&${q}[$gt]=`, body: r.method === "get" ? undefined : base });
  }
  for (const p of r.params) {
    for (const [hl, hv] of HOSTILE) {
      if (typeof hv === "object" && hv !== null) continue;
      const s = String(hv);
      if (!s.trim()) continue;
      out.push({ label: `param.${p}=${hl}`, url: url(qbase, ownPath(r, ids, [p, s.slice(0, 600)])), body: r.method === "get" ? undefined : base });
    }
  }
  return out;
}

describe("input probe: every route, every field, hostile values", () => {
  const findings: Finding[] = [];
  let app: any;
  let routes: ProbeRoute[];
  let reads: ProbeRoute[];

  beforeAll(() => {
    quietOffline();
    app = require("../../app").app;
    routes = catalog(app);
    reads = routes.filter((r) => r.method === "get" && r.params.length === 0 && !r.path.includes("/auth/") && !r.path.includes("/coverage/"));
  });

  const coverage: { route: string; status: number; text: string; body?: unknown; query?: unknown }[] = [];
  afterAll(() => {
    report(process.env.PROBE_FUZZ_OUT ?? "/tmp/probe-fuzz.json", findings);
    require("fs").writeFileSync("/tmp/probe-coverage.json", JSON.stringify(coverage, null, 1));
  });

  /** Reads that now fail for the owner or the guardian */
  async function brokenReads(ids: WorldIds): Promise<string[]> {
    const broken: string[] = [];
    for (const r of reads) {
      const q = new URLSearchParams(Object.fromEntries(r.query.map((k) => [k, String(ownValue(k, ids))]))).toString();
      for (const who of [A.person, A.guardian]) {
        const res = await call(app, who, "get", q ? `${r.path}?${q}` : r.path);
        if (res.status >= 500) broken.push(`GET ${r.path} as ${who}: ${res.status} ${(res.text ?? "").slice(0, 120)}`);
      }
    }
    return broken;
  }

  it("never fails, leaks a trace or stores what breaks a read", async () => {
    let world = await buildWorld(app);
    expect(world.failures).toEqual([]);
    const healthy = new Set(await brokenReads(world.ids));
    let calls = 0;
    for (const r of routes) {
      if (SKIP.has(`${r.method} ${r.path}`)) continue;
      const before = snapshot();
      // The request that gets through (solved from the validator's messages): hostile
      // values replace one field of it at a time, so they reach the code behind
      const home = await solveRoute(app, r, world.ids);
      coverage.push({ route: `${r.method.toUpperCase()} ${r.path}`, status: home.status, text: `${home.caller} ${home.text.slice(0, 100)}`, body: home.body, query: home.query });
      const list = inputs(r, world.ids, home);
      for (const inp of list) {
        for (const who of [A.person, A.guardian]) {
          let res: any;
          try {
            res = await call(app, who, r.method, inp.url, inp.body);
          } catch (e) {
            findings.push({ method: r.method.toUpperCase(), path: r.path, caller: who, request: `${inp.label} → ${inp.url.slice(0, 160)}`, status: 0, kind: "RESET", detail: String((e as Error).message) });
            continue;
          }
          calls++;
          const text = res.text ?? "";
          const base = { method: r.method.toUpperCase(), path: r.path, caller: who, request: `${inp.label} → ${inp.url.slice(0, 160)}`, status: res.status };
          if (res.status >= 500 && res.status !== 503) findings.push({ ...base, kind: "5XX", detail: text.slice(0, 200) });
          if (TRACE.test(text)) findings.push({ ...base, kind: "TRACE", detail: text.slice(0, 300) });
        }
      }
      const after = snapshot();
      const changed = [...after].some(([p, j]) => before.get(p) !== j) || before.size !== after.size;
      if (!changed) continue;
      const broken = (await brokenReads(world.ids)).filter((b) => !healthy.has(b));
      if (broken.length) {
        // Pin it to the input: replay one at a time on a fresh world
        for (const inp of list) {
          world = await buildWorld(app);
          for (const who of [A.person, A.guardian]) await call(app, who, r.method, inp.url, inp.body).catch(() => undefined);
          const now = (await brokenReads(world.ids)).filter((b) => !healthy.has(b));
          if (now.length) findings.push({ method: r.method.toUpperCase(), path: r.path, caller: "owner+guardian", request: `${inp.label} → ${inp.url.slice(0, 160)} ${JSON.stringify(inp.body ?? null).slice(0, 160)}`, status: 0, kind: "POISON", detail: now.join(" | ").slice(0, 400) });
        }
      }
      world = await buildWorld(app);
    }
    const baselineFile = path.join(__dirname, "baseline.fuzz.json");
    const baseline: string[] = fs.existsSync(baselineFile) ? JSON.parse(fs.readFileSync(baselineFile, "utf8")) : [];
    const keyOf = (f: Finding) => `${f.kind} ${f.method} ${f.path} ${f.request.split(" → ")[0]}`;
    const fresh = [...new Set(findings.map(keyOf))].filter((k) => !baseline.includes(k));
    process.stdout.write(`input probe: ${routes.length} routes, ${calls} calls, ${findings.length} findings (${fresh.length} new kinds)\n`);
    expect(fresh).toEqual([]);
  }, 1_800_000);
});
