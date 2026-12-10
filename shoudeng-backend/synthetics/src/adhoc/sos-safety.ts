/**
 * Ad-hoc production check (2026-12-10), sos-safety area, bots only:
 *   synthbot-sh-person-1 (P) and her guardian synthbot-sh-guardian-1 (G).
 *   synthbot-outsider-1 is used only for calls that must be refused.
 *
 * Phases (SOS_SAFETY_PHASES, comma list; default all):
 *   pre      guards + starting state
 *   checkin  check-in → guardian lastCheckIn / timeline / push
 *   timer    home timer set / extend / expire / dismiss, guardian view, pushes
 *   alarm    silent alarm schedule / get / confirm
 *   safety   safety checks (windows, codeword, wrong×3, escalate, proactive, requests toggle, safe word)
 *   sosA     long-press SOS: dedupe, guardian views, route, voice notes, end-failed, ack, person resolves
 *   hidden   location hidden from G: home timer expire push + silent SOS (lockScreenSilent), guardian resolves
 *   sosC     voiceCommand SOS + safety-check duress (joins it) + duress "end" + weak end + guardian resolves
 *   restore  always runs: permissions, safety-check requests, silent alarm, timer
 *
 * SOS creates are counted in ~/synth/sos-safety-sos-count.json; the script refuses a
 * trigger past SOS_SAFETY_MAX_TRIGGERS (4, every POST /v1/sos/trigger counted).
 */
import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { ApiClient, ApiResponse } from "../api";
import { resolveEnv } from "../env";
import { BotPool } from "../pool";

type Row = { part: string; step: string; ok: boolean; status: number | string; ms?: number; note?: string };
const rows: Row[] = [];
const started = new Date().toISOString();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function rec(part: string, step: string, ok: boolean, status: number | string, note?: string, ms?: number) {
  const slow = ms !== undefined && ms > 3000 ? ` [SLOW ${ms} ms]` : "";
  const row = { part, step, ok, status, ms, note: (note ?? "") + slow || undefined };
  rows.push(row);
  process.stdout.write(JSON.stringify(row) + "\n");
}
const errOf = (r: ApiResponse) => (r.body && (r.body.code || r.body.error)) ? `${r.body.code ?? ""} ${r.body.error ?? ""}`.trim() : r.text?.slice(0, 120);
const short = (o: unknown, n = 220) => { try { return JSON.stringify(o).slice(0, n); } catch { return String(o); } };

// ---------------------------------------------------------------------------
// Contract checks (iOS Codable)
// ---------------------------------------------------------------------------
const isStr = (v: unknown) => typeof v === "string";
const isNum = (v: unknown) => typeof v === "number" && Number.isFinite(v);
const isInt = (v: unknown) => Number.isInteger(v);
const isBool = (v: unknown) => typeof v === "boolean";
const nul = (v: unknown) => v === null || v === undefined;
const isDate = (v: unknown) => isStr(v) && !Number.isNaN(Date.parse(v as string)) && /T.*(Z|[+-]\d\d:?\d\d)$/.test(v as string);

/** 1.0 SOSStatus: synthesized Codable (strict): any problem fails the whole SOS. */
function sos10Problems(s: any): string[] {
  const p: string[] = [];
  if (!s || typeof s !== "object") return ["not an object"];
  const req = (k: string, ok: (v: unknown) => boolean, opt = false) => {
    const v = s[k];
    if (v === undefined || v === null) { if (!opt) p.push(`${k} missing/null`); return; }
    if (!ok(v)) p.push(`${k} bad type ${short(v, 40)}`);
  };
  req("sosEventId", isStr); req("protectedPersonId", isStr); req("personName", isStr);
  req("triggeredAt", isDate, true); req("triggerMethod", isStr, true);
  req("latitude", isNum, true); req("longitude", isNum, true); req("batteryLevel", isNum, true);
  req("escalationState", isStr); req("nextStep", isStr, true); req("nextStepAt", isDate, true);
  req("guardiansNotified", isInt);
  if (!nul(s.notifiedGuardianIds) && !(Array.isArray(s.notifiedGuardianIds) && s.notifiedGuardianIds.every(isStr))) p.push("notifiedGuardianIds");
  req("callsPlaced", isInt); req("shareLinkSent", isBool); req("noGuardians", isBool); req("emergencyContactsNotified", isInt);
  req("acknowledgedBy", isStr, true); req("acknowledgedByName", isStr, true); req("acknowledgedAt", isDate, true);
  req("elapsedSeconds", isInt); req("locationUpdatedAt", isDate, true);
  if (!nul(s.trail)) {
    if (!Array.isArray(s.trail)) p.push("trail not array");
    else s.trail.forEach((t: any, i: number) => {
      if (!isNum(t?.latitude) || !isNum(t?.longitude) || !(nul(t?.at) || isStr(t?.at))) p.push(`trail[${i}] ${short(t, 60)}`);
    });
  }
  if (!nul(s.route)) {
    const r = s.route;
    if (!isStr(r.name) || !isNum(r.latitude) || !isNum(r.longitude) || !isStr(r.mode) || !(nul(r.sharedAt) || isStr(r.sharedAt))) p.push(`route ${short(r, 80)}`);
  }
  req("crewNotified", isInt, true);
  if (!nul(s.crewResponses)) {
    if (!Array.isArray(s.crewResponses)) p.push("crewResponses not array");
    else s.crewResponses.forEach((c: any, i: number) => {
      if (!isStr(c?.memberId) || !isStr(c?.name) || !isStr(c?.response) || !(nul(c?.at) || isDate(c?.at)) || !(nul(c?.distanceM) || isInt(c?.distanceM))) p.push(`crewResponses[${i}]`);
    });
  }
  return p;
}
/** 1.1 is lossy: only the two ids are required. */
const sos11Problems = (s: any) => (s && isStr(s.sosEventId) && isStr(s.protectedPersonId) ? [] : ["ids missing"]);
/** 1.1 SafetyCheckStatus (synthesized Codable). */
function scProblems(k: any): string[] {
  if (!k || typeof k !== "object") return ["check missing"];
  const p: string[] = [];
  for (const f of ["id", "personId", "status"]) if (!isStr(k[f])) p.push(f);
  for (const f of ["proactive", "requestedByMe"]) if (!isBool(k[f])) p.push(f);
  if (!isInt(k.wrongAttempts)) p.push("wrongAttempts");
  if (!(nul(k.windowMinutes) || isInt(k.windowMinutes))) p.push("windowMinutes");
  for (const f of ["createdAt", "dueAt", "respondedAt", "escalatedAt"]) if (!(nul(k[f]) || isDate(k[f]))) p.push(f);
  if (!(nul(k.sosEventId) || isStr(k.sosEventId))) p.push("sosEventId");
  if (!nul(k.location) && !(isNum(k.location.latitude) && isNum(k.location.longitude) && isStr(k.location.source) && (nul(k.location.at) || isDate(k.location.at)))) p.push("location");
  return p;
}
const ESC = ["initiated", "hop1_notified", "hop1_acknowledged", "hop2_allNotified", "hop3_voiceCalling", "hop3_exhausted",
  "frozen", "resolved", "hop4_shareSent", "exhausted", "no_guardians"];

// ---------------------------------------------------------------------------
// SOS budget (across runs)
// ---------------------------------------------------------------------------
const COUNT_FILE = path.join(os.homedir(), "synth", "sos-safety-sos-count.json");
const MAX_TRIGGERS = Number(process.env.SOS_SAFETY_MAX_TRIGGERS ?? 4);
function triggerCount(): { posts: number; ids: string[] } {
  try { return JSON.parse(fs.readFileSync(COUNT_FILE, "utf8")); } catch { return { posts: 0, ids: [] }; }
}
function noteTrigger(id?: string) {
  const c = triggerCount();
  c.posts++;
  if (id && !c.ids.includes(id)) c.ids.push(id);
  fs.writeFileSync(COUNT_FILE, JSON.stringify(c));
}

