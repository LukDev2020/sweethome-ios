/**
 * Verifier for rider-crew findings RC-1..RC-4 (2026-12-10). Bots: sh-rider-1/2/3 only.
 * No SOS trigger (the area's 4 SOS were used by the tester): RC-3 is checked from
 * rider-2's inbox of the earlier runs (read-only).
 * Restores: rider-3 back in the crew, nobody on shift, watchers as found, trips deleted.
 */
import { ApiClient, ApiResponse } from "../api";
import { resolveEnv } from "../env";
import { BotPool } from "../pool";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
function rec(part: string, step: string, ok: boolean, status: number | string, note?: string) {
  process.stdout.write(JSON.stringify({ part, step, ok, status, note }) + "\n");
}
const st = (r: ApiResponse) => r.status;
const errOf = (r: ApiResponse) => (r.body && (r.body.code || r.body.error)) ? `${r.body.code ?? ""} ${r.body.error ?? ""}`.trim() : r.text?.slice(0, 160);

async function main() {
  if (process.env.SYNTH_ALLOW_PROD !== "1") throw new Error("SYNTH_ALLOW_PROD=1 required");
  const only = process.env.SYNTH_V_ONLY ?? "all";
  const env = resolveEnv({ target: "prod" }, process.env);
  const api = new ApiClient({ baseUrl: env.apiBase, timeoutMs: env.timeoutMs });
  const pool = new BotPool(env, api);
  const c = async (uid: string) => (await pool.get(uid)).client;
  const R1 = "synthbot-sh-rider-1", R2 = "synthbot-sh-rider-2", R3 = "synthbot-sh-rider-3";
  const RIDERS = [R1, R2, R3];
  const r1 = await c(R1), r2 = await c(R2), r3 = await c(R3);
  const cl: Record<string, ApiClient> = { [R1]: r1, [R2]: r2, [R3]: r3 };
  const crewOf = async (who: ApiClient) => (await who.get("/v1/crew")).body?.crew ?? null;
  const departsOf = async (who: ApiClient) => {
    const r = await who.get("/v1/crew/alerts");
    return { r, d: (r.body?.departs ?? []) as any[] };
  };
  const sees = async (who: ApiClient, tripId: string) => {
    const { r, d } = await departsOf(who);
    const hit = d.find((x) => x.tripId === tripId);
    return { status: r.status, hit, n: d.length };
  };

  // ---------- start state ----------
  const start: Record<string, any> = {};
  for (const u of RIDERS) start[u] = await crewOf(cl[u]);
  const crewId = start[R1]?.id, code = start[R1]?.inviteCode;
  const order0 = (start[R1]?.members ?? []).map((m: any) => m.id);
  const pre = !!crewId && RIDERS.every((u) => start[u]?.id === crewId) && start[R1]?.isOwner === true &&
    (start[R1]?.members ?? []).every((m: any) => m.onShift === false);
  rec("pre", "crew r1,r2,r3 (r1 owner), nobody on shift", pre, 200,
    `order ${order0.map((x: string) => x.slice(-7)).join(",")} watchers r1=${JSON.stringify(start[R1]?.myWatcherIds)} r2=${JSON.stringify(start[R2]?.myWatcherIds)} r3=${JSON.stringify(start[R3]?.myWatcherIds)} prefs r3=${JSON.stringify(start[R3]?.myPrefs)}`);
  if (!pre) return;
  const pre2 = await departsOf(r2);
  rec("pre", "r2 departs list before", pre2.r.status === 200, pre2.r.status, `${pre2.d.length} departs`);

  const trips: string[] = [];
  const eta = () => new Date(Date.now() + 30 * 60_000).toISOString();
  try {
    // ---------- RC-2: shift end leaves the depart ----------
    if (only === "all" || only === "RC2") {
      const s = await r3.post("/v1/crew/shift", { onShift: true });
      rec("RC2", "r3 shift on", s.status === 200, st(s), errOf(s));
      const t = await r3.post("/v1/trip/start", { destination: { name: "SYNTH verify after-shift" }, eta: eta(), mode: "walk", shareWithCrew: true });
      const id = t.body?.tripId; if (id) trips.push(id);
      rec("RC2", "r3 trip start shareWithCrew", t.status === 201 && t.body?.sharedWithCrew === true, st(t), JSON.stringify({ sharedWithCrew: t.body?.sharedWithCrew }));
      const a = await sees(r2, id);
      rec("RC2", "r2 sees depart while r3 on shift (baseline)", !!a.hit, a.status, a.hit ? `dest ${a.hit.destinationName}` : "missing");
      const off = await r3.post("/v1/crew/shift", { onShift: false });
      rec("RC2", "r3 shift off", off.status === 200, st(off), errOf(off));
      await sleep(2000);
      const b = await sees(r2, id);
      const c3 = await crewOf(r2);
      const m3 = c3?.members?.find((m: any) => m.id === R3);
      rec("RC2", "after shift off: r2 still sees r3's depart (finding says yes)", !!b.hit, b.status,
        `${b.hit ? "STILL LISTED" : "gone"}; r3 onShift in crew view=${m3?.onShift} lat=${m3?.latitude}`);
      const del = await r3.delete(`/v1/trip/${id}`);
      rec("RC2", "cleanup: r3 deletes the trip", del.ok, st(del), errOf(del));
      if (del.ok) trips.splice(trips.indexOf(id), 1);
      const g = await sees(r2, id);
      rec("RC2", "after delete (still in crew): depart gone", !g.hit, g.status);
    }

    // ---------- RC-1: leave the crew → depart stays, cancel orphans it ----------
    if (only === "all" || only === "RC1") {
      const s = await r3.post("/v1/crew/shift", { onShift: true });
      rec("RC1", "r3 shift on", s.status === 200, st(s), errOf(s));
      const t = await r3.post("/v1/trip/start", { destination: { name: "SYNTH verify depot" }, eta: eta(), mode: "bike", shareWithCrew: true });
      const id = t.body?.tripId; if (id) trips.push(id);
      rec("RC1", "r3 trip start shareWithCrew", t.status === 201 && t.body?.sharedWithCrew === true, st(t));
      const a = await sees(r2, id);
      rec("RC1", "r2 sees depart (baseline)", !!a.hit, a.status);
      const off = await r3.post("/v1/crew/shift", { onShift: false });
      rec("RC1", "r3 shift off (before leaving, to keep it simple)", off.status === 200, st(off));
      const lv = await r3.post("/v1/crew/leave", {});
      rec("RC1", "r3 leaves crew", lv.status === 200, st(lv), errOf(lv));
      await sleep(2000);
      const c2 = await crewOf(r2);
      const ids = (c2?.members ?? []).map((m: any) => m.id);
      rec("RC1", "r3 no longer in r2's crew view", !ids.includes(R3), 200, ids.map((x: string) => x.slice(-7)).join(","));
      const b = await sees(r2, id);
      rec("RC1", "after leave: r2 still sees ex-member r3's depart (finding says yes)", !!b.hit, b.status,
        b.hit ? `STILL LISTED riderId ${String(b.hit.riderId).slice(-7)} dest ${b.hit.destinationName} eta ${b.hit.eta}` : "gone");
      const r3alerts = await r3.get("/v1/crew/alerts");
      rec("RC1", "r3 (no crew) alerts", r3alerts.status === 200, st(r3alerts), `departs ${r3alerts.body?.departs?.length}`);
      const cx = await r3.post(`/v1/trip/${id}/cancel`, {});
      rec("RC1", "r3 cancels the trip while out of the crew", cx.status === 200, st(cx), errOf(cx));
      await sleep(2000);
      const d = await sees(r2, id);
      rec("RC1", "after cancel: r2 still sees it (orphaned, finding says yes)", !!d.hit, d.status, d.hit ? "STILL LISTED" : "gone");
      // restore: rejoin, then delete the trip (removes the depart now that crewIdOf is set again)
      const j = await r3.post("/v1/crew/join", { code });
      rec("RC1", "restore: r3 rejoins", j.status === 200, st(j), errOf(j));
      const del = await r3.delete(`/v1/trip/${id}`);
      rec("RC1", "restore: r3 deletes the trip", del.ok, st(del), errOf(del));
      if (del.ok) trips.splice(trips.indexOf(id), 1);
      const e = await sees(r2, id);
      rec("RC1", "after rejoin+delete: depart gone", !e.hit, e.status);
    }

    // ---------- RC-4: unparseable plannedEnd / bad graceMinutes accepted ----------
    if (only === "all" || only === "RC4") {
      const a = await r1.post("/v1/crew/shift", { onShift: true, plannedEnd: "tomorrow-ish" });
      rec("RC4", "r1 shift plannedEnd 'tomorrow-ish' (finding: 200)", a.status === 400, st(a), a.ok ? JSON.stringify(a.body) : errOf(a));
      const b = await r1.post("/v1/crew/shift", { onShift: true, plannedEnd: new Date(Date.now() + 3600_000).toISOString(), graceMinutes: 45 });
      rec("RC4", "r1 shift graceMinutes 45 (finding: 200, silently 30)", b.status === 400, st(b), b.ok ? JSON.stringify(b.body) : errOf(b));
      const n = await r1.post("/v1/crew/shift", { onShift: true, plannedEnd: 12345 });
      rec("RC4", "r1 shift plannedEnd number", n.status === 400, st(n), n.ok ? JSON.stringify(n.body) : errOf(n));
      const off = await r1.post("/v1/crew/shift", { onShift: false });
      rec("RC4", "r1 shift off", off.status === 200, st(off));
    }

    // ---------- RC-3: read-only: did r2 ever get an SOS-ended push for the earlier runs? ----------
    if (only === "all" || only === "RC3") {
      const since = "2026-12-10T00:00:00.000Z";
      const ib = await r2.get("/v1/synthetic/inbox", { query: { since, limit: 200 } });
      const items: any[] = ib.body?.items ?? [];
      const sosIds = [...new Set(items.filter((i) => i?.data?.action === "crew_sos").map((i) => i.data.sos_id))];
      const related = items.filter((i) => sosIds.includes(i?.data?.sos_id) || sosIds.includes(i?.data?.sosEventId));
      const actions = related.map((i) => `${i?.data?.action ?? i?.kind ?? "?"}`);
      rec("RC3", "r2 inbox today: crew_sos ids and every item about those SOS", ib.status === 200, ib.status,
        `${items.length} items; crew_sos for ${sosIds.length} SOS; related actions ${JSON.stringify(actions)}`);
    }
  } finally {
    for (const id of trips) {
      const x = await r3.delete(`/v1/trip/${id}`);
      rec("cleanup", `delete leftover trip ${id.slice(0, 8)}`, x.ok, st(x));
    }
    const mine = await crewOf(r3);
    if (mine?.id !== crewId) {
      if (mine) await r3.post("/v1/crew/leave", {});
      const j = await r3.post("/v1/crew/join", { code });
      rec("cleanup", "r3 back in the crew", j.status === 200, st(j), errOf(j));
    }
    for (const u of RIDERS) await cl[u].post("/v1/crew/shift", { onShift: false });
    const fin: Record<string, any> = {};
    for (const u of RIDERS) fin[u] = await crewOf(cl[u]);
    const same = RIDERS.every((u) => fin[u]?.id === crewId &&
      JSON.stringify(fin[u]?.myWatcherIds) === JSON.stringify(start[u]?.myWatcherIds) &&
      JSON.stringify(fin[u]?.myPrefs) === JSON.stringify(start[u]?.myPrefs)) &&
      fin[R1]?.isOwner === true &&
      JSON.stringify((fin[R1]?.members ?? []).map((m: any) => m.id)) === JSON.stringify(order0) &&
      (fin[R1]?.members ?? []).every((m: any) => m.onShift === false);
    const dl = await departsOf(r1);
    rec("post", "state restored (crew/order/owner/watchers/prefs/no shift)", same, 200,
      `order ${(fin[R1]?.members ?? []).map((m: any) => m.id.slice(-7)).join(",")} r1 departs ${dl.d.length}`);
  }
}

main().catch((e) => { process.stderr.write(String(e?.stack ?? e) + "\n"); process.exit(1); });
