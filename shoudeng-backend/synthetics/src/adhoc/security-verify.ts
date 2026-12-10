/**
 * Independent verifier for the "security" area findings (2026-12-10), prod, bots only.
 * Uses ONLY synthbot-outsider-1 (plus unauthenticated probes). Restores the display
 * name and the pinned hotline it touches, also on failure.
 *
 *   SYNTH_ALLOW_PROD=1 npx ts-node --transpile-only src/adhoc/security-verify.ts
 */
import { ApiClient, ApiResponse } from "../api";
import { resolveEnv } from "../env";
import { BotPool } from "../pool";

const out = (o: unknown) => process.stdout.write(JSON.stringify(o) + "\n");
const short = (r: ApiResponse) => ({
  status: r.status, ms: r.latencyMs,
  err: r.body && typeof r.body === "object" ? (r.body.error ?? r.body.code) : r.text?.slice(0, 80),
});
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
  if (process.env.SYNTH_ALLOW_PROD !== "1") throw new Error("SYNTH_ALLOW_PROD=1 required");
  const only = (process.env.ONLY ?? "1,2,3,4,5,6,7").split(",");
  const env = resolveEnv({ target: "prod" }, process.env);
  const api = new ApiClient({ baseUrl: env.apiBase, timeoutMs: env.timeoutMs });
  const pool = new BotPool(env, api);
  const OUT = "synthbot-outsider-1";
  const o = (await pool.get(OUT)).client;

  // ---- starting state ----
  const me0 = await o.get("/v1/user/me");
  const name0: string | undefined = me0.body?.displayName ?? me0.body?.user?.displayName;
  const init0 = me0.body?.avatarInitial ?? me0.body?.user?.avatarInitial;
  const hot0 = await o.get("/v1/consulate/selected/me");
  const timer0 = await o.get("/v1/home-timer");
  const itin0 = await o.get("/v1/itinerary");
  out({ pre: true, me: me0.status, name0, init0, hotline: hot0.status, hotlineBody: hot0.body === null ? null : Object.keys(hot0.body ?? {}),
    timer: short(timer0), timerActive: timer0.body?.status ?? timer0.body?.timer?.status ?? null,
    itin: itin0.status, itinCount: Array.isArray(itin0.body) ? itin0.body.length : (itin0.body?.itineraries?.length ?? null) });
  if (!name0) throw new Error("could not read starting displayName");

  try {
    if (only.includes("1")) {
      for (const n of ["😀", "𠮷田", "B😀", "田𠮷"]) {
        const r = await o.put("/v1/user/me", { displayName: n });
        const back = await o.get("/v1/user/me");
        const b = back.body?.user ?? back.body;
        out({ f: "SEC-1", name: n, put: short(r), readName: b?.displayName, readInitialCodeUnits: typeof b?.avatarInitial === "string" ? [...b.avatarInitial].map((c) => c.codePointAt(0)!.toString(16)) : b?.avatarInitial });
      }
      const rr = await o.put("/v1/user/me", { displayName: name0 });
      out({ f: "SEC-1", restore: short(rr) });
    }

    if (only.includes("2")) {
      const probes: [string, Record<string, string>][] = [
        ["/v1/guardian/circle", { personId: "a/b" }],
        ["/v1/guardian/sos/active", { personId: "a/b" }],
        ["/v1/trip/auto/settings", { userId: "a/b" }],
        ["/v1/trip/last-exit", { userId: "a/b" }],
        ["/v1/trip/list", { userId: "a/b" }],
        ["/v1/places/visits", { userId: "a/b" }],
        // controls: unknown person (no slash) and another bot must be 403
        ["/v1/guardian/circle", { personId: "synthbot-sh-person-1" }],
        ["/v1/trip/list", { userId: "synthbot-sh-person-1" }],
        ["/v1/places/visits", { userId: "synthbot-sh-person-1" }],
        ["/v1/timeline", { personId: "a/b" }],
      ];
      for (const [p, q] of probes) {
        const r = await o.get(p, { query: q });
        out({ f: "SEC-2", path: p, q, ...short(r) });
      }
    }

    if (only.includes("3")) {
      const long = "x".repeat(1600);
      const anon = new ApiClient({ baseUrl: env.apiBase, timeoutMs: env.timeoutMs });
      for (const t of ["__x__", "a%2Fb", "0123456789abcdef"]) {
        const r = await anon.get(`/v1/evidence/share/${t}`, { auth: false });
        out({ f: "SEC-3", anon: true, path: `/v1/evidence/share/${t}`, ...short(r) });
      }
      const probes: [string, string, unknown?][] = [
        ["GET", "/v1/trip/__x__"],
        ["GET", `/v1/trip/${long}`],
        ["GET", "/v1/trip/no-such-trip-verify"],
        ["POST", "/v1/family/posts/__x__/comments", { text: "probe" }],
        ["POST", "/v1/family/posts/no-such-post-verify/comments", { text: "probe" }],
        ["GET", "/v1/sos/__x__/voice-notes"],
        ["GET", "/v1/sos/no-such-sos-verify/voice-notes"],
        ["GET", `/v1/insurance/verify/${long}`],
        ["GET", "/v1/insurance/verify/no-such-report"],
      ];
      for (const [m, p, b] of probes) {
        const r = m === "GET" ? await o.get(p) : await o.post(p, b);
        out({ f: "SEC-3", method: m, path: p.length > 60 ? p.slice(0, 40) + `...(${p.length})` : p, ...short(r) });
      }
    }

    if (only.includes("4")) {
      const cases: [string, unknown][] = [
        ["/v1/home-timer", { deadline: "garbage" }],
        ["/v1/home-timer", { deadline: {} }],
        ["/v1/itinerary", { type: "flight", departureCity: "A", arrivalCity: "B", departureTime: "garbage" }],
        ["/v1/insurance/claim-report", { incidentDate: "9999-12-31T23:30:00Z" }],
      ];
      for (const [p, b] of cases) {
        const r = await o.post(p, b);
        out({ f: "SEC-4", path: p, body: b, ...short(r), id: r.body?.id ?? r.body?.itineraryId ?? r.body?.reportId });
        // anything created by mistake is removed right away
        if (r.ok && p === "/v1/home-timer") out({ f: "SEC-4", cleanup: short(await o.post("/v1/home-timer/dismiss", {})) });
        if (r.ok && p === "/v1/itinerary" && (r.body?.id ?? r.body?.itineraryId)) out({ f: "SEC-4", cleanup: short(await o.delete(`/v1/itinerary/${r.body?.id ?? r.body?.itineraryId}`)) });
      }
      const t1 = await o.get("/v1/home-timer");
      const i1 = await o.get("/v1/itinerary");
      out({ f: "SEC-4", post: true, timer: short(t1), timerBody: t1.body?.status ?? t1.body?.timer?.status ?? null,
        itinCount: Array.isArray(i1.body) ? i1.body.length : (i1.body?.itineraries?.length ?? null) });
    }

    if (only.includes("5")) {
      const since = new Date(Date.now() - 1000).toISOString();
      const r = await o.post("/v1/checkin", { userId: OUT, latitude: 999, longitude: "abc" });
      out({ f: "SEC-5", ...short(r), guardiansNotified: r.body?.guardiansNotified });
      const loc = await o.post("/v1/location/report", { userId: OUT, latitude: 999, longitude: 0, accuracy: 5, timestamp: new Date().toISOString() });
      out({ f: "SEC-5", control: "/v1/location/report lat 999", ...short(loc) });
      await sleep(1500);
      const tl = await o.get("/v1/timeline", { query: { personId: OUT, limit: 5 } });
      const entries: any[] = Array.isArray(tl.body) ? tl.body : (tl.body?.entries ?? []);
      const ci = entries.find((e) => e.type === "checkIn" && (!e.timestamp || e.timestamp >= since));
      out({ f: "SEC-5", timeline: tl.status, checkInEntry: ci ? Object.fromEntries(Object.entries(ci).filter(([k]) => /lat|lon|type|desc/i.test(k))) : null });
    }

    if (only.includes("6")) {
      const r = await o.put("/v1/consulate/selected", { countryCode: 12345, countryName: "probe", flag: "x", emergency: "x", embassy: "x" });
      const g = await o.get("/v1/consulate/selected/me");
      out({ f: "SEC-6", put: short(r), readBack: { countryCode: g.body?.countryCode, type: typeof g.body?.countryCode } });
      const r2 = await o.put("/v1/consulate/selected", { countryCode: "ZZ", countryName: "", flag: "", emergency: "", embassy: "" });
      const g2 = await o.get("/v1/consulate/selected/me");
      out({ f: "SEC-6", putEmpty: short(r2), readBack: { countryName: g2.body?.countryName, flag: g2.body?.flag, emergency: g2.body?.emergency, embassy: g2.body?.embassy } });
    }

    if (only.includes("7")) {
      const res = await fetch(env.apiBase.replace(/\/+$/, "") + "/health");
      out({ f: "SEC-7", status: res.status, xPoweredBy: res.headers.get("x-powered-by") });
    }
  } finally {
    // ---- restore ----
    const me = await o.get("/v1/user/me");
    const nm = me.body?.displayName ?? me.body?.user?.displayName;
    if (nm !== name0) out({ restore: "displayName", r: short(await o.put("/v1/user/me", { displayName: name0 })) });
    if (only.includes("6")) {
      if (hot0.body === null || hot0.status !== 200) {
        out({ restore: "hotline delete", r: short(await o.delete("/v1/consulate/selected")) });
      } else {
        const h = hot0.body;
        out({ restore: "hotline put", r: short(await o.put("/v1/consulate/selected", {
          countryCode: h.countryCode, countryName: h.countryName, flag: h.flag, emergency: h.emergency,
          embassy: h.embassy, selectedPhone: h.selectedPhone, selectedLabel: h.selectedLabel })) });
      }
    }
    const me1 = await o.get("/v1/user/me");
    const hot1 = await o.get("/v1/consulate/selected/me");
    out({ post: true, name: me1.body?.displayName ?? me1.body?.user?.displayName, init: me1.body?.avatarInitial ?? me1.body?.user?.avatarInitial,
      hotlineNull: hot1.body === null });
  }
}

main().catch((e) => { process.stderr.write(String(e?.stack ?? e) + "\n"); process.exit(1); });
