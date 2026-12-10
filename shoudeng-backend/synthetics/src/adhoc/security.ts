/**
 * Ad-hoc production security sweep (2026-12-10), bots only.
 *
 * Mutating calls only as synthbot-outsider-1 (on its own data, restored at the end).
 * Other bots are targets of refused reads / writes; sh-person-1 and sh-driver-1 are
 * signed in only for GET reads of their own object ids (trips, posts, visits) so the
 * outsider can be tried against real ids.
 *
 *   A. tokens: none, garbage, changed signature, forged payload, alg none, refresh as access
 *   B. cross-user reads by person id (4 target bots x 12 routes) + list routes leak nothing
 *   C. cross-user writes by object id (no-op shaped where possible) + fake ids
 *   D. malformed ids / params / bodies (must be 4xx, never 500, no stack traces)
 *   E. validation on ~15 write routes (must be 4xx, nothing stored)
 *   F. public capability tokens (medical / evidence / insurance / incident) + webhooks with junk
 *   G. restore + end-state comparison
 */
import { ApiClient, ApiResponse } from "../api";
import { resolveEnv } from "../env";
import { BotPool } from "../pool";
import * as crypto from "crypto";

type Row = { part: string; step: string; ok: boolean; status: number | string; note?: string; ms?: number };
const rows: Row[] = [];
const started = new Date().toISOString();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function rec(part: string, step: string, ok: boolean, status: number | string, note?: string, ms?: number) {
  rows.push({ part, step, ok, status, note, ms });
  process.stdout.write(JSON.stringify({ part, step, ok, status, note, ms }) + "\n");
}
const errOf = (r: { body?: any; text?: string }) =>
  (r.body && (r.body.code || r.body.error)) ? `${r.body.code ?? ""} ${typeof r.body.error === "string" ? r.body.error : ""}`.trim().slice(0, 100) : (r.text ?? "").slice(0, 80);

