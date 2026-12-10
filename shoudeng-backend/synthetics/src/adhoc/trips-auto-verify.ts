/**
 * Independent verification of trips-auto findings TA-1..TA-7 (2026-12-10), bots only:
 * synthbot-sh-driver-1 (D, writes) and synthbot-sh-driver-guardian-1 (G, reads).
 * Restores: auto-trip settings, location pause, deletes itineraries + trips it created.
 * No new arrival report is stored (TA-4 reuses the tester's clientId → duplicate path).
 */
import * as fs from "fs";
import * as os from "os";
import { ApiClient, ApiResponse } from "../api";
import { resolveEnv } from "../env";
import { BotPool } from "../pool";

const D = "synthbot-sh-driver-1", G = "synthbot-sh-driver-guardian-1";
const TAG = `synthv-${Date.now().toString(36)}`;
const TESTER_TAG = "synthta-mxhnsavf";
const iso = (ms: number) => new Date(ms).toISOString();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const out = (o: Record<string, unknown>) => process.stdout.write(JSON.stringify(o) + "\n");
const errOf = (r: ApiResponse) => (r.body && (r.body.code || r.body.error)) ? `${r.body.code ?? ""} ${r.body.error ?? ""}`.trim() : r.text?.slice(0, 120);
const slow: string[] = [];

const BASE = { lat: 31.2304, lng: 121.4737 };
function track(n: number, fromMs: number) {
  const step = 60 / 111_320 / Math.SQRT2;
  return Array.from({ length: n }, (_, i) => ({
    latitude: +(BASE.lat + step * i).toFixed(7), longitude: +(BASE.lng + step * i).toFixed(7),
    accuracy: 8, altitude: 12, speed: 12, timestamp: iso(fromMs + i * 5000), activityType: "automotive",
  }));
}
function ride(cid: string, endMs: number, exitOver: Record<string, unknown> = {}) {
  const startMs = Math.floor((endMs - 295_000) / 1000) * 1000;
  const pts = track(60, startMs);
  const last = pts[pts.length - 1];
  return {
    clientTripId: cid, startTime: iso(startMs), endTime: last.timestamp,
    start: { latitude: pts[0].latitude, longitude: pts[0].longitude, accuracy: 10, placeName: "Bot verify start" },
    exit: { latitude: last.latitude, longitude: last.longitude, accuracy: 9, time: last.timestamp, precision: "precise", confidence: "high", placeName: "Bot verify end", likelyOwnVehicle: false, ...exitOver },
    segments: [{ startTime: iso(startMs), endTime: last.timestamp, transportMode: "automotive", distanceMeters: 3500, pointCount: 60 }],
    points: pts,
  };
}

