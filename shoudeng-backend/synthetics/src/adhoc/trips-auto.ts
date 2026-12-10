/**
 * Ad-hoc production check (2026-12-10), area "trips-auto", bots only:
 *   synthbot-sh-driver-1 (D, auto trips on + shared) and synthbot-sh-driver-guardian-1 (G).
 *   synthbot-outsider-1 (O) only as a read-only target of refused calls.
 *
 *   M  manual trips: start, points (cap, duplicates, out-of-order, after /end, bad coords), end,
 *      cancel, detail paging, list filters, GPX, delete, guardian/outsider access
 *   A  automatic rides: upload + validation, last exit, exit PUT, share off/on, enabled off,
 *      guardian request, clientTripId collision
 *   P  places visits: places-off 403, upload, list, hide, rename, delete
 *   I  itinerary, R  arrival report, S  shared next-stop trip + location pause,
 *   H  link permission canSeeLocation:false, X  delete-all-auto
 * Leaves the fleet as it found it (settings, permissions, pause, trips, visits, itineraries).
 */
import { ApiClient, ApiResponse } from "../api";
import { resolveEnv } from "../env";
import { BotPool } from "../pool";

type Row = { part: string; step: string; ok: boolean; status: number | string; note?: string; ms?: number };
const rows: Row[] = [];
const slow: string[] = [];
const started = new Date().toISOString();
const T0 = Date.now();

function rec(part: string, step: string, ok: boolean, status: number | string, note?: string) {
  rows.push({ part, step, ok, status, note });
  process.stdout.write(JSON.stringify({ part, step, ok, status, note }) + "\n");
}
const is = (r: ApiResponse, ...codes: number[]) => codes.includes(r.status);
const errOf = (r: ApiResponse) => (r.body && (r.body.code || r.body.error)) ? `${r.body.code ?? ""} ${r.body.error ?? ""}`.trim() : r.text?.slice(0, 120);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const iso = (ms: number) => new Date(ms).toISOString();
const j = (v: unknown) => JSON.stringify(v)?.slice(0, 160);

const D = "synthbot-sh-driver-1", G = "synthbot-sh-driver-guardian-1", O = "synthbot-outsider-1";
const TAG = `synthta-${Date.now().toString(36)}`;

// ---------------------------------------------------------------------------
// Contract checks: what the iOS decoders need (1.0 = integration worktree, 1.1 = global-test)
// ---------------------------------------------------------------------------
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:?\d{2})$/;
type Spec = Record<string, string>; // field → "s" string, "s?" optional string, "n", "n?", "i", "i?", "b", "b?", "d" date, "d?"
function checkShape(o: any, spec: Spec, where: string): string[] {
  const p: string[] = [];
  if (!o || typeof o !== "object") return [`${where}: not an object`];
  for (const [k, t] of Object.entries(spec)) {
    const opt = t.endsWith("?");
    const base = t.replace("?", "");
    const v = o[k];
    if (v === undefined || v === null) { if (!opt) p.push(`${where}.${k} missing/null`); continue; }
    const ok = base === "s" ? typeof v === "string"
      : base === "n" ? typeof v === "number" && Number.isFinite(v)
      : base === "i" ? Number.isInteger(v)
      : base === "b" ? typeof v === "boolean"
      : base === "d" ? typeof v === "string" && ISO_RE.test(v) : true;
    if (!ok) p.push(`${where}.${k} bad type (${typeof v}: ${String(v).slice(0, 30)})`);
  }
  return p;
}
const C10 = {
  tripSummary: { id: "s", userId: "s", status: "s", startTime: "s", endTime: "s?", totalDistanceMeters: "n", pointCount: "i", durationSeconds: "n", primaryTransportMode: "s?" },
  tripPoint: { latitude: "n", longitude: "n", accuracy: "n", altitude: "n?", speed: "n?", timestamp: "d", activityType: "s?" },
  tripSegment: { startTime: "d", endTime: "d", transportMode: "s", distanceMeters: "n", pointCount: "i" },
  tripStart: { tripId: "s", startTime: "s" },
  tripEnd: { tripId: "s", totalDistanceMeters: "n", pointCount: "i", durationSeconds: "n" },
  arrivalResp: { success: "b", reportId: "s" },
  recentArrival: { id: "s", userId: "s", displayName: "s", latitude: "n?", longitude: "n?", placeName: "s?", timestamp: "d" },
  itinCreate: { id: "s", success: "b" },
  itinItem: { id: "s", userId: "s", displayName: "s", type: "s", carrierCode: "s?", flightNumber: "s?", departureCity: "s", arrivalCity: "s", departureTime: "d", arrivalTime: "d?", note: "s?", status: "s" },
};
const C11 = {
  vehicleExit: { tripId: "s?", latitude: "n", longitude: "n", accuracy: "n?", time: "d", address: "s?", placeName: "s?", parked: "b?", likelyOwnVehicle: "b?" },
  placeVisit: { id: "s", arrivalTime: "d", departureTime: "d?", latitude: "n", longitude: "n", accuracy: "n?", placeName: "s?", address: "s?", safeZoneId: "s?", hidden: "b?" },
  autoSettings: { enabled: "b", recordPlaces: "b", shareWithGuardians: "b", consentVersion: "s?", updatedAt: "s?" },
  shared: { shared: "b" },
  upload: { tripId: "s", created: "b" },
  success: { success: "b" },
  rideEndpoint: { latitude: "n", longitude: "n", accuracy: "n", address: "s?", placeName: "s?" },
  sharedTrip: { tripId: "s", destinationName: "s?", eta: "d?", startedAt: "d?", mode: "s?", arrivedAt: "d?", latitude: "n?", longitude: "n?", timeZone: "s?" },
};
function contract(part: string, label: string, problems: string[]) {
  rec(part, `contract: ${label}`, problems.length === 0, problems.length ? "MISMATCH" : "ok", problems.slice(0, 4).join("; ") || undefined);
}
function tripDetail10(b: any): string[] {
  if (!b) return ["no body"];
  return [
    ...checkShape(b.trip, C10.tripSummary, "trip"),
    ...(Array.isArray(b.points) ? b.points.flatMap((p: any, i: number) => checkShape(p, C10.tripPoint, `points[${i}]`)) : ["points not array"]),
    ...(Array.isArray(b.segments) ? b.segments.flatMap((s: any, i: number) => checkShape(s, C10.tripSegment, `segments[${i}]`)) : ["segments not array"]),
  ];
}
const tripList10 = (b: any): string[] => Array.isArray(b?.trips)
  ? b.trips.flatMap((t: any, i: number) => checkShape(t, C10.tripSummary, `trips[${i}]`)) : ["trips not array"];

/** Balanced tags + the GPX 1.1 root */
function gpxProblems(x: string): string[] {
  const p: string[] = [];
  if (!x.startsWith("<?xml")) p.push("no xml declaration");
  if (!/<gpx [^>]*version="1\.1"[^>]*xmlns="http:\/\/www\.topografix\.com\/GPX\/1\/1"/.test(x)) p.push("no GPX 1.1 root/namespace");
  const stack: string[] = [];
  const re = /<(\/?)([A-Za-z_][\w:.-]*)[^>]*?(\/?)>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(x))) {
    if (m[3] === "/") continue;
    if (m[1] === "/") { const top = stack.pop(); if (top !== m[2]) { p.push(`tag mismatch </${m[2]}> vs <${top}>`); break; } }
    else stack.push(m[2]);
  }
  if (stack.length) p.push(`unclosed ${stack.slice(-3).join(",")}`);
  if (/&(?!amp;|lt;|gt;|quot;|apos;)/.test(x)) p.push("unescaped &");
  const times = [...x.matchAll(/<trkpt [^>]*>\s*(?:<ele>[^<]*<\/ele>\s*)?<time>([^<]+)<\/time>/g)].map((t) => t[1]);
  for (let i = 1; i < times.length; i++) if (times[i] < times[i - 1]) { p.push(`trkpt time out of order at ${i}`); break; }
  return p;
}

// ---------------------------------------------------------------------------
// Track generators
// ---------------------------------------------------------------------------
const BASE = { lat: 31.2304, lng: 121.4737 };
/** n points from `fromMs`, every `stepS` s, moving `mPerStep` metres north-east */
function track(n: number, fromMs: number, stepS: number, mPerStep: number, startOffset = 0, activity = "walking") {
  const dLat = mPerStep / 111_320 / Math.SQRT2;
  const dLng = mPerStep / (111_320 * Math.cos(BASE.lat * Math.PI / 180)) / Math.SQRT2;
  return Array.from({ length: n }, (_, k) => {
    const i = k + startOffset;
    return {
      latitude: +(BASE.lat + dLat * i).toFixed(7),
      longitude: +(BASE.lng + dLng * i).toFixed(7),
      accuracy: 8, altitude: 12, speed: mPerStep / stepS,
      timestamp: iso(fromMs + k * stepS * 1000),
      activityType: activity,
    };
  });
}

function ride(clientTripId: string, nowMs: number, over: Record<string, unknown> = {}, exitOver: Record<string, unknown> = {}) {
  const startMs = Math.floor((nowMs - 15 * 60_000) / 1000) * 1000;
  const pts = track(60, startMs, 5, 60, 0, "automotive");
  const last = pts[pts.length - 1];
  return {
    clientTripId,
    startTime: iso(startMs),
    endTime: last.timestamp,
    start: { latitude: pts[0].latitude, longitude: pts[0].longitude, accuracy: 10, placeName: "Bot ride start" },
    exit: { latitude: last.latitude, longitude: last.longitude, accuracy: 9, time: last.timestamp, precision: "precise", confidence: "high", placeName: "Bot ride end", likelyOwnVehicle: false, ...exitOver },
    segments: [{ startTime: iso(startMs), endTime: last.timestamp, transportMode: "automotive", distanceMeters: 3500, pointCount: pts.length }],
    points: pts,
    ...over,
  };
}