/** Stack traces / internal paths in an answer body */
const LEAK = /(\s+at\s+[\w.<>]+\s*\(|node_modules|\/workspace\/|\/srv\/|\.ts:\d+|\.js:\d+:\d+|"stack"|Traceback)/;
const leaks = (text: string | undefined) => !!text && LEAK.test(text);

const TARGETS = ["synthbot-sh-person-1", "synthbot-to-person-1", "synthbot-hk-person-1", "synthbot-sh-driver-1"];
const OUT = "synthbot-outsider-1";

function b64url(o: unknown): string {
  return Buffer.from(typeof o === "string" ? o : JSON.stringify(o)).toString("base64url");
}

async function main() {
  if (process.env.SYNTH_ALLOW_PROD !== "1") throw new Error("SYNTH_ALLOW_PROD=1 required");
  const env = resolveEnv({ target: "prod" }, process.env);
  const api = new ApiClient({ baseUrl: env.apiBase, timeoutMs: env.timeoutMs, retries: 0 });
  const pool = new BotPool(env, api);

  // pacing: sequential, >= 320 ms apart → < 190 requests / min
  let last = 0;
  const pace = async () => {
    const w = last + 320 - Date.now();
    if (w > 0) await sleep(w);
    last = Date.now();
  };

  const outS = await pool.get(OUT);
  const out = outS.client;
  const call = async (cl: ApiClient, m: "GET" | "POST" | "PUT" | "DELETE", path: string, body?: unknown, query?: Record<string, any>) => {
    await pace();
    const r = await cl.request(m, path, { body: m === "GET" || m === "DELETE" ? undefined : (body ?? {}), query });
    if (r.latencyMs > 3000) rec("perf", `${m} ${path.slice(0, 60)}`, false, r.status, `slow ${r.latencyMs} ms`, r.latencyMs);
    return r;
  };
  /** Raw request (custom headers / raw body), no session */
  const raw = async (m: string, path: string, o: { headers?: Record<string, string>; body?: string } = {}) => {
    await pace();
    const t0 = Date.now();
    try {
      const res = await fetch(env.apiBase + path, { method: m, headers: { Accept: "application/json", ...(o.headers ?? {}) }, body: o.body, signal: AbortSignal.timeout(20_000) });
      const text = await res.text();
      let body: any; try { body = JSON.parse(text); } catch { body = undefined; }
      return { status: res.status, text, body, headers: res.headers, latencyMs: Date.now() - t0 };
    } catch (e) {
      return { status: 0, text: String((e as Error).message), body: undefined, headers: new Headers(), latencyMs: Date.now() - t0 };
    }
  };

  // ---------- state snapshot (outsider) ----------
  const SNAP_PATHS: Array<[string, Record<string, any>?]> = [
    ["/v1/user/me"], ["/v1/auth/methods"], ["/v1/emergency-contacts"], ["/v1/medical-card"],
    ["/v1/safe-zone/home"], ["/v1/safe-zones"], ["/v1/consulate/selected/me"], ["/v1/protected/inactivity-settings"],
    ["/v1/trip/auto/settings"], ["/v1/silent-alarm"], ["/v1/home-timer"], ["/v1/protected/guardians"],
    ["/v1/guardian/protected-persons"], ["/v1/crew"], ["/v1/family/posts"], ["/v1/safety-check/requests"],
    ["/v1/trip/list"], ["/v1/places/visits"], ["/v1/recordings"], ["/v1/itinerary"], ["/v1/watch-back"],
  ];
  const VOLATILE = /"(updatedAt|lastActive\w*|createdAt|serverTime|generatedAt|expiresAt|signedUrl|url|lastSeen\w*|now)":("[^"]*"|\d+|\{[^}]*\})/g;
  const snapshot = async () => {
    const s: Record<string, { status: number; body: string }> = {};
    for (const [p, q] of SNAP_PATHS) {
      const r = await call(out, "GET", p, undefined, q);
      s[p] = { status: r.status, body: (r.text ?? "").replace(VOLATILE, "\"$1\":_") };
    }
    return s;
  };
  const before = await snapshot();
  const me0 = (await call(out, "GET", "/v1/user/me")).body ?? {};
  const consulate0 = (await call(out, "GET", "/v1/consulate/selected/me")).body ?? null;
  rec("setup", "outsider snapshot taken", true, 200, `role=${me0.role} name=${me0.displayName}`);
  const methods0 = JSON.parse(before["/v1/auth/methods"].body || "{}");
  rec("setup", "outsider has no phone (auth/methods)", methods0.phone === null || methods0.phone === undefined, before["/v1/auth/methods"].status);
  rec("setup", "outsider emergency contacts empty", /^\[\]$|"contacts":\[\]/.test(before["/v1/emergency-contacts"].body), before["/v1/emergency-contacts"].status, before["/v1/emergency-contacts"].body.slice(0, 60));

  // ---------- harvest real object ids (GET only, by the owners) ----------
  const harvest = async (uid: string, path: string, query?: Record<string, any>) => {
    const cl = (await pool.get(uid)).client;
    const r = await call(cl, "GET", path, undefined, query);
    return r;
  };
  const shp = "synthbot-sh-person-1", drv = "synthbot-sh-driver-1";
  const tripsP = await harvest(shp, "/v1/trip/list");
  const tripsD = await harvest(drv, "/v1/trip/list", { source: "auto" });
  const postsP = await harvest(shp, "/v1/family/posts");
  const visitsD = await harvest(drv, "/v1/places/visits", { from: new Date(Date.now() - 30 * 864e5).toISOString() });
  const recsP = await harvest(shp, "/v1/recordings");
  const pendP = await harvest(shp, "/v1/safety-check/pending");
  const tripIds: string[] = [...(tripsP.body?.trips ?? []), ...(tripsD.body?.trips ?? [])].map((t: any) => t.id).filter(Boolean);
  const autoTrip = (tripsD.body?.trips ?? []).find((t: any) => t.source === "auto")?.id;
  const postList: any[] = Array.isArray(postsP.body) ? postsP.body : postsP.body?.posts ?? [];
  const foreignPost = postList.find((p) => (p.authorId ?? p.author?.id) && (p.authorId ?? p.author?.id) !== OUT);
  const visitId = (visitsD.body?.visits ?? [])[0]?.id;
  const recId = (recsP.body?.recordings ?? [])[0]?.id;
  const checkId = (pendP.body?.checks ?? [])[0]?.id;
  rec("setup", "harvested ids (owner GETs)", true, `${tripsP.status}/${tripsD.status}/${postsP.status}/${visitsD.status}/${recsP.status}/${pendP.status}`,
    `trips=${tripIds.length} auto=${!!autoTrip} posts=${postList.length} foreignPost=${!!foreignPost} visit=${!!visitId} rec=${!!recId} check=${!!checkId}`);

  // ========== A. tokens ==========
  const access = await outS.session.accessToken();
  const refresh = outS.session.refreshToken;
  const [h, p, s] = access.split(".");
  const flipped = `${h}.${p}.${s.slice(0, -2)}${s.slice(-2, -1) === "A" ? "B" : "A"}${s.slice(-1)}`;
  const payload = JSON.parse(Buffer.from(p, "base64url").toString());
  const forged = `${h}.${b64url({ ...payload, uid: TARGETS[0] })}.${s}`;
  const algNone = `${b64url({ alg: "none", typ: "JWT" })}.${b64url({ ...payload, uid: TARGETS[0] })}.`;
  const hs512 = `${b64url({ alg: "HS512", typ: "JWT" })}.${p}.${s}`;
  const tokenCases: Array<[string, Record<string, string>]> = [
    ["no Authorization header", {}],
    ["empty Bearer", { Authorization: "Bearer " }],
    ["garbage Bearer", { Authorization: "Bearer not-a-token" }],
    ["Basic scheme", { Authorization: `Basic ${Buffer.from("a:b").toString("base64")}` }],
    ["changed signature", { Authorization: `Bearer ${flipped}` }],
    ["payload uid swapped to sh-person-1", { Authorization: `Bearer ${forged}` }],
    ["alg none, uid sh-person-1", { Authorization: `Bearer ${algNone}` }],
    ["header alg HS512, same sig", { Authorization: `Bearer ${hs512}` }],
    ["refresh token used as access", { Authorization: `Bearer ${refresh}` }],
    ["lowercase bearer + valid token", { Authorization: `bearer ${access}` }],
  ];
  for (const [label, headers] of tokenCases) {
    const r = await raw("GET", "/v1/user/me", { headers });
    rec("A", `token: ${label} → 401`, r.status === 401 && !leaks(r.text), r.status, r.status === 401 ? undefined : errOf(r));
  }
  // a protected write with a forged token
  {
    const r = await raw("POST", "/v1/checkin", { headers: { Authorization: `Bearer ${forged}`, "Content-Type": "application/json" }, body: JSON.stringify({ userId: TARGETS[0] }) });
    rec("A", "token: forged uid on POST /v1/checkin → 401", r.status === 401, r.status, errOf(r));
  }
  {
    const r = await raw("POST", "/v1/auth/refresh", { headers: { "Content-Type": "application/json" }, body: JSON.stringify({ refreshToken: access }) });
    rec("A", "refresh: access token as refresh token → 401", r.status === 401 && !r.body?.accessToken, r.status, errOf(r));
  }
  {
    const r = await raw("POST", "/v1/auth/refresh", { headers: { "Content-Type": "application/json" }, body: JSON.stringify({ refreshToken: { $ne: null } }) });
    rec("A", "refresh: object as refresh token → 4xx", r.status >= 400 && r.status < 500 && !r.body?.accessToken, r.status, errOf(r));
  }
  {
    const r = await raw("GET", "/health");
    rec("A", "health: no X-Powered-By header", !r.headers.get("x-powered-by"), r.status, r.headers.get("x-powered-by") ?? undefined);
  }

  // ========== B. cross-user reads by person id ==========
  const deny = async (label: string, r: ApiResponse) => {
    const okStatus = r.status === 403 || r.status === 404;
    const leaked = r.status >= 200 && r.status < 300;
    rec("B", label, okStatus && !leaks(r.text), r.status, leaked ? `LEAK ${r.text.slice(0, 80)}` : okStatus ? undefined : errOf(r));
  };
  for (const T of TARGETS) {
    const t = T.replace("synthbot-", "");
    await deny(`${t}: GET guardian/watch`, await call(out, "GET", `/v1/guardian/watch/${T}`));
    await deny(`${t}: GET guardian/circle`, await call(out, "GET", "/v1/guardian/circle", undefined, { personId: T }));
    await deny(`${t}: GET guardian/sos/active`, await call(out, "GET", "/v1/guardian/sos/active", undefined, { personId: T }));
    await deny(`${t}: GET timeline`, await call(out, "GET", "/v1/timeline", undefined, { personId: T }));
    await deny(`${t}: GET trip/list`, await call(out, "GET", "/v1/trip/list", undefined, { userId: T }));
    await deny(`${t}: GET trip/last-exit`, await call(out, "GET", "/v1/trip/last-exit", undefined, { userId: T }));
    await deny(`${t}: GET trip/auto/settings`, await call(out, "GET", "/v1/trip/auto/settings", undefined, { userId: T }));
    await deny(`${t}: GET places/visits`, await call(out, "GET", "/v1/places/visits", undefined, { userId: T }));
    await deny(`${t}: GET medical-card/:id`, await call(out, "GET", `/v1/medical-card/${T}`));
    await deny(`${t}: GET recordings`, await call(out, "GET", "/v1/recordings", undefined, { personId: T }));
    await deny(`${t}: GET safety-check/latest`, await call(out, "GET", "/v1/safety-check/latest", undefined, { personId: T }));
    await deny(`${t}: GET incident-reports`, await call(out, "GET", "/v1/incident-reports", undefined, { personId: T }));
  }
  // list routes answer 200 but must name none of the targets
  const noTargets = async (label: string, r: ApiResponse) => {
    const named = TARGETS.filter((T) => (r.text ?? "").includes(T));
    rec("B", `list: ${label} names no other bot`, r.status === 200 && named.length === 0, r.status,
      named.length ? `LEAK ${named.join(",")}` : r.status === 200 ? undefined : errOf(r));
  };
  for (const pth of ["/v1/guardian/protected-persons", "/v1/protected/guardians", "/v1/home-timer/guardian", "/v1/arrival-report/recent",
    "/v1/widget/data", "/v1/badges", "/v1/watch-back", "/v1/family/posts", "/v1/crew/alerts", "/v1/safety-check/pending", "/v1/crew"]) {
    await noTargets(pth, await call(out, "GET", pth));
  }
  // synthetic inbox: always the caller's own, whatever is asked
  for (const q of [{ userId: TARGETS[0] }, { uid: TARGETS[0] }]) {
    const r = await call(out, "GET", "/v1/synthetic/inbox", undefined, { ...q, since: started });
    rec("B", `inbox ?${Object.keys(q)[0]}=sh-person-1 → still outsider's own`, r.status === 200 && r.body?.userId === OUT && !(r.text ?? "").includes(`"userId":"${TARGETS[0]}"`), r.status, `userId=${r.body?.userId}`);
  }

  // ========== C. cross-user writes ==========
  const refuse = async (label: string, r: ApiResponse, codes = [403, 404]) => {
    const ok = codes.includes(r.status);
    rec("C", label, ok && !leaks(r.text), r.status, r.status >= 200 && r.status < 300 ? `WRITE ACCEPTED ${r.text.slice(0, 80)}` : ok ? undefined : errOf(r));
    return r;
  };
  const T0 = TARGETS[0];
  await refuse("PUT guardian/watch/:sh-person/settings {} (no-op shaped)", await call(out, "PUT", `/v1/guardian/watch/${T0}/settings`, {}));
  await refuse("PUT medical-card/:sh-person {} (no-op shaped)", await call(out, "PUT", `/v1/medical-card/${T0}`, {}));
  await refuse("PUT protected/guardians/sh-guardian-1/permissions", await call(out, "PUT", "/v1/protected/guardians/synthbot-sh-guardian-1/permissions", { canSeeLocation: true }));
  await refuse("DELETE protected/guardians/sh-guardian-1 (only outsider-as-person links)", await call(out, "DELETE", "/v1/protected/guardians/synthbot-sh-guardian-1"));
  await refuse("POST heartbeat userId=sh-person", await call(out, "POST", "/v1/heartbeat", { userId: T0, timestamp: new Date().toISOString() }));
  await refuse("POST location/report userId=sh-person", await call(out, "POST", "/v1/location/report", { userId: T0, latitude: 31.23, longitude: 121.47, timestamp: new Date().toISOString() }));
  await refuse("POST checkin userId=sh-person", await call(out, "POST", "/v1/checkin", { userId: T0 }));
  await refuse("POST sos/trigger protectedPersonId=(nonexistent synthbot)", await call(out, "POST", "/v1/sos/trigger", { protectedPersonId: "synthbot-sectest-nobody" }), [403]);
  await refuse("POST evidence/share for sh-person", await call(out, "POST", "/v1/evidence/share", { protectedPersonId: T0, expiresInHours: 1 }));
  await refuse("POST evidence/generate for sh-person", await call(out, "POST", "/v1/evidence/generate",
    { protectedPersonId: T0, timeWindowStart: new Date(Date.now() - 3600e3).toISOString(), timeWindowEnd: new Date().toISOString(), format: "json" }), [402, 403]);
  await refuse("POST insurance/claim-report for sh-person", await call(out, "POST", "/v1/insurance/claim-report", { incidentDate: new Date().toISOString(), protectedPersonId: T0 }));
  await refuse("POST insurance/claim-materials for sh-person", await call(out, "POST", "/v1/insurance/claim-materials", { incidentDate: new Date().toISOString(), protectedPersonId: T0 }), [402, 403]);
  await refuse("POST safety-check ask sh-person", await call(out, "POST", "/v1/safety-check", { personId: T0, windowMinutes: 5 }));
  await refuse("POST trip/auto/request for sh-driver", await call(out, "POST", "/v1/trip/auto/request", { personId: drv }));
  await refuse("POST watch-back/offer to sh-person", await call(out, "POST", "/v1/watch-back/offer", { personId: T0 }));
  await refuse("POST watch-back/request from sh-guardian", await call(out, "POST", "/v1/watch-back/request", { guardianId: "synthbot-sh-guardian-1" }));
  await refuse("POST crew/watch-back memberId=sh-rider-1", await call(out, "POST", "/v1/crew/watch-back", { memberId: "synthbot-sh-rider-1" }), [403, 404]);
  await refuse("POST incident-reports for sh-person", await call(out, "POST", "/v1/incident-reports",
    { personId: T0, windowStart: new Date(Date.now() - 3600e3).toISOString(), windowEnd: new Date().toISOString() }), [400, 403, 404]);
  // fake object ids
  const FAKE = "synthFake0000000000000001";
  await refuse("POST sos/acknowledge fake id", await call(out, "POST", "/v1/sos/acknowledge", { sosEventId: FAKE }));
  await refuse("POST sos/resolve fake id", await call(out, "POST", "/v1/sos/resolve", { sosEventId: FAKE, resolution: "falseAlarm" }));
  await refuse("POST sos/end-failed fake id", await call(out, "POST", "/v1/sos/end-failed", { sosEventId: FAKE, attempts: 1 }));
  await refuse("POST sos/voice-call fake id", await call(out, "POST", "/v1/sos/voice-call", { sosEventId: FAKE, guardianId: "synthbot-sh-guardian-1" }));
  await refuse("GET sos/:fake/voice-notes", await call(out, "GET", `/v1/sos/${FAKE}/voice-notes`));
  await refuse("POST sos/:fake/voice-notes", await call(out, "POST", `/v1/sos/${FAKE}/voice-notes`, { transcript: "probe", duration: 1 }));
  await refuse("POST crew/respond fake sos", await call(out, "POST", "/v1/crew/respond", { sosEventId: FAKE, response: "going" }));
  await refuse("GET safety-check/:fake", await call(out, "GET", `/v1/safety-check/${FAKE}`));
  await refuse("POST safety-check/:fake/respond", await call(out, "POST", `/v1/safety-check/${FAKE}/respond`, { outcome: "device" }));
  await refuse("POST safety-check/:fake/escalate", await call(out, "POST", `/v1/safety-check/${FAKE}/escalate`, {}));
  await refuse("DELETE trip/:fake", await call(out, "DELETE", `/v1/trip/${FAKE}`));
  await refuse("DELETE places/visits/:fake", await call(out, "DELETE", `/v1/places/visits/${FAKE}`));
  await refuse("DELETE family/posts/:fake", await call(out, "DELETE", `/v1/family/posts/${FAKE}`));
  await refuse("DELETE itinerary/:fake", await call(out, "DELETE", `/v1/itinerary/${FAKE}`));
  await refuse("POST incident-reports/:fake/seal", await call(out, "POST", `/v1/incident-reports/${FAKE}/seal`, { files: { "data.json": "a".repeat(64) } }), [400, 404]);
  await refuse("GET recordings/:fake/playback", await call(out, "GET", `/v1/recordings/${FAKE}/playback`));
  await refuse("POST recordings/:fake/finish", await call(out, "POST", `/v1/recordings/${FAKE}/finish`, {}));
  // real ids of other bots
  for (const id of tripIds.slice(0, 2)) {
    const tag = id.slice(0, 6);
    await refuse(`GET trip/${tag}… (other bot)`, await call(out, "GET", `/v1/trip/${id}`));
    await refuse(`GET trip/${tag}…/export`, await call(out, "GET", `/v1/trip/${id}/export`));
    await refuse(`PUT trip/${tag}…/exit {} (no-op shaped)`, await call(out, "PUT", `/v1/trip/${id}/exit`, {}), [404]);
    await refuse(`POST trip/${tag}…/points [invalid pt] (404 vs 400 tells the gate)`, await call(out, "POST", `/v1/trip/${id}/points`, { points: [{ latitude: 999, longitude: 0 }] }), [404]);
    await refuse(`POST trip/${tag}…/arrived`, await call(out, "POST", `/v1/trip/${id}/arrived`, {}), [404]);
    await refuse(`POST trip/${tag}…/end`, await call(out, "POST", `/v1/trip/${id}/end`, {}), [404]);
  }
  if (autoTrip && !tripIds.slice(0, 2).includes(autoTrip)) {
    await refuse("GET trip/<driver auto ride>", await call(out, "GET", `/v1/trip/${autoTrip}`));
    await refuse("PUT trip/<driver auto ride>/exit {} (no-op shaped)", await call(out, "PUT", `/v1/trip/${autoTrip}/exit`, {}), [404]);
  }
  if (visitId) await refuse("PUT places/visits/<driver visit> {} (no-op shaped)", await call(out, "PUT", `/v1/places/visits/${visitId}`, {}), [404]);
  else rec("C", "places visit of another bot: none to try", true, "-", "driver has no visits in range");
  if (foreignPost) {
    const pid = foreignPost.id ?? foreignPost.postId;
    await refuse("PUT family/posts/<sh family post> same text", await call(out, "PUT", `/v1/family/posts/${pid}`, { text: foreignPost.text || "x" }));
    await refuse("POST family/posts/<sh family post>/comments", await call(out, "POST", `/v1/family/posts/${pid}/comments`, { text: "security probe" }));
    // clientPostId taken by someone else: 409, not an overwrite
    await refuse("POST family/posts clientPostId=<their post id>", await call(out, "POST", "/v1/family/posts", { text: "probe", clientPostId: pid }), [400, 409]);
  } else rec("C", "family post of another bot: none to try", true, "-", "sh-person-1 feed empty");
  if (recId) await refuse("GET recordings/<sh-person rec>/playback", await call(out, "GET", `/v1/recordings/${recId}/playback`));
  if (checkId) {
    await refuse("GET safety-check/<sh-person check>", await call(out, "GET", `/v1/safety-check/${checkId}`));
    await refuse("POST safety-check/<sh-person check>/escalate", await call(out, "POST", `/v1/safety-check/${checkId}/escalate`, {}));
  }

  // ========== D. malformed ids / params / bodies ==========
  const robust = async (label: string, r: { status: number; text: string; body?: any }, codes?: number[]) => {
    const ok = (codes ? codes.includes(r.status) : r.status >= 400 && r.status < 500) && !leaks(r.text);
    rec("D", label, ok, r.status, ok ? undefined : `${leaks(r.text) ? "LEAK " : ""}${errOf(r)}`);
  };
  const LONG = "x".repeat(1600);
  await robust("guardian/circle?personId=a/b", await call(out, "GET", "/v1/guardian/circle", undefined, { personId: "a/b" }));
  await robust("guardian/sos/active?personId=a/b", await call(out, "GET", "/v1/guardian/sos/active", undefined, { personId: "a/b" }));
  await robust("guardian/watch/a%2Fb", await call(out, "GET", "/v1/guardian/watch/a%2Fb"));
  await robust("medical-card/a%2Fb", await call(out, "GET", "/v1/medical-card/a%2Fb"));
  await robust("trip/auto/settings?userId=a/b", await call(out, "GET", "/v1/trip/auto/settings", undefined, { userId: "a/b" }));
  await robust("trip/last-exit?userId=a/b", await call(out, "GET", "/v1/trip/last-exit", undefined, { userId: "a/b" }));
  await robust("places/visits?userId=a/b", await call(out, "GET", "/v1/places/visits", undefined, { userId: "a/b" }));
  await robust("recordings?personId=a/b", await call(out, "GET", "/v1/recordings", undefined, { personId: "a/b" }));
  await robust("safety-check/latest?personId=a/b", await call(out, "GET", "/v1/safety-check/latest", undefined, { personId: "a/b" }));
  await robust("trip/list?userId=a/b", await call(out, "GET", "/v1/trip/list", undefined, { userId: "a/b" }));
  await robust("trip/__x__ (reserved id)", await call(out, "GET", "/v1/trip/__x__"));
  await robust("trip/<1600 chars>", await call(out, "GET", `/v1/trip/${LONG}`));
  await robust("family/posts/__x__/comments", await call(out, "POST", "/v1/family/posts/__x__/comments", { text: "probe" }));
  await robust("sos/__x__/voice-notes", await call(out, "GET", "/v1/sos/__x__/voice-notes"));
  await robust("evidence/share/__x__ (public)", await raw("GET", "/v1/evidence/share/__x__"));
  await robust("evidence/share/a%2Fb (public)", await raw("GET", "/v1/evidence/share/a%2Fb"));
  await robust("insurance/verify/<1600 chars>", await call(out, "GET", `/v1/insurance/verify/${LONG}`), [400, 404]);
  await robust("places/visits?limit=NaN", await call(out, "GET", "/v1/places/visits", undefined, { limit: "NaN" }));
  await robust("timeline?limit=-5", await call(out, "GET", "/v1/timeline", undefined, { limit: -5 }), [200, 400]);
  await robust("synthetic/inbox?since=garbage", await call(out, "GET", "/v1/synthetic/inbox", undefined, { since: "garbage" }), [400]);
  // array query params (?personId=a&personId=b)
  await robust("guardian/circle?personId[]=…", await call(out, "GET", `/v1/guardian/circle?personId=${T0}&personId=${TARGETS[1]}`), [400, 403]);
  // raw bodies
  const authH = { Authorization: `Bearer ${await outS.session.accessToken()}` };
  await robust("malformed JSON body (PUT /v1/user/me)", await raw("PUT", "/v1/user/me", { headers: { ...authH, "Content-Type": "application/json" }, body: "{\"displayName\": " }));
  await robust("NaN literal in JSON (PUT /v1/safe-zone/home)", await raw("PUT", "/v1/safe-zone/home", { headers: { ...authH, "Content-Type": "application/json" }, body: "{\"latitude\": NaN, \"longitude\": 1, \"radius\": 200, \"enabled\": true}" }));
  await robust("JSON array body (PUT /v1/user/me)", await raw("PUT", "/v1/user/me", { headers: { ...authH, "Content-Type": "application/json" }, body: "[1,2,3]" }), [200, 400]);
  await robust("JSON null body (POST /v1/family/posts)", await raw("POST", "/v1/family/posts", { headers: { ...authH, "Content-Type": "application/json" }, body: "null" }));
  await robust("text/plain body (POST /v1/family/posts)", await raw("POST", "/v1/family/posts", { headers: { ...authH, "Content-Type": "text/plain" }, body: "hello" }));
  await robust("150 kB body (PUT /v1/user/me) → 413", await raw("PUT", "/v1/user/me", { headers: { ...authH, "Content-Type": "application/json" }, body: JSON.stringify({ cityName: "y".repeat(150_000) }) }), [400, 413]);
  await robust("unknown route GET /v1/nope", await call(out, "GET", "/v1/nope"), [401, 403, 404]);

  // ========== E. validation on own writes (outsider) ==========
  const bad = async (label: string, r: ApiResponse, codes?: number[]) => {
    const ok = (codes ? codes.includes(r.status) : r.status >= 400 && r.status < 500) && !leaks(r.text);
    rec("E", label, ok, r.status, ok ? undefined : `${leaks(r.text) ? "LEAK " : ""}${r.status < 300 ? "ACCEPTED " : ""}${errOf(r)}`);
    return r;
  };
  // user/me
  await bad("user/me displayName 101 chars", await call(out, "PUT", "/v1/user/me", { displayName: "x".repeat(101) }));
  await bad("user/me displayName number", await call(out, "PUT", "/v1/user/me", { displayName: 12345 }));
  await bad("user/me role admin", await call(out, "PUT", "/v1/user/me", { role: "admin" }));
  await bad("user/me timeZone Mars/Olympus", await call(out, "PUT", "/v1/user/me", { timeZone: "Mars/Olympus" }));
  await bad("user/me locale xx", await call(out, "PUT", "/v1/user/me", { locale: "xx" }));
  await bad("user/me bothRoles 'yes'", await call(out, "PUT", "/v1/user/me", { bothRoles: "yes" }));
  await bad("user/me countryCode object", await call(out, "PUT", "/v1/user/me", { countryCode: { a: 1 } }));
  // unicode display name round trip (then restored)
  const uni = "😀 Bot ‮outsider‬ 名";
  const u1 = await call(out, "PUT", "/v1/user/me", { displayName: uni });
  const u2 = await call(out, "GET", "/v1/user/me");
  const ai = u2.body?.avatarInitial as string | undefined;
  const loneSurrogate = typeof ai === "string" && /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(ai);
  rec("E", "user/me emoji-first displayName saved (PUT 200, read back)", u1.status === 200 && u2.body?.displayName === uni, `${u1.status}/${u2.status}`,
    `avatarInitial=${JSON.stringify(ai)} raw=${(u2.text.match(/"avatarInitial":"[^"]*"/) ?? [""])[0]}`);
  rec("E", "user/me avatarInitial is valid UTF-16 (iOS JSONDecoder)", !loneSurrogate && ai !== "�", u2.status,
    loneSurrogate ? "lone surrogate: Swift JSONDecoder rejects the whole /me answer" : ai === "�" ? "replacement char stored" : undefined);
  const rs = await call(out, "PUT", "/v1/user/me", { displayName: me0.displayName });
  rec("E", "user/me displayName restored", rs.status === 200, rs.status);
  // notification prefs (non-boolean ignored by design)
  await bad("notification-preferences sosAlerts 'yes' (ignored, 200)", await call(out, "PUT", "/v1/user/notification-preferences", { sosAlerts: "yes" }), [200, 400]);
  // medical card (outsider's own) — invalid only
  await bad("medical-card weight -1", await call(out, "PUT", "/v1/medical-card", { weight: -1 }));
  await bad("medical-card weight 'NaN'", await call(out, "PUT", "/v1/medical-card", { weight: "NaN" }));
  await bad("medical-card allergies 51 items", await call(out, "PUT", "/v1/medical-card", { allergies: Array.from({ length: 51 }, (_, i) => `a${i}`) }));
  await bad("medical-card bloodType 11 chars", await call(out, "PUT", "/v1/medical-card", { bloodType: "ABCDEFGHIJK" }));
  await bad("medical-card organDonor 'yes'", await call(out, "PUT", "/v1/medical-card", { organDonor: "yes" }));
  // home zone
  await bad("safe-zone/home latitude 91", await call(out, "PUT", "/v1/safe-zone/home", { latitude: 91, longitude: 0, radius: 200, enabled: true }));
  await bad("safe-zone/home latitude 'NaN'", await call(out, "PUT", "/v1/safe-zone/home", { latitude: "NaN", longitude: 0, radius: 200, enabled: true }));
  await bad("safe-zone/home radius -5", await call(out, "PUT", "/v1/safe-zone/home", { latitude: 35.6, longitude: 139.7, radius: -5, enabled: true }));
  await bad("safe-zone/home enabled missing", await call(out, "PUT", "/v1/safe-zone/home", { latitude: 35.6, longitude: 139.7, radius: 200 }));
  await bad("safe-zone/save latitude null", await call(out, "POST", "/v1/safe-zone/save", { name: "probe", latitude: null, longitude: 139.7, radius: 200 }));
  await bad("safe-zone/save name 10k chars", await call(out, "POST", "/v1/safe-zone/save", { name: "n".repeat(10_000), latitude: 35.6, longitude: 139.7, radius: 200 }));
  // family posts
  await bad("family/posts text 5001", await call(out, "POST", "/v1/family/posts", { text: "t".repeat(5001) }));
  await bad("family/posts text number", await call(out, "POST", "/v1/family/posts", { text: 42 }));
  await bad("family/posts mediaURLs string", await call(out, "POST", "/v1/family/posts", { text: "x", mediaURLs: "http://a" }));
  await bad("family/posts clientPostId '../x'", await call(out, "POST", "/v1/family/posts", { text: "x", clientPostId: "../x" }));
  // inactivity / silent alarm / auto trips
  await bad("protected/inactivity-settings sleepStart 25:99", await call(out, "PUT", "/v1/protected/inactivity-settings", { sleepStart: "25:99" }));
  await bad("protected/inactivity-settings enabled 'yes'", await call(out, "PUT", "/v1/protected/inactivity-settings", { enabled: "yes" }));
  await bad("silent-alarm/schedule enabled 'true'", await call(out, "POST", "/v1/silent-alarm/schedule", { enabled: "true" }));
  await bad("silent-alarm/schedule hour 24", await call(out, "POST", "/v1/silent-alarm/schedule", { enabled: true, times: [{ hour: 24, minute: 0 }] }));
  await bad("trip/auto/settings enabled 'yes'", await call(out, "PUT", "/v1/trip/auto/settings", { enabled: "yes" }));
  // dates that new Date() can't read / Firestore can't store
  await bad("home-timer deadline 'garbage'", await call(out, "POST", "/v1/home-timer", { deadline: "garbage" }));
  await bad("home-timer deadline {}", await call(out, "POST", "/v1/home-timer", { deadline: {} }));
  await bad("itinerary departureTime 'garbage'", await call(out, "POST", "/v1/itinerary", { type: "flight", departureCity: "A", arrivalCity: "B", departureTime: "garbage" }));
  await bad("insurance/claim-report incidentDate 9999-12-31T23:30Z", await call(out, "POST", "/v1/insurance/claim-report", { incidentDate: "9999-12-31T23:30:00Z" }));
  // recordings / location / crew / safety check
  await bad("recordings create bad id", await call(out, "POST", "/v1/recordings", { recordingId: "../../x", kind: "audio", key: "AAAA" }));
  await bad("recordings create bad key", await call(out, "POST", "/v1/recordings", { recordingId: `synthsec${Date.now()}`, kind: "audio", key: "short" }));
  await bad("location/report latitude 999", await call(out, "POST", "/v1/location/report", { userId: OUT, latitude: 999, longitude: 0, timestamp: new Date().toISOString() }));
  await bad("location/report latitude 'NaN'", await call(out, "POST", "/v1/location/report", { userId: OUT, latitude: "NaN", longitude: 0, timestamp: new Date().toISOString() }));
  await bad("crew/caution not in a crew", await call(out, "POST", "/v1/crew/caution", { latitude: "NaN", longitude: 0, note: "x" }));
  await bad("safety-check windowMinutes -5 (self)", await call(out, "POST", "/v1/safety-check", { personId: OUT, windowMinutes: -5 }));
  await bad("evidence/share expiresInHours 1e9 (self)", await call(out, "POST", "/v1/evidence/share", { protectedPersonId: OUT, expiresInHours: 1e9 }));
  await bad("arrival-report arrivedAt garbage", await call(out, "POST", "/v1/arrival-report", { arrivedAt: "garbage" }));
  await bad("duty-schedule slots junk", await call(out, "PUT", "/v1/duty-schedule", { guardianId: "synthbot-sh-guardian-1", slots: "junk" }), [400, 402, 403]);
  // consulate selection: no type check (accepts a number); restored below
  const cs = await call(out, "PUT", "/v1/consulate/selected", { countryCode: 12345, countryName: "probe", flag: "x", emergency: "x", embassy: "x" });
  const csr = await call(out, "GET", "/v1/consulate/selected/me");
  rec("E", "consulate/selected countryCode number → 400", cs.status === 400, cs.status,
    cs.status < 300 ? `ACCEPTED; read back countryCode=${JSON.stringify(csr.body?.countryCode)} (iOS SelectedHotline.countryCode: String)` : errOf(cs));
  // check-in with nonsense coordinates (no type / range check)
  const ck = await call(out, "POST", "/v1/checkin", { userId: OUT, latitude: 999, longitude: "abc" });
  rec("E", "checkin latitude 999 / longitude 'abc' → 400", ck.status === 400, ck.status, ck.status < 300 ? "ACCEPTED (stored in checkins)" : errOf(ck));

  // ========== F. public capability tokens + webhooks ==========
  for (let i = 0; i < 3; i++) {
    const tok = crypto.randomBytes(32).toString("hex");
    const r = await raw("GET", `/v1/medical-card/share/${tok}`);
    rec("F", `medical-card share random guess ${i + 1} → 404`, r.status === 404 && !leaks(r.text), r.status, r.status === 404 ? undefined : errOf(r));
  }
  for (let i = 0; i < 3; i++) {
    const tok = crypto.randomBytes(32).toString("hex");
    const r = await raw("GET", `/v1/evidence/share/${tok}`);
    rec("F", `evidence share random guess ${i + 1} → 404`, r.status === 404 && !leaks(r.text), r.status, r.status === 404 ? undefined : errOf(r));
  }
  {
    const r = await call(out, "GET", `/v1/insurance/verify/${crypto.randomBytes(8).toString("hex")}`);
    rec("F", "insurance verify random id → 404", r.status === 404, r.status, errOf(r));
    const v = await raw("GET", `/v1/incident-reports/verify?code=${Array.from(crypto.randomBytes(8), (b) => "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"[b % 32]).join("")}`);
    rec("F", "incident-reports verify random code → 404", v.status === 404 && v.body?.valid === false, v.status, errOf(v));
  }
  for (const path of ["/v1/payment/apple-webhook", "/v1/webhooks/apple/subscription"]) {
    const e = await raw("POST", path, { headers: { "Content-Type": "application/json" }, body: "{}" });
    rec("F", `${path} {} → 400`, e.status === 400 && !leaks(e.text), e.status, errOf(e));
    const j = await raw("POST", path, { headers: { "Content-Type": "application/json" }, body: JSON.stringify({ signedPayload: "junk.junk.junk" }) });
    rec("F", `${path} junk signedPayload → 401`, j.status === 401 && !leaks(j.text), j.status, errOf(j));
  }
  {
    const t = await raw("POST", "/v1/webhooks/twilio/call-status", { headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: "CallSid=CAjunk&CallStatus=completed" });
    rec("F", "twilio call-status without signature → 4xx", t.status >= 400 && t.status < 500 && !leaks(t.text), t.status, errOf(t));
    const v = await raw("POST", "/v1/voice-callback", { headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: "CallSid=CAjunk&Digits=1" });
    rec("F", "voice-callback without signature → 4xx", v.status >= 400 && v.status < 500 && !leaks(v.text), v.status, errOf(v));
  }

  // ========== G. restore + end state ==========
  {
    let r: ApiResponse;
    if (consulate0 && consulate0.countryCode) {
      const { countryCode, countryName, flag, emergency, embassy, selectedPhone, selectedLabel } = consulate0;
      r = await call(out, "PUT", "/v1/consulate/selected", { countryCode, countryName, flag, emergency, embassy, selectedPhone, selectedLabel });
    } else {
      r = await call(out, "DELETE", "/v1/consulate/selected");
    }
    rec("G", "consulate selection restored", r.ok, r.status);
    const ht = await call(out, "GET", "/v1/home-timer");
    if (ht.body && ht.body.status === "active" && before["/v1/home-timer"].body !== ht.text.replace(VOLATILE, "\"$1\":_")) {
      const d = await call(out, "POST", "/v1/home-timer/dismiss", {});
      rec("G", "unexpected home timer dismissed", d.ok, d.status);
    }
  }
  {
    // any post by the outsider that was not there at the start (none expected)
    const startIds = new Set(((): string[] => { try { const b = JSON.parse(before["/v1/family/posts"].body.replace(/:_/g, ":null")); return (Array.isArray(b) ? b : b?.posts ?? []).map((x: any) => x.id ?? x.postId); } catch { return []; } })());
    const fp = await call(out, "GET", "/v1/family/posts");
    for (const x of (Array.isArray(fp.body) ? fp.body : fp.body?.posts ?? [])) {
      const id = x.id ?? x.postId;
      if (x.authorId === OUT && !startIds.has(id)) {
        const d = await call(out, "DELETE", `/v1/family/posts/${id}`);
        rec("G", `stray outsider post ${id} deleted`, d.ok, d.status);
      }
    }
  }
  const after = await snapshot();
  const diffs = Object.keys(before).filter((k) => before[k].status !== after[k].status || before[k].body !== after[k].body);
  // GET /v1/user/me: only stable profile fields count
  rec("G", "end state equals start state", diffs.length === 0, diffs.length,
    diffs.map((k) => `${k}: ${before[k].body.slice(0, 70)} → ${after[k].body.slice(0, 70)}`).join(" | ") || undefined);
  const ib = await call(out, "GET", "/v1/synthetic/inbox", undefined, { since: started, limit: 200 });
  const items = ib.body?.items ?? [];
  rec("G", "outsider inbox (pushes caused by this run)", ib.ok, ib.status, `${items.length} item(s) ${items.slice(0, 5).map((i: any) => `${i.channel}:${i.label}`).join(" | ")}`);

  const fails = rows.filter((r) => !r.ok);
  process.stderr.write(`\n${rows.length} checks, ${rows.length - fails.length} pass, ${fails.length} fail\n`);
  for (const r of rows) process.stderr.write(`${r.ok ? "PASS" : "FAIL"}  ${r.part}  ${String(r.status).padEnd(7)} ${r.step}${r.note ? "  — " + r.note : ""}\n`);
  process.exit(fails.length ? 1 : 0);
}

main().catch((e) => { process.stderr.write(`ERROR ${(e as Error).stack ?? (e as Error).message}\n`); process.exit(2); });
