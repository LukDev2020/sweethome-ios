/**
 * Ad-hoc production check (2026-12-10), rider crew "SYNTH Jing'an" (bots only):
 *   A  crew view, 1.0/1.1 contract, ETag/304, outsider sees no crew
 *   B  membership: rider-3 leaves, temp crew, wrong / malformed codes, second crew, rejoin
 *   C  rider prefs validation
 *   D  shifts: validation, watchers (+ shift_watch push), positions only on shift,
 *      approximate precision, caution spots, watch-back, still-OK
 *   H  "on my way" departs shared with the crew (incl. a rider who leaves mid-trip)
 *   G  crash report (not hurt) → watchers + on-shift mates
 *   F  overdue shift → watchers' inbox
 *   I  one rider SOS → only on-shift crew bots get crew_sos; respond; resolve
 * Restores: all three in the crew (rider-1 owner), no shift, no SOS, watchers and
 * prefs as found, trips deleted. Caution spots can't be deleted via the API (2 h TTL).
 *
 * Env: SYNTH_RC_SOS=on to run the two SOS triggers (I and J3; rule: ≤ 4 a day);
 *      SYNTH_RC_ONLY=J (edge cases only) | restore (put riders back, check start state).
 * One full run makes 6 crew joins for rider-3; the join limiter allows 10 per fixed
 * 10-min window, so never start two full runs in the same window (run 3 of 2026-12-10
 * did, and rider-3 was left out of the crew until the restore mode put it back).
 */
import * as crypto from "crypto";
import { ApiClient, ApiResponse } from "../api";
import { resolveEnv } from "../env";
import { BotPool } from "../pool";

type Row = { part: string; step: string; ok: boolean; status: number | string; note?: string };
const rows: Row[] = [];
const started = new Date().toISOString();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function rec(part: string, step: string, ok: boolean, status: number | string, note?: string) {
  rows.push({ part, step, ok, status, note });
  process.stdout.write(JSON.stringify({ part, step, ok, status, note }) + "\n");
}
const st = (r: ApiResponse) => r.status;
const is = (r: ApiResponse, ...codes: number[]) => codes.includes(r.status);
const errOf = (r: ApiResponse) => r.ok ? undefined : (r.body && (r.body.code || r.body.error)) ? `${r.body.code ?? ""} ${r.body.error ?? ""}`.trim() : r.text?.slice(0, 120);

// ---------------------------------------------------------------------------
// Swift Codable contract (JSONDecoder, dates via ISO8601 with / without fraction)
// ---------------------------------------------------------------------------
type Spec = string | { obj: Record<string, Spec>; opt?: boolean } | { arr: Spec; opt?: boolean };
const isoOk = (s: unknown) => typeof s === "string" &&
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:?\d{2})$/.test(s) && !Number.isNaN(Date.parse(s));
function decode(v: unknown, spec: Spec, path: string, errs: string[]) {
  if (typeof spec === "string") {
    const opt = spec.endsWith("?");
    const t = opt ? spec.slice(0, -1) : spec;
    if (v === undefined || v === null) { if (!opt) errs.push(`${path}: missing/null (required ${t})`); return; }
    switch (t) {
      case "S": if (typeof v !== "string") errs.push(`${path}: not a string`); break;
      case "B": if (typeof v !== "boolean") errs.push(`${path}: not a bool`); break;
      case "D": if (typeof v !== "number") errs.push(`${path}: not a number`); break;
      case "I": if (typeof v !== "number" || !Number.isInteger(v)) errs.push(`${path}: not an Int (${v})`); break;
      case "T": if (!isoOk(v)) errs.push(`${path}: not an ISO date (${String(v).slice(0, 30)})`); break;
      case "any": break;
    }
    return;
  }
  if (v === undefined || v === null) { if (!spec.opt) errs.push(`${path}: missing/null`); return; }
  if ("arr" in spec) {
    if (!Array.isArray(v)) { errs.push(`${path}: not an array`); return; }
    v.forEach((x, i) => decode(x, spec.arr, `${path}[${i}]`, errs));
    return;
  }
  if (typeof v !== "object" || Array.isArray(v)) { errs.push(`${path}: not an object`); return; }
  for (const [k, s] of Object.entries(spec.obj)) decode((v as any)[k], s, `${path}.${k}`, errs);
}
const PREFS: Spec = { obj: { offShiftAlerts: "S", alertRadiusKm: "I", crewPrecision: "S" } };
const MEMBER: Spec = { obj: { id: "S", name: "S", initial: "S", onShift: "B", latitude: "D?", longitude: "D?", locationAt: "T?",
  distanceM: "I?", watchesMe: "B?", iWatch: "B?", approximate: "B?" } };
const CAUTION: Spec = { obj: { id: "S", latitude: "D", longitude: "D", note: "S", createdAt: "T?" } };
const CREW: Spec = { obj: { id: "S", name: "S", inviteCode: "S", isOwner: "B", members: { arr: MEMBER }, cautions: { arr: CAUTION },
  myWatcherIds: { arr: "S", opt: true }, myPrefs: { ...(PREFS as any), opt: true } }, opt: true };
const RESP_ENTRY: Spec = { obj: { memberId: "S", name: "S", response: "S", at: "T?", distanceM: "I?" } };
const ALERT: Spec = { obj: { sosEventId: "S", riderId: "S", riderName: "S", triggeredAt: "T?", latitude: "D?", longitude: "D?",
  distanceM: "I?", myResponse: "S?", responses: { arr: RESP_ENTRY } } };
const ALERTS_10: Spec = { obj: { alerts: { arr: ALERT } } };
const DEPART_11: Spec = { obj: { tripId: "S" } }; // the rest is lossy in 1.1
const SOS_STATUS: Spec = { obj: {
  sosEventId: "S", protectedPersonId: "S", personName: "S", triggeredAt: "T?", triggerMethod: "S?", latitude: "D?", longitude: "D?",
  batteryLevel: "D?", escalationState: "S", nextStep: "S?", nextStepAt: "T?", guardiansNotified: "I", notifiedGuardianIds: { arr: "S", opt: true },
  callsPlaced: "I", shareLinkSent: "B", noGuardians: "B", emergencyContactsNotified: "I", acknowledgedBy: "S?", acknowledgedByName: "S?",
  acknowledgedAt: "T?", elapsedSeconds: "I", locationUpdatedAt: "T?",
  trail: { arr: { obj: { latitude: "D", longitude: "D", at: "S?" } }, opt: true },
  crewNotified: "I?", crewResponses: { arr: RESP_ENTRY, opt: true },
  duressCancelled: "B?", endFailedAttempts: "I?",
}, opt: true };
const ACTIVE_SOS: Spec = { obj: { active: "B", sos: SOS_STATUS } };
const SUCCESS: Spec = { obj: { success: "B" } };
function contract(part: string, label: string, r: ApiResponse, spec: Spec) {
  const errs: string[] = [];
  decode(r.body, spec, "$", errs);
  rec(part, `contract 1.0/1.1: ${label}`, r.ok && errs.length === 0, st(r), errs.slice(0, 4).join("; ") || undefined);
}

