/**
 * Ad-hoc production check (2026-12-10), area "home-social", bots only:
 *   synthbot-to-person-1 (P, Toronto, en) and synthbot-to-guardian-1 (G, Montréal, fr).
 *
 * Heartbeat / location / pause / check-in → guardian dashboard; watch view, acks,
 * watch settings, person inactivity settings; watch-back request/offer/respond/stop;
 * home zone + home arrival; safe-zone validation; family feed (post, photo, edit,
 * comment, delete, limits); medical card (+ health permission, share link);
 * notification prefs; consent; widget; badges; emergency text; consulate;
 * advisories; nearby (Toronto / London / Shanghai); export.
 *
 * Other bots appear only as TARGETS that must be refused (never signed in as).
 * Every setting it changes is read first and put back in `finally`.
 *
 *   SYNTH_ALLOW_PROD=1 npx ts-node --transpile-only src/adhoc/home-social.ts
 */
import { ApiClient, ApiResponse } from "../api";
import { resolveEnv } from "../env";
import { BotPool } from "../pool";

type Row = { part: string; step: string; ok: boolean; status: number | string; ms?: number; note?: string };
const rows: Row[] = [];
const started = new Date().toISOString();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ONLY = (process.env.HS_ONLY ?? "").split(",").filter(Boolean);
const want = (part: string) => ONLY.length === 0 || ONLY.includes(part);

function rec(part: string, step: string, ok: boolean, status: number | string, note?: string, ms?: number) {
  rows.push({ part, step, ok, status, ms, note });
  process.stdout.write(JSON.stringify({ part, step, ok, status, ms, note }) + "\n");
}
const is = (r: ApiResponse, ...codes: number[]) => codes.includes(r.status);
const errOf = (r: ApiResponse) => (r.body && (r.body.code || r.body.error)) ? `${r.body.code ?? ""} ${r.body.error ?? ""}`.trim() : (r.error ?? r.text?.slice(0, 120));
const slowNote = (r: ApiResponse) => (r.latencyMs > 3000 ? `SLOW ${r.latencyMs}ms` : undefined);
const join = (...xs: (string | undefined)[]) => xs.filter(Boolean).join("; ") || undefined;

/** One check on a response: status in `codes` and (optionally) a predicate on the body */
function expect(part: string, step: string, r: ApiResponse, codes: number[], pred?: (b: any) => boolean | string, extra?: string) {
  let ok = codes.includes(r.status);
  let note: string | undefined;
  if (ok && pred) {
    const p = pred(r.body);
    if (p !== true) { ok = false; note = typeof p === "string" ? p : "body check failed"; }
  }
  if (!codes.includes(r.status)) note = errOf(r);
  rec(part, step, ok, r.status, join(note, extra, slowNote(r)), r.latencyMs);
  return r;
}

// --- request pacing: at most ~3 requests / s from this process, never parallel ---
let lastAt = 0;
const origRequest = ApiClient.prototype.request;
ApiClient.prototype.request = async function (this: ApiClient, ...args: any[]) {
  const wait = lastAt + 320 - Date.now();
  if (wait > 0) await sleep(wait);
  lastAt = Date.now();
  return (origRequest as any).apply(this, args);
} as any;

// --- 1.0 / 1.1 contract checks (iOS Codable shapes) ---
const isStr = (v: unknown) => typeof v === "string";
const isNum = (v: unknown) => typeof v === "number" && Number.isFinite(v);
const isInt = (v: unknown) => Number.isInteger(v);
const optStr = (v: unknown) => v === undefined || v === null || isStr(v);
const optNum = (v: unknown) => v === undefined || v === null || isNum(v);
const optInt = (v: unknown) => v === undefined || v === null || isInt(v);
const isoOk = (v: unknown) => isStr(v) && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d:\d\d)$/.test(v as string);
const optIso = (v: unknown) => v === undefined || v === null || isoOk(v);

/** NearbyAlertsResponse in the 1.0 client: strict Codable (one bad alert blanks the card) */
function nearbyDecodes10(b: any): string | true {
  if (!b || !isInt(b.radiusKm)) return "radiusKm not Int";
  if (!b.coverage || typeof b.coverage !== "object") return "coverage missing";
  for (const [k, c] of Object.entries<any>(b.coverage)) {
    if (!c || !isStr(c.status) || !Array.isArray(c.sources) || !c.sources.every(isStr)) return `coverage.${k} bad`;
  }
  if (!Array.isArray(b.alerts)) return "alerts not array";
  for (const a of b.alerts) {
    const bad = [
      !isStr(a.id) && "id", !isStr(a.category) && "category", !isStr(a.kind) && "kind", !isInt(a.severity) && "severity",
      !isNum(a.distanceKm) && "distanceKm", !optStr(a.occurredAt) && "occurredAt", !optStr(a.place) && "place",
      !optNum(a.magnitude) && "magnitude", !isStr(a.source) && "source", !optStr(a.url) && "url", !optInt(a.total) && "total",
      !(a.top === undefined || a.top === null || (Array.isArray(a.top) && a.top.every((t: any) => isStr(t.label) && isInt(t.count)))) && "top",
      !optStr(a.dataUntil) && "dataUntil", !optNum(a.radiusKm) && "radiusKm",
    ].filter(Boolean);
    if (bad.length) return `alert ${a.id ?? "?"} (${a.kind ?? "?"}): ${bad.join(",")}`;
  }
  return true;
}

const SAFETY = ["normal", "pendingCheckIn", "overdue", "alert", "unreachable"];
const BATTERY = ["charging", "full", "unplugged", "unknown"];
/** ProtectedPersonStatusResponse: personId required, the rest lossy; report values the app would drop */
function dashboardRow10(r: any): string | true {
  if (!isStr(r?.personId)) return "personId missing";
  const dropped = [
    !SAFETY.includes(r.status) && `status=${r.status}`,
    !BATTERY.includes(r.batteryState) && `batteryState=${r.batteryState}`,
    !optIso(r.locationTimestamp) && "locationTimestamp", !optIso(r.lastCheckIn) && "lastCheckIn",
    !optIso(r.lastPhoneActivity) && "lastPhoneActivity", !isInt(r.protectionLayers) && "protectionLayers",
    !optNum(r.batteryLevel) && "batteryLevel", !optNum(r.latitude) && "latitude",
  ].filter(Boolean);
  return dropped.length ? `would be dropped by the app: ${dropped.join(",")}` : true;
}

/** FamilyPost (both clients): id + createdAt required (rest lossy) */
const postDecodes = (p: any) => isStr(p?.id) && isoOk(p?.createdAt) && Array.isArray(p?.comments) && p.comments.every((c: any) => isStr(c.id) && isoOk(c.createdAt));

/** MedicalCardData: optional strings must be String or null (decodeIfPresent throws on a wrong type) */
function cardDecodes(b: any): string | true {
  if (b === null) return true;
  const bad = ["bloodType", "insuranceProvider", "insurancePolicyNumber", "emergencyNote"].filter((k) => !optStr(b[k]));
  if (!optNum(b.weight)) bad.push("weight");
  if (!optNum(b.height)) bad.push("height");
  return bad.length ? `bad: ${bad.join(",")}` : true;
}

// A 1×1 JPEG (the server does not look inside)
const TINY_JPEG = "/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=";