async function main() {
  if (process.env.SYNTH_ALLOW_PROD !== "1") throw new Error("SYNTH_ALLOW_PROD=1 required");
  const env = resolveEnv({ target: "prod" }, process.env);
  const api = new ApiClient({ baseUrl: env.apiBase, timeoutMs: env.timeoutMs });
  const pool = new BotPool(env, api);
  let chain: Promise<unknown> = Promise.resolve();
  const paced = (cl: ApiClient, who: string): ApiClient => {
    const orig = cl.request.bind(cl);
    (cl as any).request = (m: any, p: string, o: any) => {
      const run = chain.then(async () => {
        await sleep(250);
        const r = await orig(m, p, o);
        if (r.latencyMs > 3000) slow.push(`${who} ${m} ${p.split("?")[0]} ${r.latencyMs}ms`);
        return r;
      });
      chain = run.catch(() => undefined);
      return run;
    };
    return cl;
  };
  const d = paced((await pool.get(D)).client, "D");
  const g = paced((await pool.get(G)).client, "G");

  const itins = new Set<string>();
  const trips = new Set<string>();
  let paused = false;

  // ---------- baseline
  const s0 = await d.get("/v1/trip/auto/settings");
  const base = s0.body ?? {};
  out({ step: "baseline D settings", status: s0.status, enabled: base.enabled, share: base.shareWithGuardians, recordPlaces: base.recordPlaces });
  const gs0 = await g.get("/v1/trip/auto/settings", { query: { userId: D } });
  const le0 = await g.get("/v1/trip/last-exit", { query: { userId: D } });
  out({ step: "baseline G view", shared: gs0.body?.shared, lastExitStatus: le0.status, lastExitTrip: le0.body?.exit?.tripId ?? null });
  const it0 = await d.get("/v1/itinerary");
  out({ step: "baseline D itineraries", status: it0.status, n: Array.isArray(it0.body) ? it0.body.length : it0.body });

  const restoreSettings = async () => {
    const r = await d.put("/v1/trip/auto/settings", { enabled: base.enabled === true, recordPlaces: base.recordPlaces !== false, shareWithGuardians: base.shareWithGuardians === true });
    out({ step: "restore settings", status: r.status, enabled: r.body?.enabled, share: r.body?.shareWithGuardians, recordPlaces: r.body?.recordPlaces });
  };
  let settingsChanged = false;

  try {
    const itBody = { type: "train", carrierCode: "G", flightNumber: "7001", departureCity: "Bot Shanghai", arrivalCity: "Bot Hangzhou", departureTime: iso(Date.now() + 2 * 3600_000), arrivalTime: iso(Date.now() + 3 * 3600_000) };

    // ---------- TA-2: invalid dates → 500? (no write possible: throws before add)
    const t2a = await d.post("/v1/itinerary", { ...itBody, departureTime: "not-a-date", arrivalTime: undefined });
    const t2b = await d.post("/v1/itinerary", { ...itBody, arrivalTime: "garbage" });
    const t2c = await d.post("/v1/itinerary", { ...itBody, departureTime: "2026-12-10T22:00:00" });
    for (const r of [t2a, t2b, t2c]) if (r.body?.id) itins.add(r.body.id);
    out({ step: "TA-2 invalid departureTime / arrivalTime / zone-less departureTime", statuses: [t2a.status, t2b.status, t2c.status], errs: [errOf(t2a), errOf(t2b), t2c.body?.id ? "created" : errOf(t2c)] });

    // ---------- TA-1: non-string city / unknown type
    const t1 = await d.post("/v1/itinerary", { ...itBody, type: "rocket", departureCity: { x: 1 } });
    if (t1.body?.id) itins.add(t1.body.id);
    out({ step: "TA-1 POST rocket + object city", status: t1.status, id: t1.body?.id ?? errOf(t1) });
    const t1n = await d.post("/v1/itinerary", { ...itBody, departureCity: 42, arrivalCity: ["x"], note: { a: 1 }, carrierCode: 7 });
    if (t1n.body?.id) itins.add(t1n.body.id);
    out({ step: "TA-1b POST number city / array city / object note / number carrier", status: t1n.status });
    if (t1.body?.id) {
      const gl = await g.get("/v1/itinerary");
      const dl = await d.get("/v1/itinerary");
      const gi = (gl.body ?? []).find((x: any) => x.id === t1.body.id);
      const di = (dl.body ?? []).find((x: any) => x.id === t1.body.id);
      out({ step: "TA-1 G list item", status: gl.status, depType: typeof gi?.departureCity, dep: gi?.departureCity, type: gi?.type, n: gl.body?.length });
      out({ step: "TA-1 D list item", status: dl.status, depType: typeof di?.departureCity });
      fs.writeFileSync(`${os.homedir()}/synth/trips-auto-verify-itinerary.json`, JSON.stringify(dl.body));
    }

    // ---------- TA-6: pause hides trips but not itinerary / arrival /recent
    const okIt = await d.post("/v1/itinerary", itBody);
    if (okIt.body?.id) itins.add(okIt.body.id);
    const pz = await d.post("/v1/location/pause", { userId: D, paused: true, expiresAt: iso(Date.now() + 5 * 60_000) });
    paused = pz.status === 200;
    out({ step: "TA-6 pause", status: pz.status });
    const [rc, itg, lep] = [await g.get("/v1/arrival-report/recent"), await g.get("/v1/itinerary"), await g.get("/v1/trip/last-exit", { query: { userId: D } })];
    const dReports = (rc.body ?? []).filter((x: any) => x.userId === D);
    out({ step: "TA-6 paused: G /recent D reports", status: rc.status, n: dReports.length, withCoords: dReports.filter((x: any) => x.latitude != null).length, places: dReports.map((x: any) => x.placeName).slice(0, 4) });
    out({ step: "TA-6 paused: G itinerary has D's", status: itg.status, visible: (itg.body ?? []).some((x: any) => x.id === okIt.body?.id) });
    out({ step: "TA-6 paused: G last-exit (control)", status: lep.status });
    const up = await d.post("/v1/location/pause", { userId: D, paused: false });
    paused = up.status !== 200;
    out({ step: "TA-6 resume", status: up.status });

    // ---------- TA-4: zone-less arrivedAt reaches the duplicate path (no new doc)
    const a9 = `${TESTER_TAG}-a9`;
    const t4bad = await d.post("/v1/arrival-report", { clientId: a9, arrivedAt: "garbage" });
    const t4 = await d.post("/v1/arrival-report", { latitude: 31.2311, longitude: 121.4751, placeName: "Bot nozone", clientId: a9, arrivedAt: "2026-12-10T14:25:00" });
    out({ step: "TA-4 same clientId: garbage arrivedAt (control) / zone-less arrivedAt", statuses: [t4bad.status, t4.status], dup: t4.body?.duplicate === true });
    const rc2 = await g.get("/v1/arrival-report/recent");
    const r9 = (rc2.body ?? []).find((x: any) => x.id === `${D}_${a9}`);
    out({ step: "TA-4 stored timestamp of tester's zone-less report", ts: r9?.timestamp ?? null });

    // ---------- TA-3: exit.time +30 days → last exit
    if (base.enabled === true) {
      const cidF = `${TAG}-f1`;
      const rf = await d.post("/v1/trip/auto", ride(cidF, Date.now() - 10 * 60_000, { time: iso(Date.now() + 30 * 86400_000) }));
      if (rf.status === 201 || rf.status === 200) trips.add(`auto_${cidF}`);
      const lef = await g.get("/v1/trip/last-exit", { query: { userId: D } });
      out({ step: "TA-3 upload exit +30d / G last-exit", statuses: [rf.status, lef.status], tripId: lef.body?.exit?.tripId, time: lef.body?.exit?.time });
      const cidE = `${TAG}-f2`;
      const re = await d.post("/v1/trip/auto", ride(cidE, Date.now(), { time: iso(Date.now() + 30 * 86400_000) }));
      if (re.status === 201) trips.add(`auto_${cidE}`);
      out({ step: "TA-3b endTime now, startTime fine, exit +30d (second ride)", status: re.status });
      const cidN = `${TAG}-n1`;
      const rn = await d.post("/v1/trip/auto", ride(cidN, Date.now() + 2000));
      if (rn.status === 201) trips.add(`auto_${cidN}`);
      const len = await g.get("/v1/trip/last-exit", { query: { userId: D } });
      out({ step: "TA-3 a newer normal ride shadows it?", statuses: [rn.status, len.status], tripId: len.body?.exit?.tripId });
      const cidX = `${TAG}-x1`;
      const rx = await d.post("/v1/trip/auto", ride(cidX, Date.now() + 30 * 86400_000));
      if (rx.status === 201) trips.add(`auto_${cidX}`);
      const lex = await g.get("/v1/trip/last-exit", { query: { userId: D } });
      out({ step: "TA-3c whole ride (start/end/exit) +30d", statuses: [rx.status, lex.status], tripId: lex.body?.exit?.tripId });
      for (const id of [`auto_${cidF}`, `auto_${cidE}`, `auto_${cidX}`]) {
        if (!trips.has(id)) continue;
        const del = await d.delete(`/v1/trip/${id}`);
        if (del.status === 200) trips.delete(id);
        out({ step: `TA-3 delete ${id}`, status: del.status });
      }

      // ---------- TA-5: enabled off + share on
      if (trips.has(`auto_${cidN}`)) {
        settingsChanged = true;
        const off = await d.put("/v1/trip/auto/settings", { enabled: false, shareWithGuardians: true, recordPlaces: base.recordPlaces !== false });
        const sh = await g.get("/v1/trip/auto/settings", { query: { userId: D } });
        const le5 = await g.get("/v1/trip/last-exit", { query: { userId: D } });
        const ls5 = await g.get("/v1/trip/list", { query: { userId: D, source: "auto" } });
        const pv5 = await g.get("/v1/places/visits", { query: { userId: D } });
        out({ step: "TA-5 off+share: put / shared / last-exit / list / places", statuses: [off.status, sh.status, le5.status, ls5.status, pv5.status], shared: sh.body?.shared, lastExit: le5.body?.exit?.tripId ?? null, listHasRide: (ls5.body?.trips ?? []).some((t: any) => t.id === `auto_${cidN}`) });
        await restoreSettings();
        settingsChanged = false;
      }
    } else {
      out({ step: "TA-3/TA-5 skipped: driver auto trips not enabled at baseline" });
    }

    // ---------- TA-7: manual trip with points +30 days
    const st7 = await d.post("/v1/trip/start", {});
    const tid = st7.body?.tripId;
    if (tid) {
      trips.add(tid);
      const fut = Date.now() + 30 * 86400_000;
      const pts = [0, 10, 30].map((s, i) => ({ latitude: 31.23 + i * 0.0005, longitude: 121.47 + i * 0.0005, accuracy: 5, timestamp: iso(fut + s * 1000) }));
      const p7 = await d.post(`/v1/trip/${tid}/points`, { points: pts });
      const e7 = await d.post(`/v1/trip/${tid}/end`, {});
      out({ step: "TA-7 start / points +30d / end", statuses: [st7.status, p7.status, e7.status], added: p7.body?.added ?? p7.body, durationSeconds: e7.body?.durationSeconds, pointCount: e7.body?.pointCount });
    }
  } finally {
    if (paused) { const r = await d.post("/v1/location/pause", { userId: D, paused: false }); out({ step: "finally resume", status: r.status }); }
    if (settingsChanged) await restoreSettings();
    for (const id of itins) { const r = await d.delete(`/v1/itinerary/${id}`); out({ step: `cleanup itinerary ${id}`, status: r.status }); }
    for (const id of trips) { const r = await d.delete(`/v1/trip/${id}`); out({ step: `cleanup trip ${id}`, status: r.status }); }
    const s1 = await d.get("/v1/trip/auto/settings");
    const gs1 = await g.get("/v1/trip/auto/settings", { query: { userId: D } });
    const le1 = await g.get("/v1/trip/last-exit", { query: { userId: D } });
    const it1 = await d.get("/v1/itinerary");
    out({ step: "end state", enabled: s1.body?.enabled, share: s1.body?.shareWithGuardians, recordPlaces: s1.body?.recordPlaces, gShared: gs1.body?.shared, lastExitStatus: le1.status, lastExitTrip: le1.body?.exit?.tripId ?? null, itineraries: Array.isArray(it1.body) ? it1.body.length : it1.status });
    out({ step: "slow", slow });
  }
}

main().catch((e) => { process.stderr.write(String(e?.stack ?? e) + "\n"); process.exit(1); });