async function main() {
  if (process.env.SYNTH_ALLOW_PROD !== "1") throw new Error("SYNTH_ALLOW_PROD=1 required");
  const env = resolveEnv({ target: "prod" }, process.env);
  const api = new ApiClient({ baseUrl: env.apiBase, timeoutMs: env.timeoutMs });
  const pool = new BotPool(env, api);
  const c = async (uid: string) => (await pool.get(uid)).client;
  const phases = new Set((process.env.SOS_SAFETY_PHASES ?? "pre,checkin,timer,alarm,safety,sosA,hidden,sosC").split(",").map((s) => s.trim()));
  phases.add("pre");

  const P = "synthbot-sh-person-1", G = "synthbot-sh-guardian-1", OUT = "synthbot-outsider-1";
  const p = await c(P), g = await c(G), out = await c(OUT);
  const LAT = 31.2304, LNG = 121.4737;

  // generic call recorder
  const call = async (part: string, step: string, pr: Promise<ApiResponse>, okCodes: number[], extra?: (r: ApiResponse) => string | null) => {
    const r = await pr;
    let ok = okCodes.includes(r.status);
    let note: string | undefined = ok ? undefined : errOf(r);
    if (ok && extra) {
      const bad = extra(r);
      if (bad) { ok = false; note = bad; }
    }
    rec(part, step, ok, r.status, note, r.latencyMs);
    return r;
  };
  const inbox = async (cl: ApiClient, sinceIso: string) => {
    const r = await cl.get("/v1/synthetic/inbox", { query: { since: new Date(Date.parse(sinceIso) - 1000).toISOString(), limit: 200 } });
    return (r.body?.items ?? []) as any[];
  };
  const pollInbox = async (cl: ApiClient, sinceIso: string, pred: (i: any) => boolean, timeoutMs = 15000) => {
    const t0 = Date.now();
    for (;;) {
      const items = await inbox(cl, sinceIso);
      const hit = items.find(pred);
      if (hit || Date.now() - t0 > timeoutMs) return { hit, items, ms: Date.now() - t0 };
      await sleep(1500);
    }
  };
  const act = (i: any) => i?.data?.action ?? "";
  const labels = (items: any[]) => items.map((i) => `${i.channel}:${act(i) || i.label}${i.data?.kind ? "/" + i.data.kind : ""}${i.data?.status ? "/" + i.data.status : ""}`).join(" | ").slice(0, 300);
  const timeline = async (cl: ApiClient, personId?: string, limit = 30) => {
    const r = await cl.get("/v1/timeline", { query: { personId, limit } });
    return (r.body?.entries ?? []) as any[];
  };

  // ======================= pre: guards + starting state =======================
  const ib = await p.get("/v1/synthetic/inbox", { query: { since: started, limit: 1 } });
  rec("pre", "guard: person inbox 200 (WP1 live)", ib.status === 200, ib.status);
  const ibg = await g.get("/v1/synthetic/inbox", { query: { since: started, limit: 1 } });
  rec("pre", "guard: guardian inbox 200", ibg.status === 200, ibg.status);
  const mp = await p.get("/v1/auth/methods"), mg = await g.get("/v1/auth/methods");
  const phonesNull = mp.status === 200 && mg.status === 200 && mp.body?.phone === null && mg.body?.phone === null;
  rec("pre", "guard: phone null (person + guardian)", phonesNull, `${mp.status}/${mg.status}`);
  const ec = await p.get("/v1/emergency-contacts");
  const ecList = Array.isArray(ec.body) ? ec.body : ec.body?.contacts ?? null;
  const ecEmpty = ec.status === 200 && Array.isArray(ecList) && ecList.length === 0;
  rec("pre", "guard: no emergency contacts", ecEmpty, ec.status, ecEmpty ? undefined : short(ec.body, 80));
  const circle = await g.get("/v1/guardian/circle", { query: { personId: P } });
  const circleIds: string[] = Array.isArray(circle.body) ? circle.body.map((x: any) => x.id) : [];
  const circleOk = circle.status === 200 && circleIds.length > 0 && circleIds.every((id) => id.startsWith("synthbot-"));
  rec("pre", "guard: every guardian is a bot", circleOk, circle.status, circleIds.join(","));
  const crew = await p.get("/v1/crew");
  const crewIds: string[] = crew.body?.crew?.members?.map((m: any) => m.id) ?? [];
  const crewOk = crew.status === 200 && crewIds.every((id) => id.startsWith("synthbot-"));
  rec("pre", "guard: crew mates bots only", crewOk, crew.status, crewIds.join(",") || "no crew");
  const dash0 = await g.get("/v1/guardian/protected-persons");
  const row0 = (Array.isArray(dash0.body) ? dash0.body : []).find((x: any) => x.personId === P);
  rec("pre", "guard: dashboard row phone null", !!row0 && row0.phone === null, dash0.status);
  const sosAllowed = phonesNull && ecEmpty && circleOk && crewOk && !!row0 && row0.phone === null && ib.status === 200;

  // starting state
  const gl = await p.get("/v1/protected/guardians");
  const link0 = (Array.isArray(gl.body) ? gl.body : []).find((x: any) => x.id === G);
  const perms0 = link0?.permissions ? { ...link0.permissions } : null;
  rec("pre", "state: link permissions", !!perms0, gl.status, short(perms0, 200));
  const req0 = await p.get("/v1/safety-check/requests");
  const off0: string[] = req0.body?.off ?? [];
  rec("pre", "state: safety-check requests off-list", req0.status === 200, req0.status, short(off0));
  const sa0 = await p.get("/v1/silent-alarm");
  rec("pre", "state: silent alarm", sa0.status === 200, sa0.status, short(sa0.body));
  const ht0 = await p.get("/v1/home-timer");
  rec("pre", "state: home timer", ht0.status === 200, ht0.status, short(ht0.body));
  const sosPre = await p.get("/v1/sos/active");
  rec("pre", "state: no open SOS", sosPre.status === 200 && sosPre.body?.active === false, sosPre.status, short(sosPre.body, 120));
  rec("pre", "state: SOS triggers used so far (file)", true, "-", short(triggerCount()));

  const openSOS: string[] = [];
  const restorePerms = async () => {
    if (!perms0) return;
    const r = await p.put(`/v1/protected/guardians/${G}/permissions`, perms0);
    rec("restore", "permissions restored", r.status === 200, r.status, r.ok ? undefined : errOf(r));
  };

  const trigger = async (part: string, step: string, body: Record<string, unknown>, expect: number[]) => {
    if (!sosAllowed) { rec(part, `${step} (refused: guards)`, false, "-"); return undefined; }
    const used = triggerCount().posts;
    if (used >= MAX_TRIGGERS) { rec(part, `${step} (refused: trigger budget ${used}/${MAX_TRIGGERS})`, false, "-"); return undefined; }
    const r = await p.post("/v1/sos/trigger", body);
    noteTrigger(r.body?.sosEventId);
    const id: string | undefined = r.body?.sosEventId;
    if (id && !openSOS.includes(id)) openSOS.push(id);
    const ok = expect.includes(r.status) && !!id && isStr(r.body?.escalationState);
    rec(part, step, ok, r.status, ok ? `${id?.slice(0, 8)} ${r.body?.escalationState}${r.body?.message ? " / " + r.body.message : ""}` : errOf(r), r.latencyMs);
    return r;
  };

  try {
    // ============================ check-in ============================
    if (phases.has("checkin")) {
      const t0 = new Date().toISOString();
      await call("checkin", "missing userId → 400", p.post("/v1/checkin", { note: "x" }), [400]);
      await call("checkin", "for another user → 403", p.post("/v1/checkin", { userId: G, note: "x" }), [403]);
      const ci = await call("checkin", "person checks in", p.post("/v1/checkin", { userId: P, note: "Bot sos-safety ok", latitude: LAT, longitude: LNG }), [200],
        (r) => (isStr(r.body?.checkInId) && isDate(r.body?.timestamp) && isInt(r.body?.guardiansNotified)) ? null : `shape ${short(r.body)}`);
      const at = ci.body?.timestamp;
      const d = await g.get("/v1/guardian/protected-persons");
      const row = (Array.isArray(d.body) ? d.body : []).find((x: any) => x.personId === P);
      const diff = row?.lastCheckIn && at ? Math.abs(Date.parse(row.lastCheckIn) - Date.parse(at)) : NaN;
      rec("checkin", "guardian dashboard lastCheckIn = check-in time (±2 s)", diff <= 2000, d.status, `lastCheckIn ${row?.lastCheckIn} vs ${at}`);
      const tl = await timeline(g, P, 10);
      const e = tl.find((x) => x.type === "checkIn" && Math.abs(Date.parse(x.timestamp) - Date.parse(at)) < 2000);
      rec("checkin", "guardian timeline has the checkIn entry", !!e, 200, e ? `${e.description} params=${short(e.params, 80)}` : tl.slice(0, 3).map((x) => x.type).join(","));
      const notified = ci.body?.guardiansNotified;
      const push = await pollInbox(g, t0, (i) => act(i) === "checkin_safe", notified ? 15000 : 4000);
      rec("checkin", `guardian inbox checkin_safe (guardiansNotified=${notified}; deduped 10 min)`, notified ? !!push.hit : !push.hit, "-",
        push.hit ? `${push.hit.title} / ${push.hit.body}` : labels(push.items));
      const dup = await call("checkin", "second check-in at once → 200, push deduped (guardiansNotified 0)", p.post("/v1/checkin", { userId: P, note: "Bot again" }), [200],
        (r) => r.body?.guardiansNotified === 0 ? null : `guardiansNotified ${r.body?.guardiansNotified}`);
      void dup;
    }

    // ============================ home timer ============================
    if (phases.has("timer")) {
      const part = "timer";
      await call(part, "no deadline → 400", p.post("/v1/home-timer", { label: "x" }), [400]);
      await call(part, "deadline in the past → 400", p.post("/v1/home-timer", { deadline: new Date(Date.now() - 60000).toISOString() }), [400]);
      await call(part, "deadline not a date ('soon') → 400", p.post("/v1/home-timer", { deadline: "soon" }), [400]);
      await call(part, "extend without active timer → 404", p.post("/v1/home-timer/extend", { minutes: 15 }), [404]);
      const t1 = new Date().toISOString();
      const dl = new Date(Date.now() + 20 * 60000).toISOString();
      await call(part, "set +20 min (label, destination)", p.post("/v1/home-timer", { deadline: dl, label: "Bot home", latitude: LAT, longitude: LNG, destination: "Bot Place", routeNotes: "Bot route" }), [201],
        (r) => r.body?.success === true && r.body?.deadline === dl ? null : short(r.body));
      await call(part, "person GET → active (HomeTimerResponse shape)", p.get("/v1/home-timer"), [200],
        (r) => r.body && isStr(r.body.userId) && isDate(r.body.deadline) && isStr(r.body.label) && r.body.status === "active" && isDate(r.body.createdAt) ? null : short(r.body));
      await call(part, "guardian /home-timer/guardian lists her (GuardianTimerResponse)", g.get("/v1/home-timer/guardian"), [200], (r) => {
        const t = (Array.isArray(r.body) ? r.body : []).find((x: any) => x.userId === P);
        return t && isStr(t.displayName) && isDate(t.deadline) && isStr(t.label) && t.status === "active" ? null : short(r.body);
      });
      await call(part, "outsider /home-timer/guardian does not list her", out.get("/v1/home-timer/guardian"), [200],
        (r) => (Array.isArray(r.body) ? r.body : []).some((x: any) => x.userId === P) ? "LEAK" : null);
      await call(part, "extend 0 → 400", p.post("/v1/home-timer/extend", { minutes: 0 }), [400]);
      await call(part, "extend 121 → 400", p.post("/v1/home-timer/extend", { minutes: 121 }), [400]);
      await call(part, "extend +15 → deadline +15 min", p.post("/v1/home-timer/extend", { minutes: 15 }), [200],
        (r) => Math.abs(Date.parse(r.body?.deadline) - (Date.parse(dl) + 15 * 60000)) < 1500 ? null : `deadline ${r.body?.deadline}`);
      // Client-side expire (HomeTimerView calls it when the countdown reaches 0)
      const t2 = new Date().toISOString();
      const ex = await call(part, "expire (client path, 34 min BEFORE the deadline)", p.post("/v1/home-timer/expire", { destination: "Bot Place", routeNotes: "Bot route" }), [200, 409, 400]);
      rec(part, "expire before the deadline is refused", ex.status !== 200, ex.status, ex.status === 200 ? "accepted: guardians told she is overdue while 34 min remain" : undefined);
      if (ex.status === 200) {
        const push = await pollInbox(g, t2, (i) => act(i) === "home_timer_expired");
        rec(part, "guardian inbox home_timer_expired (with destination: location visible)", !!push.hit && push.hit.data?.destination === "Bot Place", "-",
          push.hit ? `${push.hit.title} / ${short(push.hit.body, 80)} dest=${push.hit.data?.destination}` : labels(push.items));
        const tl = await timeline(g, P, 10);
        rec(part, "guardian timeline homeTimerExpired", tl.some((x) => x.type === "homeTimerExpired" && Date.parse(x.timestamp) >= Date.parse(t2) - 2000), 200);
        const gv = await g.get("/v1/home-timer/guardian");
        const still = (Array.isArray(gv.body) ? gv.body : []).find((x: any) => x.userId === P);
        rec(part, "guardian /home-timer/guardian after expire still shows her overdue timer", !!still, gv.status, still ? short(still) : "not listed (status 'expired' filtered out)");
        const pv = await p.get("/v1/home-timer");
        rec(part, "person GET after expire", pv.status === 200, pv.status, short(pv.body));
        const t3 = new Date().toISOString();
        const dm = await call(part, "'I'm home' (dismiss) after the expire → 200", p.post("/v1/home-timer/dismiss", {}), [200]);
        if (dm.status === 200) {
          const ph = await pollInbox(g, t3, (i) => act(i) === "home_timer_dismissed");
          rec(part, "guardian told she is home after the overdue alert", !!ph.hit, "-", labels(ph.items));
        }
      }
      // Second timer: set then dismiss → home_timer_dismissed push
      const t4 = new Date().toISOString();
      await call(part, "set +30 min", p.post("/v1/home-timer", { deadline: new Date(Date.now() + 30 * 60000).toISOString(), label: "Bot home 2" }), [201]);
      await call(part, "dismiss → 200", p.post("/v1/home-timer/dismiss", {}), [200]);
      const ph = await pollInbox(g, t4, (i) => act(i) === "home_timer_dismissed");
      rec(part, "guardian inbox home_timer_dismissed", !!ph.hit, "-", ph.hit ? `${ph.hit.title} / ${ph.hit.body}` : labels(ph.items));
      await call(part, "dismiss again → 404", p.post("/v1/home-timer/dismiss", {}), [404]);
      await call(part, "person GET → null", p.get("/v1/home-timer"), [200], (r) => r.body === null ? null : short(r.body));
      await call(part, "guardian list no longer has her", g.get("/v1/home-timer/guardian"), [200],
        (r) => (Array.isArray(r.body) ? r.body : []).some((x: any) => x.userId === P) ? short(r.body) : null);
      void t1;
    }

    // ============================ silent alarm ============================
    if (phases.has("alarm")) {
      const part = "alarm";
      const existed = sa0.body && "consecutiveMisses" in sa0.body;
      if (!existed) await call(part, "confirm with no schedule → 404", p.post("/v1/silent-alarm/confirm", {}), [404]);
      await call(part, "enabled missing → 400", p.post("/v1/silent-alarm/schedule", { times: [{ hour: 1, minute: 0 }] }), [400]);
      await call(part, "enabled with no times → 400", p.post("/v1/silent-alarm/schedule", { enabled: true, times: [] }), [400]);
      await call(part, "hour 25 → 400", p.post("/v1/silent-alarm/schedule", { enabled: true, times: [{ hour: 25, minute: 0 }] }), [400]);
      await call(part, "13 times → 400", p.post("/v1/silent-alarm/schedule", { enabled: true, times: Array.from({ length: 13 }, (_, i) => ({ hour: i, minute: 0 })) }), [400]);
      // A time ~12 h from now in Shanghai: no prompt / window close during the test
      const shHour = (new Date().getUTCHours() + 8 + 12) % 24;
      await call(part, `schedule enabled at ${shHour}:00 Asia/Shanghai, window 999 (clamped)`, p.post("/v1/silent-alarm/schedule",
        { enabled: true, times: [{ hour: shHour, minute: 0 }], windowMinutes: 999, gracePeriodMisses: 0, timeZone: "Asia/Shanghai" }), [200]);
      await call(part, "GET reflects it (window clamped 180, grace clamped 1)", p.get("/v1/silent-alarm"), [200],
        (r) => r.body?.enabled === true && r.body?.times?.[0]?.hour === shHour && r.body?.windowMinutes === 180 && r.body?.gracePeriodMisses === 1 && r.body?.consecutiveMisses === 0 ? null : short(r.body));
      const t5 = new Date().toISOString();
      await call(part, "confirm → 200", p.post("/v1/silent-alarm/confirm", {}), [200]);
      const tl = await timeline(p, undefined, 10);
      const e = tl.find((x) => x.type === "silent_alarm_confirmed" && Date.parse(x.timestamp) >= Date.parse(t5) - 3000);
      rec(part, "person timeline has silent_alarm_confirmed", !!e, 200, e ? undefined : tl.slice(0, 4).map((x) => x.type).join(","));
      const gtl = await timeline(g, P, 10);
      rec(part, "guardian timeline shows the confirmation", gtl.some((x) => x.type === "silent_alarm_confirmed" && Date.parse(x.timestamp) >= Date.parse(t5) - 3000), 200);
    }

    // ============================ safety check ============================
    if (phases.has("safety")) {
      const part = "safety";
      await call(part, "(misc) end-failed unknown SOS → 404", p.post("/v1/sos/end-failed", { sosEventId: "no-such-sos", attempts: 1 }), [404]);
      await call(part, "(misc) resolve with no sosEventId → 400", p.post("/v1/sos/resolve", { resolution: "protectedCancelled" }), [400]);
      await call(part, "window 7 → 400", g.post("/v1/safety-check", { personId: P, windowMinutes: 7 }), [400]);
      await call(part, "no personId → 400", g.post("/v1/safety-check", { windowMinutes: 5 }), [400]);
      await call(part, "outsider asks → 403", out.post("/v1/safety-check", { personId: P, windowMinutes: 5 }), [403]);
      await call(part, "outsider latest → 403", out.get("/v1/safety-check/latest", { query: { personId: P } }), [403]);
      // requests toggle
      await call(part, "requests PUT allowed:'no' → 400", p.put("/v1/safety-check/requests", { guardianId: G, allowed: "no" }), [400]);
      await call(part, "requests PUT for a non-guardian → 404", p.put("/v1/safety-check/requests", { guardianId: OUT, allowed: false }), [404]);
      await call(part, "person turns G's requests off", p.put("/v1/safety-check/requests", { guardianId: G, allowed: false }), [200],
        (r) => r.body?.allowed === false && r.body?.guardianId === G ? null : short(r.body));
      await call(part, "GET requests lists G", p.get("/v1/safety-check/requests"), [200], (r) => (r.body?.off ?? []).includes(G) ? null : short(r.body));
      await call(part, "G asks → 403 TURNED_OFF", g.post("/v1/safety-check", { personId: P, windowMinutes: 5 }), [403],
        (r) => r.body?.code === "TURNED_OFF" ? null : r.body?.code);
      await call(part, "G latest shows requestsOff:true", g.get("/v1/safety-check/latest", { query: { personId: P } }), [200],
        (r) => r.body?.requestsOff === true ? null : short(r.body));
      await call(part, "person turns them back on", p.put("/v1/safety-check/requests", { guardianId: G, allowed: true }), [200]);

      // C1: window 5, codeword
      const t6 = new Date().toISOString();
      const c1 = await call(part, "C1 ask (5 min)", g.post("/v1/safety-check", { personId: P, windowMinutes: 5 }), [201, 429],
        (r) => r.status === 429 || (r.body?.created === true && r.body?.check?.status === "pending" && r.body?.check?.windowMinutes === 5
          && Math.abs(Date.parse(r.body.check.dueAt) - Date.parse(r.body.check.createdAt) - 300000) < 2000 && isBool(r.body?.pushed)
          && scProblems(r.body.check).length === 0) ? null : `${short(r.body)} ${scProblems(r.body?.check).join(",")}`);
      const c1id: string | undefined = c1.body?.check?.id;
      if (c1.status === 429) rec(part, "C1 rate limited (earlier checks today)", false, 429, short(c1.body));
      if (c1id) {
        await call(part, "C1 ask again (10 min) → 200 same open check", g.post("/v1/safety-check", { personId: P, windowMinutes: 10 }), [200],
          (r) => r.body?.created === false && r.body?.check?.id === c1id && r.body?.check?.windowMinutes === 5 ? null : short(r.body));
        const push = await pollInbox(p, t6, (i) => act(i) === "safety_check_request" && i.data?.check_id === c1id);
        rec(part, "person inbox safety_check_request", !!push.hit, "-", push.hit ? `${push.hit.title} / ${short(push.hit.body, 80)}` : labels(push.items));
        await call(part, "person pending lists C1 (open, 3 tries)", p.get("/v1/safety-check/pending"), [200], (r) => {
          const x = (r.body?.checks ?? []).find((k: any) => k.id === c1id);
          return x && x.state === "open" && x.triesLeft === 3 && isStr(x.guardianName) && isDate(x.dueAt) ? null : short(r.body);
        });
        await call(part, "person GET /:id is masked (no status)", p.get(`/v1/safety-check/${c1id}`), [200],
          (r) => r.body?.role === "person" && !("status" in (r.body?.check ?? {})) ? null : short(r.body));
        await call(part, "outsider GET /:id → 404", out.get(`/v1/safety-check/${c1id}`), [404]);
        await call(part, "escalate before due → 409 NOT_OVERDUE", g.post(`/v1/safety-check/${c1id}/escalate`, {}), [409],
          (r) => r.body?.code === "NOT_OVERDUE" ? null : r.body?.code);
        await call(part, "outcome 'maybe' → 400", p.post(`/v1/safety-check/${c1id}/respond`, { outcome: "maybe" }), [400]);
        await call(part, "guardian cannot answer for her → 404", g.post(`/v1/safety-check/${c1id}/respond`, { outcome: "codeword" }), [404]);
        const t7 = new Date().toISOString();
        await call(part, "C1 person answers codeword", p.post(`/v1/safety-check/${c1id}/respond`, { outcome: "codeword", latitude: LAT, longitude: LNG }), [200],
          (r) => r.body?.received === true ? null : short(r.body));
        await call(part, "C1 guardian sees confirmed + answer location", g.get(`/v1/safety-check/${c1id}`), [200],
          (r) => ["confirmed", "confirmed_recent_word"].includes(r.body?.check?.status) && r.body?.check?.location?.source === "answer" && scProblems(r.body?.check).length === 0 ? null : short(r.body, 300));
        const res = await pollInbox(g, t7, (i) => act(i) === "safety_check_result" && i.data?.check_id === c1id);
        rec(part, "guardian inbox safety_check_result (confirmed)", !!res.hit && /confirmed/.test(res.hit?.data?.status ?? ""), "-",
          res.hit ? `${res.hit.data?.status}: ${res.hit.title}` : labels(res.items));
        await call(part, "C1 answer again → received (idempotent)", p.post(`/v1/safety-check/${c1id}/respond`, { outcome: "codeword" }), [200],
          (r) => r.body?.received === true ? null : short(r.body));
      }

      // C2: window 10, wrong ×3 → failed, escalate
      const c2 = await call(part, "C2 ask (10 min)", g.post("/v1/safety-check", { personId: P, windowMinutes: 10 }), [201, 429],
        (r) => r.status === 429 || (r.body?.created === true && r.body?.check?.windowMinutes === 10) ? null : short(r.body));
      const c2id: string | undefined = c2.body?.check?.id;
      if (c2.status === 429) rec(part, "C2 rate limited", false, 429, short(c2.body));
      if (c2id) {
        await call(part, "C2 wrong #1 → triesLeft 2", p.post(`/v1/safety-check/${c2id}/respond`, { outcome: "wrong" }), [200],
          (r) => r.body?.received === false && r.body?.triesLeft === 2 && r.body?.locked === false ? null : short(r.body));
        await call(part, "C2 wrong #2 → triesLeft 1", p.post(`/v1/safety-check/${c2id}/respond`, { outcome: "wrong" }), [200],
          (r) => r.body?.triesLeft === 1 ? null : short(r.body));
        const t8 = new Date().toISOString();
        await call(part, "C2 wrong #3 → locked", p.post(`/v1/safety-check/${c2id}/respond`, { outcome: "wrong" }), [200],
          (r) => r.body?.locked === true && r.body?.triesLeft === 0 ? null : short(r.body));
        await call(part, "C2 codeword after lock → still locked", p.post(`/v1/safety-check/${c2id}/respond`, { outcome: "codeword" }), [200],
          (r) => r.body?.locked === true && r.body?.received === false ? null : short(r.body));
        await call(part, "C2 guardian sees failed, wrongAttempts 3", g.get(`/v1/safety-check/${c2id}`), [200],
          (r) => r.body?.check?.status === "failed" && r.body?.check?.wrongAttempts === 3 ? null : short(r.body, 300));
        const res = await pollInbox(g, t8, (i) => act(i) === "safety_check_result" && i.data?.check_id === c2id);
        rec(part, "guardian inbox safety_check_result (failed)", res.hit?.data?.status === "failed", "-", res.hit ? `${res.hit.data?.status}: ${res.hit.title}` : labels(res.items));
        await call(part, "person GET C2 → state locked", p.get(`/v1/safety-check/${c2id}`), [200], (r) => r.body?.check?.state === "locked" ? null : short(r.body));
        await call(part, "C2 escalate → escalated, 0 other guardians", g.post(`/v1/safety-check/${c2id}/escalate`, {}), [200, 429],
          (r) => r.status === 429 || (r.body?.escalated === true && r.body?.alreadyEscalated === false && r.body?.otherGuardians === 0) ? null : short(r.body));
        await call(part, "C2 escalate again → alreadyEscalated", g.post(`/v1/safety-check/${c2id}/escalate`, {}), [200, 429],
          (r) => r.status === 429 || r.body?.alreadyEscalated === true ? null : short(r.body));
        await call(part, "outsider escalate → 404", out.post(`/v1/safety-check/${c2id}/escalate`, {}), [404]);
      }

      // Proactive "I'm safe"
      await call(part, "proactive outcome wrong → 400", p.post("/v1/safety-check/proactive", { outcome: "wrong" }), [400]);
      for (const [outcome, status] of [["device", "confirmed_no_codeword"], ["unverified", "confirmed_unverified"]] as const) {
        const t9 = new Date().toISOString();
        await call(part, `proactive ${outcome}`, p.post("/v1/safety-check/proactive", { outcome, latitude: LAT, longitude: LNG }), [200],
          (r) => r.body?.received === true ? null : short(r.body));
        const res = await pollInbox(g, t9, (i) => act(i) === "safety_check_result" && i.data?.status === status);
        rec(part, `guardian inbox result ${status}`, !!res.hit, "-", res.hit ? res.hit.title : labels(res.items));
        await call(part, `guardian latest = proactive ${status}`, g.get("/v1/safety-check/latest", { query: { personId: P } }), [200],
          (r) => r.body?.check?.proactive === true && r.body?.check?.status === status && r.body?.check?.requestedByMe === false && scProblems(r.body?.check).length === 0 && isBool(r.body?.requestsOff) ? null : short(r.body, 300));
      }
      // Safe word changed → guardians told; a codeword answer now counts as "recent word"
      await call(part, "safe-word change 'x' → 400", p.post("/v1/safety-check/safe-word", { change: "x" }), [400]);
      const t10 = new Date().toISOString();
      await call(part, "safe-word changed → guardiansTold 1", p.post("/v1/safety-check/safe-word", { change: "changed" }), [200],
        (r) => r.body?.received === true && r.body?.guardiansTold === 1 ? null : short(r.body));
      const sw = await pollInbox(g, t10, (i) => act(i) === "safe_word_changed");
      rec(part, "guardian inbox safe_word_changed", !!sw.hit && sw.hit.data?.change === "changed", "-", sw.hit ? sw.hit.title : labels(sw.items));
      await call(part, "proactive codeword after the change", p.post("/v1/safety-check/proactive", { outcome: "codeword" }), [200]);
      await call(part, "guardian latest = confirmed_recent_word", g.get("/v1/safety-check/latest", { query: { personId: P } }), [200],
        (r) => r.body?.check?.status === "confirmed_recent_word" ? null : short(r.body, 300));
    }

    // ============================ SOS A: long press ============================
    if (phases.has("sosA")) {
      const part = "sosA";
      await call(part, "trigger for someone else → 403", p.post("/v1/sos/trigger", { protectedPersonId: G, triggerMethod: "longPress" }), [403]);
      await call(part, "trigger without protectedPersonId → 400", p.post("/v1/sos/trigger", { triggerMethod: "longPress" }), [400]);
      const tA = new Date().toISOString();
      const body = { protectedPersonId: P, triggerMethod: "longPress", latitude: LAT, longitude: LNG, batteryLevel: 0.77,
        clientSOSId: `synth-${crypto.randomUUID()}`, clientTriggeredAt: tA };
      const tr = await trigger(part, "trigger longPress → 201", body, [201]);
      const id: string | undefined = tr?.status === 201 ? tr.body.sosEventId : undefined;
      if (id) {
        const dup = await trigger(part, "second press (new clientSOSId) → 200 joins, same id", { ...body, clientSOSId: `synth-${crypto.randomUUID()}`, clientTriggeredAt: new Date().toISOString() }, [200]);
        rec(part, "dedupe: same id + 'SOS already active'", dup?.body?.sosEventId === id && dup?.body?.message === "SOS already active", dup?.status ?? "-");
        // person's own view
        await call(part, "person /v1/sos/active → active, decodes 1.0+1.1", p.get("/v1/sos/active"), [200], (r) => {
          const s = r.body?.sos; const pr = [...sos10Problems(s), ...sos11Problems(s)];
          if (!r.body?.active || s?.sosEventId !== id) return `active=${r.body?.active} id=${s?.sosEventId}`;
          if (s.triggerMethod !== "longPress" || s.latitude !== LAT || s.batteryLevel !== 0.77) return `fields ${short({ m: s.triggerMethod, lat: s.latitude, b: s.batteryLevel })}`;
          if (!ESC.includes(s.escalationState)) return `escalationState ${s.escalationState}`;
          return pr.length ? `contract: ${pr.join("; ")}` : null;
        });
        await call(part, "guardian /guardian/sos/active → same SOS + coordinates, decodes 1.0", g.get("/v1/guardian/sos/active", { query: { personId: P } }), [200], (r) => {
          const s = r.body?.sos; const pr = sos10Problems(s);
          if (!r.body?.active || s?.sosEventId !== id) return `active=${r.body?.active}`;
          if (s.latitude !== LAT || s.longitude !== LNG) return `coords ${s.latitude},${s.longitude}`;
          return pr.length ? `contract: ${pr.join("; ")}` : null;
        });
        await call(part, "outsider /guardian/sos/active → 403", out.get("/v1/guardian/sos/active", { query: { personId: P } }), [403]);
        await call(part, "no personId → 400", g.get("/v1/guardian/sos/active"), [400]);
        await call(part, "guardian dashboard: status alert + activeSOS (1.0 decodes)", g.get("/v1/guardian/protected-persons"), [200], (r) => {
          const row = (Array.isArray(r.body) ? r.body : []).find((x: any) => x.personId === P);
          if (!row) return "row missing";
          if (row.status !== "alert" || row.activeSOS?.sosEventId !== id) return `status ${row.status} activeSOS ${row.activeSOS?.sosEventId}`;
          const pr = sos10Problems(row.activeSOS);
          return pr.length ? `contract: ${pr.join("; ")}` : null;
        });
        const hop1 = await pollInbox(g, tA, (i) => act(i) === "sos_alert" && i.data?.sos_id === id && !i.data?.kind, 20000);
        rec(part, "guardian inbox sos_alert (hop 1) with lat/lng", !!hop1.hit && hop1.hit.data?.lat === String(LAT), "-",
          hop1.hit ? `${hop1.ms} ms; ${hop1.hit.title} / ${short(hop1.hit.body, 80)} lat=${hop1.hit.data?.lat}` : labels(hop1.items));

        // route
        await call(part, "route without name → 400", p.post("/v1/sos/route", { latitude: LAT, longitude: LNG }), [400]);
        await call(part, "route lat 200 → 400", p.post("/v1/sos/route", { name: "x", latitude: 200, longitude: LNG }), [400]);
        const tR = new Date().toISOString();
        await call(part, "route: heading to Bot Hospital (walking)", p.post("/v1/sos/route", { name: "Bot Hospital", latitude: 31.235, longitude: 121.48, mode: "walking" }), [200],
          (r) => r.body?.success === true && r.body?.route?.name === "Bot Hospital" && isStr(r.body?.route?.sharedAt) ? null : short(r.body));
        await call(part, "guardian route only via the person (guardian POST route → 404 no own SOS)", g.post("/v1/sos/route", { name: "x", latitude: LAT, longitude: LNG }), [404]);
        await call(part, "guardian sees the route on /sos/active", g.get("/v1/guardian/sos/active", { query: { personId: P } }), [200],
          (r) => r.body?.sos?.route?.name === "Bot Hospital" && r.body?.sos?.route?.mode === "walking" && sos10Problems(r.body?.sos).length === 0 ? null : short(r.body?.sos?.route));
        const rp = await pollInbox(g, tR, (i) => act(i) === "sos_route" && i.data?.sos_id === id);
        rec(part, "guardian inbox sos_route", !!rp.hit, "-", rp.hit ? `${rp.hit.title} / ${rp.hit.body}` : labels(rp.items));

        // voice notes
        const vnP = await call(part, "voice note by person → 201", p.post(`/v1/sos/${id}/voice-notes`, { transcript: "bot test help", duration: 2.5, keywords: ["help"], senderRole: "protected" }), [201],
          (r) => isStr(r.body?.noteId) && isDate(r.body?.createdAt) ? null : short(r.body));
        await call(part, "voice note by guardian claiming senderRole protected → 201 (role from link)", g.post(`/v1/sos/${id}/voice-notes`, { transcript: "bot guardian on the way", duration: 1, keywords: [], senderRole: "protected" }), [201]);
        await call(part, "voice note by outsider → 403", out.post(`/v1/sos/${id}/voice-notes`, { transcript: "x" }), [403]);
        await call(part, "voice note on unknown SOS → 404", p.post(`/v1/sos/no-such-sos-id/voice-notes`, { transcript: "x" }), [404]);
        await call(part, "person GET voice notes → both, VoiceNoteItem decodes", p.get(`/v1/sos/${id}/voice-notes`), [200], (r) => {
          const n = r.body?.notes ?? [];
          if (n.length !== 2) return `count ${n.length}`;
          const bad = n.filter((x: any) => !(isStr(x.id) && isStr(x.senderId) && isStr(x.senderRole) && isStr(x.transcript) && isNum(x.duration) && Array.isArray(x.keywords) && isDate(x.createdAt)));
          const roles = n.map((x: any) => `${x.senderId === G ? "G" : "P"}:${x.senderRole}`).join(",");
          return bad.length ? `shape ${short(bad[0])}` : roles === "P:protected,G:guardian" ? null : `roles ${roles}`;
        });
        await call(part, "guardian GET voice notes (no audio permission) → only own, personNotesHidden", g.get(`/v1/sos/${id}/voice-notes`), [200], (r) => {
          const n = r.body?.notes ?? [];
          if (perms0?.canHearEmergencyAudio === true) return n.length === 2 ? null : `count ${n.length}`;
          return n.length === 1 && n[0].senderId === G && r.body?.personNotesHidden === true ? null : short(r.body);
        });
        await call(part, "outsider GET voice notes → 403", out.get(`/v1/sos/${id}/voice-notes`), [403]);
        const gtl = await timeline(g, P, 15);
        const vn = gtl.find((x) => x.type === "voiceNote" && x.description?.includes("voice"));
        rec(part, "guardian timeline voiceNote entries, person transcript hidden", !!vn && gtl.filter((x) => x.type === "voiceNote").every((x) => perms0?.canHearEmergencyAudio || x.detail === null || x.detail === "bot guardian on the way"), 200,
          gtl.filter((x) => x.type === "voiceNote").map((x) => short(x.detail, 30)).join(","));
        void vnP;

        // end-failed
        await call(part, "end-failed attempts 0 → 400", p.post("/v1/sos/end-failed", { sosEventId: id, attempts: 0 }), [400]);
        await call(part, "end-failed by guardian → 403", g.post("/v1/sos/end-failed", { sosEventId: id, attempts: 5 }), [403]);
        await call(part, "end-failed 2 → not alerted", p.post("/v1/sos/end-failed", { sosEventId: id, attempts: 2 }), [200],
          (r) => r.body?.guardiansAlerted === false ? null : short(r.body));
        const tE = new Date().toISOString();
        await call(part, "end-failed 5 → guardians alerted", p.post("/v1/sos/end-failed", { sosEventId: id, attempts: 5 }), [200],
          (r) => r.body?.guardiansAlerted === true ? null : short(r.body));
        await call(part, "end-failed 6 → not alerted again", p.post("/v1/sos/end-failed", { sosEventId: id, attempts: 6 }), [200],
          (r) => r.body?.guardiansAlerted === false ? null : short(r.body));
        await call(part, "end-failed 3 after 6 → count stays 6", p.post("/v1/sos/end-failed", { sosEventId: id, attempts: 3 }), [200]);
        const ef = await pollInbox(g, tE, (i) => act(i) === "sos_alert" && i.data?.kind === "sos_end_failed" && i.data?.sos_id === id);
        rec(part, "guardian inbox end-failed alert (once)", !!ef.hit && ef.items.filter((i) => i.data?.kind === "sos_end_failed" && i.data?.sos_id === id).length === 1, "-",
          ef.hit ? ef.hit.title : labels(ef.items));
        await call(part, "guardian /sos/active endFailedAttempts 6", g.get("/v1/guardian/sos/active", { query: { personId: P } }), [200],
          (r) => r.body?.sos?.endFailedAttempts === 6 ? null : `endFailedAttempts ${r.body?.sos?.endFailedAttempts}`);

        // acknowledge
        await call(part, "ack without id → 400", g.post("/v1/sos/acknowledge", {}), [400]);
        await call(part, "ack unknown id → 404", g.post("/v1/sos/acknowledge", { sosEventId: "no-such-sos" }), [404]);
        await call(part, "outsider ack → 403", out.post("/v1/sos/acknowledge", { sosEventId: id }), [403]);
        const tK = new Date().toISOString();
        await call(part, "guardian ack → acknowledgedBy G, already false", g.post("/v1/sos/acknowledge", { sosEventId: id }), [200],
          (r) => r.body?.success === true && r.body?.acknowledgedBy === G && r.body?.alreadyAcknowledged === false ? null : short(r.body));
        await call(part, "guardian ack again → alreadyAcknowledged", g.post("/v1/sos/acknowledge", { sosEventId: id }), [200],
          (r) => r.body?.alreadyAcknowledged === true ? null : short(r.body));
        await call(part, "person can't ack her own SOS → 403", p.post("/v1/sos/acknowledge", { sosEventId: id }), [403]);
        const pk = await pollInbox(p, tK, (i) => act(i) === "sos_acknowledged" && i.data?.sos_id === id);
        rec(part, "person inbox sos_acknowledged", !!pk.hit, "-", pk.hit ? `${pk.hit.title} / ${pk.hit.body}` : labels(pk.items));
        await call(part, "person /sos/active: frozen, acknowledgedByName", p.get("/v1/sos/active"), [200],
          (r) => r.body?.sos?.escalationState === "frozen" && r.body?.sos?.acknowledgedBy === G && isStr(r.body?.sos?.acknowledgedByName) && isDate(r.body?.sos?.acknowledgedAt) ? null : short(r.body?.sos, 200));
        const ptl = await timeline(p, undefined, 15);
        rec(part, "person timeline: sosTriggered + guardianAlert (ack)", ptl.some((x) => x.type === "sosTriggered" && Date.parse(x.timestamp) >= Date.parse(tA) - 3000) && ptl.some((x) => x.type === "guardianAlert"), 200,
          ptl.slice(0, 8).map((x) => x.type).join(","));

        // resolve validation
        await call(part, "resolve bad resolution → 400", p.post("/v1/sos/resolve", { sosEventId: id, resolution: "done" }), [400]);
        await call(part, "resolve bad endedVia → 400", p.post("/v1/sos/resolve", { sosEventId: id, resolution: "protectedCancelled", endedVia: "magic" }), [400]);
        await call(part, "guardian resolve protectedCancelled → 400", g.post("/v1/sos/resolve", { sosEventId: id, resolution: "protectedCancelled" }), [400]);
        await call(part, "guardian resolve with endedVia → 400", g.post("/v1/sos/resolve", { sosEventId: id, resolution: "falseAlarm", endedVia: "biometric" }), [400]);
        await call(part, "outsider resolve → 403", out.post("/v1/sos/resolve", { sosEventId: id, resolution: "falseAlarm" }), [403]);
        await call(part, "resolve unknown id → 404", p.post("/v1/sos/resolve", { sosEventId: "no-such-sos", resolution: "protectedCancelled" }), [404]);
        // person resolves (Face ID)
        const tZ = new Date().toISOString();
        const rs = await call(part, "person resolves (protectedCancelled, biometric)", p.post("/v1/sos/resolve", { sosEventId: id, resolution: "protectedCancelled", endedVia: "biometric" }), [200],
          (r) => r.body?.success === true && r.body?.sosEventId === id && !r.body?.alreadyResolved ? null : short(r.body));
        if (rs.status === 200) openSOS.splice(openSOS.indexOf(id), 1);
        await call(part, "resolve again → alreadyResolved", p.post("/v1/sos/resolve", { sosEventId: id, resolution: "protectedCancelled" }), [200],
          (r) => r.body?.alreadyResolved === true && r.body?.resolution === "protectedCancelled" ? null : short(r.body));
        await call(part, "person /sos/active → false", p.get("/v1/sos/active"), [200], (r) => r.body?.active === false ? null : short(r.body, 100));
        await call(part, "guardian /sos/active → false", g.get("/v1/guardian/sos/active", { query: { personId: P } }), [200], (r) => r.body?.active === false ? null : short(r.body, 100));
        const rb = await pollInbox(g, tZ, (i) => act(i) === "sos_resolved_by_person" && i.data?.sos_id === id);
        rec(part, "guardian inbox sos_resolved_by_person", !!rb.hit, "-", rb.hit ? `${rb.hit.title} / ${rb.hit.body}` : labels(rb.items));
        await call(part, "dashboard status no longer alert", g.get("/v1/guardian/protected-persons"), [200], (r) => {
          const row = (Array.isArray(r.body) ? r.body : []).find((x: any) => x.personId === P);
          return row && row.status !== "alert" && !row.activeSOS ? null : `status ${row?.status}`;
        });
        await call(part, "ack after resolve → 409", g.post("/v1/sos/acknowledge", { sosEventId: id }), [409]);
        await call(part, "end-failed after resolve → 409", p.post("/v1/sos/end-failed", { sosEventId: id, attempts: 7 }), [409]);
        await call(part, "route after resolve → 404", p.post("/v1/sos/route", { name: "x", latitude: LAT, longitude: LNG }), [404]);
        await call(part, "voice note after resolve is refused (409/404)", p.post(`/v1/sos/${id}/voice-notes`, { transcript: "late note" }), [409, 404, 400]);
        const gtl2 = await timeline(g, P, 20);
        rec(part, "guardian timeline sosResolved entry", gtl2.some((x) => x.type === "sosResolved" && Date.parse(x.timestamp) >= Date.parse(tZ) - 3000), 200);
        const all = await inbox(g, tA);
        const smsVoice = all.filter((i) => i.channel !== "push" && (i.data?.sos_id === id || i.data?.sosEventId === id || JSON.stringify(i.data ?? {}).includes(id)));
        rec(part, "SMS / calls in the guardian sink for SOS A (info)", true, "-", smsVoice.length ? labels(smsVoice) : "none");
        rec(part, "guardian inbox during SOS A (info)", true, "-", labels(all.filter((i) => JSON.stringify(i.data ?? {}).includes(id))));
      }
    }

    // ============================ hidden location ============================
    if (phases.has("hidden") && perms0) {
      const part = "hidden";
      await call(part, "person hides location from G", p.put(`/v1/protected/guardians/${G}/permissions`, { canSeeLocation: false }), [200]);
      await call(part, "permissions bad type → 400", p.put(`/v1/protected/guardians/${G}/permissions`, { canSeeLocation: "no" }), [400]);
      // Home timer expire: no destination for this guardian
      const tH = new Date().toISOString();
      await call(part, "timer set +30", p.post("/v1/home-timer", { deadline: new Date(Date.now() + 30 * 60000).toISOString(), label: "Bot hidden", destination: "Secret Place", latitude: LAT, longitude: LNG }), [201]);
      await call(part, "timer expire", p.post("/v1/home-timer/expire", { destination: "Secret Place", routeNotes: "Secret route" }), [200]);
      const he = await pollInbox(g, tH, (i) => act(i) === "home_timer_expired");
      rec(part, "home_timer_expired push has no destination/coords", !!he.hit && he.hit.data?.destination === "" && he.hit.data?.lastLatitude === "" && !String(he.hit.body ?? "").includes("Secret"), "-",
        he.hit ? short({ b: he.hit.body, d: he.hit.data }, 200) : labels(he.items));
      const htl = await timeline(g, P, 10);
      const hx = htl.find((x) => x.type === "homeTimerExpired" && Date.parse(x.timestamp) >= Date.parse(tH) - 2000);
      rec(part, "guardian timeline homeTimerExpired hides the destination", !!hx && !JSON.stringify(hx).includes("Secret"), 200, short(hx, 200));
      const dm = await p.post("/v1/home-timer/dismiss", {});
      rec(part, "dismiss after expire (cleanup)", true, dm.status, dm.ok ? undefined : errOf(dm));

      // Silent SOS with location hidden
      const tS = new Date().toISOString();
      const tr = await trigger(part, "silent SOS (lockScreenSilent, silent:true) → 201",
        { protectedPersonId: P, triggerMethod: "lockScreenSilent", silent: true, latitude: LAT, longitude: LNG, batteryLevel: 0.5, clientSOSId: `synth-${crypto.randomUUID()}`, clientTriggeredAt: tS }, [201]);
      const id: string | undefined = tr?.status === 201 ? tr.body.sosEventId : undefined;
      if (id) {
        await call(part, "guardian /sos/active: no coordinates, trail, route (still battery)", g.get("/v1/guardian/sos/active", { query: { personId: P } }), [200], (r) => {
          const s = r.body?.sos;
          if (!r.body?.active || s?.sosEventId !== id) return `active ${r.body?.active}`;
          if (s.latitude !== null || s.longitude !== null || (s.trail ?? []).length || s.route) return `LEAK ${short({ lat: s.latitude, t: s.trail, r: s.route })}`;
          const pr = sos10Problems(s);
          return pr.length ? `contract: ${pr.join("; ")}` : null;
        });
        await call(part, "dashboard row + activeSOS have no coordinates", g.get("/v1/guardian/protected-persons"), [200], (r) => {
          const row = (Array.isArray(r.body) ? r.body : []).find((x: any) => x.personId === P);
          if (!row) return "row missing";
          return row.latitude === null && row.longitude === null && row.activeSOS?.latitude === null && row.status === "alert" ? null : `LEAK ${short({ lat: row.latitude, a: row.locationAddress, s: row.activeSOS?.latitude, st: row.status })}`;
        });
        await call(part, "person's own /sos/active keeps her coordinates", p.get("/v1/sos/active"), [200], (r) => r.body?.sos?.latitude === LAT ? null : short(r.body?.sos, 120));
        const al = await pollInbox(g, tS, (i) => act(i) === "sos_alert" && i.data?.sos_id === id, 20000);
        rec(part, "guardian sos_alert has no lat/lng", !!al.hit && al.hit.data?.lat === undefined && al.hit.data?.lng === undefined, "-",
          al.hit ? short({ b: al.hit.body, d: al.hit.data }, 220) : labels(al.items));
        const tR = new Date().toISOString();
        await call(part, "person shares a route", p.post("/v1/sos/route", { name: "Secret Hospital", latitude: 31.24, longitude: 121.49, mode: "driving" }), [200]);
        await call(part, "guardian sees no route", g.get("/v1/guardian/sos/active", { query: { personId: P } }), [200], (r) => r.body?.sos?.route === null ? null : `LEAK ${short(r.body?.sos?.route)}`);
        await sleep(4000);
        const rt = await inbox(g, tR);
        rec(part, "guardian gets no sos_route push", !rt.some((i) => act(i) === "sos_route"), "-", labels(rt));
        // Person's phone must show nothing about the silent SOS
        const ptl = await timeline(p, undefined, 15);
        rec(part, "person timeline has no sosTriggered for the silent SOS", !ptl.some((x) => x.type === "sosTriggered" && Date.parse(x.timestamp) >= Date.parse(tS) - 2000), 200,
          ptl.slice(0, 6).map((x) => x.type).join(","));
        const gtl = await timeline(g, P, 15);
        rec(part, "guardian timeline has the silent sosTriggered (params.silent)", gtl.some((x) => x.type === "sosTriggered" && x.params?.silent === "true"), 200);
        // A guardian's voice note during a silent SOS
        const tV = new Date().toISOString();
        await call(part, "guardian voice note during silent SOS → 201", g.post(`/v1/sos/${id}/voice-notes`, { transcript: "bot guardian silent", duration: 1 }), [201]);
        const ptl2 = await timeline(p, undefined, 10);
        const leak = ptl2.find((x) => x.type === "voiceNote" && Date.parse(x.timestamp) >= Date.parse(tV) - 2000);
        rec(part, "person's own timeline shows nothing of the silent SOS (guardian voice note)", !leak, 200, leak ? `LEAK ${short(leak, 160)}` : undefined);
        // ack → no push to the person
        const tK = new Date().toISOString();
        await call(part, "guardian ack", g.post("/v1/sos/acknowledge", { sosEventId: id }), [200]);
        await sleep(4000);
        const pk = await inbox(p, tK);
        rec(part, "person gets no sos_acknowledged for a silent SOS", !pk.some((i) => act(i) === "sos_acknowledged"), "-", labels(pk));
        const ptl3 = await timeline(p, undefined, 10);
        rec(part, "person timeline has no guardianAlert for the silent SOS", !ptl3.some((x) => x.type === "guardianAlert" && Date.parse(x.timestamp) >= Date.parse(tK) - 2000), 200);
        // guardian resolves
        const tZ = new Date().toISOString();
        const rs = await call(part, "guardian resolves (falseAlarm)", g.post("/v1/sos/resolve", { sosEventId: id, resolution: "falseAlarm" }), [200],
          (r) => r.body?.success === true ? null : short(r.body));
        if (rs.status === 200) openSOS.splice(openSOS.indexOf(id), 1);
        const pr = await pollInbox(p, tZ, (i) => act(i) === "sos_resolved" && i.data?.sos_id === id);
        rec(part, "person gets a silent sos_resolved (no title)", !!pr.hit && !pr.hit.title, "-", pr.hit ? short({ t: pr.hit.title, b: pr.hit.body }) : labels(pr.items));
        const ptl4 = await timeline(p, undefined, 10);
        rec(part, "person timeline has no sosResolved for the silent SOS", !ptl4.some((x) => x.type === "sosResolved" && Date.parse(x.timestamp) >= Date.parse(tZ) - 2000), 200);
        await call(part, "person /sos/active → false", p.get("/v1/sos/active"), [200], (r) => r.body?.active === false ? null : short(r.body, 100));
      }
      await restorePerms();
    }

    // ============================ SOS C: voice + duress ============================
    if (phases.has("sosC")) {
      const part = "sosC";
      const tC = new Date().toISOString();
      const tr = await trigger(part, "trigger voiceCommand → 201",
        { protectedPersonId: P, triggerMethod: "voiceCommand", latitude: LAT, longitude: LNG, batteryLevel: 0.6, clientSOSId: `synth-${crypto.randomUUID()}`, clientTriggeredAt: tC }, [201]);
      const id: string | undefined = tr?.status === 201 ? tr.body.sosEventId : undefined;
      if (id) {
        await call(part, "guardian sees triggerMethod voiceCommand", g.get("/v1/guardian/sos/active", { query: { personId: P } }), [200],
          (r) => r.body?.sos?.sosEventId === id && r.body?.sos?.triggerMethod === "voiceCommand" ? null : short(r.body?.sos, 120));
        // Safety check answered with the duress code → joins this SOS
        const c3 = await call(part, "C3 ask (30 min)", g.post("/v1/safety-check", { personId: P, windowMinutes: 30 }), [201, 429],
          (r) => r.status === 429 || r.body?.check?.windowMinutes === 30 ? null : short(r.body));
        const c3id: string | undefined = c3.body?.check?.id;
        if (c3.status === 429) rec(part, "C3 rate limited", false, 429, short(c3.body));
        if (c3id) {
          const tD = new Date().toISOString();
          await call(part, "C3 person answers with the duress code → looks like a normal answer", p.post(`/v1/safety-check/${c3id}/respond`,
            { outcome: "duress", latitude: LAT, longitude: LNG, clientSOSId: `synth-${crypto.randomUUID()}` }), [200],
            (r) => short(r.body) === short({ received: true }) ? null : short(r.body));
          const gc = await call(part, "C3 guardian sees duress + sosEventId = the open SOS", g.get(`/v1/safety-check/${c3id}`), [200],
            (r) => r.body?.check?.status === "duress" && r.body?.check?.sosEventId === id ? null : short(r.body?.check, 220));
          const other = gc.body?.check?.sosEventId;
          if (other && other !== id && !openSOS.includes(other)) openSOS.push(other);
          await call(part, "C3 person view stays 'answered' (no duress)", p.get(`/v1/safety-check/${c3id}`), [200],
            (r) => r.body?.check?.state === "answered" && !JSON.stringify(r.body).includes("duress") ? null : short(r.body));
          const dr = await pollInbox(g, tD, (i) => act(i) === "safety_check_result" && i.data?.status === "duress");
          rec(part, "guardian inbox safety_check_result duress", !!dr.hit, "-", dr.hit ? dr.hit.title : labels(dr.items));
          await call(part, "C3 latest (guardian) duress", g.get("/v1/safety-check/latest", { query: { personId: P } }), [200],
            (r) => r.body?.check?.status === "duress" ? null : short(r.body?.check, 120));
        }
        const act1 = await p.get("/v1/sos/active");
        rec(part, "still exactly one open SOS (duress joined it)", act1.body?.sos?.sosEventId === id, act1.status, act1.body?.sos?.sosEventId?.slice(0, 8));

        // duress "end"
        const tU = new Date().toISOString();
        await call(part, "person 'ends' with the duress code → plain success", p.post("/v1/sos/resolve", { sosEventId: id, resolution: "protectedCancelled", endedVia: "duress" }), [200],
          (r) => r.body?.success === true && r.body?.sosEventId === id && Object.keys(r.body).length === 2 ? null : short(r.body));
        await call(part, "guardian: still active, duressCancelled", g.get("/v1/guardian/sos/active", { query: { personId: P } }), [200],
          (r) => r.body?.active === true && r.body?.sos?.duressCancelled === true ? null : short(r.body?.sos, 160));
        const co = await pollInbox(g, tU, (i) => act(i) === "sos_alert" && i.data?.kind === "sos_coercion" && i.data?.sos_id === id);
        rec(part, "guardian inbox coercion alert", !!co.hit, "-", co.hit ? co.hit.title : labels(co.items));
        const ptl = await timeline(p, undefined, 10);
        rec(part, "person timeline shows a normal sosResolved", ptl.some((x) => x.type === "sosResolved" && Date.parse(x.timestamp) >= Date.parse(tU) - 2000), 200, ptl.slice(0, 5).map((x) => x.type).join(","));
        await call(part, "duress 'end' again → same plain success", p.post("/v1/sos/resolve", { sosEventId: id, resolution: "protectedCancelled", endedVia: "duress" }), [200],
          (r) => r.body?.success === true && Object.keys(r.body).length === 2 ? null : short(r.body));
        await call(part, "weak end (safeCode) after duress → looks done, stays open", p.post("/v1/sos/resolve", { sosEventId: id, resolution: "protectedCancelled", endedVia: "safeCode" }), [200]);
        await call(part, "guardian: still active after the weak end", g.get("/v1/guardian/sos/active", { query: { personId: P } }), [200],
          (r) => r.body?.active === true ? null : short(r.body, 100));
        const tK = new Date().toISOString();
        await call(part, "guardian ack", g.post("/v1/sos/acknowledge", { sosEventId: id }), [200]);
        await sleep(4000);
        const pk = await inbox(p, tK);
        rec(part, "person gets no sos_acknowledged after a duress end", !pk.some((i) => act(i) === "sos_acknowledged"), "-", labels(pk));
        const tZ = new Date().toISOString();
        const rs = await call(part, "guardian resolves (guardianConfirmedSafe)", g.post("/v1/sos/resolve", { sosEventId: id, resolution: "guardianConfirmedSafe" }), [200],
          (r) => r.body?.success === true && !r.body?.alreadyResolved ? null : short(r.body));
        if (rs.status === 200) openSOS.splice(openSOS.indexOf(id), 1);
        const pr = await pollInbox(p, tZ, (i) => act(i) === "sos_resolved" && i.data?.sos_id === id);
        rec(part, "person gets a silent sos_resolved", !!pr.hit && !pr.hit.title, "-", pr.hit ? short({ t: pr.hit.title }) : labels(pr.items));
        await call(part, "person /sos/active → false", p.get("/v1/sos/active"), [200], (r) => r.body?.active === false ? null : short(r.body, 100));
        const all = await inbox(g, tC);
        rec(part, "guardian inbox during SOS C (info)", true, "-", labels(all.filter((i) => JSON.stringify(i.data ?? {}).includes(id) || /safety|safe_word/.test(act(i)))));
      }
    }
  } catch (e) {
    rec("error", "unexpected", false, "-", (e as Error).stack?.slice(0, 300));
  } finally {
    // ============================ restore ============================
    for (const id of [...openSOS]) {
      const r = await g.post("/v1/sos/resolve", { sosEventId: id, resolution: "falseAlarm" });
      rec("restore", `resolve left-open SOS ${id.slice(0, 8)}`, r.status === 200, r.status);
    }
    const act2 = await p.get("/v1/sos/active");
    if (act2.body?.active && act2.body.sos?.sosEventId && triggerCount().ids.includes(act2.body.sos.sosEventId)) {
      const r = await g.post("/v1/sos/resolve", { sosEventId: act2.body.sos.sosEventId, resolution: "falseAlarm" });
      rec("restore", "resolve my still-open SOS", r.status === 200, r.status);
    }
    rec("restore", "no open SOS at the end", (await p.get("/v1/sos/active")).body?.active === false, "-");
    const gl2 = await p.get("/v1/protected/guardians");
    const permsNow = (Array.isArray(gl2.body) ? gl2.body : []).find((x: any) => x.id === G)?.permissions;
    if (perms0 && short(permsNow) !== short(perms0)) await restorePerms();
    const gl3 = await p.get("/v1/protected/guardians");
    const permsEnd = (Array.isArray(gl3.body) ? gl3.body : []).find((x: any) => x.id === G)?.permissions;
    rec("restore", "permissions equal the start", short(permsEnd) === short(perms0), gl3.status, short(permsEnd));
    const off = (await p.get("/v1/safety-check/requests")).body?.off ?? [];
    if (off.includes(G) !== off0.includes(G)) await p.put("/v1/safety-check/requests", { guardianId: G, allowed: !off0.includes(G) });
    const offEnd = (await p.get("/v1/safety-check/requests")).body?.off ?? [];
    rec("restore", "safety-check requests equal the start", short(offEnd) === short(off0), "-", short(offEnd));
    if (phases.has("alarm")) {
      const b0 = sa0.body ?? {};
      const body = b0.enabled ? { enabled: true, times: b0.times, windowMinutes: b0.windowMinutes, gracePeriodMisses: b0.gracePeriodMisses }
        : { enabled: false, windowMinutes: b0.windowMinutes ?? 30, gracePeriodMisses: b0.gracePeriodMisses ?? 3 };
      const r = await p.post("/v1/silent-alarm/schedule", body);
      const sa = await p.get("/v1/silent-alarm");
      rec("restore", "silent alarm back to the start", r.status === 200 && sa.body?.enabled === (b0.enabled === true) && short(sa.body?.times) === short(b0.times ?? []), sa.status, short(sa.body));
    }
    const ht = await p.get("/v1/home-timer");
    if (ht.body && !ht0.body) await p.post("/v1/home-timer/dismiss", {});
    const htEnd = await p.get("/v1/home-timer");
    rec("restore", "home timer as at the start", short(htEnd.body) === short(ht0.body), htEnd.status, short(htEnd.body));
    rec("restore", "SOS trigger POSTs used (file)", true, "-", short(triggerCount()));
  }

  const fails = rows.filter((r) => !r.ok);
  process.stderr.write(`\n${rows.length} checks, ${rows.length - fails.length} pass, ${fails.length} fail\n`);
  for (const r of rows) process.stderr.write(`${r.ok ? "PASS" : "FAIL"}  ${r.part.padEnd(8)} ${String(r.status).padEnd(5)} ${r.step}${r.note ? "  — " + r.note : ""}\n`);
  process.exit(fails.length ? 1 : 0);
}

main().catch((e) => { process.stderr.write(`ERROR ${(e as Error).stack}\n`); process.exit(2); });