async function main() {
  if (process.env.SYNTH_ALLOW_PROD !== "1") throw new Error("SYNTH_ALLOW_PROD=1 required");
  const env = resolveEnv({ target: "prod" }, process.env);
  const api = new ApiClient({ baseUrl: env.apiBase, timeoutMs: 30_000 });
  const pool = new BotPool(env, api);

  const P = "synthbot-to-person-1", G = "synthbot-to-guardian-1";
  // Read-only TARGETS for refusals (never signed in, never changed)
  const OTHER_P = "synthbot-sh-person-1", OTHER_G = "synthbot-sh-guardian-1";

  const p = (await pool.get(P)).client;
  const g = (await pool.get(G)).client;
  const pub = api; // no session: public routes

  // ---------------- S0. Preflight + starting state ----------------
  const restore: Array<{ what: string; fn: () => Promise<ApiResponse | void> }> = [];
  const state: Record<string, any> = {};

  const ibP = await p.get("/v1/synthetic/inbox", { query: { limit: 1 } });
  const ibG = await g.get("/v1/synthetic/inbox", { query: { limit: 1 } });
  rec("S0", "bot inbox 200 for P and G (synthetic guard live)", ibP.status === 200 && ibG.status === 200, `${ibP.status}/${ibG.status}`);
  const amP = await p.get("/v1/auth/methods"), amG = await g.get("/v1/auth/methods");
  rec("S0", "auth/methods phone null for P and G", amP.body?.phone === null && amG.body?.phone === null, `${amP.status}/${amG.status}`);
  if (ibP.status !== 200 || ibG.status !== 200 || amP.body?.phone !== null || amG.body?.phone !== null) throw new Error("preflight failed");

  const meP = await p.get("/v1/user/me"), meG = await g.get("/v1/user/me");
  state.meP = meP.body; state.meG = meG.body;
  const guardians = await p.get("/v1/protected/guardians");
  const gRow = (Array.isArray(guardians.body) ? guardians.body : []).find((x: any) => (x.id ?? x.guardianId) === G);
  rec("S0", "P has G as active guardian", !!gRow, guardians.status, gRow ? `perms ${JSON.stringify(gRow.permissions)}` : "G missing");
  if (!gRow) throw new Error("to pair not linked");
  state.perms = { ...gRow.permissions };
  const watch0 = await g.get(`/v1/guardian/watch/${P}`);
  state.watchSettings = watch0.body?.settings;
  const inact0 = await p.get("/v1/protected/inactivity-settings");
  state.inactivity = inact0.body;
  const home0 = await p.get("/v1/safe-zone/home");
  state.home = home0.body?.home ?? null;
  const zonesP0 = await p.get("/v1/safe-zones"), zonesG0 = await g.get("/v1/safe-zones");
  state.zonesP = zonesP0.body; state.zonesG = zonesG0.body;
  const card0 = await p.get("/v1/medical-card");
  state.card = card0.body;
  const wb0P = await p.get("/v1/watch-back"), wb0G = await g.get("/v1/watch-back");
  state.wbP = wb0P.body; state.wbG = wb0G.body;
  const exP0 = await p.post("/v1/user/export", {});
  const exG0 = await g.post("/v1/user/export", {});
  expect("S0", "export P (start state)", exP0, [200], undefined, `${exP0.text.length} bytes`);
  expect("S0", "export G (start state)", exG0, [200], undefined, `${exG0.text.length} bytes`);
  state.prefsP = exP0.body?.profile?.notificationPrefs ?? null;
  state.prefsG = exG0.body?.profile?.notificationPrefs ?? null;
  state.telP = exP0.body?.lastKnownLocation ?? null;
  state.sharesP = Array.isArray(exP0.body?.medicalCardShares) ? exP0.body.medicalCardShares.length : -1;
  const paused0 = state.telP?.trackingPaused === true;
  const pausedUntilMs0 = state.telP?.trackingPausedUntil?._seconds ? state.telP.trackingPausedUntil._seconds * 1000 : null;
  const lastHomePushMs = state.telP?.lastHomeArrivalPushAt?._seconds ? state.telP.lastHomeArrivalPushAt._seconds * 1000 : null;
  const lastCheckinPushMs = state.telP?.lastCheckinPushAt?._seconds ? state.telP.lastCheckinPushAt._seconds * 1000 : null;
  rec("S0", "start state recorded", true, "-", JSON.stringify({
    watchSettings: state.watchSettings, inactivity: state.inactivity, home: state.home, zonesP: Array.isArray(state.zonesP) ? state.zonesP.length : state.zonesP,
    zonesG: Array.isArray(state.zonesG) ? state.zonesG.length : state.zonesG, card: state.card === null ? null : "present",
    wbP: state.wbP, wbG: state.wbG, prefsP: state.prefsP, prefsG: state.prefsG, paused0, pausedUntilMs0, sharesP: state.sharesP,
    consent: state.meP?.dataTransferConsentVersion, country: state.telP?.currentCountry, lastHomePushMs, lastCheckinPushMs,
  }));
  process.stderr.write(`START STATE ${JSON.stringify(state).slice(0, 4000)}\n`);

  const inboxSince = async (c: ApiClient, sinceIso: string) => {
    const r = await c.get("/v1/synthetic/inbox", { query: { since: sinceIso, limit: 200 } });
    return (r.body?.items ?? []) as any[];
  };
  /** Poll a bot inbox (≤ ~16 s) for an item matching `match` */
  const waitInbox = async (c: ApiClient, sinceIso: string, match: (i: any) => boolean, tries = 6) => {
    for (let i = 0; i < tries; i++) {
      const items = await inboxSince(c, sinceIso);
      const hit = items.find(match);
      if (hit) return { hit, items };
      await sleep(2500);
    }
    return { hit: undefined, items: await inboxSince(c, sinceIso) };
  };
  const act = (i: any) => i?.data?.action ?? i?.label;

  // Toronto, near the J2 point
  const LAT = 43.6532, LNG = -79.3832;

  try {
    // ---------------- S1. Telemetry → dashboard ----------------
    if (want("S1")) {
      const now = () => new Date().toISOString();
      expect("S1", "heartbeat (percent battery 73, unplugged)", await p.post("/v1/heartbeat", {
        userId: P, timestamp: now(), source: "appForeground", batteryLevel: 73, batteryState: "unplugged",
        latitude: LAT, longitude: LNG, accuracy: 12,
      }), [200], (b) => b?.success === true);
      expect("S1", "heartbeat without timestamp → 400", await p.post("/v1/heartbeat", { userId: P }), [400]);
      expect("S1", "heartbeat for another user → 403", await p.post("/v1/heartbeat", { userId: G, timestamp: now() }), [403]);
      expect("S1", "heartbeat no auth → 401", await pub.post("/v1/heartbeat", { userId: P, timestamp: now() }, { auth: false }), [401]);

      const fixAt = new Date(Date.now() - 5_000).toISOString();
      expect("S1", "location report Toronto (countryCode CA)", await p.post("/v1/location/report", {
        userId: P, latitude: LAT + 0.0004, longitude: LNG, accuracy: 15, altitude: 80, speed: 0, timestamp: fixAt,
        isInSafeZone: false, countryCode: "CA",
      }), [200, 503], (b) => b?.success === true || b?.retryable === true);
      expect("S1", "location lat 91 → 400", await p.post("/v1/location/report", { userId: P, latitude: 91, longitude: LNG, timestamp: now() }), [400]);
      expect("S1", "location lat as text → 400", await p.post("/v1/location/report", { userId: P, latitude: "43.6", longitude: LNG, timestamp: now() }), [400]);
      expect("S1", "location missing lng → 400", await p.post("/v1/location/report", { userId: P, latitude: LAT }), [400]);
      expect("S1", "location for another user → 403", await p.post("/v1/location/report", { userId: OTHER_P, latitude: LAT, longitude: LNG }), [403]);
      // An offline-queue replay 20 min old at a different spot must not move the pin back
      const replay = await p.post("/v1/location/report", {
        userId: P, latitude: LAT + 0.02, longitude: LNG + 0.02, accuracy: 30, timestamp: new Date(Date.now() - 20 * 60_000).toISOString(),
      });
      expect("S1", "old (offline replay) report → stale:true", replay, [200], (b) => b?.stale === true || `stale=${b?.stale}`);

      await sleep(1500);
      const dash = await g.get("/v1/guardian/protected-persons");
      const row = (Array.isArray(dash.body) ? dash.body : []).find((x: any) => x.personId === P);
      expect("S1", "dashboard lists P", dash, [200], () => !!row || "row missing");
      if (row) {
        const lt = row.locationTimestamp ? Date.parse(row.locationTimestamp) : NaN;
        rec("S1", "dashboard: position = latest report (not the replay)",
          state.perms?.canSeeLocation === false ? row.latitude === null : Math.abs(row.latitude - (LAT + 0.0004)) < 1e-6,
          dash.status, `lat ${row.latitude} lng ${row.longitude}`);
        rec("S1", "dashboard: locationTimestamp = fix time (client clock)", Math.abs(lt - Date.parse(fixAt)) < 2000, dash.status,
          `${row.locationTimestamp} vs ${fixAt}`);
        rec("S1", "dashboard: battery 73 % → 0.73 (canSeeBattery)",
          state.perms?.canSeeBattery === false ? row.batteryLevel === null : Math.abs(row.batteryLevel - 0.73) < 1e-9, dash.status,
          `batteryLevel ${row.batteryLevel} state ${row.batteryState}`);
        rec("S1", "dashboard: batteryState unplugged", row.batteryState === "unplugged", dash.status, row.batteryState);
        rec("S1", "dashboard: timeZoneId / cityName / countryCode", row.timeZoneId === "America/Toronto" && row.cityName === "Toronto" && isStr(row.countryCode),
          dash.status, `${row.timeZoneId} | ${row.cityName} | ${row.countryCode}`);
        rec("S1", "dashboard: address looked up (string)", isStr(row.locationAddress), dash.status, `address ${row.locationAddress === null ? "null" : "present"}`);
        rec("S1", "dashboard: phone null (bot)", row.phone === null, dash.status);
        rec("S1", "dashboard: lastPhoneActivity hidden unless canSeePhoneActivity",
          state.perms?.canSeePhoneActivity === true ? isStr(row.lastPhoneActivity) : row.lastPhoneActivity === null, dash.status, String(row.lastPhoneActivity));
        rec("S1", "dashboard: protectionLayers ≥ 1", row.protectionLayers >= 1, dash.status, String(row.protectionLayers));
        rec("S1", "dashboard: watch block present (1.1)", !!row.watch && !!row.watch.settings && !!row.watch.inactivity, dash.status);
        const c10 = dashboardRow10(row);
        rec("S1", "contract: dashboard row decodes in 1.0/1.1 without dropped fields", c10 === true, dash.status, c10 === true ? undefined : c10);
        rec("S1", "dashboard latency", dash.latencyMs < 3000, dash.status, `${dash.latencyMs} ms`, dash.latencyMs);
        state.dashRow = row;
      }

      // Battery permission off → hidden; then back
      if (state.perms?.canSeeBattery !== false) {
        const off = await p.put(`/v1/protected/guardians/${G}/permissions`, { canSeeBattery: false });
        expect("S1", "P hides battery from G", off, [200]);
        restore.push({ what: "battery permission", fn: () => p.put(`/v1/protected/guardians/${G}/permissions`, { canSeeBattery: state.perms.canSeeBattery ?? true }) });
        const d2 = await g.get("/v1/guardian/protected-persons");
        const r2 = (Array.isArray(d2.body) ? d2.body : []).find((x: any) => x.personId === P);
        rec("S1", "battery hidden → batteryLevel null, state unknown", !!r2 && r2.batteryLevel === null && r2.batteryState === "unknown", d2.status,
          r2 ? `${r2.batteryLevel}/${r2.batteryState}` : "row missing");
        const w2 = await g.get("/v1/widget/data");
        rec("S1", "G's widget unaffected (own data)", w2.status === 200, w2.status);
        const on = await p.put(`/v1/protected/guardians/${G}/permissions`, { canSeeBattery: state.perms.canSeeBattery ?? true });
        expect("S1", "P shows battery again", on, [200]);
        restore.pop();
      }
      expect("S1", "permissions with a non-boolean → 400", await p.put(`/v1/protected/guardians/${G}/permissions`, { canSeeBattery: "no" }), [400]);
      expect("S1", "permissions for a guardian who is not hers → 404", await p.put(`/v1/protected/guardians/${OTHER_G}/permissions`, { canSeeBattery: true }), [404]);

      // Pause / resume
      const pz = await p.post("/v1/location/pause", { userId: P, paused: true, expiresAt: new Date(Date.now() + 10 * 3600_000).toISOString() });
      restore.push({ what: "tracking pause", fn: async () => {
        if (paused0 && pausedUntilMs0 && pausedUntilMs0 > Date.now() + 60_000) {
          return p.post("/v1/location/pause", { userId: P, paused: true, expiresAt: new Date(pausedUntilMs0).toISOString() });
        }
        return p.post("/v1/location/pause", { userId: P, paused: false });
      } });
      const until = pz.body?.pausedUntil ? Date.parse(pz.body.pausedUntil) : NaN;
      expect("S1", "pause 10 h → clamped to 4 h", pz, [200], () => Math.abs(until - (Date.now() + 4 * 3600_000)) < 120_000 || `pausedUntil ${pz.body?.pausedUntil}`);
      expect("S1", "pause without boolean → 400", await p.post("/v1/location/pause", { userId: P }), [400]);
      expect("S1", "pause with past expiresAt → 400", await p.post("/v1/location/pause", { userId: P, paused: true, expiresAt: "2020-01-01T00:00:00Z" }), [400]);
      expect("S1", "pause someone else → 403", await p.post("/v1/location/pause", { userId: G, paused: true }), [403]);
      const tl = await g.get("/v1/trip/list", { query: { userId: P } });
      expect("S1", "paused: G cannot list her trips (movement hidden)", tl, [403]);
      const wp = await g.get(`/v1/guardian/watch/${P}`);
      expect("S1", "paused: watch view still 200", wp, [200]);
      const dp = await g.get("/v1/guardian/protected-persons");
      const rp = (Array.isArray(dp.body) ? dp.body : []).find((x: any) => x.personId === P);
      // Observation (design): the dashboard row is not filtered by the pause
      rec("S1", "paused: dashboard position (observation)", true, dp.status,
        rp ? `lat ${rp.latitude === null ? "null" : "shown"}; address ${rp.locationAddress === null ? "null" : "shown"}; no paused flag in row: ${!("trackingPaused" in rp) && !("paused" in rp)}` : "row missing");
      state.pausedDashShowsLocation = !!rp && rp.latitude !== null;
      // Home arrival while paused: neither kept nor sent
      const pha = await p.post("/v1/arrival-report", { kind: "home", clientId: `synth-hs-paused-${Date.now()}` });
      expect("S1", "home arrival while paused → skipped:paused, nobody told", pha, [200], (b) => b?.skipped === "paused" && b?.notified === 0 || JSON.stringify(b));
      const rs = await p.post("/v1/location/pause", { userId: P, paused: false });
      expect("S1", "resume → pausedUntil null", rs, [200], (b) => b?.pausedUntil === null);
      if (!paused0) restore.pop();
      const tl2 = await g.get("/v1/trip/list", { query: { userId: P } });
      expect("S1", "resumed: G lists her trips again", tl2, [200]);

      // Check-in (one only: the Toronto bot is the fleet's "never checks in" bot, J9)
      const ciSince = new Date().toISOString();
      expect("S1", "check-in for someone else → 403", await p.post("/v1/checkin", { userId: G }), [403]);
      expect("S1", "check-in without userId → 400", await p.post("/v1/checkin", {}), [400]);
      const ci = await p.post("/v1/checkin", { userId: P, latitude: LAT, longitude: LNG, note: "Bot home-social" });
      expect("S1", "check-in", ci, [200], (b) => isStr(b?.checkInId) && isoOk(b?.timestamp) && isInt(b?.guardiansNotified) || JSON.stringify(b));
      state.checkinAt = ci.body?.timestamp;
      const expectPush = !(lastCheckinPushMs && Date.now() - lastCheckinPushMs < 10 * 60_000);
      const prefOn = state.prefsG?.checkinReminder !== false;
      const ciPush = await waitInbox(g, ciSince, (i) => act(i) === "checkin_safe", expectPush && prefOn ? 6 : 2);
      rec("S1", "G inbox: check-in push (checkin_safe)", expectPush && prefOn ? !!ciPush.hit : !ciPush.hit, ciPush.hit ? "found" : "none",
        ciPush.hit ? `title "${ciPush.hit.title}" (G is fr); guardiansNotified=${ci.body?.guardiansNotified}` : `expected=${expectPush && prefOn}`);
      if (ciPush.hit) rec("S1", "check-in push worded in G's language (fr)", /rentr|est /i.test(String(ciPush.hit.title)), "-", String(ciPush.hit.title));
      const d3 = await g.get("/v1/guardian/protected-persons");
      const r3 = (Array.isArray(d3.body) ? d3.body : []).find((x: any) => x.personId === P);
      rec("S1", "dashboard lastCheckIn = the check-in", !!r3 && Math.abs(Date.parse(r3.lastCheckIn) - Date.parse(state.checkinAt)) < 2000, d3.status,
        r3 ? `${r3.lastCheckIn} vs ${state.checkinAt}; status ${r3.status}` : "row missing");
      rec("S1", "dashboard status normal after check-in + heartbeat", !!r3 && r3.status === "normal", d3.status, r3?.status);
      const tlG = await g.get("/v1/timeline", { query: { personId: P, limit: 10 } });
      const ent = (tlG.body?.entries ?? []).find((e: any) => e.type === "checkIn" && Math.abs(Date.parse(e.timestamp) - Date.parse(state.checkinAt)) < 2000);
      expect("S1", "G timeline shows the check-in", tlG, [200], () => !!ent || "no checkIn entry");
    }

    // ---------------- S2. Watch: view, acks, settings ----------------
    if (want("S2")) {
      const w = await g.get(`/v1/guardian/watch/${P}`);
      expect("S2", "watch view", w, [200], (b) => !!b?.settings && !!b?.inactivity && "activeToday" in b && "attention" in b || "shape");
      expect("S2", "watch view for someone not his → 403", await g.get(`/v1/guardian/watch/${OTHER_P}`), [403]);
      expect("S2", "person cannot read a guardian watch of herself → 403", await p.get(`/v1/guardian/watch/${P}`), [403]);
      const ackSince = new Date().toISOString();
      for (const [kind, action] of [["offline", "contacting"], ["overdue", "contacting"], ["late", "safe"], ["inactivity", "safe"]] as const) {
        const a = await g.post(`/v1/guardian/watch/${P}/ack`, { kind, action });
        expect("S2", `ack ${kind}/${action}`, a, [200], (b) => !!b?.settings && "attention" in b || "no watch block",
          `attention → ${b2s(a.body?.attention)}`);
      }
      expect("S2", "ack bad kind → 400", await g.post(`/v1/guardian/watch/${P}/ack`, { kind: "nope", action: "safe" }), [400]);
      expect("S2", "ack bad action → 400", await g.post(`/v1/guardian/watch/${P}/ack`, { kind: "offline", action: "ignore" }), [400]);
      expect("S2", "ack for someone not his → 403", await g.post(`/v1/guardian/watch/${OTHER_P}/ack`, { kind: "offline", action: "safe" }), [403]);
      const w2 = await g.get(`/v1/guardian/watch/${P}`);
      rec("S2", "after inactivity/safe: activeToday true, inactivity ok", w2.body?.activeToday === true && ["ok", "off"].includes(w2.body?.inactivity?.state), w2.status,
        `activeToday ${w2.body?.activeToday} state ${w2.body?.inactivity?.state}`);
      // Nothing was open: what does the card show? (an ack with nothing open)
      rec("S2", "ack with nothing open: attention shown (observation)", true, w2.status, `attention ${b2s(w2.body?.attention)}`);
      await sleep(3000);
      const ackPush = (await inboxSince(g, ackSince)).filter((i) => /ack|attention/i.test(String(act(i))));
      rec("S2", "G gets no ack push for his own ack (sole guardian)", ackPush.length === 0, ackPush.length, ackPush.map(act).join(","));

      // Guardian watch settings
      const s0 = state.watchSettings ?? { enabled: true, thresholdHours: 12, askFirstMinutes: 30, realActivityOnly: false };
      const next = { enabled: true, thresholdHours: s0.thresholdHours === 24 ? 6 : 24, askFirstMinutes: s0.askFirstMinutes === 15 ? 60 : 15, realActivityOnly: !s0.realActivityOnly };
      restore.push({ what: "watch settings", fn: () => g.put(`/v1/guardian/watch/${P}/settings`, s0) });
      const ws = await g.put(`/v1/guardian/watch/${P}/settings`, next);
      expect("S2", "watch settings PUT", ws, [200], (b) => JSON.stringify(b?.settings) === JSON.stringify(next) || `got ${JSON.stringify(b?.settings)}`);
      const wsg = await g.get(`/v1/guardian/watch/${P}`);
      expect("S2", "watch settings GET reflects PUT", wsg, [200], (b) => JSON.stringify(b?.settings) === JSON.stringify(next) || `got ${JSON.stringify(b?.settings)}`);
      const dsh = await g.get("/v1/guardian/protected-persons");
      const rw = (Array.isArray(dsh.body) ? dsh.body : []).find((x: any) => x.personId === P);
      rec("S2", "dashboard watch.settings = watch view settings", JSON.stringify(rw?.watch?.settings) === JSON.stringify(next), dsh.status);
      expect("S2", "watch settings thresholdHours 7 → 400", await g.put(`/v1/guardian/watch/${P}/settings`, { thresholdHours: 7 }), [400]);
      expect("S2", "watch settings askFirstMinutes '15' → 400", await g.put(`/v1/guardian/watch/${P}/settings`, { askFirstMinutes: "15" }), [400]);
      expect("S2", "watch settings enabled 'yes' → 400", await g.put(`/v1/guardian/watch/${P}/settings`, { enabled: "yes" }), [400]);
      expect("S2", "watch settings for someone not his → 403", await g.put(`/v1/guardian/watch/${OTHER_P}/settings`, { thresholdHours: 24 }), [403]);
      const back = await g.put(`/v1/guardian/watch/${P}/settings`, s0);
      expect("S2", "watch settings restored", back, [200], (b) => JSON.stringify(b?.settings) === JSON.stringify(s0) || `got ${JSON.stringify(b?.settings)}`);
      restore.pop();

      // Person's inactivity settings
      const i0 = state.inactivity ?? { enabled: true, sleepStart: "23:00", sleepEnd: "07:00", shareActivityDetail: false };
      restore.push({ what: "inactivity settings", fn: () => p.put("/v1/protected/inactivity-settings", i0) });
      const iput = await p.put("/v1/protected/inactivity-settings", { sleepStart: "22:30", shareActivityDetail: !i0.shareActivityDetail });
      expect("S2", "person inactivity settings PUT", iput, [200], (b) => b?.sleepStart === "22:30" && b?.shareActivityDetail === !i0.shareActivityDetail || JSON.stringify(b));
      const wd = await g.get(`/v1/guardian/watch/${P}`);
      const shares = !i0.shareActivityDetail;
      rec("S2", "shareActivityDetail controls lastActiveAt in G's watch", shares ? "lastActiveAt" in (wd.body ?? {}) : !("lastActiveAt" in (wd.body ?? {})), wd.status,
        `share=${shares} keys ${Object.keys(wd.body ?? {}).join(",")}`);
      expect("S2", "inactivity sleepStart 25:00 → 400", await p.put("/v1/protected/inactivity-settings", { sleepStart: "25:00" }), [400]);
      expect("S2", "inactivity enabled 'off' → 400", await p.put("/v1/protected/inactivity-settings", { enabled: "off" }), [400]);
      const iback = await p.put("/v1/protected/inactivity-settings", i0);
      expect("S2", "inactivity settings restored", iback, [200], (b) => b?.sleepStart === i0.sleepStart && b?.sleepEnd === i0.sleepEnd && b?.enabled === i0.enabled && b?.shareActivityDetail === i0.shareActivityDetail);
      restore.pop();
    }

    // ---------------- S3. Watch back ----------------
    if (want("S3")) {
      const stateOf = (o: any, list: "guardians" | "people", id: string) => (o?.[list] ?? []).find((e: any) => e.id === id)?.state ?? "absent";
      const startP = stateOf(state.wbP, "guardians", G), startG = stateOf(state.wbG, "people", P);
      rec("S3", "start: watch-back state", true, "-", `P sees G: ${startP}; G sees P: ${startG}`);
      if (startP !== "none" || startG !== "none") {
        rec("S3", "watch-back not 'none' at start: flow skipped (left as found)", true, "-");
      } else {
        restore.push({ what: "watch back", fn: () => g.post("/v1/watch-back/stop", { otherId: P }) });
        expect("S3", "request without guardianId → 400", await p.post("/v1/watch-back/request", {}), [400]);
        expect("S3", "request to a guardian who is not hers → 403", await p.post("/v1/watch-back/request", { guardianId: OTHER_G }), [403]);
        expect("S3", "offer to someone he doesn't look after → 403", await g.post("/v1/watch-back/offer", { personId: OTHER_P }), [403]);
        expect("S3", "respond with no request → 404", await g.post("/v1/watch-back/respond", { personId: P, accept: true }), [404]);
        expect("S3", "person cannot 'offer' to her guardian → 403", await p.post("/v1/watch-back/offer", { personId: G }), [403]);

        const t1 = new Date().toISOString();
        expect("S3", "P requests watch-back → pending", await p.post("/v1/watch-back/request", { guardianId: G }), [200], (b) => b?.state === "pending");
        expect("S3", "request again → still pending (idempotent)", await p.post("/v1/watch-back/request", { guardianId: G }), [200], (b) => b?.state === "pending");
        const rq = await waitInbox(g, t1, (i) => act(i) === "watch_back_request");
        rec("S3", "G inbox: watch_back_request push", !!rq.hit, rq.hit ? "found" : "none", rq.hit ? `"${rq.hit.title}" (fr expected)` : rq.items.map(act).join(","));
        if (rq.hit) rec("S3", "request push in G's language (fr)", /aimerait|veiller/i.test(String(rq.hit.title)), "-", String(rq.hit.title));
        const ov = await g.get("/v1/watch-back");
        rec("S3", "G overview: P pending", stateOf(ov.body, "people", P) === "pending", ov.status, JSON.stringify(ov.body));
        expect("S3", "G declines → none", await g.post("/v1/watch-back/respond", { personId: P, accept: false }), [200], (b) => b?.state === "none");
        const ov2 = await p.get("/v1/watch-back");
        rec("S3", "P overview after decline: none", stateOf(ov2.body, "guardians", G) === "none", ov2.status);

        const t2 = new Date().toISOString();
        expect("S3", "P requests again → pending", await p.post("/v1/watch-back/request", { guardianId: G }), [200], (b) => b?.state === "pending");
        expect("S3", "G accepts → active", await g.post("/v1/watch-back/respond", { personId: P, accept: true }), [200], (b) => b?.state === "active");
        const st = await waitInbox(p, t2, (i) => act(i) === "watch_back_started");
        rec("S3", "P inbox: watch_back_started push", !!st.hit, st.hit ? "found" : "none", st.hit ? `"${st.hit.title}" (en expected)` : st.items.map(act).join(","));
        const pp = await p.get("/v1/guardian/protected-persons");
        const gr = (Array.isArray(pp.body) ? pp.body : []).find((x: any) => x.personId === G);
        expect("S3", "active: P's watch list shows G", pp, [200], () => !!gr || "G missing");
        if (gr) rec("S3", "contract: G's row decodes (1.0)", dashboardRow10(gr) === true, pp.status, String(dashboardRow10(gr)));
        const gg = await g.get("/v1/protected/guardians");
        rec("S3", "active: G's 'my guardians' shows P", (Array.isArray(gg.body) ? gg.body : []).some((x: any) => (x.id ?? x.guardianId) === P), gg.status);
        const ovG = await g.get("/v1/watch-back");
        rec("S3", "active: G overview people[P] active and P not in G's guardians list", stateOf(ovG.body, "people", P) === "active" &&
          !(ovG.body?.guardians ?? []).some((e: any) => e.id === P), ovG.status, JSON.stringify(ovG.body));
        expect("S3", "G stops → success", await g.post("/v1/watch-back/stop", { otherId: P }), [200], (b) => b?.success === true);
        const pp2 = await p.get("/v1/guardian/protected-persons");
        rec("S3", "stopped: P's watch list empty of G", !(Array.isArray(pp2.body) ? pp2.body : []).some((x: any) => x.personId === G), pp2.status);

        const t3 = new Date().toISOString();
        expect("S3", "G offers → active at once", await g.post("/v1/watch-back/offer", { personId: P }), [200], (b) => b?.state === "active");
        expect("S3", "offer again → active (idempotent)", await g.post("/v1/watch-back/offer", { personId: P }), [200], (b) => b?.state === "active");
        const st2 = await waitInbox(p, t3, (i) => act(i) === "watch_back_started");
        rec("S3", "P inbox: watch_back_started after offer", !!st2.hit, st2.hit ? "found" : "none", st2.hit ? `"${st2.hit.title}"` : undefined);
        const offerPushes = (await inboxSince(p, t3)).filter((i) => act(i) === "watch_back_started").length;
        rec("S3", "second (idempotent) offer sends no second push", offerPushes === 1, offerPushes);
        expect("S3", "P stops → success", await p.post("/v1/watch-back/stop", { otherId: G }), [200], (b) => b?.success === true);
        const endP = await p.get("/v1/watch-back"), endG = await g.get("/v1/watch-back");
        rec("S3", "end: both sides none", stateOf(endP.body, "guardians", G) === "none" && stateOf(endG.body, "people", P) === "none", `${endP.status}/${endG.status}`);
        restore.pop();
      }
    }

    // ---------------- S4. Home zone + arrival; safe-zone validation ----------------
    if (want("S4")) {
      restore.push({ what: "home", fn: async () => state.home
        ? p.put("/v1/safe-zone/home", { latitude: state.home.latitude, longitude: state.home.longitude, radius: state.home.radius ?? state.home.radiusMeters, enabled: state.home.enabled })
        : p.delete("/v1/safe-zone/home") });
      expect("S4", "home radius 50 → 400", await p.put("/v1/safe-zone/home", { latitude: LAT, longitude: LNG, radius: 50, enabled: true }), [400]);
      expect("S4", "home radius 1001 → 400", await p.put("/v1/safe-zone/home", { latitude: LAT, longitude: LNG, radius: 1001, enabled: true }), [400]);
      expect("S4", "home radius as text → 400", await p.put("/v1/safe-zone/home", { latitude: LAT, longitude: LNG, radius: "150", enabled: true }), [400]);
      expect("S4", "home without enabled → 400", await p.put("/v1/safe-zone/home", { latitude: LAT, longitude: LNG, radius: 150 }), [400]);
      expect("S4", "home lat 100 → 400", await p.put("/v1/safe-zone/home", { latitude: 100, longitude: LNG, radius: 150, enabled: true }), [400]);
      const hp = await p.put("/v1/safe-zone/home", { latitude: LAT, longitude: LNG, radius: 150, enabled: true });
      expect("S4", "home PUT", hp, [200], (b) => b?.home?.radius === 150 && b?.home?.enabled === true && isoOk(b?.home?.updatedAt) || JSON.stringify(b));
      const hg = await p.get("/v1/safe-zone/home");
      expect("S4", "home GET matches (HomeBackup decodes)", hg, [200], (b) => b?.home?.latitude === LAT && b?.home?.radius === 150 && b?.home?.enabled === true && isNum(b?.home?.longitude) || JSON.stringify(b));
      const ha = await p.put("/v1/safe-zone/home", { latitude: LAT, longitude: LNG, radiusMeters: 200, enabled: true });
      expect("S4", "home PUT with radiusMeters alias", ha, [200], (b) => b?.home?.radius === 200);
      const gh = await g.get("/v1/safe-zone/home");
      expect("S4", "G's own home is not P's", gh, [200], (b) => b?.home === null || b?.home?.latitude !== LAT || "G sees P's home?");
      const zl = await p.get("/v1/safe-zones");
      expect("S4", "safe-zones list excludes the home", zl, [200], (b) => Array.isArray(b) && !b.some((z: any) => z.id === `${P}_home`) || "home listed");
      if (Array.isArray(zl.body)) {
        const bad = zl.body.filter((z: any) => !(isStr(z.id) && isStr(z.name) && isNum(z.latitude) && isNum(z.longitude) && isNum(z.radius) && typeof z.isAutoSuggested === "boolean"));
        rec("S4", "contract: every zone decodes as SafeZoneResponse (1.0 strict array)", bad.length === 0, zl.status, bad.length ? `${bad.length} bad` : `${zl.body.length} zones`);
      }
      expect("S4", "save cannot take over the home doc (id P_home) → 404", await p.post("/v1/safe-zone/save", { id: `${P}_home`, name: "x", latitude: LAT, longitude: LNG, radius: 100 }), [404]);
      expect("S4", "G cannot overwrite P's home doc → 404", await g.post("/v1/safe-zone/save", { id: `${P}_home`, name: "x", latitude: LAT, longitude: LNG, radius: 100 }), [404]);
      // Validation only: there is no route to delete a custom zone, so none is created
      for (const [label, body] of [
        ["empty name", { name: "", latitude: LAT, longitude: LNG }],
        ["blank name", { name: "   ", latitude: LAT, longitude: LNG }],
        ["name 101 chars", { name: "x".repeat(101), latitude: LAT, longitude: LNG }],
        ["name a number", { name: 5, latitude: LAT, longitude: LNG }],
        ["lat 91", { name: "z", latitude: 91, longitude: LNG }],
        ["lng as text", { name: "z", latitude: LAT, longitude: "x" }],
        ["radius 0", { name: "z", latitude: LAT, longitude: LNG, radius: 0 }],
        ["radius 100001", { name: "z", latitude: LAT, longitude: LNG, radius: 100001 }],
        ["radius as text", { name: "z", latitude: LAT, longitude: LNG, radius: "200" }],
        ["bad id", { id: "../x", name: "z", latitude: LAT, longitude: LNG }],
      ] as const) {
        expect("S4", `safe-zone save ${label} → 400`, await p.post("/v1/safe-zone/save", body), [400]);
      }
      if (Array.isArray(state.zonesP) && state.zonesP.length > 0) {
        expect("S4", "G cannot edit P's existing zone → 404", await g.post("/v1/safe-zone/save", { id: state.zonesP[0].id, name: "hijack", latitude: LAT, longitude: LNG }), [404]);
      }

      // Home arrival → G told (in French), recent list, retry = duplicate, dedupe window
      const tA = new Date().toISOString();
      const clientId = `synth-hs-${Date.now()}`;
      const dedupeExpected = !!(lastHomePushMs && Date.now() - lastHomePushMs < 10 * 60_000);
      const ar = await p.post("/v1/arrival-report", { kind: "home", clientId, arrivedAt: new Date().toISOString() });
      expect("S4", "home arrival report → 201", ar, [201], (b) => b?.success === true && isStr(b?.reportId) && b?.guardians >= 1 || JSON.stringify(b),
        `guardians ${ar.body?.guardians} notified ${ar.body?.notified}`);
      const ap = await waitInbox(g, tA, (i) => act(i) === "arrival_report" && i?.data?.kind === "home");
      rec("S4", "G inbox: home arrival push", dedupeExpected ? !ap.hit : !!ap.hit, ap.hit ? "found" : "none",
        ap.hit ? `"${ap.hit.title}" / "${ap.hit.body}"` : `dedupe expected=${dedupeExpected}; inbox ${ap.items.map(act).join(",")}`);
      if (ap.hit) {
        rec("S4", "home push in G's language (fr), no place name", /Rentr/i.test(String(ap.hit.title)) && !/Toronto/.test(String(ap.hit.body)), "-", `${ap.hit.title} | ${ap.hit.body}`);
        rec("S4", "notified count matches a delivered push", ar.body?.notified === 1, "-", `notified ${ar.body?.notified}`);
      }
      const dup = await p.post("/v1/arrival-report", { kind: "home", clientId, arrivedAt: new Date().toISOString() });
      expect("S4", "same clientId again → duplicate, 200", dup, [200], (b) => b?.duplicate === true && b?.reportId === ar.body?.reportId || JSON.stringify(b));
      const ar2 = await p.post("/v1/arrival-report", { kind: "home", clientId: `${clientId}-b` });
      expect("S4", "second home arrival within 10 min → stored, push deduped", ar2, [201], (b) => b?.success === true || JSON.stringify(b), `notified ${ar2.body?.notified}`);
      await sleep(3000);
      const homes = (await inboxSince(g, tA)).filter((i) => act(i) === "arrival_report");
      rec("S4", "G got at most one home push for 3 sends", homes.length <= 1, homes.length);
      expect("S4", "arrival clientId with spaces → 400", await p.post("/v1/arrival-report", { kind: "home", clientId: "bad id!" }), [400]);
      expect("S4", "arrival arrivedAt garbage → 400", await p.post("/v1/arrival-report", { kind: "home", arrivedAt: "yesterday" }), [400]);
      const recent = await g.get("/v1/arrival-report/recent");
      const mine = (Array.isArray(recent.body) ? recent.body : []).find((x: any) => x.id === ar.body?.reportId);
      expect("S4", "G recent arrivals show the home arrival, no place", recent, [200], () => !!mine && mine.kind === "home" && mine.placeName === null || `entry ${JSON.stringify(mine)}`);
      if (mine) rec("S4", "contract: RecentArrivalReport decodes (displayName string, timestamp ISO)", isStr(mine.displayName) && isoOk(mine.timestamp), recent.status);
      expect("S4", "person's own 'recent' (as guardian of nobody) → []", await p.get("/v1/arrival-report/recent"), [200], (b) => Array.isArray(b) && b.length === 0 || `${JSON.stringify(b).slice(0, 80)}`);

      const hd = await p.delete("/v1/safe-zone/home");
      expect("S4", "home DELETE", hd, [200], (b) => b?.success === true);
      expect("S4", "home GET after delete → null", await p.get("/v1/safe-zone/home"), [200], (b) => b?.home === null);
      expect("S4", "home DELETE again → still success", await p.delete("/v1/safe-zone/home"), [200]);
      if (state.home) {
        const rr = await p.put("/v1/safe-zone/home", { latitude: state.home.latitude, longitude: state.home.longitude, radius: state.home.radius ?? state.home.radiusMeters, enabled: state.home.enabled });
        expect("S4", "original home put back", rr, [200]);
      }
      restore.pop();
    }

    // ---------------- S5. Family feed ----------------
    if (want("S5")) {
      const created: string[] = [];
      restore.push({ what: "family posts", fn: async () => { for (const id of created.splice(0)) await g.delete(`/v1/family/posts/${id}`); } });
      const tag = `synth-hs-${Date.now()}`;
      const text = `Bot home-social check ${new Date().toISOString()}`;
      const pst = await g.post("/v1/family/posts", { text, mediaURLs: [], clientPostId: tag });
      const postId = pst.body?.postId;
      if (postId) created.push(postId);
      expect("S5", "G posts text (clientPostId)", pst, [201], (b) => b?.postId === tag || JSON.stringify(b));
      expect("S5", "same clientPostId again → 200 same post", await g.post("/v1/family/posts", { text, mediaURLs: [], clientPostId: tag }), [200], (b) => b?.postId === tag);
      expect("S5", "P reusing G's clientPostId → 409", await p.post("/v1/family/posts", { text: "x", mediaURLs: [], clientPostId: tag }), [409]);
      expect("S5", "invalid clientPostId → 400", await g.post("/v1/family/posts", { text: "x", clientPostId: "a" }), [400]);
      expect("S5", "text 5001 chars → 400", await g.post("/v1/family/posts", { text: "x".repeat(5001) }), [400]);
      expect("S5", "no text, no media → 400", await g.post("/v1/family/posts", { text: "", mediaURLs: [] }), [400]);
      expect("S5", "10 photos → 400", await g.post("/v1/family/posts", { text: "x", mediaURLs: Array.from({ length: 10 }, (_, i) => `https://example.com/${i}.jpg`) }), [400]);
      expect("S5", "mediaURLs not an array → 400", await g.post("/v1/family/posts", { text: "x", mediaURLs: "https://example.com/a.jpg" }), [400]);
      expect("S5", "only an http:// photo, no text → 400 (dropped)", await g.post("/v1/family/posts", { mediaURLs: ["http://example.com/a.jpg"] }), [400]);
      const blank = await g.post("/v1/family/posts", { text: "   ", mediaURLs: [], clientPostId: `${tag}-blank` });
      if (blank.body?.postId) created.push(blank.body.postId);
      expect("S5", "whitespace-only post → 400", blank, [400], undefined, blank.status === 201 ? "ACCEPTED (empty-looking post in the family feed)" : undefined);
      const max = await g.post("/v1/family/posts", { text: "y".repeat(5000), mediaURLs: [], clientPostId: `${tag}-max` });
      if (max.body?.postId) created.push(max.body.postId);
      expect("S5", "text exactly 5000 chars → 201", max, [201]);

      // Photo
      expect("S5", "upload png type → 400", await g.post("/v1/family/upload", { data: TINY_JPEG, mimeType: "image/png" }), [400]);
      expect("S5", "upload without data → 400", await g.post("/v1/family/upload", { mimeType: "image/jpeg" }), [400]);
      const up = await g.post("/v1/family/upload", { data: TINY_JPEG, mimeType: "image/jpeg" });
      const url: string | undefined = up.body?.url;
      expect("S5", "upload 1×1 JPEG", up, [200], (b) => isStr(b?.url) && /^https:\/\/storage\.googleapis\.com\/[^/]+\/family\/synthbot-to-guardian-1\//.test(b.url) || `url ${b?.url}`);
      let photoPost: string | undefined;
      if (url) {
        expect("S5", "P cannot attach G's photo (no text) → 400", await p.post("/v1/family/posts", { mediaURLs: [url] }), [400]);
        const pp = await g.post("/v1/family/posts", { text: "photo check", mediaURLs: [url], clientPostId: `${tag}-photo` });
        photoPost = pp.body?.postId;
        if (photoPost) created.push(photoPost);
        expect("S5", "G posts the photo", pp, [201]);
        const raw = await fetch(url).catch(() => null);
        rec("S5", "raw storage URL is private (not 200)", !!raw && raw.status !== 200, raw?.status ?? "err");
      }

      // P sees it, comments; G sees the comment
      const feedP = await p.get("/v1/family/posts");
      const listP = Array.isArray(feedP.body) ? feedP.body : [];
      const seen = listP.find((x: any) => x.id === tag);
      expect("S5", "P's feed shows G's post", feedP, [200], () => !!seen || "missing", `${listP.length} posts, ${feedP.latencyMs} ms`);
      rec("S5", "contract: every feed post decodes (id, createdAt ISO, comments)", listP.every(postDecodes), feedP.status, `${listP.filter((x: any) => !postDecodes(x)).length} bad`);
      if (seen) rec("S5", "post fields: author name / initial / text", seen.authorId === G && isStr(seen.authorName) && seen.authorInitial !== "" && seen.text === text, feedP.status,
        `${seen.authorName} / ${seen.authorInitial}`);
      if (photoPost) {
        const ph = listP.find((x: any) => x.id === photoPost);
        const signed = ph?.mediaURLs?.[0];
        rec("S5", "P gets a signed photo link", isStr(signed) && /X-Goog-Signature|Signature=/.test(signed), feedP.status, signed ? "signed" : "missing");
        if (isStr(signed)) {
          const f = await fetch(signed).catch(() => null);
          rec("S5", "signed link opens (200 image/jpeg)", !!f && f.status === 200 && /image\/jpeg/.test(f.headers.get("content-type") ?? ""), f?.status ?? "err", f?.headers.get("content-type") ?? undefined);
        }
      }
      const cm = await p.post(`/v1/family/posts/${tag}/comments`, { text: "Received" });
      expect("S5", "P comments", cm, [201], (b) => isStr(b?.commentId));
      expect("S5", "blank comment → 400", await p.post(`/v1/family/posts/${tag}/comments`, { text: "  " }), [400]);
      expect("S5", "comment 2001 chars → 400", await p.post(`/v1/family/posts/${tag}/comments`, { text: "c".repeat(2001) }), [400]);
      const c2k = await p.post(`/v1/family/posts/${tag}/comments`, { text: "c".repeat(2000) });
      expect("S5", "comment 2000 chars → 201", c2k, [201]);
      expect("S5", "comment on a missing post → 404", await p.post("/v1/family/posts/synth-no-such-post-x/comments", { text: "x" }), [404]);
      const feedG = await g.get("/v1/family/posts");
      const mineG = (Array.isArray(feedG.body) ? feedG.body : []).find((x: any) => x.id === tag);
      expect("S5", "G sees P's comments, count 2", feedG, [200], () => !!mineG && mineG.commentCount === 2 && mineG.comments?.some((c: any) => c.authorId === P && c.text === "Received") ||
        `count ${mineG?.commentCount}`);

      // Edit
      expect("S5", "P cannot edit G's post → 403", await p.put(`/v1/family/posts/${tag}`, { text: "hacked" }), [403]);
      expect("S5", "edit to empty → 400", await g.put(`/v1/family/posts/${tag}`, { text: " " }), [400]);
      expect("S5", "edit 5001 chars → 400", await g.put(`/v1/family/posts/${tag}`, { text: "z".repeat(5001) }), [400]);
      expect("S5", "G edits his post", await g.put(`/v1/family/posts/${tag}`, { text: `${text} (edited)` }), [200], (b) => b?.success === true);
      const fe = await p.get("/v1/family/posts");
      const ed = (Array.isArray(fe.body) ? fe.body : []).find((x: any) => x.id === tag);
      rec("S5", "P sees the edit", ed?.text === `${text} (edited)`, fe.status, ed?.text?.slice(-12));
      expect("S5", "edit a missing post → 404", await g.put("/v1/family/posts/synth-no-such-post-x", { text: "x" }), [404]);

      // Badges: P has unread from G
      const bd = await p.get("/v1/badges");
      expect("S5", "badges (P): unreadPosts ≥ 1", bd, [200], (b) => b?.unreadPosts >= 1 && isInt(b?.overdueCheckins) && isInt(b?.activeSOS) || JSON.stringify(b), JSON.stringify(bd.body));
      const bdG = await g.get("/v1/badges");
      expect("S5", "badges (G)", bdG, [200], (b) => isInt(b?.unreadPosts) && b?.activeSOS === 0 || JSON.stringify(b), JSON.stringify(bdG.body));

      // Family post pushes (observation: none are sent)
      await sleep(2000);
      const pp2 = (await inboxSince(p, started)).filter((i) => /family|post|comment/i.test(String(act(i))));
      rec("S5", "P inbox: any family post push (observation)", true, pp2.length, pp2.map(act).join(",") || "none");

      // Delete
      expect("S5", "P cannot delete G's post → 403", await p.delete(`/v1/family/posts/${tag}`), [403]);
      for (const id of [...created]) {
        const d = await g.delete(`/v1/family/posts/${id}`);
        expect("S5", `G deletes post ${id.slice(-8)}`, d, [200], (b) => b?.success === true);
        if (d.ok) created.splice(created.indexOf(id), 1);
      }
      expect("S5", "comment on the deleted post → 404", await p.post(`/v1/family/posts/${tag}/comments`, { text: "x" }), [404]);
      const fd = await p.get("/v1/family/posts");
      rec("S5", "deleted posts gone from P's feed", !(Array.isArray(fd.body) ? fd.body : []).some((x: any) => String(x.id).startsWith(tag)), fd.status);
      if (url) {
        // The photo object outlives its post (observation: no API removes it)
        rec("S5", "photo object left in Storage after post delete (observation)", true, "-", "family/<uid>/<ms>.jpg not deleted by DELETE /posts/:id");
      }
      restore.pop();
    }

    // ---------------- S6. Medical card ----------------
    if (want("S6")) {
      const c0 = state.card;
      rec("S6", "contract: start card decodes (MedicalCardData)", cardDecodes(c0) === true, card0.status, String(cardDecodes(c0)));
      const emptyCard = { bloodType: null, allergies: [], medications: [], medicationItems: [], conditions: [], insuranceProvider: null,
        insurancePolicyNumber: null, emergencyNote: null, organDonor: false, weight: null, height: null };
      const original = c0 ? { ...emptyCard, ...c0 } : emptyCard;
      restore.push({ what: "medical card", fn: () => p.put("/v1/medical-card", original) });
      const card = {
        bloodType: "O+", allergies: ["synthbot-test"], medications: ["synth med"],
        medicationItems: [{ id: "synth-med-1", name: "Synth", storageLocation: "drawer", dosage: "1/day", isEmergency: true }],
        conditions: [], insuranceProvider: "Synth Insurance", insurancePolicyNumber: "SYNTH-0000", emergencyNote: "Bot test card",
        organDonor: false, weight: 60, height: 165,
      };
      expect("S6", "card PUT", await p.put("/v1/medical-card", card), [200], (b) => b?.success === true);
      const cg = await p.get("/v1/medical-card");
      expect("S6", "card GET matches", cg, [200], (b) => b?.bloodType === "O+" && b?.medicationItems?.[0]?.isEmergency === true && b?.weight === 60 || JSON.stringify(b).slice(0, 120));
      rec("S6", "contract: card decodes", cardDecodes(cg.body) === true, cg.status);
      for (const [label, body] of [
        ["bloodType 11 chars", { bloodType: "ABCDEFGHIJK" }],
        ["51 allergies", { allergies: Array.from({ length: 51 }, (_, i) => `a${i}`) }],
        ["weight -1", { weight: -1 }],
        ["height 301", { height: 301 }],
        ["organDonor 'yes'", { organDonor: "yes" }],
        ["medication without isEmergency", { medicationItems: [{ id: "x", name: "x", storageLocation: "", dosage: "" }] }],
        ["note 1001 chars", { emergencyNote: "n".repeat(1001) }],
      ] as const) {
        expect("S6", `card ${label} → 400`, await p.put("/v1/medical-card", body), [400]);
      }
      const healthWas = state.perms?.canSeeHealth === true;
      if (!healthWas) expect("S6", "G without health permission → 403", await g.get(`/v1/medical-card/${P}`), [403]);
      expect("S6", "G reading someone not his → 403", await g.get(`/v1/medical-card/${OTHER_P}`), [403]);
      expect("S6", "G editing someone not his → 403", await g.put(`/v1/medical-card/${OTHER_P}`, { emergencyNote: "x" }), [403]);
      restore.push({ what: "health permission", fn: () => p.put(`/v1/protected/guardians/${G}/permissions`, { canSeeHealth: healthWas }) });
      expect("S6", "P lets G see health", await p.put(`/v1/protected/guardians/${G}/permissions`, { canSeeHealth: true }), [200]);
      const pg = await p.get("/v1/protected/guardians");
      const pr = (Array.isArray(pg.body) ? pg.body : []).find((x: any) => (x.id ?? x.guardianId) === G);
      rec("S6", "only canSeeHealth changed", !!pr && pr.permissions.canSeeHealth === true &&
        ["canSeeLocation", "canSeeBattery", "canSeePhoneActivity", "canHearEmergencyAudio"].every((k) => pr.permissions[k] === state.perms[k] || state.perms[k] === undefined),
        pg.status, JSON.stringify(pr?.permissions));
      const gc = await g.get(`/v1/medical-card/${P}`);
      expect("S6", "G reads her card (health on)", gc, [200], (b) => b?.bloodType === "O+" && b?.insurancePolicyNumber === "SYNTH-0000" || JSON.stringify(b).slice(0, 100));
      expect("S6", "G edits a field", await g.put(`/v1/medical-card/${P}`, { emergencyNote: "Edited by guardian bot" }), [200]);
      expect("S6", "G edit with a bad field → 400", await g.put(`/v1/medical-card/${P}`, { weight: "heavy" }), [400]);
      const after = await p.get("/v1/medical-card");
      expect("S6", "P sees G's edit, other fields kept", after, [200], (b) => b?.emergencyNote === "Edited by guardian bot" && b?.bloodType === "O+" && b?.allergies?.[0] === "synthbot-test" || JSON.stringify(b).slice(0, 120));
      expect("S6", "P turns health off again", await p.put(`/v1/protected/guardians/${G}/permissions`, { canSeeHealth: healthWas }), [200]);
      restore.pop();
      if (!healthWas) expect("S6", "G loses access at once → 403", await g.get(`/v1/medical-card/${P}`), [403]);

      // Share link (only when she had none: a new link would revoke an existing one)
      if (state.sharesP === 0) {
        restore.push({ what: "medical share", fn: () => p.delete("/v1/medical-card/share") });
        const sh = await p.post("/v1/medical-card/share", {});
        const token: string | undefined = sh.body?.token;
        expect("S6", "share link created", sh, [200], (b) => /^[a-f0-9]{64}$/.test(b?.token ?? "") && Math.abs(Date.parse(b?.expiresAt) - Date.now() - 365 * 86400_000) < 3600_000 || "shape");
        if (token) {
          const pubCard = await pub.get(`/v1/medical-card/share/${token}`, { auth: false });
          expect("S6", "public link shows the card (no auth)", pubCard, [200], (b) => b?.bloodType === "O+" && isStr(b?.name) || JSON.stringify(b).slice(0, 100));
          rec("S6", "public link hides policy number", pubCard.ok && !("insurancePolicyNumber" in (pubCard.body ?? {})) && !JSON.stringify(pubCard.body).includes("SYNTH-0000"), pubCard.status);
          rec("S6", "public link: no emergency contacts (bot has none)", Array.isArray(pubCard.body?.emergencyContacts) && pubCard.body.emergencyContacts.length === 0, pubCard.status);
          rec("S6", "public link: structured medications (observation)", true, pubCard.status,
            `keys ${Object.keys(pubCard.body ?? {}).join(",")}; medicationItems ${"medicationItems" in (pubCard.body ?? {}) ? "present" : "absent"}`);
          const ex = await p.post("/v1/user/export", {});
          rec("S6", "export does not leak the live share token", ex.ok && !ex.text.includes(token), ex.status, `${ex.latencyMs} ms`);
          expect("S6", "malformed token → 404", await pub.get("/v1/medical-card/share/abc", { auth: false }), [404]);
          const rv = await p.delete("/v1/medical-card/share");
          expect("S6", "revoke link", rv, [200], (b) => b?.revoked === 1 || JSON.stringify(b));
          expect("S6", "revoked link → 404", await pub.get(`/v1/medical-card/share/${token}`, { auth: false }), [404]);
        }
        restore.pop();
      } else {
        rec("S6", "share link test skipped (she already has a link; creating one would revoke it)", true, "-", `shares ${state.sharesP}`);
      }
      const put = await p.put("/v1/medical-card", original);
      expect("S6", "card restored", put, [200]);
      const fin = await p.get("/v1/medical-card");
      rec("S6", "card end state", c0 === null ? fin.body !== null : JSON.stringify(fin.body) === JSON.stringify(c0), fin.status,
        c0 === null ? "was null; now an empty card (no DELETE route)" : "same as start");
      restore.pop();
    }

    // ---------------- S7. Prefs, consent, widget, export ----------------
    if (want("S7")) {
      const prefs0 = state.prefsG ?? {};
      const keys = ["familyFeed", "advisoryAlerts"] as const;
      const restoreBody = Object.fromEntries(keys.map((k) => [k, typeof prefs0[k] === "boolean" ? prefs0[k] : true]));
      restore.push({ what: "notification prefs", fn: () => g.put("/v1/user/notification-preferences", restoreBody) });
      const flip = Object.fromEntries(keys.map((k) => [k, !(restoreBody as any)[k]]));
      expect("S7", "notification prefs PUT", await g.put("/v1/user/notification-preferences", { ...flip, sosAlerts: "nope" }), [200]);
      const ex1 = await g.post("/v1/user/export", {});
      const np = ex1.body?.profile?.notificationPrefs ?? {};
      rec("S7", "prefs stored; non-boolean ignored; other keys untouched", keys.every((k) => np[k] === (flip as any)[k]) &&
        np.sosAlerts === prefs0.sosAlerts && np.checkinReminder === prefs0.checkinReminder, ex1.status, JSON.stringify(np));
      expect("S7", "notification prefs restored", await g.put("/v1/user/notification-preferences", restoreBody), [200]);
      restore.pop();

      const ver = state.meP?.dataTransferConsentVersion ?? "2026-10-31";
      expect("S7", "consent cross_border_transfer (same version)", await p.post("/v1/user/consent", { type: "cross_border_transfer", version: ver }), [200]);
      expect("S7", "consent wrong type → 400", await p.post("/v1/user/consent", { type: "marketing", version: "1" }), [400]);
      expect("S7", "consent version 21 chars → 400", await p.post("/v1/user/consent", { type: "cross_border_transfer", version: "v".repeat(21) }), [400]);
      const rec1 = { item: "synth.check", copyVersion: "v1.0", action: "granted", at: new Date().toISOString(), appVersion: "synth", locale: "en_CA", deviceId: "synth" };
      expect("S7", "consent records (1 granted)", await p.post("/v1/user/consent", { records: [rec1] }), [200], (b) => b?.recorded === 1);
      expect("S7", "consent records [] → 400", await p.post("/v1/user/consent", { records: [] }), [400]);
      expect("S7", "consent records with bad 'at' → 400", await p.post("/v1/user/consent", { records: [{ ...rec1, at: "now" }] }), [400]);
      // What the apps really send for an onboarding Skip (1.0 + 1.1) and the auto-trip sharing switch (1.1)
      expect("S7", "contract 1.0: onboarding Skip record (action 'skipped') accepted", await p.post("/v1/user/consent", {
        records: [{ ...rec1, item: "synth.skip_check", action: "skipped" }] }), [200]);
      expect("S7", "contract 1.1: auto-trip sharing record (action 'sharing_changed_guardians') accepted", await p.post("/v1/user/consent", {
        records: [{ ...rec1, item: "synth.share_check", action: "sharing_changed_guardians" }] }), [200]);
      const me2 = await p.get("/v1/user/me");
      rec("S7", "consent version unchanged on /me", me2.body?.dataTransferConsentVersion === state.meP?.dataTransferConsentVersion || state.meP?.dataTransferConsentVersion == null,
        me2.status, `${state.meP?.dataTransferConsentVersion} → ${me2.body?.dataTransferConsentVersion}`);

      const wd = await p.get("/v1/widget/data");
      expect("S7", "widget data (P)", wd, [200], (b) => b?.role === "protected" && b?.cityName === "Toronto" && b?.hasActiveSOS === false && b?.guardianCount >= 1 || JSON.stringify(b));
      if (state.checkinAt) rec("S7", "widget lastCheckIn = the check-in", wd.body?.lastCheckIn && Math.abs(Date.parse(wd.body.lastCheckIn) - Date.parse(state.checkinAt)) < 2000, wd.status, wd.body?.lastCheckIn);
      if (state.dashRow) rec("S7", "widget battery = dashboard battery", wd.body?.batteryLevel === state.dashRow.batteryLevel || state.dashRow.batteryLevel === null, wd.status,
        `${wd.body?.batteryLevel} vs ${state.dashRow.batteryLevel}`);
      const wdG = await g.get("/v1/widget/data");
      expect("S7", "widget data (G)", wdG, [200], (b) => b?.role === "guardian" || JSON.stringify(b));

      const ex = await p.post("/v1/user/export", {});
      expect("S7", "export (P)", ex, [200], (b) => b?.userId === P && !!b?.profile && Array.isArray(b?.familyPosts) && Array.isArray(b?.checkins) || "shape",
        `${ex.text.length} bytes, ${ex.latencyMs} ms`);
      rec("S7", "export: no other person's medical card / profile", ex.ok && !ex.text.includes("\"displayName\":\"Bot sh-") , ex.status);
      rec("S7", "export latency < 3 s", ex.latencyMs < 3000, ex.status, `${ex.latencyMs} ms`, ex.latencyMs);
      expect("S7", "export no auth → 401", await pub.post("/v1/user/export", {}, { auth: false }), [401]);
    }

    // ---------------- S8. Emergency text, consulate, advisories, nearby ----------------
    if (want("S8")) {
      for (const lang of ["en", "fr", "zh"]) {
        const r = await pub.get(`/v1/emergency-text/${lang}`, { auth: false });
        expect("S8", `emergency text ${lang} (no auth)`, r, [200], (b) => isStr(b?.helpText) && isStr(b?.emergencyNumber) && isStr(b?.language) || JSON.stringify(b));
        if (lang !== "en") rec("S8", `emergency text ${lang} differs from en`, r.body?.helpText && !/I need help/.test(r.body.helpText), r.status, r.body?.helpText?.slice(0, 30));
      }
      const zh = await pub.get("/v1/emergency-text/zh-Hans", { auth: false });
      rec("S8", "emergency text 'zh-Hans' (the app's code) → Chinese? (observation)", true, zh.status, String(zh.body?.language));
      const xx = await pub.get("/v1/emergency-text/xx", { auth: false });
      expect("S8", "unknown language → English fallback", xx, [200], (b) => b?.language === "English");
      const proto = await pub.get("/v1/emergency-text/constructor", { auth: false });
      expect("S8", "language 'constructor' → English fallback (not empty / 500)", proto, [200], (b) => b?.language === "English" || `body ${proto.text.slice(0, 60) || "(empty)"}`);
      const all = await pub.get("/v1/emergency-text", { auth: false });
      expect("S8", "all phrases", all, [200], (b) => !!b?.en && !!b?.fr && !!b?.zh);
      expect("S8", "emergency-text consulate list (auth)", await p.get("/v1/emergency-text/consulate"), [200], (b) => Array.isArray(b) && b.length > 0);
      expect("S8", "emergency-text consulate list no auth → 401", await pub.get("/v1/emergency-text/consulate", { auth: false }), [401]);
      const ec = await p.get("/v1/emergency-text/consulate/ca");
      expect("S8", "emergency-text consulate CA", ec, [200], (b) => isStr(b?.countryName) && isStr(b?.emergencyNumber) || JSON.stringify(b).slice(0, 100), `emergency ${ec.body?.emergencyNumber}`);
      expect("S8", "emergency-text consulate ZZ → 404", await p.get("/v1/emergency-text/consulate/ZZ"), [404]);

      const cl = await pub.get("/v1/consulate", { auth: false });
      expect("S8", "consulate list", cl, [200], (b) => Array.isArray(b) && b.length > 0, `${Array.isArray(cl.body) ? cl.body.length : 0} countries`);
      for (const cc of ["CA", "gb", "FR"]) {
        const c = await pub.get(`/v1/consulate/${cc}`, { auth: false });
        expect("S8", `consulate ${cc}`, c, [200, 404], (b) => c.status === 404 || (b?.countryCode === cc.toUpperCase() && !!b?.name) || JSON.stringify(b).slice(0, 80),
          c.ok ? `emergency ${JSON.stringify(c.body?.emergency ?? c.body?.emergencyNumbers)?.slice(0, 60)}` : "not listed");
      }
      expect("S8", "consulate ZZ → 404", await pub.get("/v1/consulate/ZZ", { auth: false }), [404]);
      const ca = await pub.get("/v1/consulate/CA", { auth: false });
      const ecCA = ec.body?.emergencyNumber, numCA = ca.body?.emergency;
      rec("S8", "CA emergency number same in both endpoints", !ecCA || !numCA || String(ecCA) === String(numCA), "-", `${ecCA} vs ${numCA}`);
      expect("S8", "consulate selected/me (P)", await p.get("/v1/consulate/selected/me"), [200]);

      const adv = await p.get("/v1/advisories/current", { query: { lang: "en" } });
      expect("S8", "advisories current (P in Toronto)", adv, [200], (b) => Array.isArray(b?.advisories) && (b.country === null || isStr(b.country)) || JSON.stringify(b),
        `country ${adv.body?.country} source ${adv.body?.countrySource} n=${adv.body?.advisories?.length}`);
      rec("S8", "advisories: country from her location = CA", adv.body?.country === "CA", adv.status, String(adv.body?.country));
      if (Array.isArray(adv.body?.advisories)) {
        const bad = adv.body.advisories.filter((a: any) => !(isStr(a.id) && Array.isArray(a.countries) && isStr(a.severity) && isStr(a.title) && isStr(a.body) && isStr(a.sourceUrl)));
        rec("S8", "contract 1.1: TravelAdvisory decodes", bad.length === 0, adv.status, `${adv.body.advisories.length} advisories`);
      }
      expect("S8", "advisories ?country=C → 400", await p.get("/v1/advisories", { query: { country: "C" } }), [400]);
      expect("S8", "advisories ?country=CA", await p.get("/v1/advisories", { query: { country: "CA", lang: "fr" } }), [200], (b) => b?.country === "CA" && Array.isArray(b?.advisories));
      expect("S8", "advisory bad id → 400", await p.get("/v1/advisories/bad id!"), [400]);
      expect("S8", "advisory unknown id → 404", await p.get("/v1/advisories/synth-no-such"), [404]);
      const advG = await g.get("/v1/advisories/current");
      expect("S8", "advisories current (G, no recent location?)", advG, [200], undefined, `country ${advG.body?.country}`);

      for (const [name, lat, lng] of [["Toronto", 43.6532, -79.3832], ["London", 51.5074, -0.1278], ["Shanghai", 31.2304, 121.4737]] as const) {
        const n = await p.get("/v1/nearby/alerts", { query: { lat, lng, radiusKm: 30 }, timeoutMs: 30_000 });
        const c = nearbyDecodes10(n.body);
        expect("S8", `nearby ${name}`, n, [200], () => c, `${n.latencyMs} ms; ${n.body?.alerts?.length ?? 0} alerts; ${Object.entries<any>(n.body?.coverage ?? {}).map(([k, v]) => `${k}:${v.status}`).join(" ")}`);
        rec("S8", `nearby ${name} latency < 3 s`, n.latencyMs < 3000, n.status, `${n.latencyMs} ms`, n.latencyMs);
      }
      const n2 = await p.get("/v1/nearby/alerts", { query: { lat: LAT, lng: LNG, radiusKm: 7 } });
      expect("S8", "nearby radius 7 → falls back to 30", n2, [200], (b) => b?.radiusKm === 30);
      expect("S8", "nearby lat 91 → 400", await p.get("/v1/nearby/alerts", { query: { lat: 91, lng: 0 } }), [400]);
      expect("S8", "nearby without lat → 400", await p.get("/v1/nearby/alerts", { query: { lng: 0 } }), [400]);
      expect("S8", "nearby no auth → 401", await pub.get("/v1/nearby/alerts", { query: { lat: LAT, lng: LNG }, auth: false }), [401]);
    }
  } finally {
    // ---------------- Restore anything still pending ----------------
    for (const r of restore.reverse()) {
      try {
        const x = await r.fn();
        rec("END", `restore ${r.what}`, !x || (x as ApiResponse).ok, x ? (x as ApiResponse).status : "-");
      } catch (e) {
        rec("END", `restore ${r.what}`, false, "err", (e as Error).message);
      }
    }
    // ---------------- End-state comparison ----------------
    try {
      const g1 = await p.get("/v1/protected/guardians");
      const gr = (Array.isArray(g1.body) ? g1.body : []).find((x: any) => (x.id ?? x.guardianId) === G);
      rec("END", "link permissions as at start", JSON.stringify(gr?.permissions) === JSON.stringify(state.perms), g1.status, JSON.stringify(gr?.permissions));
      const w1 = await g.get(`/v1/guardian/watch/${P}`);
      rec("END", "watch settings as at start", JSON.stringify(w1.body?.settings) === JSON.stringify(state.watchSettings), w1.status);
      const i1 = await p.get("/v1/protected/inactivity-settings");
      rec("END", "inactivity settings as at start", JSON.stringify(i1.body) === JSON.stringify(state.inactivity), i1.status);
      const h1 = await p.get("/v1/safe-zone/home");
      const sameHome = state.home === null ? h1.body?.home === null
        : h1.body?.home?.latitude === state.home.latitude && h1.body?.home?.radius === state.home.radius && h1.body?.home?.enabled === state.home.enabled;
      rec("END", "home as at start", sameHome, h1.status);
      const z1 = await p.get("/v1/safe-zones"), z2 = await g.get("/v1/safe-zones");
      rec("END", "safe zones as at start", JSON.stringify(z1.body) === JSON.stringify(state.zonesP) && JSON.stringify(z2.body) === JSON.stringify(state.zonesG), `${z1.status}/${z2.status}`);
      const wb1 = await p.get("/v1/watch-back"), wb2 = await g.get("/v1/watch-back");
      rec("END", "watch-back as at start", JSON.stringify(wb1.body) === JSON.stringify(state.wbP) && JSON.stringify(wb2.body) === JSON.stringify(state.wbG), `${wb1.status}/${wb2.status}`);
      const c1 = await p.get("/v1/medical-card");
      rec("END", "medical card as at start", state.card === null ? true : JSON.stringify(c1.body) === JSON.stringify(state.card), c1.status,
        state.card === null ? `start null, now ${c1.body === null ? "null" : "empty card"}` : undefined);
      const exP = await p.post("/v1/user/export", {}), exG = await g.post("/v1/user/export", {});
      const tel = exP.body?.lastKnownLocation ?? {};
      const nowPaused = tel.trackingPaused === true && (tel.trackingPausedUntil?._seconds ?? 0) * 1000 > Date.now();
      rec("END", "tracking pause as at start", nowPaused === (paused0 && (pausedUntilMs0 ?? 0) > Date.now()), exP.status, `paused ${nowPaused}`);
      rec("END", "G notification prefs equivalent to start", ["familyFeed", "advisoryAlerts"].every((k) => (exG.body?.profile?.notificationPrefs?.[k] ?? true) === (state.prefsG?.[k] ?? true)),
        exG.status, JSON.stringify(exG.body?.profile?.notificationPrefs));
      const shares = Array.isArray(exP.body?.medicalCardShares) ? exP.body.medicalCardShares.length : -1;
      rec("END", "medical share links as at start", shares === state.sharesP, exP.status, `${shares}`);
      const fp = Array.isArray(exG.body?.familyPosts) ? exG.body.familyPosts.filter((x: any) => /Bot home-social|photo check|^y+$/.test(String(x.text))).length : -1;
      rec("END", "no test family posts left", fp === 0, exG.status, `${fp}`);
    } catch (e) {
      rec("END", "end-state comparison", false, "err", (e as Error).message);
    }
  }

  const fails = rows.filter((r) => !r.ok);
  process.stderr.write(`\n${rows.length} checks, ${rows.length - fails.length} pass, ${fails.length} fail\n`);
  for (const r of rows) process.stderr.write(`${r.ok ? "PASS" : "FAIL"}  ${r.part.padEnd(3)} ${String(r.status).padEnd(6)} ${r.step}${r.note ? "  — " + r.note : ""}\n`);
  process.exit(fails.length ? 1 : 0);
}

function b2s(a: any): string {
  return a ? `${a.kind}/${a.action}` : "null";
}

main().catch((e) => { process.stderr.write(`ERROR ${(e as Error).stack ?? (e as Error).message}\n`); process.exit(2); });
