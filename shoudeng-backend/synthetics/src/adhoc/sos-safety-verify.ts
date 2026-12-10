/**
 * Independent verification (2026-12-10) of the sos-safety findings SOS-1..SOS-8.
 * Bots: synthbot-sh-person-1 (P), synthbot-sh-guardian-1 (G). Nothing else is mutated.
 *
 * Phases (VERIFY_PHASES, comma list; default all):
 *   pre    guards + starting state (always)
 *   bad    SOS-3 deadline "soon", SOS-4 label 12345 (then dismissed)
 *   exp    SOS-7 expire early, SOS-8 guardian list after expire, SOS-1 dismiss after expire
 *   esc    contrast: scheduler escalation (deadline +40 s), guardian list, dismiss → 200
 *   sos    one silent SOS: SOS-2 latency sample, SOS-5 guardian voice note on person timeline,
 *          guardian resolves, SOS-6 voice note after resolve
 * Always: no timer left active, every opened SOS resolved.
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
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
function rec(part: string, step: string, ok: boolean, status: number | string, note?: string, ms?: number) {
  const row = { part, step, ok, status, ms, note };
  rows.push(row);
  process.stdout.write(JSON.stringify({ at: new Date().toISOString(), ...row }) + "\n");
}
const errOf = (r: ApiResponse) => (r.body && (r.body.code || r.body.error)) ? `${r.body.code ?? ""} ${r.body.error ?? ""}`.trim() : r.text?.slice(0, 120);
const short = (o: unknown, n = 200) => { try { return JSON.stringify(o).slice(0, n); } catch { return String(o); } };

const COUNT_FILE = path.join(os.homedir(), "synth", "sos-safety-verify-sos-count.json");
const MAX_TRIGGERS = 2;
const triggers = (): number => { try { return JSON.parse(fs.readFileSync(COUNT_FILE, "utf8")).posts; } catch { return 0; } };

async function main() {
  if (process.env.SYNTH_ALLOW_PROD !== "1") throw new Error("SYNTH_ALLOW_PROD=1 required");
  const env = resolveEnv({ target: "prod" }, process.env);
  const api = new ApiClient({ baseUrl: env.apiBase, timeoutMs: env.timeoutMs });
  const pool = new BotPool(env, api);
  const c = async (uid: string) => (await pool.get(uid)).client;
  const phases = new Set((process.env.VERIFY_PHASES ?? "bad,exp,esc,sos").split(",").map((s) => s.trim()));
  const P = "synthbot-sh-person-1", G = "synthbot-sh-guardian-1";
  const p = await c(P), g = await c(G);
  const LAT = 31.2304, LNG = 121.4737;

  const act = (i: any) => i?.data?.action ?? "";
  const inbox = async (cl: ApiClient, sinceIso: string) => {
    const r = await cl.get("/v1/synthetic/inbox", { query: { since: new Date(Date.parse(sinceIso) - 1000).toISOString(), limit: 200 } });
    return (r.body?.items ?? []) as any[];
  };
  const pollInbox = async (cl: ApiClient, sinceIso: string, pred: (i: any) => boolean, timeoutMs = 15000, every = 1500) => {
    const t0 = Date.now();
    for (;;) {
      const items = await inbox(cl, sinceIso);
      const hit = items.find(pred);
      if (hit || Date.now() - t0 > timeoutMs) return { hit, items, ms: Date.now() - t0 };
      await sleep(every);
    }
  };
  const labels = (items: any[]) => items.map((i) => act(i) || i.label).join(",").slice(0, 200);
  const timeline = async (cl: ApiClient, personId?: string, limit = 15) =>
    ((await cl.get("/v1/timeline", { query: { personId, limit } })).body?.entries ?? []) as any[];
  const log = (part: string, step: string, r: ApiResponse, okCodes: number[], note?: string) => {
    rec(part, step, okCodes.includes(r.status), r.status, note ?? (r.ok ? short(r.body, 160) : errOf(r)), r.latencyMs);
    return r;
  };

  // ---------------- pre ----------------
  const since0 = new Date().toISOString();
  const ib = await p.get("/v1/synthetic/inbox", { query: { since: since0, limit: 1 } });
  const ibg = await g.get("/v1/synthetic/inbox", { query: { since: since0, limit: 1 } });
  const mp = await p.get("/v1/auth/methods"), mg = await g.get("/v1/auth/methods");
  const ec = await p.get("/v1/emergency-contacts");
  const ecList = Array.isArray(ec.body) ? ec.body : ec.body?.contacts ?? null;
  const circle = await g.get("/v1/guardian/circle", { query: { personId: P } });
  const circleIds: string[] = Array.isArray(circle.body) ? circle.body.map((x: any) => x.id) : [];
  const crew = await p.get("/v1/crew");
  const crewIds: string[] = crew.body?.crew?.members?.map((m: any) => m.id) ?? [];
  const guards = ib.status === 200 && ibg.status === 200 && mp.body?.phone === null && mg.body?.phone === null
    && ec.status === 200 && Array.isArray(ecList) && ecList.length === 0
    && circle.status === 200 && circleIds.length > 0 && circleIds.every((id) => id.startsWith("synthbot-"))
    && crew.status === 200 && crewIds.every((id) => id.startsWith("synthbot-"));
  rec("pre", "guards (inbox, phone null, no contacts, bot circle/crew)", guards, "-", `circle=${circleIds.join(",")} crew=${crewIds.join(",") || "none"}`);
  const ht0 = await p.get("/v1/home-timer");
  rec("pre", "starting home timer", ht0.status === 200, ht0.status, short(ht0.body));
  const sos0 = await p.get("/v1/sos/active");
  rec("pre", "no open SOS", sos0.status === 200 && sos0.body?.active === false, sos0.status, short(sos0.body, 100));
  const gl = await p.get("/v1/protected/guardians");
  const link0 = (Array.isArray(gl.body) ? gl.body : []).find((x: any) => x.id === G);
  rec("pre", "link permissions (not changed by this script)", !!link0, gl.status, short(link0?.permissions));
  if (ht0.body !== null) { rec("pre", "a timer is already active: timer phases skipped", false, "-"); phases.delete("bad"); phases.delete("exp"); phases.delete("esc"); }

  const openSOS: string[] = [];
  try {
    // ---------------- SOS-3, SOS-4 ----------------
    if (phases.has("bad")) {
      const part = "bad";
      log(part, "SOS-3 deadline 'soon' (expect 400)", await p.post("/v1/home-timer", { deadline: "soon" }), [400]);
      const r0 = await p.get("/v1/home-timer");
      rec(part, "SOS-3 after: no timer created", r0.body === null, r0.status, short(r0.body));
      log(part, "deadline 12345 (number, epoch ms 1970 → past, expect 400)", await p.post("/v1/home-timer", { deadline: 12345 }), [400]);

      const t4 = new Date().toISOString();
      log(part, "SOS-4 label 12345 (number)", await p.post("/v1/home-timer", { deadline: new Date(Date.now() + 30 * 60000).toISOString(), label: 12345 }), [400, 201]);
      const pg = await p.get("/v1/home-timer");
      rec(part, "SOS-4 person GET label type", typeof pg.body?.label === "string", pg.status, `label=${short(pg.body?.label)} (${typeof pg.body?.label})`);
      const gg = await g.get("/v1/home-timer/guardian");
      const mine = (Array.isArray(gg.body) ? gg.body : []).find((x: any) => x.userId === P);
      rec(part, "SOS-4 guardian list label type", !mine || typeof mine.label === "string", gg.status, mine ? `label=${short(mine.label)} (${typeof mine.label})` : "not listed");
      const tl = await timeline(g, P, 10);
      const set = tl.find((x) => x.type === "homeTimerSet" && Date.parse(x.timestamp) >= Date.parse(t4) - 2000);
      rec(part, "SOS-4 timeline homeTimerSet", true, 200, short({ d: set?.description, p: set?.params }));
      log(part, "cleanup: dismiss", await p.post("/v1/home-timer/dismiss", {}), [200, 404]);
    }

    // ---------------- SOS-7, SOS-8, SOS-1 ----------------
    if (phases.has("exp")) {
      const part = "exp";
      const tE = new Date().toISOString();
      log(part, "set +20 min", await p.post("/v1/home-timer", { deadline: new Date(Date.now() + 20 * 60000).toISOString(), label: "Bot verify", destination: "Bot Place" }), [201]);
      log(part, "extend +15", await p.post("/v1/home-timer/extend", { minutes: 15 }), [200]);
      const pre = await p.get("/v1/home-timer");
      const left = pre.body?.deadline ? Math.round((Date.parse(pre.body.deadline) - Date.now()) / 60000) : NaN;
      const ex = await p.post("/v1/home-timer/expire", { destination: "Bot Place" });
      log(part, `SOS-7 expire with ${left} min left (accepted?)`, ex, [200, 400, 409]);
      const he = await pollInbox(g, tE, (i) => act(i) === "home_timer_expired" && i.data?.protectedPersonId === P, 15000);
      rec(part, "SOS-7 guardian got home_timer_expired", !!he.hit, "-", he.hit ? `${he.hit.title} / ${String(he.hit.body).slice(0, 80)}` : labels(he.items));
      const gl1 = await g.get("/v1/home-timer/guardian");
      rec(part, "SOS-8 guardian list after expire", true, gl1.status, short(gl1.body));
      const pg1 = await p.get("/v1/home-timer");
      rec(part, "person GET after expire", true, pg1.status, short(pg1.body));
      const tD = new Date().toISOString();
      const dm = await p.post("/v1/home-timer/dismiss", {});
      log(part, "SOS-1 dismiss after expire (expect 200)", dm, [200]);
      const hd = await pollInbox(g, tD, (i) => act(i) === "home_timer_dismissed", 8000);
      rec(part, "SOS-1 guardian got home_timer_dismissed", !!hd.hit, "-", labels(hd.items));
      const tl = await timeline(g, P, 10);
      rec(part, "SOS-1 guardian timeline homeTimerDismissed after the expire", tl.some((x) => x.type === "homeTimerDismissed" && Date.parse(x.timestamp) >= Date.parse(tD) - 2000), 200,
        tl.slice(0, 4).map((x) => x.type).join(","));
      log(part, "expire again (already expired)", await p.post("/v1/home-timer/expire", {}), [404]);
    }

    // ---------------- contrast: scheduler escalation ----------------
    if (phases.has("esc")) {
      const part = "esc";
      const tS = new Date().toISOString();
      log(part, "set +40 s", await p.post("/v1/home-timer", { deadline: new Date(Date.now() + 40_000).toISOString(), label: "Bot verify esc" }), [201]);
      const he = await pollInbox(g, tS, (i) => act(i) === "home_timer_expired" && i.data?.userId === P, 180_000, 5000);
      rec(part, "scheduler escalated (home_timer_expired from scheduler)", !!he.hit, "-", he.hit ? `after ${Math.round(he.ms / 1000)} s` : labels(he.items));
      const gl1 = await g.get("/v1/home-timer/guardian");
      rec(part, "SOS-8 guardian list after scheduler escalation", true, gl1.status, short(gl1.body));
      const tD = new Date().toISOString();
      log(part, "dismiss after scheduler escalation (contrast, expect 200)", await p.post("/v1/home-timer/dismiss", {}), [200]);
      const hd = await pollInbox(g, tD, (i) => act(i) === "home_timer_dismissed", 10000);
      rec(part, "guardian got home_timer_dismissed", !!hd.hit, "-", labels(hd.items));
    }

    // ---------------- SOS-2, SOS-5, SOS-6 ----------------
    if (phases.has("sos")) {
      const part = "sos";
      if (!guards) rec(part, "SOS refused: guards", false, "-");
      else if (triggers() >= MAX_TRIGGERS) rec(part, `SOS refused: budget ${triggers()}/${MAX_TRIGGERS}`, false, "-");
      else {
        // Idle since the guardian's last sos_alert (bot inbox, last 2 h)
        const prior = await inbox(g, new Date(Date.now() - 2 * 3600_000).toISOString());
        const lastAlert = prior.filter((i) => act(i) === "sos_alert").map((i) => Date.parse(i.at ?? i.createdAt ?? i.recordedAt ?? "")).filter(Number.isFinite).sort().pop();
        rec(part, "idle since G's last sos_alert", true, "-", lastAlert ? `${Math.round((Date.now() - lastAlert) / 60000)} min` : `unknown (${prior.length} items, keys ${Object.keys(prior[0] ?? {}).join(",")})`);
        const tT = new Date().toISOString();
        const tr = await p.post("/v1/sos/trigger", { protectedPersonId: P, triggerMethod: "lockScreenSilent", silent: true, latitude: LAT, longitude: LNG, batteryLevel: 0.5, clientSOSId: `synth-${crypto.randomUUID()}`, clientTriggeredAt: tT });
        fs.writeFileSync(COUNT_FILE, JSON.stringify({ posts: triggers() + 1, last: tr.body?.sosEventId }));
        const id: string | undefined = tr.body?.sosEventId;
        if (id) openSOS.push(id);
        log(part, "silent SOS trigger", tr, [201], `${id?.slice(0, 8)} ${tr.body?.escalationState}`);
        if (id) {
          const al = await pollInbox(g, tT, (i) => act(i) === "sos_alert" && i.data?.sos_id === id, 40000, 500);
          const at = al.hit ? Date.parse(al.hit.at ?? al.hit.createdAt ?? al.hit.recordedAt ?? "") : NaN;
          rec(part, "SOS-2 trigger → guardian sos_alert recorded", !!al.hit && (Number.isFinite(at) ? at - Date.parse(tT) : al.ms) <= 10000, "-",
            al.hit ? `recorded +${Number.isFinite(at) ? at - Date.parse(tT) : "?"} ms (poll saw it at +${al.ms} ms)` : labels(al.items));

          const pt0 = await timeline(p, undefined, 10);
          rec(part, "control: person timeline has no sosTriggered", !pt0.some((x) => x.type === "sosTriggered" && Date.parse(x.timestamp) >= Date.parse(tT) - 2000), 200, pt0.slice(0, 5).map((x) => x.type).join(","));
          const tV = new Date().toISOString();
          log(part, "SOS-5 guardian voice note", await g.post(`/v1/sos/${id}/voice-notes`, { transcript: "verify guardian silent", duration: 1 }), [201]);
          const pt1 = await timeline(p, undefined, 10);
          const leak = pt1.find((x) => x.type === "voiceNote" && Date.parse(x.timestamp) >= Date.parse(tV) - 2000);
          rec(part, "SOS-5 person's own timeline has no guardian voice note", !leak, 200, leak ? `LEAK ${short({ d: leak.description, x: leak.detail, a: leak.audience })}` : undefined);
          const pv = await p.get(`/v1/sos/${id}/voice-notes`);
          rec(part, "SOS-5 (extra) person GET voice-notes of her silent SOS", true, pv.status, `${(pv.body?.notes ?? []).length} notes, roles ${(pv.body?.notes ?? []).map((n: any) => n.senderRole).join(",")}`);

          const rs = await g.post("/v1/sos/resolve", { sosEventId: id, resolution: "falseAlarm" });
          log(part, "guardian resolves (falseAlarm)", rs, [200]);
          if (rs.status === 200) openSOS.splice(openSOS.indexOf(id), 1);
          const tL = new Date().toISOString();
          log(part, "SOS-6 person voice note after resolve (expect 409)", await p.post(`/v1/sos/${id}/voice-notes`, { transcript: "verify late note" }), [409]);
          log(part, "SOS-6 guardian voice note after resolve (expect 409)", await g.post(`/v1/sos/${id}/voice-notes`, { transcript: "verify late note g" }), [409]);
          const gt = await timeline(g, P, 10);
          rec(part, "SOS-6 voiceNote timeline entries after resolve", true, 200, `${gt.filter((x) => x.type === "voiceNote" && Date.parse(x.timestamp) >= Date.parse(tL) - 1000).length} entries`);
          log(part, "control: ack after resolve", await g.post("/v1/sos/acknowledge", { sosEventId: id }), [409]);
        }
      }
    }
  } finally {
    for (const id of [...openSOS]) {
      const r = await g.post("/v1/sos/resolve", { sosEventId: id, resolution: "falseAlarm" });
      rec("restore", `resolve leftover SOS ${id.slice(0, 8)}`, r.status === 200, r.status);
    }
    const a = await p.get("/v1/sos/active");
    rec("restore", "no open SOS", a.body?.active === false, a.status);
    const ht = await p.get("/v1/home-timer");
    if (ht.body !== null && ht0.body === null) {
      const d = await p.post("/v1/home-timer/dismiss", {});
      rec("restore", "dismiss leftover timer", d.status === 200, d.status);
    }
    const ht2 = await p.get("/v1/home-timer");
    rec("restore", "home timer as at start (null)", short(ht2.body) === short(ht0.body), ht2.status, short(ht2.body));
    const gl2 = await p.get("/v1/protected/guardians");
    const link2 = (Array.isArray(gl2.body) ? gl2.body : []).find((x: any) => x.id === G);
    rec("restore", "permissions unchanged", short(link2?.permissions) === short(link0?.permissions), gl2.status);
  }

  const fails = rows.filter((r) => !r.ok);
  process.stderr.write(`\n${rows.length} checks, ${fails.length} not as expected\n`);
  for (const r of rows) process.stderr.write(`${r.ok ? "OK  " : "DIFF"}  ${r.part.padEnd(7)} ${String(r.status).padEnd(5)} ${r.ms ?? ""}ms ${r.step}${r.note ? "  — " + r.note : ""}\n`);
  process.exit(0);
}
main().catch((e) => { process.stderr.write(`ERROR ${(e as Error).stack}\n`); process.exit(2); });