// ---------------------------------------------------------------------------
async function main() {
  if (process.env.SYNTH_ALLOW_PROD !== "1") throw new Error("SYNTH_ALLOW_PROD=1 required");
  const env = resolveEnv({ target: "prod" }, process.env);
  const api = new ApiClient({ baseUrl: env.apiBase, timeoutMs: env.timeoutMs });
  const pool = new BotPool(env, api);
  const c = async (uid: string) => (await pool.get(uid)).client;

  const R1 = "synthbot-sh-rider-1", R2 = "synthbot-sh-rider-2", R3 = "synthbot-sh-rider-3", OUT = "synthbot-outsider-1";
  const RIDERS = [R1, R2, R3];
  const r1 = await c(R1), r2 = await c(R2), r3 = await c(R3), out = await c(OUT);
  const cl: Record<string, ApiClient> = { [R1]: r1, [R2]: r2, [R3]: r3 };
  const P1 = { latitude: 31.2236, longitude: 121.4456 }; // Jing'an Temple
  const P2 = { latitude: 31.2250, longitude: 121.4480 };
  const P3 = { latitude: 31.2290, longitude: 121.4520 };
  const report = (who: ApiClient, uid: string, p: { latitude: number; longitude: number }) =>
    who.post("/v1/location/report", { userId: uid, ...p, accuracy: 8, speed: 0, timestamp: new Date().toISOString() });
  const crewOf = async (who: ApiClient) => (await who.get("/v1/crew")).body?.crew ?? null;
  const member = (crew: any, id: string) => crew?.members?.find((m: any) => m.id === id);
  const inbox = async (who: ApiClient, since: string) => (await who.get("/v1/synthetic/inbox", { query: { since, limit: 200 } })).body?.items ?? [];
  const act = (i: any) => i?.data?.action ?? "";
  const waitInbox = async (who: ApiClient, since: string, pred: (i: any) => boolean, timeoutMs = 30_000, every = 2_000) => {
    const t0 = Date.now();
    for (;;) {
      const items = await inbox(who, since);
      const hit = items.find(pred);
      if (hit || Date.now() - t0 > timeoutMs) return { hit, items, ms: Date.now() - t0 };
      await sleep(every);
    }
  };

  // Join limiter: 10 per fixed 10-min window per uid (rateLimit.ts crewJoin). On a 429
  // wait for the next window once and retry.
  const joinWithWait = async (who: ApiClient, joinCode: string) => {
    let r = await who.post("/v1/crew/join", { code: joinCode });
    if (r.status === 429) {
      const wait = 600_000 - (Date.now() % 600_000) + 3_000;
      process.stderr.write(`join limiter: waiting ${Math.round(wait / 1000)} s\n`);
      await sleep(wait);
      r = await who.post("/v1/crew/join", { code: joinCode });
    }
    return r;
  };

  // SYNTH_RC_ONLY=restore: put a rider who is out of the crew back, check the known start state
  if (process.env.SYNTH_RC_ONLY === "restore") {
    const v = await crewOf(r1);
    for (const u of [R2, R3]) {
      const mine = await crewOf(cl[u]);
      if (mine?.id !== v?.id) {
        if (mine) await cl[u].post("/v1/crew/leave", {});
        const j = await joinWithWait(cl[u], v.inviteCode);
        rec("restore", `${u} back in the crew`, j.status === 200, st(j), errOf(j));
      }
    }
    for (const u of RIDERS) await cl[u].post("/v1/crew/shift", { onShift: false });
    const fin: Record<string, any> = {};
    for (const u of RIDERS) fin[u] = await crewOf(cl[u]);
    const want: Record<string, string[]> = { [R1]: [R2], [R2]: [], [R3]: [] };
    const good = RIDERS.every((u) => fin[u]?.id === v?.id) && fin[R1]?.isOwner === true &&
      JSON.stringify(fin[R1].members.map((m: any) => m.id)) === JSON.stringify(RIDERS) &&
      RIDERS.every((u) => !member(fin[R1], u)?.onShift && JSON.stringify(fin[u].myWatcherIds) === JSON.stringify(want[u]) &&
        JSON.stringify(fin[u].myPrefs) === JSON.stringify({ offShiftAlerts: "none", alertRadiusKm: 3, crewPrecision: "exact" }));
    const sosOff = await Promise.all(RIDERS.map(async (u) => (await cl[u].get("/v1/sos/active")).body?.active === false));
    rec("restore", "known start state (crew r1,r2,r3, r1 owner, no shift, watchers r1=[r2], default prefs, no SOS)", good && sosOff.every(Boolean), 200);
    finish();
    return;
  }

  // ---------- Starting state ----------
  const start: Record<string, any> = {};
  for (const u of RIDERS) start[u] = await crewOf(cl[u]);
  const crewId: string | undefined = start[R1]?.id;
  const code: string | undefined = start[R1]?.inviteCode;
  const order0 = start[R1]?.members?.map((m: any) => m.id) ?? [];
  const pre = !!crewId && RIDERS.every((u) => start[u]?.id === crewId) && start[R1]?.isOwner === true &&
    RIDERS.every((u) => !member(start[R1], u)?.onShift);
  rec("pre", "all three in SYNTH Jing'an, rider-1 owner, nobody on shift", pre, 200,
    `order ${order0.map((x: string) => x.slice(-7)).join(",")}; watchers r1=${JSON.stringify(start[R1]?.myWatcherIds)} r2=${JSON.stringify(start[R2]?.myWatcherIds)} r3=${JSON.stringify(start[R3]?.myWatcherIds)}`);
  if (!pre || !code) { finish(); return; }
  const startPrefs = Object.fromEntries(RIDERS.map((u) => [u, start[u].myPrefs]));
  const startWatchers = Object.fromEntries(RIDERS.map((u) => [u, start[u].myWatcherIds ?? []]));

  async function sosGuardsOk(part: string): Promise<boolean> {
    const ib = await r1.get("/v1/synthetic/inbox", { query: { since: new Date().toISOString(), limit: 1 } });
    const phones: unknown[] = [];
    for (const u of RIDERS) { const m = await cl[u].get("/v1/auth/methods"); phones.push(m.status === 200 ? m.body?.phone ?? null : `HTTP ${m.status}`); }
    const ec = await r1.get("/v1/emergency-contacts");
    const gs = await r1.get("/v1/protected/guardians");
    const ids = ((await crewOf(r1))?.members ?? []).map((m: any) => m.id);
    const gIds = (Array.isArray(gs.body) ? gs.body : []).map((g: any) => g.id ?? g.guardianId ?? g.userId);
    const open = (await r1.get("/v1/sos/active")).body?.active;
    const ok = ib.status === 200 && phones.every((p) => p === null) && ec.status === 200 && Array.isArray(ec.body) && ec.body.length === 0 &&
      gs.status === 200 && gIds.every((g: string) => typeof g === "string" && g.startsWith("synthbot-")) && ids.length > 0 &&
      ids.every((x: string) => x.startsWith("synthbot-")) && open === false;
    rec(part, "SOS guards: inbox 200, phones null, no contacts, guardians+crew bots only, no open SOS", ok, ib.status,
      `phones ${JSON.stringify(phones)} contacts ${ec.body?.length} guardians ${gIds.length} crew ${ids.length} open ${open}`);
    return ok;
  }

  const trips: Array<{ who: ApiClient; id: string }> = [];
  let tempCrewCode: string | undefined;
  let sosId: string | undefined;
  let sosResolved = false;

  const onlyJ = process.env.SYNTH_RC_ONLY === "J";
  try {
    if (!onlyJ) {
    // ---------- A. View, contract, ETag ----------
    const v1 = await r1.get("/v1/crew");
    contract("A", "GET /v1/crew (rider-1)", v1, { obj: { crew: CREW } });
    // ApiClient does not keep headers: one direct fetch for the ETag
    const raw =await fetch(env.apiBase + "/v1/crew", { headers: { Authorization: `Bearer ${await (await pool.get(R1)).session.accessToken()}` } });
    const et = raw.headers.get("etag");
    await raw.text();
    rec("A", "GET /v1/crew carries a weak ETag + private no-cache", !!et && et.startsWith("W/") && /private/.test(raw.headers.get("cache-control") ?? ""), raw.status, et ? undefined : "no etag");
    if (et) {
      const r304 = await r1.get("/v1/crew", { headers: { "If-None-Match": et } });
      rec("A", "If-None-Match same tag → 304, empty body", r304.status === 304 && !r304.text, st(r304));
      const r200 = await r1.get("/v1/crew", { headers: { "If-None-Match": 'W/"stale"' } });
      rec("A", "If-None-Match stale tag → 200 with body", r200.status === 200 && !!r200.body?.crew, st(r200));
      const other = await r2.get("/v1/crew", { headers: { "If-None-Match": et } });
      rec("A", "rider-1's ETag does not match rider-2's view (per-user body)", other.status === 200, st(other));
    }
    const o = await out.get("/v1/crew");
    rec("A", "outsider GET /v1/crew → {crew:null}", o.status === 200 && o.body?.crew === null, st(o));
    const oa = await out.get("/v1/crew/alerts");
    rec("A", "outsider GET /v1/crew/alerts → empty", oa.status === 200 && oa.body?.alerts?.length === 0 && oa.body?.departs?.length === 0, st(oa));
    const al = await r2.get("/v1/crew/alerts");
    contract("A", "GET /v1/crew/alerts (no SOS)", al, ALERTS_10);
    rec("A", "invite code: 8 chars, no look-alikes", /^[A-HJ-NP-Z2-9]{8}$/.test(code), 200, `len ${code.length}`);
    const same = (a: any, b: any) => a?.inviteCode === b?.inviteCode && a?.id === b?.id;
    rec("A", "every member sees the same crew + code", same(start[R1], start[R2]) && same(start[R1], start[R3]), 200);

    // ---------- B. Membership ----------
    const mk2 = await r2.post("/v1/crew", { name: "SYNTH second" });
    rec("B", "member creating a 2nd crew → 409", mk2.status === 409, st(mk2), errOf(mk2));
    if (mk2.status === 201) { const lv = await r2.post("/v1/crew/leave", {}); const j = await r2.post("/v1/crew/join", { code }); rec("B", "UNEXPECTED: undo rider-2 2nd crew", lv.ok && j.ok, st(j)); }
    const j2 = await r2.post("/v1/crew/join", { code: code.toLowerCase() });
    rec("B", "member joins own crew again (lowercase code) → 200 same crew", j2.status === 200 && j2.body?.crew?.id === crewId, st(j2), errOf(j2));
    if (j2.status === 200) contract("B", "POST /v1/crew/join", j2, { obj: { crew: CREW } });

    const lv3 = await r3.post("/v1/crew/leave", {});
    rec("B", "rider-3 leaves → 200 {success}", lv3.status === 200 && lv3.body?.success === true, st(lv3), errOf(lv3));
    const v3 = await crewOf(r3);
    const v1b = await crewOf(r1);
    rec("B", "rider-3 now has no crew; rider-1 no longer lists rider-3", v3 === null && !member(v1b, R3) && v1b?.isOwner === true, 200);
    const lv3b = await r3.post("/v1/crew/leave", {});
    rec("B", "leave again (no crew) → 200 idempotent", lv3b.status === 200, st(lv3b));
    const cau0 = await r3.post("/v1/crew/caution", { ...P1, note: "x" });
    rec("B", "no crew: caution → 404", cau0.status === 404, st(cau0), errOf(cau0));
    const wb0 = await r3.post("/v1/crew/watch-back", { memberId: R1 });
    rec("B", "no crew: watch-back → 403", wb0.status === 403, st(wb0), errOf(wb0));
    const al3 = await r3.get("/v1/crew/alerts");
    rec("B", "no crew: alerts empty", al3.status === 200 && al3.body?.alerts?.length === 0, st(al3));

    const bad1 = await r3.post("/v1/crew/join", { code: "ab#" });
    rec("B", "malformed code → 400", bad1.status === 400, st(bad1), errOf(bad1));
    const bad2 = await r3.post("/v1/crew/join", { code: "ZZZZZZZZ" });
    rec("B", "unknown well-formed code → 404", bad2.status === 404, st(bad2), errOf(bad2));

    const mkEmpty = await r3.post("/v1/crew", { name: "   " });
    rec("B", "create crew with blank name → 400", mkEmpty.status === 400, st(mkEmpty), errOf(mkEmpty));
    const longName = "SYNTH tmp rider-3 " + "x".repeat(60);
    const mk3 = await r3.post("/v1/crew", { name: longName });
    tempCrewCode = mk3.body?.crew?.inviteCode;
    rec("B", "rider-3 creates a temp crew → 201, owner, name ≤ 40", mk3.status === 201 && mk3.body?.crew?.isOwner === true && mk3.body?.crew?.name?.length === 40,
      st(mk3), mk3.ok ? `name len ${mk3.body?.crew?.name?.length}` : errOf(mk3));
    if (mk3.status === 201) contract("B", "POST /v1/crew (201)", mk3, { obj: { crew: CREW } });
    if (tempCrewCode) {
      const x = await r3.post("/v1/crew/join", { code });
      rec("B", "in a crew, joining another → 409", x.status === 409, st(x), errOf(x));
      const y = await r2.post("/v1/crew/join", { code: tempCrewCode });
      rec("B", "rider-2 (in Jing'an) joining temp crew → 409", y.status === 409, st(y), errOf(y));
      const lt = await r3.post("/v1/crew/leave", {});
      rec("B", "rider-3 leaves temp crew (last member → crew deleted)", lt.status === 200, st(lt));
      const gone = await r3.post("/v1/crew/join", { code: tempCrewCode });
      rec("B", "deleted crew's code → 404", gone.status === 404, st(gone), errOf(gone));
      if (gone.ok) await r3.post("/v1/crew/leave", {});
      tempCrewCode = undefined;
    }
    const back = await r3.post("/v1/crew/join", { code });
    const v1c = await crewOf(r1);
    const order1 = v1c?.members?.map((m: any) => m.id) ?? [];
    rec("B", "rider-3 rejoins with the code → 200; order and owner as before", back.status === 200 && back.body?.crew?.id === crewId &&
      JSON.stringify(order1) === JSON.stringify(order0) && v1c?.isOwner === true && back.body?.crew?.isOwner === false, st(back), errOf(back));
    rec("B", "rider-1's saved watchers unchanged by rider-3's leave (rider-3 was not one)",
      JSON.stringify(v1c?.myWatcherIds ?? []) === JSON.stringify(startWatchers[R1]), 200, JSON.stringify(v1c?.myWatcherIds));

    // ---------- C. Prefs ----------
    const badPrefs: Array<[string, any]> = [
      ["offShiftAlerts 'sometimes'", { offShiftAlerts: "sometimes" }],
      ["alertRadiusKm 2", { alertRadiusKm: 2 }],
      ["alertRadiusKm '3' (string)", { alertRadiusKm: "3" }],
      ["crewPrecision 'fuzzy'", { crewPrecision: "fuzzy" }],
      ["valid + invalid together", { offShiftAlerts: "all", alertRadiusKm: 2 }],
    ];
    for (const [label, body] of badPrefs) {
      const r = await r2.put("/v1/crew/prefs", body);
      rec("C", `prefs ${label} → 400`, r.status === 400, st(r), errOf(r));
    }
    const p2 = (await crewOf(r2))?.myPrefs;
    rec("C", "after rejected prefs nothing changed (no partial write)", JSON.stringify(p2) === JSON.stringify(startPrefs[R2]), 200, JSON.stringify(p2));
    const pe = await r2.put("/v1/crew/prefs", {});
    rec("C", "prefs {} → 200 current prefs", pe.status === 200 && JSON.stringify(pe.body?.prefs) === JSON.stringify(startPrefs[R2]), st(pe));
    contract("C", "PUT /v1/crew/prefs ([String: RiderCrewPrefs])", pe, { obj: { prefs: PREFS } });
    const pa = await r1.put("/v1/crew/prefs", { crewPrecision: "approx" });
    rec("C", "rider-1 crewPrecision approx → 200", pa.status === 200 && pa.body?.prefs?.crewPrecision === "approx", st(pa), errOf(pa));
    const outPrefs = await out.put("/v1/crew/prefs", { alertRadiusKm: 2 });
    rec("C", "outsider prefs invalid → 400 (not stored)", outPrefs.status === 400, st(outPrefs));

    // ---------- D. Shifts ----------
    const bads: Array<[string, any, number]> = [
      ["{} → 400", {}, 400],
      ["onShift 'true' (string) → 400", { onShift: "true" }, 400],
      ["watcherIds not a list → 400", { onShift: true, watcherIds: R2 }, 400],
      ["watcherIds [outsider] → 403", { onShift: true, watcherIds: [OUT] }, 403],
      ["watcherIds [self] → 403", { onShift: true, watcherIds: [R1] }, 403],
    ];
    for (const [label, body, want] of bads) {
      const r = await r1.post("/v1/crew/shift", body);
      rec("D", `shift ${label}`, r.status === want, st(r), errOf(r));
    }
    const afterBad = member(await crewOf(r2), R1);
    rec("D", "rejected shift starts left rider-1 off shift", afterBad?.onShift === false, 200);

    const sinceD = new Date().toISOString();
    const s1 = await r1.post("/v1/crew/shift", { onShift: true, plannedEnd: new Date(Date.now() + 60 * 60_000).toISOString(),
      watcherIds: [R2, R3], graceMinutes: 15 });
    rec("D", "rider-1 starts shift, watchers [r2, r3] → 200 {success}", s1.status === 200, st(s1), errOf(s1));
    contract("D", "POST /v1/crew/shift (SuccessResponse)", s1, SUCCESS);
    const w3 = await waitInbox(r3, sinceD, (i) => act(i) === "shift_watch" && i.data?.rider_id === R1, 20_000);
    rec("D", "rider-3 (new watcher) gets shift_watch", !!w3.hit, 200, `${w3.ms} ms`);
    const w2 = (await inbox(r2, sinceD)).filter((i: any) => act(i) === "shift_watch" && i.data?.rider_id === R1);
    rec("D", "rider-2 (already a watcher) gets no shift_watch", w2.length === 0, 200, `${w2.length}`);

    const l1 = await report(r1, R1, P1);
    const l2 = await report(r2, R2, P2);
    rec("D", "positions reported", is(l1, 200, 503) && is(l2, 200, 503), `${st(l1)}/${st(l2)}`);
    let c2 = await crewOf(r2);
    let m1 = member(c2, R1);
    const approxLat = Math.round(P1.latitude * 500) / 500, approxLng = Math.round(P1.longitude * 500) / 500;
    rec("D", "mate sees on-shift rider-1 approximately (approx pref)", m1?.onShift === true && m1?.approximate === true &&
      m1?.latitude === approxLat && m1?.longitude === approxLng, 200, `${m1?.latitude},${m1?.longitude} approx=${m1?.approximate}`);
    const self1 = member(await crewOf(r1), R1);
    rec("D", "rider-1 sees own exact position", self1?.latitude === P1.latitude && self1?.approximate === false, 200);
    const c1 = await crewOf(r1);
    rec("D", "off-shift rider-2's position hidden from rider-1 (just reported)", member(c1, R2)?.latitude === null && member(c1, R2)?.distanceM === null, 200);
    rec("D", "off-shift rider-3 has no position", member(c1, R3)?.latitude === null, 200);
    rec("D", "rider-1 view: watchesMe r2 & r3", member(c1, R2)?.watchesMe === true && member(c1, R3)?.watchesMe === true &&
      JSON.stringify([...(c1?.myWatcherIds ?? [])].sort()) === JSON.stringify([R2, R3].sort()), 200);
    rec("D", "rider-2 view: iWatch rider-1", m1?.iWatch === true, 200);

    const s2 = await r2.post("/v1/crew/shift", { onShift: true, plannedEnd: new Date(Date.now() + 60 * 60_000).toISOString() });
    rec("D", "rider-2 starts shift (watchers from last time)", s2.status === 200, st(s2), errOf(s2));
    await report(r2, R2, P2);
    const c1b = await crewOf(r1);
    const m2 = member(c1b, R2);
    const want = haversine(P1, P2);
    rec("D", "rider-1 sees on-shift rider-2 exactly + distance", m2?.onShift === true && m2?.latitude === P2.latitude &&
      Math.abs((m2?.distanceM ?? -999) - want) <= 50, 200, `distanceM ${m2?.distanceM} want≈${Math.round(want)}`);
    contract("D", "GET /v1/crew with members on shift", await r1.get("/v1/crew"), { obj: { crew: CREW } });

    const ok = await r1.post("/v1/crew/shift/ok", {});
    rec("D", "shift/ok with nothing pending → answered false", ok.status === 200 && ok.body?.answered === false, st(ok), JSON.stringify(ok.body));
    const ok3 = await r3.post("/v1/crew/shift/ok", {});
    rec("D", "shift/ok off shift → 200 answered false", ok3.status === 200 && ok3.body?.answered === false, st(ok3));

    // Caution spots
    const cbad: Array<[string, any]> = [
      ["latitude 91", { latitude: 91, longitude: 121.4 }],
      ["longitude -181", { latitude: 31.2, longitude: -181 }],
      ["latitude as string", { latitude: "31.2", longitude: 121.4 }],
      ["no coordinates", { note: "nothing" }],
    ];
    for (const [label, body] of cbad) {
      const r = await r1.post("/v1/crew/caution", body);
      rec("D", `caution ${label} → 400`, r.status === 400, st(r), errOf(r));
    }
    const outC = await out.post("/v1/crew/caution", { ...P1, note: "x" });
    rec("D", "outsider caution → 404 (no crew)", outC.status === 404, st(outC));
    const longNote = "SYNTH bot caution " + "n".repeat(300);
    const cau = await r1.post("/v1/crew/caution", { ...P3, note: longNote, ttlHours: 2 });
    rec("D", "caution valid (2 h) → 201 {id}", cau.status === 201 && typeof cau.body?.id === "string" && Object.keys(cau.body).length === 1, st(cau), errOf(cau));
    const seen = (await crewOf(r3))?.cautions?.find((x: any) => x.id === cau.body?.id);
    rec("D", "rider-3 (off shift) sees it, note cut to 140", !!seen && seen.note.length === 140 && seen.latitude === P3.latitude, 200, seen ? `len ${seen.note.length}` : "missing");

    // Watch-back
    const wbBad: Array<[string, ApiClient, any, number]> = [
      ["memberId missing → 400", r1, {}, 400],
      ["memberId self → 400", r1, { memberId: R1 }, 400],
      ["memberId outsider → 403", r1, { memberId: OUT }, 403],
      ["rider-2 → rider-3 (rider-3 doesn't watch rider-2) → 403", r2, { memberId: R3 }, 403],
      ["outsider → rider-1 → 403", out, { memberId: R1 }, 403],
    ];
    for (const [label, who, body, want2] of wbBad) {
      const r = await who.post("/v1/crew/watch-back", body);
      rec("D", `watch-back ${label}`, r.status === want2, st(r), errOf(r));
    }
    const sinceWB = new Date().toISOString();
    const wb = await r1.post("/v1/crew/watch-back", { memberId: R2 });
    rec("D", "rider-1 watches back rider-2 (who watches rider-1) → 200", wb.status === 200, st(wb), errOf(wb));
    const wbPush = await waitInbox(r2, sinceWB, (i) => act(i) === "watch_back", 15_000);
    rec("D", "rider-2 inbox: watch_back", !!wbPush.hit, 200, `${wbPush.ms} ms`);
    const c2w = await crewOf(r2);
    rec("D", "rider-2 view: myWatcherIds has rider-1, rider-1 watchesMe", (c2w?.myWatcherIds ?? []).includes(R1) && member(c2w, R1)?.watchesMe === true, 200,
      JSON.stringify(c2w?.myWatcherIds));
    const wb2 = await r1.post("/v1/crew/watch-back", { memberId: R2 });
    rec("D", "watch-back again → 200, no duplicate", wb2.status === 200 && ((await crewOf(r2))?.myWatcherIds ?? []).filter((x: string) => x === R1).length === 1, st(wb2));

    // ---------- H. "On my way" departs ----------
    const offTrip = await r3.post("/v1/trip/start", { destination: { name: "SYNTH off-shift stop" }, eta: new Date(Date.now() + 30 * 60_000).toISOString(),
      mode: "bike", shareWithCrew: true });
    if (offTrip.body?.tripId) trips.push({ who: r3, id: offTrip.body.tripId });
    rec("H", "off-shift rider-3 shares a trip with the crew → 201 sharedWithCrew false", offTrip.status === 201 && offTrip.body?.sharedWithCrew === false,
      st(offTrip), errOf(offTrip) ?? JSON.stringify(offTrip.body?.sharedWithCrew));
    const noDest = await r3.post("/v1/trip/start", { shareWithCrew: true });
    rec("H", "shareWithCrew without destination → 400", noDest.status === 400, st(noDest), errOf(noDest));
    if (noDest.body?.tripId) trips.push({ who: r3, id: noDest.body.tripId });
    if (offTrip.body?.tripId) { const x = await r3.post(`/v1/trip/${offTrip.body.tripId}/cancel`, {}); rec("H", "cancel off-shift trip", x.ok, st(x)); }

    const s3 = await r3.post("/v1/crew/shift", { onShift: true });
    rec("H", "rider-3 starts shift (no planned end)", s3.status === 200, st(s3), errOf(s3));
    const dep = await r3.post("/v1/trip/start", { destination: { name: "SYNTH Jing'an depot" }, eta: new Date(Date.now() + 30 * 60_000).toISOString(),
      mode: "bike", shareWithCrew: true });
    const depId: string | undefined = dep.body?.tripId;
    if (depId) trips.push({ who: r3, id: depId });
    rec("H", "on-shift rider-3 shares trip with crew → sharedWithCrew true", dep.status === 201 && dep.body?.sharedWithCrew === true, st(dep), errOf(dep));
    const a2 = await r2.get("/v1/crew/alerts");
    const d2 = (a2.body?.departs ?? []).find((d: any) => d.tripId === depId);
    rec("H", "rider-2 sees the depart (name, eta, mode)", !!d2 && d2.riderId === R3 && d2.destinationName === "SYNTH Jing'an depot" && isoOk(d2.eta), st(a2),
      d2 ? `mode ${d2.mode}` : "missing");
    const dErrs: string[] = [];
    decode(a2.body?.departs, { arr: DEPART_11 }, "$.departs", dErrs);
    rec("H", "contract 1.1: departs (CrewDepart)", dErrs.length === 0, st(a2), dErrs.join("; ") || undefined);
    contract("H", "1.0 CrewAlertsEnvelope ignores departs", a2, ALERTS_10);
    const own3 = await r3.get("/v1/crew/alerts");
    rec("H", "rider-3 does not see own depart", !(own3.body?.departs ?? []).some((d: any) => d.tripId === depId), st(own3));
    const outA = await out.get("/v1/crew/alerts");
    rec("H", "outsider sees no depart", (outA.body?.departs ?? []).length === 0, st(outA));

    // rider-3 leaves mid-trip: former mates must stop seeing where rider-3 goes
    const lvMid = await r3.post("/v1/crew/leave", {});
    rec("H", "rider-3 leaves the crew during the shared trip", lvMid.status === 200, st(lvMid));
    const c1l = await crewOf(r1);
    rec("H", "leave removes rider-3 from rider-1's watchers", !(c1l?.myWatcherIds ?? []).includes(R3) && (c1l?.myWatcherIds ?? []).includes(R2), 200,
      JSON.stringify(c1l?.myWatcherIds));
    const a2l = await r2.get("/v1/crew/alerts");
    const leak1 = (a2l.body?.departs ?? []).some((d: any) => d.tripId === depId);
    rec("H", "after leaving, former mate no longer sees rider-3's depart", !leak1, st(a2l), leak1 ? "LEAK: still listed" : undefined);
    if (depId) {
      const cx = await r3.post(`/v1/trip/${depId}/cancel`, {});
      rec("H", "rider-3 cancels the trip while out of the crew", cx.status === 200, st(cx), errOf(cx));
      const a2c = await r2.get("/v1/crew/alerts");
      const leak2 = (a2c.body?.departs ?? []).some((d: any) => d.tripId === depId);
      rec("H", "cancelled trip's depart gone for former mates", !leak2, st(a2c), leak2 ? "ORPHAN: cancelled trip still listed (removal looks up the rider's current crew)" : undefined);
    }
    const rj = await r3.post("/v1/crew/join", { code });
    rec("H", "rider-3 rejoins", rj.status === 200, st(rj), errOf(rj));
    if (depId) {
      const dl = await r3.delete(`/v1/trip/${depId}`);
      const a2d = await r2.get("/v1/crew/alerts");
      rec("H", "deleting the trip after rejoin clears any depart", dl.ok && !(a2d.body?.departs ?? []).some((d: any) => d.tripId === depId), st(dl));
      trips.splice(trips.findIndex((t) => t.id === depId), 1);
    }
    const e3 = await r3.post("/v1/crew/shift", { onShift: false });
    rec("H", "rider-3 ends shift", e3.status === 200, st(e3));

    // ---------- G. Crash report (not hurt) ----------
    const sinceG = new Date().toISOString();
    const crashBad = await r1.post("/v1/safety-events/crash", { clientEventId: "x", hurt: false });
    rec("G", "crash bad clientEventId → 400", crashBad.status === 400, st(crashBad), errOf(crashBad));
    const crashId = `synth-${crypto.randomUUID()}`;
    const crash = await r1.post("/v1/safety-events/crash", { clientEventId: crashId, hurt: false, ...P1, accuracy: 10,
      note: "SYNTH bot crash check", vehicle: "ebike", notifyCrew: true });
    // recipients: saved watchers (r2) + on-shift crew mates (r2); rider-3 is off shift and no longer a watcher
    rec("G", "crash (not hurt, notifyCrew) → 201 notified 1", crash.status === 201 && crash.body?.notified === 1, st(crash), JSON.stringify(crash.body));
    const g2 = await waitInbox(r2, sinceG, (i) => act(i) === "crash_reported" && i.data?.rider_id === R1, 20_000);
    rec("G", "rider-2 inbox crash_reported", !!g2.hit, 200, `${g2.ms} ms`);
    const g3 = (await inbox(r3, sinceG)).filter((i: any) => act(i) === "crash_reported");
    rec("G", "rider-3 (off shift, not a watcher) not told", g3.length === 0, 200, `${g3.length}`);
    const crashAgain = await r1.post("/v1/safety-events/crash", { clientEventId: crashId, hurt: false, notifyCrew: true });
    rec("G", "same clientEventId again → notified 0 (retry)", is(crashAgain, 200, 201) && crashAgain.body?.notified === 0, st(crashAgain));

    // ---------- F. Overdue shift ----------
    const sinceF = new Date().toISOString();
    const late = await r1.post("/v1/crew/shift", { onShift: true, plannedEnd: new Date(Date.now() - 16 * 60_000).toISOString(),
      graceMinutes: 15, watcherIds: [R2] });
    rec("F", "rider-1 shift planned end 16 min ago, grace 15, watcher r2", late.status === 200, st(late), errOf(late));
    const f2 = await waitInbox(r2, sinceF, (i) => act(i) === "shift_overdue" && i.data?.rider_id === R1, 180_000, 10_000);
    rec("F", "rider-2 (watcher) inbox shift_overdue", !!f2.hit, 200, `${f2.ms} ms`);
    const f3 = (await inbox(r3, sinceF)).filter((i: any) => act(i) === "shift_overdue");
    const f1 = (await inbox(r1, sinceF)).filter((i: any) => act(i) === "shift_overdue");
    rec("F", "non-watcher rider-3 and rider-1 itself not told", f3.length === 0 && f1.length === 0, 200, `r3 ${f3.length} r1 ${f1.length}`);

    // ---------- I. Rider SOS ----------
    // Fresh shift for rider-1 (no overdue), rider-2 on shift, rider-3 off shift (offShiftAlerts none)
    const s1b = await r1.post("/v1/crew/shift", { onShift: true, plannedEnd: new Date(Date.now() + 60 * 60_000).toISOString(), watcherIds: [R2] });
    rec("I", "rider-1 fresh shift", s1b.status === 200, st(s1b));
    // Guards (rule 4)
    const ib = await r1.get("/v1/synthetic/inbox", { query: { since: new Date().toISOString(), limit: 1 } });
    const phones: Record<string, unknown> = {};
    for (const u of RIDERS) { const m = await cl[u].get("/v1/auth/methods"); phones[u] = m.status === 200 ? m.body?.phone ?? null : `HTTP ${m.status}`; }
    const ec = await r1.get("/v1/emergency-contacts");
    const gs = await r1.get("/v1/protected/guardians");
    const crewNow = await crewOf(r1);
    const ids = (crewNow?.members ?? []).map((m: any) => m.id);
    const gIds = (Array.isArray(gs.body) ? gs.body : []).map((g: any) => g.id ?? g.guardianId ?? g.userId);
    const guardOk = ib.status === 200 && Object.values(phones).every((p) => p === null) && ec.status === 200 && Array.isArray(ec.body) && ec.body.length === 0 &&
      gs.status === 200 && gIds.every((g: string) => typeof g === "string" && g.startsWith("synthbot-")) && ids.length > 0 && ids.every((x: string) => x.startsWith("synthbot-"));
    rec("I", "SOS guards: inbox 200, phones null, no contacts, guardians+crew bots only", guardOk, ib.status,
      `phones ${JSON.stringify(Object.values(phones))} contacts ${ec.body?.length} guardians ${gIds.length} crew ${ids.length}`);
    const pre1 = await r1.get("/v1/sos/active");
    if (process.env.SYNTH_RC_SOS === "on" && guardOk && pre1.status === 200 && pre1.body?.active === false) {
      const sinceI = new Date().toISOString();
      const trig = await r1.post("/v1/sos/trigger", { protectedPersonId: R1, triggerMethod: "synthetic-drill", ...P1, batteryLevel: 0.7,
        clientSOSId: `synth-${crypto.randomUUID()}`, clientTriggeredAt: new Date().toISOString() });
      sosId = trig.body?.sosEventId;
      rec("I", "rider-1 SOS trigger → 201", trig.status === 201 && !!sosId, st(trig), errOf(trig));
      if (sosId) {
        const hit2 = await waitInbox(r2, sinceI, (i) => act(i) === "crew_sos" && i.data?.sos_id === sosId, 30_000, 1_500);
        rec("I", "on-shift rider-2 inbox crew_sos", !!hit2.hit && hit2.hit.data?.rider_id === R1, 200, `${hit2.ms} ms`);
        await sleep(4_000);
        const i3 = (await inbox(r3, sinceI)).filter((i: any) => i.data?.sos_id === sosId || act(i) === "crew_sos");
        rec("I", "off-shift rider-3 (offShiftAlerts none) gets nothing", i3.length === 0, 200, `${i3.length}`);
        const own = await r1.get("/v1/sos/active");
        contract("I", "GET /v1/sos/active (rider, no guardians)", own, ACTIVE_SOS);
        const so = own.body?.sos;
        rec("I", "SOS: crewNotified 1, noGuardians, no SMS/calls", so?.crewNotified === 1 && so?.noGuardians === true && so?.callsPlaced === 0 &&
          so?.emergencyContactsNotified === 0, st(own), `state ${so?.escalationState} crewNotified ${so?.crewNotified} noGuardians ${so?.noGuardians}`);
        const c2s = await crewOf(r2);
        const m1s = member(c2s, R1);
        rec("I", "during SOS the approx rider shows exactly to the crew", m1s?.approximate === false && m1s?.latitude === P1.latitude, 200,
          `${m1s?.latitude} approx=${m1s?.approximate}`);
        const a2s = await r2.get("/v1/crew/alerts");
        contract("I", "GET /v1/crew/alerts with an SOS (CrewAlert)", a2s, ALERTS_10);
        const alert = (a2s.body?.alerts ?? []).find((a: any) => a.sosEventId === sosId);
        rec("I", "rider-2 alert: rider-1, kind sos, distance, myResponse null", !!alert && alert.riderId === R1 && alert.kind === "sos" &&
          typeof alert.distanceM === "number" && alert.myResponse === null, st(a2s), alert ? `distanceM ${alert.distanceM}` : "missing");
        const a1s = await r1.get("/v1/crew/alerts");
        rec("I", "rider-1 does not see own SOS as a crew alert", !(a1s.body?.alerts ?? []).some((a: any) => a.sosEventId === sosId), st(a1s));
        const oas = await out.get("/v1/crew/alerts");
        rec("I", "outsider alerts empty", (oas.body?.alerts ?? []).length === 0, st(oas));
        // Authorization on the SOS
        const deny: Array<[string, () => Promise<ApiResponse>, number[]]> = [
          ["outsider respond → 403", () => out.post("/v1/crew/respond", { sosEventId: sosId, response: "going" }), [403]],
          ["outsider guardian/sos/active → 403", () => out.get("/v1/guardian/sos/active", { query: { personId: R1 } }), [403]],
          ["crew mate guardian/sos/active → 403", () => r2.get("/v1/guardian/sos/active", { query: { personId: R1 } }), [403]],
          ["crew mate acknowledge → 403", () => r2.post("/v1/sos/acknowledge", { sosEventId: sosId }), [403]],
          ["crew mate resolve → 403", () => r2.post("/v1/sos/resolve", { sosEventId: sosId, resolution: "falseAlarm" }), [403]],
          ["rider-1 responds to own SOS → 403", () => r1.post("/v1/crew/respond", { sosEventId: sosId, response: "going" }), [403]],
          ["response 'maybe' → 400", () => r2.post("/v1/crew/respond", { sosEventId: sosId, response: "maybe" }), [400]],
          ["sosEventId missing → 400", () => r2.post("/v1/crew/respond", { response: "going" }), [400]],
          ["unknown sosEventId → 404", () => r2.post("/v1/crew/respond", { sosEventId: "nope-not-an-sos", response: "going" }), [404]],
        ];
        for (const [label, p, want3] of deny) {
          const r = await p();
          rec("I", label, want3.includes(r.status), st(r), errOf(r));
        }
        const sinceR = new Date().toISOString();
        const go = await r2.post("/v1/crew/respond", { sosEventId: sosId, response: "going" });
        rec("I", "rider-2 responds going → 200", go.status === 200, st(go), errOf(go));
        contract("I", "POST /v1/crew/respond (SuccessResponse)", go, SUCCESS);
        const cr1 = await waitInbox(r1, sinceR, (i) => act(i) === "crew_response" && i.data?.sos_id === sosId, 15_000);
        rec("I", "rider-1 inbox crew_response", !!cr1.hit, 200, `${cr1.ms} ms`);
        const cant = await r3.post("/v1/crew/respond", { sosEventId: sosId, response: "cant_help" });
        rec("I", "off-shift rider-3 responds cant_help → 200", cant.status === 200, st(cant), errOf(cant));
        const own2 = await r1.get("/v1/sos/active");
        const resp = own2.body?.sos?.crewResponses ?? [];
        rec("I", "rider-1 sees crewResponses (r2 going, r3 cant_help)", resp.some((x: any) => x.memberId === R2 && x.response === "going") &&
          resp.some((x: any) => x.memberId === R3 && x.response === "cant_help"), st(own2), resp.map((x: any) => `${x.memberId.slice(-7)}:${x.response}:${x.distanceM}`).join(" "));
        contract("I", "GET /v1/sos/active with crewResponses", own2, ACTIVE_SOS);
        const a2r = (await r2.get("/v1/crew/alerts")).body?.alerts?.find((a: any) => a.sosEventId === sosId);
        rec("I", "rider-2 alert myResponse going", a2r?.myResponse === "going", 200);
        const go2 = await r2.post("/v1/crew/respond", { sosEventId: sosId, response: "cant_help" });
        const own3 = await r1.get("/v1/sos/active");
        rec("I", "rider-2 changes mind → cant_help replaces going", go2.status === 200 &&
          (own3.body?.sos?.crewResponses ?? []).filter((x: any) => x.memberId === R2).length === 1 &&
          (own3.body?.sos?.crewResponses ?? []).find((x: any) => x.memberId === R2)?.response === "cant_help", st(go2));
        // No SMS / voice anywhere for this SOS
        const all = [...await inbox(r1, sinceI), ...await inbox(r2, sinceI), ...await inbox(r3, sinceI)];
        const smsCalls = all.filter((i: any) => i.channel !== "push");
        rec("I", "no SMS / calls for the rider SOS", smsCalls.length === 0, 200, smsCalls.map((i: any) => `${i.channel}:${i.label}`).join(","));
        // Resolve
        const sinceE = new Date().toISOString();
        const res = await r1.post("/v1/sos/resolve", { sosEventId: sosId, resolution: "protectedCancelled" });
        sosResolved = res.status === 200;
        const after = await r1.get("/v1/sos/active");
        rec("I", "rider-1 resolves → active false", sosResolved && after.body?.active === false, st(res), errOf(res));
        const a2e = await r2.get("/v1/crew/alerts");
        rec("I", "crew alert gone after resolve", !(a2e.body?.alerts ?? []).some((a: any) => a.sosEventId === sosId), st(a2e));
        const late2 = await r2.post("/v1/crew/respond", { sosEventId: sosId, response: "going" });
        rec("I", "respond after resolve → 404", late2.status === 404, st(late2), errOf(late2));
        await sleep(5_000);
        const endPush = (await inbox(r2, sinceE)).filter((i: any) => i.data?.sos_id === sosId || /resolv|ended|safe/i.test(act(i)));
        rec("I", "DESIGN? crew mate who answered 'going' told the SOS ended", endPush.length > 0, 200,
          endPush.length ? endPush.map((i: any) => act(i)).join(",") : "no push to the crew on resolve");
      }
    } else {
      rec("I", "SOS skipped (guards or open SOS)", false, pre1.status, JSON.stringify(pre1.body).slice(0, 80));
    }
    } // !onlyJ

    // ---------- J. Edge cases ----------
    // J1 a planned end that is not a date
    const g1 = await r1.post("/v1/crew/shift", { onShift: true, plannedEnd: "tomorrow-ish" });
    rec("J", "shift plannedEnd 'tomorrow-ish' → 400 (else the shift silently has no overdue check)", g1.status === 400, st(g1), errOf(g1) ?? "accepted, plannedEnd stored null");
    if (g1.ok) await r1.post("/v1/crew/shift", { onShift: false });
    // J2 the "on my way" note after the shift ends
    const j3 = await r3.post("/v1/crew/shift", { onShift: true });
    const jt = await r3.post("/v1/trip/start", { destination: { name: "SYNTH after-shift check" }, eta: new Date(Date.now() + 30 * 60_000).toISOString(),
      mode: "walk", shareWithCrew: true });
    const jtId: string | undefined = jt.body?.tripId;
    if (jtId) trips.push({ who: r3, id: jtId });
    rec("J", "rider-3 on shift shares a trip with the crew", j3.ok && jt.status === 201 && jt.body?.sharedWithCrew === true, st(jt), errOf(jt));
    const j3e = await r3.post("/v1/crew/shift", { onShift: false });
    const jl = await r2.get("/v1/crew/alerts");
    const still = (jl.body?.departs ?? []).some((d: any) => d.tripId === jtId);
    rec("J", "after rider-3 ends the shift the crew no longer sees the depart", j3e.ok && !still, st(jl), still ? "still listed after shift end" : undefined);
    if (jtId) {
      const dl = await r3.delete(`/v1/trip/${jtId}`);
      const after = await r2.get("/v1/crew/alerts");
      rec("J", "trip deleted → depart gone", dl.ok && !(after.body?.departs ?? []).some((d: any) => d.tripId === jtId), st(dl));
      if (dl.ok) trips.splice(trips.findIndex((t) => t.id === jtId), 1);
    }
    // J3 off-shift alert choices: nobody on shift; rider-3 "all", rider-2 "nearby" 1 km at ~276 m
    const pr3 = await r3.put("/v1/crew/prefs", { offShiftAlerts: "all" });
    const pr2 = await r2.put("/v1/crew/prefs", { offShiftAlerts: "nearby", alertRadiusKm: 1 });
    await report(r2, R2, P2);
    for (const u of RIDERS) await cl[u].post("/v1/crew/shift", { onShift: false });
    rec("J", "prefs: rider-3 all, rider-2 nearby 1 km; nobody on shift", pr3.ok && pr2.ok, `${st(pr3)}/${st(pr2)}`);
    if (process.env.SYNTH_RC_SOS === "on" && await sosGuardsOk("J")) {
      const sinceJ = new Date().toISOString();
      const trig = await r1.post("/v1/sos/trigger", { protectedPersonId: R1, triggerMethod: "synthetic-drill", ...P1, batteryLevel: 0.7,
        clientSOSId: `synth-${crypto.randomUUID()}`, clientTriggeredAt: new Date().toISOString() });
      const idJ: string | undefined = trig.body?.sosEventId;
      sosId = idJ; sosResolved = false;
      rec("J", "rider-1 (off shift) SOS → 201", trig.status === 201 && !!idJ, st(trig), errOf(trig));
      if (idJ) {
        const h3 = await waitInbox(r3, sinceJ, (i) => act(i) === "crew_sos" && i.data?.sos_id === idJ, 30_000, 1_500);
        rec("J", "off-shift rider-3 (all) gets crew_sos", !!h3.hit, 200, `${h3.ms} ms`);
        const h2 = await waitInbox(r2, sinceJ, (i) => act(i) === "crew_sos" && i.data?.sos_id === idJ, 10_000, 1_500);
        rec("J", "off-shift rider-2 (nearby 1 km, ~276 m away) gets crew_sos", !!h2.hit, 200, `${h2.ms} ms`);
        const own = await r1.get("/v1/sos/active");
        rec("J", "crewNotified 2", own.body?.sos?.crewNotified === 2, st(own), `crewNotified ${own.body?.sos?.crewNotified}`);
        const res = await r1.post("/v1/sos/resolve", { sosEventId: idJ, resolution: "protectedCancelled" });
        sosResolved = res.status === 200;
        rec("J", "resolve → 200", sosResolved, st(res), errOf(res));
      }
    }
  } catch (e) {
    rec("x", "unexpected exception", false, "ERR", (e as Error).message);
  } finally {
    await restore();
  }

  async function restore() {
    const R = "restore";
    try {
      if (sosId && !sosResolved) {
        const r = await r1.post("/v1/sos/resolve", { sosEventId: sosId, resolution: "protectedCancelled" });
        rec(R, "resolve the SOS", r.ok, st(r));
      }
      for (const u of RIDERS) {
        const a = await cl[u].get("/v1/sos/active");
        if (a.body?.active && a.body?.sos?.sosEventId) {
          const r = await cl[u].post("/v1/sos/resolve", { sosEventId: a.body.sos.sosEventId, resolution: "protectedCancelled" });
          rec(R, `resolve open SOS of ${u}`, r.ok, st(r));
        }
      }
      if (tempCrewCode) await r3.post("/v1/crew/leave", {});
      // membership
      for (const u of RIDERS) {
        const v = await crewOf(cl[u]);
        if (v?.id !== crewId) {
          if (v) await cl[u].post("/v1/crew/leave", {});
          const j = await joinWithWait(cl[u], code!);
          rec(R, `${u} back in the crew`, j.status === 200, st(j));
        }
      }
      for (const t of trips) await t.who.delete(`/v1/trip/${t.id}`).catch(() => undefined);
      // watchers: a shift with the original list, then end it
      for (const u of RIDERS) {
        const now = (await crewOf(cl[u]))?.myWatcherIds ?? [];
        if (JSON.stringify([...now].sort()) !== JSON.stringify([...startWatchers[u]].sort())) {
          const s = await cl[u].post("/v1/crew/shift", { onShift: true, watcherIds: startWatchers[u] });
          rec(R, `${u} watchers back to ${JSON.stringify(startWatchers[u])}`, s.ok, st(s), errOf(s));
        }
        const e = await cl[u].post("/v1/crew/shift", { onShift: false });
        if (!e.ok) rec(R, `${u} end shift`, false, st(e));
      }
      for (const u of RIDERS) {
        const p = startPrefs[u];
        const now = (await crewOf(cl[u]))?.myPrefs;
        if (p && JSON.stringify(now) !== JSON.stringify(p)) {
          const r = await cl[u].put("/v1/crew/prefs", p);
          rec(R, `${u} prefs back`, r.ok, st(r));
        }
      }
      const fin: Record<string, any> = {};
      for (const u of RIDERS) fin[u] = await crewOf(cl[u]);
      const sosOff = await Promise.all(RIDERS.map(async (u) => (await cl[u].get("/v1/sos/active")).body?.active === false));
      const good = RIDERS.every((u) => fin[u]?.id === crewId) && fin[R1]?.isOwner === true &&
        JSON.stringify(fin[R1].members.map((m: any) => m.id)) === JSON.stringify(order0) &&
        RIDERS.every((u) => !member(fin[R1], u)?.onShift) &&
        RIDERS.every((u) => JSON.stringify([...(fin[u].myWatcherIds ?? [])].sort()) === JSON.stringify([...startWatchers[u]].sort())) &&
        RIDERS.every((u) => JSON.stringify(fin[u].myPrefs) === JSON.stringify(startPrefs[u])) && sosOff.every(Boolean);
      rec(R, "end state = start state (crew, owner, order, no shift, watchers, prefs, no SOS)", good, 200,
        `watchers ${RIDERS.map((u) => JSON.stringify(fin[u]?.myWatcherIds)).join(" ")} sosOff ${sosOff}`);
    } catch (e) {
      rec(R, "restore exception", false, "ERR", (e as Error).message);
    }
  }

  // latency + 5xx over every call
  for (const [name, x] of Object.entries({ r1, r2, r3, out })) {
    for (const l of x.log) {
      if (l.latencyMs > 3000) rec("perf", `${name} ${l.method} ${l.path} slow`, false, l.status, `${l.latencyMs} ms`);
      if (l.status >= 500) rec("perf", `${name} ${l.method} ${l.path} 5xx`, false, l.status, errOf(l));
    }
  }
  finish();
}

function haversine(a: { latitude: number; longitude: number }, b: { latitude: number; longitude: number }) {
  const R = 6371000, rad = Math.PI / 180;
  const dLat = (b.latitude - a.latitude) * rad, dLng = (b.longitude - a.longitude) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.latitude * rad) * Math.cos(b.latitude * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

function finish() {
  const fails = rows.filter((r) => !r.ok);
  process.stderr.write(`\nstarted ${started}\n${rows.length} checks, ${rows.length - fails.length} pass, ${fails.length} fail\n`);
  for (const r of rows) process.stderr.write(`${r.ok ? "PASS" : "FAIL"}  ${r.part.padEnd(7)} ${String(r.status).padEnd(7)} ${r.step}${r.note ? "  — " + r.note : ""}\n`);
  process.exitCode = fails.length ? 1 : 0;
}

main().catch((e) => { process.stderr.write(`ERROR ${(e as Error).message}\n`); process.exit(2); });