async function main() {
  if (process.env.SYNTH_ALLOW_PROD !== "1") throw new Error("SYNTH_ALLOW_PROD=1 required");
  const env = resolveEnv({ target: "prod" }, process.env);
  const api = new ApiClient({ baseUrl: env.apiBase, timeoutMs: env.timeoutMs });
  const pool = new BotPool(env, api);

  // Gentle pacing (≈ 4 requests/s at most per process) + latency notes
  // One request at a time across all three clients (Promise.all below only groups them)
  let chain: Promise<unknown> = Promise.resolve();
  const paced = (cl: ApiClient, who: string): ApiClient => {
    const orig = cl.request.bind(cl);
    (cl as any).request = (m: any, p: string, o: any) => {
      const run = chain.then(async () => {
        await sleep(200);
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
  const o = paced((await pool.get(O)).client, "O");

  // ------------------------------------------------------------------ baseline
  const created = { manual: new Set<string>(), auto: new Set<string>(), visits: new Set<string>(), itins: new Set<string>() };
  let pausedByMe = false;
  let permsChanged = false;
  let settingsChanged = false;

  const ib0 = await d.get("/v1/synthetic/inbox", { query: { since: started, limit: 5 } });
  const ibg0 = await g.get("/v1/synthetic/inbox", { query: { since: started, limit: 5 } });
  const am = await d.get("/v1/auth/methods");
  rec("0", "pre: bot inboxes answer 200, driver has no phone", is(ib0, 200) && is(ibg0, 200) && am.body?.phone == null, `${ib0.status}/${ibg0.status}/${am.status}`);
  if (!is(ib0, 200) || !is(ibg0, 200)) throw new Error("synthetic guard not answering");

  const s0 = await d.get("/v1/trip/auto/settings");
  const base = s0.body ?? {};
  rec("0", "baseline: driver auto settings", is(s0, 200), s0.status, j({ enabled: base.enabled, recordPlaces: base.recordPlaces, shareWithGuardians: base.shareWithGuardians, consentVersion: base.consentVersion }));
  contract("0", "1.1 AutoTripSettings (own GET)", checkShape(base, C11.autoSettings, "settings"));

  const gl0 = await d.get("/v1/protected/guardians");
  const link0 = (Array.isArray(gl0.body) ? gl0.body : []).find((x: any) => x.id === G);
  const perms0 = link0?.permissions ? { ...link0.permissions } : null;
  rec("0", "baseline: driver ↔ guardian linked, permissions read", !!perms0, gl0.status, j(perms0));
  const allGuardians = (Array.isArray(gl0.body) ? gl0.body : []).map((x: any) => x.id);
  rec("0", "baseline: every guardian of the driver is a synthbot", allGuardians.every((x: string) => x.startsWith("synthbot-")), gl0.status, allGuardians.join(","));

  const tl0 = await d.get("/v1/trip/list");
  const trips0 = new Set<string>((tl0.body?.trips ?? []).map((t: any) => t.id));
  const autoBefore = (tl0.body?.trips ?? []).filter((t: any) => t.source === "auto").map((t: any) => t.id);
  rec("0", "baseline: driver's trips", is(tl0, 200), tl0.status, `${trips0.size} trips (${autoBefore.length} auto)`);
  const pv0 = await d.get("/v1/places/visits", { query: { from: iso(T0 - 60 * 86400_000), to: iso(T0 + 86400_000), limit: 500 } });
  const visits0 = new Set<string>((pv0.body?.visits ?? []).map((v: any) => v.id));
  rec("0", "baseline: driver's place visits", is(pv0, 200), pv0.status, `${visits0.size} visits`);
  const it0 = await d.get("/v1/itinerary");
  const itins0 = new Set<string>((Array.isArray(it0.body) ? it0.body : []).filter((x: any) => x.userId === D).map((x: any) => x.id));
  rec("0", "baseline: driver's itineraries", is(it0, 200), it0.status, `${itins0.size}`);
  const gtl0 = await g.get("/v1/trip/list", { query: { userId: D } });
  rec("0", "baseline: guardian may see driver's trips (not paused, location shared)", is(gtl0, 200), gtl0.status, errOf(gtl0));

  const restoreSettings = async (label: string) => {
    const r = await d.put("/v1/trip/auto/settings", { enabled: base.enabled === true, recordPlaces: base.recordPlaces !== false, shareWithGuardians: base.shareWithGuardians === true });
    rec("Z", `restore auto settings (${label})`, is(r, 200), r.status, r.ok ? undefined : errOf(r));
  };
  const putSettings = async (body: Record<string, unknown>) => {
    settingsChanged = true;
    return d.put("/v1/trip/auto/settings", body);
  };

  try {
    // ================================================================== M manual trips
    const st = await d.post("/v1/trip/start", {});
    const tripA: string | undefined = st.body?.tripId;
    if (tripA) created.manual.add(tripA);
    rec("M", "start manual trip → 201", is(st, 201) && !!tripA, st.status, st.ok ? undefined : errOf(st));
    contract("M", "1.0 TripStartResponse", checkShape(st.body, C10.tripStart, "start"));
    if (!tripA) throw new Error("no trip");

    const t0 = T0 - 40 * 60_000;
    const b1 = track(20, t0, 15, 21);
    const p1 = await d.post(`/v1/trip/${tripA}/points`, { points: b1 });
    rec("M", "points: 20 in order → added 20", is(p1, 200) && p1.body?.added === 20, p1.status, j(p1.body));
    contract("M", "1.0 SuccessResponse for /points", checkShape(p1.body, C11.success, "points"));
    const p1b = await d.post(`/v1/trip/${tripA}/points`, { points: b1 });
    rec("M", "points: same batch again → added 0, duplicates 20", is(p1b, 200) && p1b.body?.added === 0 && p1b.body?.duplicates === 20, p1b.status, j(p1b.body));
    const big = track(101, t0 + 20 * 15_000, 15, 21, 20);
    const p413 = await d.post(`/v1/trip/${tripA}/points`, { points: big });
    rec("M", "points: 101 in one batch → 413", is(p413, 413) && p413.body?.max === 100, p413.status, j(p413.body));
    const p100 = await d.post(`/v1/trip/${tripA}/points`, { points: big.slice(0, 100) });
    rec("M", "points: exactly 100 → added 100", is(p100, 200) && p100.body?.added === 100, p100.status, j(p100.body));
    const badAll = await d.post(`/v1/trip/${tripA}/points`, { points: [{ latitude: 91, longitude: 121, timestamp: iso(t0) }, { latitude: 31, longitude: 181 }, { latitude: "31", longitude: 121 }] });
    rec("M", "points: all invalid coordinates → 400 rejected 3", is(badAll, 400) && badAll.body?.rejected === 3, badAll.status, j(badAll.body));
    const lastTs = t0 + 119 * 15_000;
    const mixed = await d.post(`/v1/trip/${tripA}/points`, { points: [...track(1, lastTs + 15_000, 15, 21, 120), { latitude: -91, longitude: 0 }, { latitude: 31.2, longitude: 121.4, timestamp: "not a date" }] });
    rec("M", "points: 1 valid + 2 invalid → 200 added 1 rejected 2", is(mixed, 200) && mixed.body?.added === 1 && mixed.body?.rejected === 2, mixed.status, j(mixed.body));
    const noZone = await d.post(`/v1/trip/${tripA}/points`, { points: [{ latitude: 31.23, longitude: 121.47, timestamp: "2026-12-10T08:00:00" }] });
    rec("M", "points: timestamp without zone → 400", is(noZone, 400), noZone.status, j(noZone.body));
    const empty = await d.post(`/v1/trip/${tripA}/points`, { points: [] });
    const notArr = await d.post(`/v1/trip/${tripA}/points`, { points: "x" });
    rec("M", "points: [] / not an array → 400", is(empty, 400) && is(notArr, 400), `${empty.status}/${notArr.status}`);
    // out of order: 5 points 5 min before the first one (inside the 15-min slack)
    const early = track(5, t0 - 5 * 60_000, 15, 21, -20);
    const pOoo = await d.post(`/v1/trip/${tripA}/points`, { points: early });
    rec("M", "points: out-of-order earlier batch (within slack) → added 5", is(pOoo, 200) && pOoo.body?.added === 5, pOoo.status, j(pOoo.body));
    const tooEarly = await d.post(`/v1/trip/${tripA}/points`, { points: track(2, t0 - 60 * 60_000, 15, 21, -300) });
    rec("M", "points: batch 1 h before the first point (outside slack) → 400 rejected", is(tooEarly, 400) && tooEarly.body?.rejected === 2, tooEarly.status, j(tooEarly.body));
    const expected = 20 + 100 + 1 + 5;

    const det = await d.get(`/v1/trip/${tripA}`);
    const pts = det.body?.points ?? [];
    const sorted = pts.every((p: any, i: number) => i === 0 || p.timestamp >= pts[i - 1].timestamp);
    const seqs = pts.map((p: any) => p.seq).filter((x: any) => typeof x === "number").sort((a: number, b: number) => a - b);
    const seqOk = seqs.length === expected && seqs.every((s: number, i: number) => s === i + 1);
    rec("M", `detail: ${expected} points, time order, seq 1..N, latestSeq=N`, is(det, 200) && pts.length === expected && sorted && seqOk && det.body?.latestSeq === expected,
      det.status, `points ${pts.length} sorted ${sorted} seqOk ${seqOk} latestSeq ${det.body?.latestSeq} pointCount ${det.body?.trip?.pointCount}`);
    contract("M", "1.0 TripDetailResponse (recording manual trip)", tripDetail10(det.body));
    const since = await d.get(`/v1/trip/${tripA}`, { query: { sinceSeq: expected - 5 } });
    rec("M", "detail ?sinceSeq=N-5 → 5 points, latestSeq N", is(since, 200) && since.body?.points?.length === 5 && since.body?.latestSeq === expected, since.status, `${since.body?.points?.length}/${since.body?.latestSeq}`);
    const sinceBad = await d.get(`/v1/trip/${tripA}`, { query: { sinceSeq: "abc" } });
    const maxBad = await d.get(`/v1/trip/${tripA}`, { query: { maxPoints: 1 } });
    rec("M", "detail ?sinceSeq=abc / ?maxPoints=1 → 400", is(sinceBad, 400) && is(maxBad, 400), `${sinceBad.status}/${maxBad.status}`);
    const thin = await d.get(`/v1/trip/${tripA}`, { query: { maxPoints: 2 } });
    const tp = thin.body?.points ?? [];
    rec("M", "detail ?maxPoints=2 → first and last point", is(thin, 200) && tp.length === 2 && tp[0]?.timestamp === pts[0]?.timestamp && tp[1]?.timestamp === pts[pts.length - 1]?.timestamp, thin.status, `${tp.length}`);

    const end = await d.post(`/v1/trip/${tripA}/end`, {});
    rec("M", "end → 200 with totals", is(end, 200) && end.body?.pointCount === expected && end.body?.totalDistanceMeters > 0, end.status, j(end.body));
    contract("M", "1.0 TripEndResponse", checkShape(end.body, C10.tripEnd, "end"));
    const end2 = await d.post(`/v1/trip/${tripA}/end`, {});
    rec("M", "end again → 200 alreadyEnded, same totals", is(end2, 200) && end2.body?.alreadyEnded === true && end2.body?.totalDistanceMeters === end.body?.totalDistanceMeters, end2.status, j(end2.body));
    const late = await d.post(`/v1/trip/${tripA}/points`, { points: track(3, lastTs + 30_000, 15, 21, 121) });
    rec("M", "points after /end → 200 added 3 (late batch kept)", is(late, 200) && late.body?.added === 3, late.status, j(late.body));
    const det2 = await d.get(`/v1/trip/${tripA}`);
    const end3 = await d.post(`/v1/trip/${tripA}/end`, {});
    rec("M", "after late batch: detail pointCount +3, /end totals re-summed", det2.body?.trip?.pointCount === expected + 3 && det2.body?.points?.length === expected + 3 &&
      end3.body?.pointCount === expected + 3 && end3.body?.totalDistanceMeters >= end.body?.totalDistanceMeters, `${det2.status}/${end3.status}`,
      `detail ${det2.body?.trip?.pointCount}/${det2.body?.points?.length}, end ${end3.body?.pointCount} dist ${end.body?.totalDistanceMeters}→${end3.body?.totalDistanceMeters}`);
    const cancelEnded = await d.post(`/v1/trip/${tripA}/cancel`, {});
    rec("M", "cancel an ended trip → 409", is(cancelEnded, 409), cancelEnded.status, errOf(cancelEnded));
    const thin2 = await d.get(`/v1/trip/${tripA}`, { query: { maxPoints: 10 } });
    rec("M", "ended trip ?maxPoints=10 → ≤10 points, latestSeq = pointCount", is(thin2, 200) && (thin2.body?.points?.length ?? 99) <= 10 && thin2.body?.latestSeq === expected + 3, thin2.status, `${thin2.body?.points?.length}/${thin2.body?.latestSeq}`);
    contract("M", "1.0 TripDetailResponse (thinned ended trip)", tripDetail10(thin2.body));

    // list + filters
    const ls = await d.get("/v1/trip/list");
    const row = (ls.body?.trips ?? []).find((t: any) => t.id === tripA);
    rec("M", "own list has the trip (manual, completed, pointCount)", is(ls, 200) && row?.source === "manual" && row?.status === "completed" && row?.pointCount === expected + 3, ls.status, j(row && { source: row.source, status: row.status, pc: row.pointCount, tz: row.timeZone }));
    contract("M", "1.0 TripListResponse (own list, strict array)", tripList10(ls.body));
    const inWin = await d.get("/v1/trip/list", { query: { from: iso(T0 - 2 * 3600_000), to: iso(T0 + 3600_000) } });
    const outWin = await d.get("/v1/trip/list", { query: { from: iso(T0 + 3600_000), to: iso(T0 + 2 * 3600_000) } });
    rec("M", "list from/to: window with the trip has it, a later window doesn't", is(inWin, 200) && is(outWin, 200) &&
      (inWin.body?.trips ?? []).some((t: any) => t.id === tripA) && !(outWin.body?.trips ?? []).some((t: any) => t.id === tripA), `${inWin.status}/${outWin.status}`);
    const fl1 = await d.get("/v1/trip/list", { query: { from: iso(T0), to: iso(T0 - 1000) } });
    const fl2 = await d.get("/v1/trip/list", { query: { from: "yesterday" } });
    const fl3 = await d.get("/v1/trip/list", { query: { from: "2026-12-10T00:00:00" } });
    rec("M", "list: from ≥ to / garbage / no zone → 400", is(fl1, 400) && is(fl2, 400) && is(fl3, 400), `${fl1.status}/${fl2.status}/${fl3.status}`);
    const srcM = await d.get("/v1/trip/list", { query: { source: "manual" } });
    const srcA = await d.get("/v1/trip/list", { query: { source: "auto" } });
    rec("M", "list source=manual has it, source=auto doesn't", (srcM.body?.trips ?? []).some((t: any) => t.id === tripA) && !(srcA.body?.trips ?? []).some((t: any) => t.id === tripA) &&
      (srcA.body?.trips ?? []).every((t: any) => t.source === "auto"), `${srcM.status}/${srcA.status}`);
    const srcX = await d.get("/v1/trip/list", { query: { source: "bogus" } });
    rec("M", "list source=bogus (observe: ignored or 400)", is(srcX, 200, 400), srcX.status, srcX.status === 200 ? `ignored, ${srcX.body?.trips?.length} trips` : errOf(srcX));

    // GPX
    const gpx = await d.get(`/v1/trip/${tripA}/export`);
    const trk = (gpx.text.match(/<trkpt /g) ?? []).length;
    const gp = gpxProblems(gpx.text);
    rec("M", "GPX export: valid XML, GPX 1.1, one <trkpt> per point", is(gpx, 200) && gp.length === 0 && trk === expected + 3, gpx.status, `trkpt ${trk}; ${gp.join("; ") || "well-formed"}`);
    const gpxBad = await d.get(`/v1/trip/${tripA}/export`, { query: { maxPoints: 0 } });
    const gpxThin = await d.get(`/v1/trip/${tripA}/export`, { query: { maxPoints: 5 } });
    rec("M", "GPX ?maxPoints=0 → 400; ?maxPoints=5 → ≤5 trkpt", is(gpxBad, 400) && is(gpxThin, 200) && (gpxThin.text.match(/<trkpt /g) ?? []).length <= 5, `${gpxBad.status}/${gpxThin.status}`);

    // guardian + outsider
    const gls = await g.get("/v1/trip/list", { query: { userId: D } });
    rec("M", "guardian list shows the driver's manual trip", is(gls, 200) && (gls.body?.trips ?? []).some((t: any) => t.id === tripA), gls.status);
    contract("M", "1.0 TripListResponse (guardian list of driver, strict array)", tripList10(gls.body));
    const gdt = await g.get(`/v1/trip/${tripA}`);
    const gex = await g.get(`/v1/trip/${tripA}/export`);
    rec("M", "guardian detail + export → 200", is(gdt, 200) && is(gex, 200), `${gdt.status}/${gex.status}`);
    const gw = await Promise.all([
      g.post(`/v1/trip/${tripA}/points`, { points: track(1, lastTs + 120_000, 15, 21, 130) }),
      g.post(`/v1/trip/${tripA}/end`, {}),
      g.post(`/v1/trip/${tripA}/cancel`, {}),
      g.put(`/v1/trip/${tripA}/exit`, { parked: true }),
      g.delete(`/v1/trip/${tripA}`),
    ]);
    rec("M", "guardian can't write the driver's trip (points/end/cancel/exit/delete → 404)", gw.every((r) => is(r, 404)), gw.map((r) => r.status).join("/"));
    const ow = await Promise.all([
      o.get("/v1/trip/list", { query: { userId: D } }), o.get(`/v1/trip/${tripA}`), o.get(`/v1/trip/${tripA}/export`),
    ]);
    rec("M", "outsider list/detail/export → 403", ow.every((r) => is(r, 403)), ow.map((r) => r.status).join("/"), ow.some((r) => r.status < 400) ? "LEAK" : undefined);

    // cancel flow
    const st2 = await d.post("/v1/trip/start", {});
    const tripC: string | undefined = st2.body?.tripId;
    if (tripC) created.manual.add(tripC);
    await d.post(`/v1/trip/${tripC}/points`, { points: track(2, T0 - 60_000, 15, 21) });
    const c1 = await d.post(`/v1/trip/${tripC}/cancel`, {});
    const c2 = await d.post(`/v1/trip/${tripC}/cancel`, {});
    rec("M", "cancel recording trip → 200; again → 200", is(c1, 200) && is(c2, 200), `${c1.status}/${c2.status}`);
    const cp = await d.post(`/v1/trip/${tripC}/points`, { points: track(1, T0, 15, 21, 2) });
    const ce = await d.post(`/v1/trip/${tripC}/end`, {});
    rec("M", "cancelled trip: points → 409, end → 409", is(cp, 409) && is(ce, 409), `${cp.status}/${ce.status}`);
    const cgd = await g.get(`/v1/trip/${tripC}`);
    const cod = await d.get(`/v1/trip/${tripC}`);
    const clist = await d.get("/v1/trip/list");
    rec("M", "cancelled: guardian detail 403, owner 200 cancelled, not in list", is(cgd, 403) && is(cod, 200) && cod.body?.trip?.status === "cancelled" &&
      !(clist.body?.trips ?? []).some((t: any) => t.id === tripC), `${cgd.status}/${cod.status}/${cod.body?.trip?.status}`);
    contract("M", "1.0 TripDetailResponse (cancelled trip, owner)", tripDetail10(cod.body));

    // out-of-order vs in-order: same points, same totals
    const pts20 = track(20, T0 - 30 * 60_000, 15, 21, 300);
    const sIn = await d.post("/v1/trip/start", {}); const tIn = sIn.body?.tripId; if (tIn) created.manual.add(tIn);
    const sOut = await d.post("/v1/trip/start", {}); const tOut = sOut.body?.tripId; if (tOut) created.manual.add(tOut);
    await d.post(`/v1/trip/${tIn}/points`, { points: pts20 });
    const ooA = await d.post(`/v1/trip/${tOut}/points`, { points: pts20.slice(10) });
    const ooB = await d.post(`/v1/trip/${tOut}/points`, { points: pts20.slice(0, 10) });
    const eIn = await d.post(`/v1/trip/${tIn}/end`, {});
    const eOut = await d.post(`/v1/trip/${tOut}/end`, {});
    rec("M", "out-of-order upload ends with the same totals as in-order", is(ooA, 200) && is(ooB, 200) && ooB.body?.added === 10 &&
      eIn.body?.totalDistanceMeters === eOut.body?.totalDistanceMeters && eIn.body?.durationSeconds === eOut.body?.durationSeconds && eIn.body?.pointCount === eOut.body?.pointCount,
      `${eIn.status}/${eOut.status}`, `in ${eIn.body?.totalDistanceMeters}m/${eIn.body?.durationSeconds}s/${eIn.body?.pointCount} out ${eOut.body?.totalDistanceMeters}m/${eOut.body?.durationSeconds}s/${eOut.body?.pointCount}`);
    const gOut = await d.get(`/v1/trip/${tOut}/export`);
    rec("M", "GPX of out-of-order trip: points in time order", gpxProblems(gOut.text).length === 0, gOut.status, gpxProblems(gOut.text).join("; ") || undefined);

    // far-future first batch (phone clock): observe
    const sF = await d.post("/v1/trip/start", {}); const tF = sF.body?.tripId; if (tF) created.manual.add(tF);
    const fut = await d.post(`/v1/trip/${tF}/points`, { points: track(3, T0 + 30 * 86400_000, 15, 21) });
    rec("M", "first batch dated +30 days (observe: accepted?)", true, fut.status, j(fut.body));
    const eF = await d.post(`/v1/trip/${tF}/end`, {});
    rec("M", "  …its /end totals (observe duration)", true, eF.status, j({ d: eF.body?.durationSeconds, n: eF.body?.pointCount }));

    // unknown trip
    const nx = "synthta-nonexistent-trip";
    const unk = await Promise.all([d.get(`/v1/trip/${nx}`), d.post(`/v1/trip/${nx}/points`, { points: track(1, T0, 15, 21) }), d.post(`/v1/trip/${nx}/end`, {}), d.delete(`/v1/trip/${nx}`), d.get(`/v1/trip/${nx}/export`)]);
    rec("M", "unknown trip: detail/points/end/delete/export → 404", unk.every((r) => is(r, 404)), unk.map((r) => r.status).join("/"));

    // ================================================================== A automatic rides
    const sA = await d.get("/v1/trip/auto/settings");
    if (sA.body?.enabled !== true || sA.body?.shareWithGuardians !== true) {
      const fx = await putSettings({ enabled: true, shareWithGuardians: true });
      rec("A", "pre: driver needed enabled+shared (set)", is(fx, 200), fx.status);
    }
    const v1 = await d.put("/v1/trip/auto/settings", { shareWithGuardians: true });
    const v2 = await d.put("/v1/trip/auto/settings", { enabled: true, shareWithGuardians: true, recordPlaces: "yes" });
    const v3 = await d.put("/v1/trip/auto/settings", { enabled: true, shareWithGuardians: true, consentVersion: "x".repeat(25) });
    rec("A", "settings PUT: missing enabled / recordPlaces 'yes' / long consentVersion → 400", is(v1, 400) && is(v2, 400) && is(v3, 400), `${v1.status}/${v2.status}/${v3.status}`);

    const cid1 = `${TAG}-r1`;
    const r1 = ride(cid1, Date.now());
    const up1 = await d.post("/v1/trip/auto", r1);
    const auto1 = `auto_${cid1}`;
    if (is(up1, 201, 200)) created.auto.add(auto1);
    rec("A", "upload ride → 201 created", is(up1, 201) && up1.body?.tripId === auto1 && up1.body?.created === true, up1.status, up1.ok ? undefined : errOf(up1));
    contract("A", "1.1 AutoTripUploadResponse", checkShape(up1.body, C11.upload, "upload"));
    const up1b = await d.post("/v1/trip/auto", r1);
    rec("A", "same ride again → 200 created:false", is(up1b, 200) && up1b.body?.created === false, up1b.status);

    const bad: Array<[string, any]> = [
      ["clientTripId too short", ride("abc1234", Date.now())],
      ["clientTripId with _", ride(`${TAG}_bad`, Date.now())],
      ["endTime before startTime", ride(`${TAG}-b1`, Date.now(), { endTime: iso(Date.now() - 3600_000 * 5) })],
      ["precision 'exact'", ride(`${TAG}-b2`, Date.now(), {}, { precision: "exact" })],
      ["confidence 'medium'", ride(`${TAG}-b3`, Date.now(), {}, { confidence: "medium" })],
      ["451 points", ride(`${TAG}-b4`, Date.now(), { points: track(451, Date.now() - 3600_000, 5, 60, 0, "automotive") })],
      ["start latitude 100", ride(`${TAG}-b5`, Date.now(), { start: { latitude: 100, longitude: 121, accuracy: 5 } })],
      ["exit missing", ride(`${TAG}-b6`, Date.now(), { exit: undefined })],
      ["startTime without zone", ride(`${TAG}-b7`, Date.now(), { startTime: "2026-12-10T08:00:00" })],
      ["likelyOwnVehicle 'yes'", ride(`${TAG}-b8`, Date.now(), {}, { likelyOwnVehicle: "yes" })],
      ["51 segments", ride(`${TAG}-b9`, Date.now(), { segments: Array.from({ length: 51 }, () => ({ startTime: iso(Date.now() - 60_000), endTime: iso(Date.now()), transportMode: "automotive" })) })],
      ["totalDistanceMeters -5", ride(`${TAG}-ba`, Date.now(), { totalDistanceMeters: -5 })],
      ["a point with latitude 95", ride(`${TAG}-bb`, Date.now(), { points: [{ latitude: 95, longitude: 121, timestamp: iso(Date.now()) }] })],
      ["exit placeName a number", ride(`${TAG}-bc`, Date.now(), {}, { placeName: 42 })],
    ];
    const badRes: string[] = [];
    for (const [label, body] of bad) {
      const r = await d.post("/v1/trip/auto", body);
      if (is(r, 201, 200)) created.auto.add(`auto_${body.clientTripId}`);
      if (!is(r, 400)) badRes.push(`${label}→${r.status}`);
    }
    rec("A", `upload validation: ${bad.length} malformed rides → 400`, badRes.length === 0, badRes.length ? "MIXED" : 400, badRes.join(", ") || undefined);

    const le = await g.get("/v1/trip/last-exit", { query: { userId: D } });
    const ex = le.body?.exit;
    rec("A", "guardian last-exit = the ride's exit", is(le, 200) && ex?.tripId === auto1 && ex?.latitude === r1.exit.latitude && ex?.longitude === r1.exit.longitude && ex?.precision === "precise" && ex?.placeName === "Bot ride end",
      le.status, j(ex && { tripId: ex.tripId, prec: ex.precision, conf: ex.confidence, parked: ex.parked }));
    contract("A", "1.1 LastExitResponse.exit (VehicleExit)", ex ? checkShape(ex, C11.vehicleExit, "exit") : ["exit null"]);
    const leOwn = await d.get("/v1/trip/last-exit");
    rec("A", "driver's own last-exit (no userId) → same ride", is(leOwn, 200) && leOwn.body?.exit?.tripId === auto1, leOwn.status);

    const gla = await g.get("/v1/trip/list", { query: { userId: D, source: "auto" } });
    const arow = (gla.body?.trips ?? []).find((t: any) => t.id === auto1);
    rec("A", "guardian list source=auto has the ride with exit, pointCount 60, transportMode automotive", is(gla, 200) && arow?.source === "auto" && !!arow?.exit && arow?.pointCount === 60 && arow?.transportMode === "automotive",
      gla.status, j(arow && { pc: arow.pointCount, mode: arow.primaryTransportMode, tm: arow.transportMode, dist: arow.totalDistanceMeters, dur: arow.durationSeconds }));
    const glAll = await g.get("/v1/trip/list", { query: { userId: D } });
    rec("A", "guardian list (no source, what 1.0 calls) has manual + auto", (glAll.body?.trips ?? []).some((t: any) => t.id === auto1) && (glAll.body?.trips ?? []).some((t: any) => t.id === tripA), glAll.status);
    contract("A", "1.0 TripListResponse with an auto ride in it (strict array)", tripList10(glAll.body));
    const glMan = await g.get("/v1/trip/list", { query: { userId: D, source: "manual" } });
    rec("A", "guardian list source=manual excludes the ride", is(glMan, 200) && !(glMan.body?.trips ?? []).some((t: any) => t.id === auto1), glMan.status);
    const winA = await g.get("/v1/trip/list", { query: { userId: D, source: "auto", from: iso(T0 - 3600_000), to: iso(Date.now() + 60_000) } });
    rec("A", "guardian list source=auto&from&to (1.1 day view) has the ride", is(winA, 200) && (winA.body?.trips ?? []).some((t: any) => t.id === auto1), winA.status, winA.ok ? undefined : errOf(winA));
    const gda = await g.get(`/v1/trip/${auto1}`);
    rec("A", "guardian ride detail: 60 points, start + exit, 1 segment", is(gda, 200) && gda.body?.points?.length === 60 && !!gda.body?.trip?.start && !!gda.body?.trip?.exit && gda.body?.segments?.length === 1, gda.status);
    contract("A", "1.0 TripDetailResponse (auto ride)", tripDetail10(gda.body));
    contract("A", "1.1 RideEndpoint (trip.start)", checkShape(gda.body?.trip?.start, C11.rideEndpoint, "start"));
    const gxa = await g.get(`/v1/trip/${auto1}/export`);
    const gxp = gpxProblems(gxa.text);
    rec("A", "ride GPX: automotive, vehicle_exit waypoint, 60 trkpt, valid", is(gxa, 200) && gxa.text.includes("<type>automotive</type>") && gxa.text.includes("<type>vehicle_exit</type>") &&
      (gxa.text.match(/<trkpt /g) ?? []).length === 60 && gxp.length === 0, gxa.status, gxp.join("; ") || undefined);

    // exit PUT
    const pk = await d.put(`/v1/trip/${auto1}/exit`, { parked: true, placeName: "Bot garage & lot <B2>" });
    const le2 = await g.get("/v1/trip/last-exit", { query: { userId: D } });
    rec("A", "PUT exit parked+placeName → guardian sees parked & name", is(pk, 200) && le2.body?.exit?.parked === true && le2.body?.exit?.placeName === "Bot garage & lot <B2>", `${pk.status}/${le2.status}`, j(le2.body?.exit?.placeName));
    contract("A", "1.1 SuccessResponse (exit PUT)", checkShape(pk.body, C11.success, "exit"));
    const gxa2 = await g.get(`/v1/trip/${auto1}/export`);
    rec("A", "GPX with '&' and '<' in the exit name stays valid XML", gpxProblems(gxa2.text).length === 0, gxa2.status, gpxProblems(gxa2.text).join("; ") || undefined);
    const pkBad = await Promise.all([
      d.put(`/v1/trip/${auto1}/exit`, { parked: "yes" }), d.put(`/v1/trip/${auto1}/exit`, { placeName: 123 }),
      d.put(`/v1/trip/${tripA}/exit`, { parked: true }),
    ]);
    rec("A", "PUT exit: parked 'yes' / placeName 123 / manual trip → 400", pkBad.every((r) => is(r, 400)), pkBad.map((r) => r.status).join("/"));
    const pkOther = await Promise.all([g.put(`/v1/trip/${auto1}/exit`, { parked: false }), o.put(`/v1/trip/${auto1}/exit`, { parked: false }), d.put(`/v1/trip/auto_${TAG}-nope/exit`, { parked: true })]);
    rec("A", "PUT exit by guardian / outsider / unknown ride → 404", pkOther.every((r) => is(r, 404)), pkOther.map((r) => r.status).join("/"));
    const unpk = await d.put(`/v1/trip/${auto1}/exit`, { parked: false });
    const le3 = await g.get("/v1/trip/last-exit", { query: { userId: D } });
    rec("A", "PUT exit parked:false → guardian sees parked false", is(unpk, 200) && le3.body?.exit?.parked === false, `${unpk.status}/${le3.status}`);

    // share off
    const off = await putSettings({ enabled: true, shareWithGuardians: false });
    const hid = await Promise.all([
      g.get("/v1/trip/last-exit", { query: { userId: D } }), g.get(`/v1/trip/${auto1}`), g.get(`/v1/trip/${auto1}/export`),
      g.get("/v1/places/visits", { query: { userId: D } }),
    ]);
    const sh0 = await g.get("/v1/trip/auto/settings", { query: { userId: D } });
    const lOff = await g.get("/v1/trip/list", { query: { userId: D } });
    rec("A", "share off: guardian last-exit/detail/export/places → 403", is(off, 200) && hid.every((r) => is(r, 403)), hid.map((r) => r.status).join("/"), hid.some((r) => r.status < 400) ? "LEAK" : undefined);
    rec("A", "share off: guardian list has no rides but keeps manual trips; shared:false", is(lOff, 200) && !(lOff.body?.trips ?? []).some((t: any) => t.source === "auto") &&
      (lOff.body?.trips ?? []).some((t: any) => t.id === tripA) && sh0.body?.shared === false, `${lOff.status}/${sh0.status}`, j(sh0.body));
    contract("A", "1.1 AutoTripSharedResponse", checkShape(sh0.body, C11.shared, "shared"));
    const on = await putSettings({ enabled: true, shareWithGuardians: true });
    const sh1 = await g.get("/v1/trip/auto/settings", { query: { userId: D } });
    const leOn = await g.get("/v1/trip/last-exit", { query: { userId: D } });
    rec("A", "share on again: shared:true, last-exit back", is(on, 200) && sh1.body?.shared === true && leOn.body?.exit?.tripId === auto1, `${on.status}/${sh1.status}/${leOn.status}`);

    // enabled off (share flag kept)
    const dis = await putSettings({ enabled: false, shareWithGuardians: true });
    const upOff = await d.post("/v1/trip/auto", ride(`${TAG}-r9`, Date.now()));
    if (is(upOff, 201)) created.auto.add(`auto_${TAG}-r9`);
    const retryOff = await d.post("/v1/trip/auto", r1);
    rec("A", "enabled off: new ride → 403, retry of a saved ride → 200 created:false", is(dis, 200) && is(upOff, 403) && is(retryOff, 200) && retryOff.body?.created === false, `${dis.status}/${upOff.status}/${retryOff.status}`);
    const shOff = await g.get("/v1/trip/auto/settings", { query: { userId: D } });
    const leOff = await g.get("/v1/trip/last-exit", { query: { userId: D } });
    const lsOff = await g.get("/v1/trip/list", { query: { userId: D, source: "auto" } });
    // design question (movementAccess.sharesAutoTrips ignores `enabled`; trip.ts:64 adds it): observed, not failed
    rec("A", "enabled off (share flag on): guardian shared flag vs last-exit/list (observe consistency)",
      is(shOff, 200) && is(leOff, 200, 403), `${shOff.status}/${leOff.status}/${lsOff.status}`,
      `shared=${shOff.body?.shared} lastExit=${leOff.body?.exit ? "visible" : leOff.status} rides=${(lsOff.body?.trips ?? []).length}`);
    const en = await putSettings({ enabled: true, shareWithGuardians: true });
    rec("A", "enabled on again", is(en, 200), en.status);

    // exit time far in the future
    const cidF = `${TAG}-rf`;
    const rF = ride(cidF, Date.now(), {}, { time: iso(Date.now() + 30 * 86400_000) });
    const upF = await d.post("/v1/trip/auto", rF);
    if (is(upF, 201, 200)) created.auto.add(`auto_${cidF}`);
    let leF: ApiResponse | undefined;
    if (is(upF, 201)) leF = await g.get("/v1/trip/last-exit", { query: { userId: D } });
    rec("A", "ride with exit.time +30 days (observe: accepted? becomes last exit?)", true, upF.status,
      `upload ${upF.status}; lastExit=${leF?.body?.exit?.tripId === `auto_${cidF}` ? "the future one, time " + leF?.body?.exit?.time : leF?.body?.exit?.tripId ?? "-"}`);
    if (is(upF, 201)) { const dl = await d.delete(`/v1/trip/auto_${cidF}`); if (is(dl, 200)) created.auto.delete(`auto_${cidF}`); }

    // collision + outsider + request
    const coll = await g.post("/v1/trip/auto", r1);
    rec("A", "another account uploading the same clientTripId → 409", is(coll, 409), coll.status, errOf(coll));
    const oa = await Promise.all([
      o.get("/v1/trip/last-exit", { query: { userId: D } }), o.get("/v1/trip/auto/settings", { query: { userId: D } }),
      o.get(`/v1/trip/${auto1}`), o.post("/v1/trip/auto/request", { personId: D }),
    ]);
    rec("A", "outsider last-exit / settings?userId / ride detail / auto request → 403", oa.every((r) => is(r, 403)), oa.map((r) => r.status).join("/"), oa.some((r) => r.status < 400) ? "LEAK" : undefined);
    const rqBad = await Promise.all([g.post("/v1/trip/auto/request", {}), g.post("/v1/trip/auto/request", { personId: G })]);
    rec("A", "auto request: no personId / self → 400", rqBad.every((r) => is(r, 400)), rqBad.map((r) => r.status).join("/"));
    const askAt = Date.now();
    const rq = await g.post("/v1/trip/auto/request", { personId: D });
    rec("A", "guardian asks driver to turn on auto trips → 200 or 429 (weekly)", is(rq, 200, 429), rq.status, rq.status === 429 ? `retryAfterDays ${rq.body?.retryAfterDays}` : j(rq.body));
    if (is(rq, 200)) {
      await sleep(2500);
      const dib = await d.get("/v1/synthetic/inbox", { query: { since: iso(askAt - 1000), limit: 50 } });
      rec("A", "driver inbox got auto_trip_request", (dib.body?.items ?? []).some((i: any) => i.data?.action === "auto_trip_request"), dib.status);
    }
    const leG = await g.get("/v1/trip/last-exit");
    rec("A", "guardian's own last-exit (no rides) → 200 exit null", is(leG, 200) && leG.body?.exit === null, leG.status);

    // ================================================================== P places
    const sP = await d.get("/v1/trip/auto/settings");
    if (sP.body?.recordPlaces !== false) { const r = await putSettings({ enabled: true, shareWithGuardians: true, recordPlaces: false }); rec("P", "pre: places switched off for the 403 check", is(r, 200), r.status); }
    const vOff = await d.post("/v1/places/visits", { visits: [{ clientVisitId: `${TAG}-v0`, arrivalTime: iso(T0 - 3600_000), latitude: 31.23, longitude: 121.47, accuracy: 20 }] });
    rec("P", "places off → upload 403", is(vOff, 403), vOff.status, errOf(vOff));
    if (is(vOff, 200)) created.visits.add(`${D}_${TAG}-v0`);
    const pOn = await putSettings({ enabled: true, shareWithGuardians: true, recordPlaces: true });
    rec("P", "places on", is(pOn, 200) && pOn.body?.recordPlaces === true, pOn.status);
    const vv = (id: string, over: Record<string, unknown> = {}) => ({ clientVisitId: `${TAG}-${id}`, arrivalTime: iso(T0 - 3 * 3600_000), latitude: 31.2304, longitude: 121.4737, accuracy: 25, ...over });
    const vBad = await Promise.all([
      d.post("/v1/places/visits", { visits: [] }),
      d.post("/v1/places/visits", { visits: Array.from({ length: 51 }, (_, i) => vv(`x${String(i).padStart(4, "0")}`)) }),
      d.post("/v1/places/visits", { visits: [vv("v", { clientVisitId: "abc" })] }),
      d.post("/v1/places/visits", { visits: [vv("vbad01", { departureTime: iso(T0 - 4 * 3600_000) })] }),
      d.post("/v1/places/visits", { visits: [vv("vbad02", { latitude: 91 })] }),
      d.post("/v1/places/visits", { visits: [vv("vbad03", { arrivalTime: "2026-12-10T08:00:00" })] }),
      d.post("/v1/places/visits", { visits: [vv("vbad04", { placeName: 7 })] }),
    ]);
    rec("P", "visit validation: [] / 51 / short id / departure<arrival / lat 91 / no zone / name 7 → 400", vBad.every((r) => is(r, 400)), vBad.map((r) => r.status).join("/"));
    const V1 = vv("v1", { departureTime: iso(T0 - 2 * 3600_000), placeName: "Bot cafe", address: "1 Synth Rd" });
    const V2 = vv("v2", { arrivalTime: iso(T0 - 3600_000), latitude: 31.24, longitude: 121.48, placeName: "Bot gym" });
    const up = await d.post("/v1/places/visits", { visits: [V1, V2] });
    const id1 = `${D}_${TAG}-v1`, id2 = `${D}_${TAG}-v2`;
    if (is(up, 200)) { created.visits.add(id1); created.visits.add(id2); }
    rec("P", "upload 2 visits → saved 2", is(up, 200) && up.body?.saved === 2, up.status, j(up.body));
    const own = await d.get("/v1/places/visits", { query: { from: iso(T0 - 86400_000), to: iso(Date.now() + 60_000) } });
    const ov = own.body?.visits ?? [];
    const i1 = ov.findIndex((v: any) => v.id === id1), i2 = ov.findIndex((v: any) => v.id === id2);
    rec("P", "own list: both, newest first", is(own, 200) && i1 >= 0 && i2 >= 0 && i2 < i1, own.status, `idx v1 ${i1} v2 ${i2}`);
    contract("P", "1.1 PlaceVisitsResponse", ov.flatMap((v: any, i: number) => checkShape(v, C11.placeVisit, `visits[${i}]`)));
    const gv = await g.get("/v1/places/visits", { query: { userId: D } });
    rec("P", "guardian (shared) sees both visits", is(gv, 200) && [id1, id2].every((id) => (gv.body?.visits ?? []).some((v: any) => v.id === id)), gv.status);
    const hide = await d.put(`/v1/places/visits/${id1}`, { hidden: true });
    const gv2 = await g.get("/v1/places/visits", { query: { userId: D } });
    const own2 = await d.get("/v1/places/visits");
    rec("P", "hide v1: guardian no longer sees it; owner sees hidden:true", is(hide, 200) && !(gv2.body?.visits ?? []).some((v: any) => v.id === id1) &&
      (own2.body?.visits ?? []).find((v: any) => v.id === id1)?.hidden === true, `${hide.status}/${gv2.status}`);
    const ren = await d.put(`/v1/places/visits/${id2}`, { placeName: "Bot renamed" });
    const reup = await d.post("/v1/places/visits", { visits: [{ ...V2, placeName: "Phone guess", departureTime: iso(T0 - 1800_000) }] });
    const reup2 = await d.post("/v1/places/visits", { visits: [{ ...V2, placeName: null }] });
    const own3 = await d.get("/v1/places/visits");
    const r2 = (own3.body?.visits ?? []).find((v: any) => v.id === id2);
    rec("P", "rename wins over phone's name; departure kept when arrival re-sent", is(ren, 200) && is(reup, 200) && is(reup2, 200) && r2?.placeName === "Bot renamed" && r2?.departureTime === iso(T0 - 1800_000),
      own3.status, j(r2 && { name: r2.placeName, dep: r2.departureTime }));
    const pvBad = await Promise.all([
      d.put(`/v1/places/visits/${id1}`, { hidden: "x" }), d.put(`/v1/places/visits/${id1}`, { placeName: 5 }),
      d.get("/v1/places/visits", { query: { limit: 0 } }), d.get("/v1/places/visits", { query: { limit: "abc" } }),
      d.get("/v1/places/visits", { query: { from: iso(T0), to: iso(T0 - 1000) } }), d.get("/v1/places/visits", { query: { to: "garbage" } }),
    ]);
    rec("P", "visit PUT/list validation → 400", pvBad.every((r) => is(r, 400)), pvBad.map((r) => r.status).join("/"));
    const pvOther = await Promise.all([g.put(`/v1/places/visits/${id2}`, { hidden: true }), g.delete(`/v1/places/visits/${id2}`), o.delete(`/v1/places/visits/${id2}`)]);
    rec("P", "guardian/outsider PUT/DELETE driver's visit → 404", pvOther.every((r) => is(r, 404)), pvOther.map((r) => r.status).join("/"));
    const ovl = await o.get("/v1/places/visits", { query: { userId: D } });
    rec("P", "outsider list driver's visits → 403", is(ovl, 403), ovl.status, ovl.status < 400 ? "LEAK" : undefined);

    // ================================================================== I itinerary
    const itBody = { type: "train", carrierCode: "G", flightNumber: "7001", departureCity: "Bot Shanghai", arrivalCity: "Bot Hangzhou", departureTime: iso(Date.now() + 2 * 3600_000), arrivalTime: iso(Date.now() + 3 * 3600_000), note: "synthetic" };
    const itc = await d.post("/v1/itinerary", itBody);
    const itId: string | undefined = itc.body?.id;
    if (itId) created.itins.add(itId);
    rec("I", "driver adds an itinerary → 201", is(itc, 201) && !!itId, itc.status, itc.ok ? undefined : errOf(itc));
    contract("I", "1.0 ItineraryCreateResponse", checkShape(itc.body, C10.itinCreate, "create"));
    const itg = await g.get("/v1/itinerary");
    const itRow = (Array.isArray(itg.body) ? itg.body : []).find((x: any) => x.id === itId);
    rec("I", "guardian sees it (userId, displayName)", is(itg, 200) && itRow?.userId === D && !!itRow?.displayName, itg.status);
    contract("I", "1.0 [ItineraryItem] (guardian list)", (Array.isArray(itg.body) ? itg.body : []).flatMap((x: any, i: number) => checkShape(x, C10.itinItem, `[${i}]`)));
    const ito = await o.get("/v1/itinerary");
    rec("I", "outsider's list doesn't include it", is(ito, 200) && !(Array.isArray(ito.body) ? ito.body : []).some((x: any) => x.id === itId), ito.status);
    const itBad1 = await d.post("/v1/itinerary", { ...itBody, departureCity: undefined });
    rec("I", "missing departureCity → 400", is(itBad1, 400), itBad1.status);
    const itBad2 = await d.post("/v1/itinerary", { ...itBody, departureTime: "not-a-date" });
    if (itBad2.body?.id) created.itins.add(itBad2.body.id);
    rec("I", "departureTime 'not-a-date' → 400", is(itBad2, 400), itBad2.status, errOf(itBad2));
    const itBad3 = await d.post("/v1/itinerary", { ...itBody, arrivalTime: "garbage" });
    if (itBad3.body?.id) created.itins.add(itBad3.body.id);
    rec("I", "arrivalTime 'garbage' → 400", is(itBad3, 400), itBad3.status, errOf(itBad3));
    const itBad4 = await d.post("/v1/itinerary", { ...itBody, type: "rocket", departureCity: { x: 1 } });
    if (itBad4.body?.id) created.itins.add(itBad4.body.id);
    rec("I", "type 'rocket' + departureCity an object → 400", is(itBad4, 400), itBad4.status, itBad4.ok ? "accepted" : errOf(itBad4));
    if (itBad4.body?.id) {
      const itg2 = await g.get("/v1/itinerary");
      contract("I", "1.0 [ItineraryItem] after a non-string city was accepted", (Array.isArray(itg2.body) ? itg2.body : []).flatMap((x: any, i: number) => checkShape(x, C10.itinItem, `[${i}]`)));
    }
    const itDel = await Promise.all([g.delete(`/v1/itinerary/${itId}`), o.delete(`/v1/itinerary/${itId}`)]);
    rec("I", "guardian / outsider delete driver's itinerary → 403", itDel.every((r) => is(r, 403)), itDel.map((r) => r.status).join("/"));

    // ================================================================== R arrival report
    const arrAt = Date.now();
    const cidR = `${TAG}-a1`;
    const ar = await d.post("/v1/arrival-report", { latitude: 31.2310, longitude: 121.4750, placeName: "Bot office", clientId: cidR });
    rec("R", "arrival report → 201, 1 guardian, notified 1", is(ar, 201) && ar.body?.guardians === 1 && ar.body?.notified === 1, ar.status, j(ar.body));
    contract("R", "1.0 ArrivalReportResponse", checkShape(ar.body, C10.arrivalResp, "arrival"));
    const ar2 = await d.post("/v1/arrival-report", { latitude: 31.2310, longitude: 121.4750, placeName: "Bot office", clientId: cidR });
    rec("R", "same clientId again → 200 duplicate, same reportId", is(ar2, 200) && ar2.body?.duplicate === true && ar2.body?.reportId === ar.body?.reportId, ar2.status, j(ar2.body));
    const arBad = await Promise.all([
      d.post("/v1/arrival-report", { clientId: "a b" }), d.post("/v1/arrival-report", { arrivedAt: "garbage" }),
    ]);
    rec("R", "bad clientId / arrivedAt garbage → 400", arBad.every((r) => is(r, 400)), arBad.map((r) => r.status).join("/"));
    const nz = new Date(Date.now() - 10 * 60_000).toISOString().slice(0, 19);
    const arNz = await d.post("/v1/arrival-report", { latitude: 31.2311, longitude: 121.4751, placeName: "Bot nozone", clientId: `${TAG}-a9`, arrivedAt: nz });
    rec("R", "arrivedAt without a zone (other routes → 400; observe)", is(arNz, 400), arNz.status, arNz.ok ? "accepted (read in server zone)" : errOf(arNz));
    const rec1 = await g.get("/v1/arrival-report/recent");
    const rr = (Array.isArray(rec1.body) ? rec1.body : []).find((x: any) => x.id === ar.body?.reportId);
    rec("R", "guardian /recent has it with place + coordinates", is(rec1, 200) && rr?.placeName === "Bot office" && rr?.latitude === 31.2310, rec1.status, j(rr && { place: rr.placeName, lat: rr.latitude }));
    contract("R", "1.0 [RecentArrivalReport]", (Array.isArray(rec1.body) ? rec1.body : []).flatMap((x: any, i: number) => checkShape(x, C10.recentArrival, `[${i}]`)));
    const reco = await o.get("/v1/arrival-report/recent");
    rec("R", "outsider /recent doesn't have it", is(reco, 200) && !(Array.isArray(reco.body) ? reco.body : []).some((x: any) => x.userId === D), reco.status);
    await sleep(2000);
    const gib = await g.get("/v1/synthetic/inbox", { query: { since: iso(arrAt - 1000), limit: 50 } });
    const arrPush = (gib.body?.items ?? []).filter((i: any) => i.data?.action === "arrival_report" && i.data?.reportId === ar.body?.reportId);
    rec("R", "guardian inbox: exactly one arrival_report push (dup not re-sent)", arrPush.length === 1, gib.status, `${arrPush.length} pushes`);

    // ================================================================== S shared trip + pause
    const sBad = await Promise.all([
      d.post("/v1/trip/start", { shareWithGuardians: true }),
      d.post("/v1/trip/start", { destination: { name: "X" }, eta: iso(Date.now() + 8 * 86400_000) }),
      d.post("/v1/trip/start", { destination: { name: "X" }, mode: "plane" }),
      d.post("/v1/trip/start", { destination: { name: "X", latitude: 95, longitude: 0 } }),
      d.post("/v1/trip/start", { destination: { name: "X" }, shareWithGuardians: "yes" }),
    ]);
    for (const r of sBad) if (r.body?.tripId) created.manual.add(r.body.tripId);
    rec("S", "start validation: share w/o destination / eta +8d / mode plane / lat 95 / share 'yes' → 400", sBad.every((r) => is(r, 400)), sBad.map((r) => r.status).join("/"));
    const sAt = Date.now();
    const ss = await d.post("/v1/trip/start", { destination: { name: "Bot next stop", address: "9 Synth Ave", latitude: 31.2400, longitude: 121.4900 }, eta: iso(Date.now() + 30 * 60_000), mode: "drive", shareWithGuardians: true });
    const tripS: string | undefined = ss.body?.tripId;
    if (tripS) created.manual.add(tripS);
    rec("S", "start shared next-stop trip → 201, guardiansNotified 1", is(ss, 201) && ss.body?.guardiansNotified === 1, ss.status, j(ss.body));
    const w1 = await g.get(`/v1/guardian/watch/${D}`);
    const at1 = w1.body?.activeTrip;
    rec("S", "guardian watch: activeTrip with name + coordinates", is(w1, 200) && at1?.tripId === tripS && at1?.destinationName === "Bot next stop" && at1?.latitude === 31.24, w1.status, j(at1 && { name: at1.destinationName, lat: at1.latitude, mode: at1.mode }));
    contract("S", "1.1 GuardianWatch.SharedTrip", checkShape(at1, C11.sharedTrip, "activeTrip"));
    await d.post(`/v1/trip/${tripS}/points`, { points: track(3, Date.now() - 30_000, 10, 50, 0, "automotive") });
    const gls2 = await g.get("/v1/trip/list", { query: { userId: D } });
    const sRow = (gls2.body?.trips ?? []).find((t: any) => t.id === tripS);
    rec("S", "guardian list: the trip with destination name/address, no coordinates", !!sRow && sRow.destination?.name === "Bot next stop" && sRow.destination?.latitude === undefined, gls2.status, j(sRow?.destination));

    // pause
    const pzOther = await d.post("/v1/location/pause", { userId: G, paused: true });
    rec("S", "pause for another user → 403", is(pzOther, 403), pzOther.status);
    const pz = await d.post("/v1/location/pause", { userId: D, paused: true, expiresAt: iso(Date.now() + 10 * 60_000) });
    pausedByMe = is(pz, 200);
    rec("S", "driver pauses location (10 min) → 200 pausedUntil", is(pz, 200) && !!pz.body?.pausedUntil, pz.status, j(pz.body));
    const w2 = await g.get(`/v1/guardian/watch/${D}`);
    const at2 = w2.body?.activeTrip;
    rec("S", "paused: watch keeps trip name, drops coordinates", is(w2, 200) && at2?.destinationName === "Bot next stop" && at2?.latitude === undefined && at2?.longitude === undefined, w2.status, j(at2 && { name: at2.destinationName, lat: at2.latitude ?? null }));
    const pzr = await Promise.all([
      g.get("/v1/trip/list", { query: { userId: D } }), g.get(`/v1/trip/${tripS}`), g.get(`/v1/trip/${tripS}/export`),
      g.get("/v1/trip/last-exit", { query: { userId: D } }), g.get("/v1/places/visits", { query: { userId: D } }),
    ]);
    rec("S", "paused: guardian list/detail/export/last-exit/places → 403", pzr.every((r) => is(r, 403)), pzr.map((r) => r.status).join("/"), pzr.some((r) => r.status < 400) ? "LEAK" : undefined);
    const shP = await g.get("/v1/trip/auto/settings", { query: { userId: D } });
    rec("S", "paused: guardian auto settings shared:false", shP.body?.shared === false, shP.status, j(shP.body));
    const homeP = await d.post("/v1/arrival-report", { kind: "home", clientId: `${TAG}-h1` });
    rec("S", "paused: home arrival → 200 skipped:paused, nobody told", is(homeP, 200) && homeP.body?.skipped === "paused" && homeP.body?.notified === 0, homeP.status, j(homeP.body));
    const arP = await d.post("/v1/arrival-report", { latitude: 31.2320, longitude: 121.4760, placeName: "Bot paused place", clientId: `${TAG}-a2` });
    const recP = await g.get("/v1/arrival-report/recent");
    const rP = (Array.isArray(recP.body) ? recP.body : []).find((x: any) => x.id === arP.body?.reportId);
    rec("S", "paused: a tapped arrival report — guardian /recent coordinates (observe)", is(arP, 201), `${arP.status}/${recP.status}`, j(rP && { lat: rP.latitude, place: rP.placeName }));
    const itP = await g.get("/v1/itinerary");
    rec("S", "paused: guardian itinerary list (observe: still shows driver's itinerary?)", is(itP, 200), itP.status, `driver itinerary visible=${(Array.isArray(itP.body) ? itP.body : []).some((x: any) => x.id === itId)}`);
    const rs = await d.post("/v1/location/pause", { userId: D, paused: false });
    if (is(rs, 200)) pausedByMe = false;
    const w3 = await g.get(`/v1/guardian/watch/${D}`);
    const gl3 = await g.get("/v1/trip/list", { query: { userId: D } });
    rec("S", "resume: coordinates back on the watch, list 200", is(rs, 200) && w3.body?.activeTrip?.latitude === 31.24 && is(gl3, 200), `${rs.status}/${w3.status}/${gl3.status}`);

    // ================================================================== H canSeeLocation:false
    if (perms0) {
      const hp = await d.put(`/v1/protected/guardians/${G}/permissions`, { canSeeLocation: false });
      permsChanged = is(hp, 200);
      rec("H", "driver hides location from guardian → 200", is(hp, 200), hp.status);
      const hr = await Promise.all([
        g.get("/v1/trip/list", { query: { userId: D } }), g.get(`/v1/trip/${tripA}`), g.get(`/v1/trip/${auto1}`),
        g.get("/v1/trip/last-exit", { query: { userId: D } }), g.get("/v1/places/visits", { query: { userId: D } }),
        g.get(`/v1/trip/${tripA}/export`),
      ]);
      rec("H", "hidden: guardian list/detail(manual,auto)/last-exit/places/export → 403", hr.every((r) => is(r, 403)), hr.map((r) => r.status).join("/"), hr.some((r) => r.status < 400) ? "LEAK" : undefined);
      const hw = await g.get(`/v1/guardian/watch/${D}`);
      rec("H", "hidden: watch activeTrip has no name and no coordinates", !!hw.body?.activeTrip && hw.body?.activeTrip?.destinationName == null && hw.body?.activeTrip?.latitude === undefined, hw.status, j(hw.body?.activeTrip && { name: hw.body.activeTrip.destinationName, lat: hw.body.activeTrip.latitude ?? null }));
      const hi = await g.get("/v1/itinerary");
      rec("H", "hidden: guardian itinerary list excludes driver's", is(hi, 200) && !(Array.isArray(hi.body) ? hi.body : []).some((x: any) => x.userId === D), hi.status);
      const hrc = await g.get("/v1/arrival-report/recent");
      const hrows = (Array.isArray(hrc.body) ? hrc.body : []).filter((x: any) => x.userId === D);
      rec("H", "hidden: /recent keeps the arrivals but no place/coordinates", is(hrc, 200) && hrows.length > 0 && hrows.every((x: any) => x.placeName === null && x.latitude === null && x.longitude === null), hrc.status, `${hrows.length} rows`);
      const hsh = await g.get("/v1/trip/auto/settings", { query: { userId: D } });
      rec("H", "hidden: guardian auto settings shared:false", hsh.body?.shared === false, hsh.status, j(hsh.body));
      const haAt = Date.now();
      const har = await d.post("/v1/arrival-report", { latitude: 31.2330, longitude: 121.4770, placeName: "Bot hidden place", clientId: `${TAG}-a3` });
      const harr = await d.post(`/v1/trip/${tripS}/arrived`, {});
      await sleep(2500);
      const hib = await g.get("/v1/synthetic/inbox", { query: { since: iso(haAt - 1000), limit: 50 } });
      const leaks = (hib.body?.items ?? []).filter((i: any) => JSON.stringify(i).includes("Bot hidden place") || JSON.stringify(i).includes("Bot next stop"));
      rec("H", "hidden: arrival + trip_arrived pushes carry no place name", is(har, 201) && is(harr, 200) && leaks.length === 0 && (hib.body?.items ?? []).length >= 1, `${har.status}/${harr.status}/${hib.status}`,
        `${(hib.body?.items ?? []).length} pushes, ${leaks.length} with a place: ${(hib.body?.items ?? []).map((i: any) => i.data?.action ?? i.data?.type).join(",")}`);
      const back = await d.put(`/v1/protected/guardians/${G}/permissions`, perms0);
      if (is(back, 200)) permsChanged = false;
      const gl4 = await d.get("/v1/protected/guardians");
      const p4 = (Array.isArray(gl4.body) ? gl4.body : []).find((x: any) => x.id === G)?.permissions;
      rec("H", "permissions restored exactly", is(back, 200) && j(p4) === j(perms0), back.status, j(p4));
    }

    // trip_started / trip_arrived in the guardian inbox
    const gib2 = await g.get("/v1/synthetic/inbox", { query: { since: iso(sAt - 1000), limit: 100 } });
    const kinds = (gib2.body?.items ?? []).map((i: any) => i.data?.type ?? i.data?.action);
    const startedPush = (gib2.body?.items ?? []).find((i: any) => i.data?.type === "trip_started" && i.data?.tripId === tripS);
    rec("S", "guardian inbox: trip_started (with destinationName) for the shared trip", !!startedPush && startedPush.data?.destinationName === "Bot next stop", gib2.status, kinds.join(","));
    const arr2 = await d.post(`/v1/trip/${tripS}/arrived`, {});
    rec("S", "/arrived again → alreadyArrived", is(arr2, 200) && arr2.body?.alreadyArrived === true, arr2.status, j(arr2.body));
    const endS = await d.post(`/v1/trip/${tripS}/end`, {});
    const w4 = await g.get(`/v1/guardian/watch/${D}`);
    rec("S", "end shared trip → watch activeTrip cleared", is(endS, 200) && w4.body?.activeTrip == null, `${endS.status}/${w4.status}`);
    const glS = await g.get("/v1/trip/list", { query: { userId: D } });
    const sRow2 = (glS.body?.trips ?? []).find((t: any) => t.id === tripS);
    rec("S", "guardian list: ended trip keeps destination + arrivedAt", !!sRow2?.destination?.name && !!sRow2?.arrivedAt, glS.status, j(sRow2 && { dest: sRow2.destination?.name, arrivedAt: sRow2.arrivedAt }));

    // ================================================================== X delete all auto
    const lsX = await d.get("/v1/trip/list", { query: { source: "auto" } });
    const autoNow: string[] = (lsX.body?.trips ?? []).map((t: any) => t.id);
    const pvX = await d.get("/v1/places/visits", { query: { from: iso(T0 - 60 * 86400_000), to: iso(Date.now() + 86400_000), limit: 500 } });
    const visNow: string[] = (pvX.body?.visits ?? []).map((v: any) => v.id);
    const foreignAuto = autoNow.filter((id) => !created.auto.has(id));
    const foreignVis = visNow.filter((id) => !created.visits.has(id));
    if (foreignAuto.length === 0 && foreignVis.length === 0) {
      const da = await d.delete("/v1/trip/auto/all");
      rec("X", "DELETE /v1/trip/auto/all → counts = my rides + my visits", is(da, 200) && da.body?.deletedTrips === autoNow.length && da.body?.deletedVisits === visNow.length,
        da.status, j(da.body) + ` expected ${autoNow.length}/${visNow.length}`);
      if (is(da, 200)) { created.auto.clear(); created.visits.clear(); }
      const after = await Promise.all([d.get("/v1/trip/list", { query: { source: "auto" } }), d.get("/v1/trip/last-exit"), g.get("/v1/trip/last-exit", { query: { userId: D } }),
        d.get("/v1/places/visits", { query: { from: iso(T0 - 60 * 86400_000), to: iso(Date.now() + 86400_000) } })]);
      rec("X", "after delete-all: no rides, last-exit null (own + guardian), no visits", (after[0].body?.trips ?? []).length === 0 && after[1].body?.exit === null && after[2].body?.exit === null && (after[3].body?.visits ?? []).length === 0,
        after.map((r) => r.status).join("/"));
      const manualKept = await d.get("/v1/trip/list", { query: { source: "manual" } });
      rec("X", "delete-all keeps manual trips", (manualKept.body?.trips ?? []).some((t: any) => t.id === tripA), manualKept.status);
      const dl404 = await d.delete(`/v1/trip/${auto1}`);
      rec("X", "deleted ride: DELETE again → 404", is(dl404, 404), dl404.status);
    } else {
      rec("X", "delete-all skipped: driver has rides/visits this run didn't make", true, "skip", `${foreignAuto.length} rides, ${foreignVis.length} visits`);
    }
  } catch (e) {
    rec("!", "unexpected exception", false, "EXC", (e as Error).message);
  } finally {
    // ------------------------------------------------------------------ restore
    if (pausedByMe) { const r = await d.post("/v1/location/pause", { userId: D, paused: false }); rec("Z", "resume location sharing", is(r, 200), r.status); }
    if (permsChanged && perms0) { const r = await d.put(`/v1/protected/guardians/${G}/permissions`, perms0); rec("Z", "restore permissions", is(r, 200), r.status); }
    for (const id of created.manual) {
      const r = await d.delete(`/v1/trip/${id}`);
      if (!is(r, 200, 404)) rec("Z", `delete manual trip ${id.slice(0, 8)}`, false, r.status);
    }
    for (const id of created.auto) {
      const r = await d.delete(`/v1/trip/${id}`);
      if (!is(r, 200, 404)) rec("Z", `delete ride ${id}`, false, r.status);
    }
    for (const id of created.visits) {
      const r = await d.delete(`/v1/places/visits/${id}`);
      if (!is(r, 200, 404)) rec("Z", `delete visit ${id}`, false, r.status);
    }
    for (const id of created.itins) {
      const r = await d.delete(`/v1/itinerary/${id}`);
      if (!is(r, 200, 404)) rec("Z", `delete itinerary ${id}`, false, r.status);
    }
    if (settingsChanged) await restoreSettings("end");

    // ------------------------------------------------------------------ verify end state
    const s9 = await d.get("/v1/trip/auto/settings");
    rec("Z", "end: auto settings = baseline", s9.body?.enabled === base.enabled && s9.body?.recordPlaces === base.recordPlaces && s9.body?.shareWithGuardians === base.shareWithGuardians && s9.body?.consentVersion === base.consentVersion,
      s9.status, j({ enabled: s9.body?.enabled, recordPlaces: s9.body?.recordPlaces, share: s9.body?.shareWithGuardians, cv: s9.body?.consentVersion }));
    const tl9 = await d.get("/v1/trip/list");
    const extra = (tl9.body?.trips ?? []).map((t: any) => t.id).filter((id: string) => !trips0.has(id));
    const missing = [...trips0].filter((id) => !(tl9.body?.trips ?? []).some((t: any) => t.id === id));
    rec("Z", "end: driver's trips = baseline (none added, none lost)", extra.length === 0 && missing.length === 0, tl9.status, `extra ${extra.length}, missing ${missing.length}`);
    const pv9 = await d.get("/v1/places/visits", { query: { from: iso(T0 - 60 * 86400_000), to: iso(Date.now() + 86400_000), limit: 500 } });
    const vids = (pv9.body?.visits ?? []).map((v: any) => v.id);
    rec("Z", "end: driver's visits = baseline", vids.length === visits0.size && vids.every((id: string) => visits0.has(id)), pv9.status, `${vids.length} vs ${visits0.size}`);
    const it9 = await d.get("/v1/itinerary");
    const mine9 = (Array.isArray(it9.body) ? it9.body : []).filter((x: any) => x.userId === D).map((x: any) => x.id);
    rec("Z", "end: driver's itineraries = baseline", mine9.length === itins0.size, it9.status, `${mine9.length} vs ${itins0.size}`);
    const gl9 = await d.get("/v1/protected/guardians");
    const p9 = (Array.isArray(gl9.body) ? gl9.body : []).find((x: any) => x.id === G)?.permissions;
    rec("Z", "end: guardian link permissions = baseline", j(p9) === j(perms0), gl9.status);
    const g9 = await g.get("/v1/trip/list", { query: { userId: D } });
    const w9 = await g.get(`/v1/guardian/watch/${D}`);
    rec("Z", "end: guardian sees trips again (not paused), no active shared trip", is(g9, 200) && w9.body?.activeTrip == null, `${g9.status}/${w9.status}`);
    const ib9 = await g.get("/v1/synthetic/inbox", { query: { since: started, limit: 200 } });
    rec("Z", "guardian bot inbox this run", is(ib9, 200), ib9.status, (ib9.body?.items ?? []).map((i: any) => i.data?.type ?? i.data?.action ?? i.label).join(","));
  }

  const fails = rows.filter((r) => !r.ok);
  process.stderr.write(`\n${rows.length} checks, ${rows.length - fails.length} pass, ${fails.length} fail; slow: ${slow.join(" | ") || "none"}\n`);
  for (const r of rows) process.stderr.write(`${r.ok ? "PASS" : "FAIL"}  ${r.part}  ${String(r.status).padEnd(9)} ${r.step}${r.note ? "  — " + r.note : ""}\n`);
  process.exit(fails.length ? 1 : 0);
}

main().catch((e) => { process.stderr.write(`ERROR ${(e as Error).message}\n`); process.exit(2); });
