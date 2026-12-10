/**
 * Ad-hoc production check (2026-12-10), area "family-links", bots only:
 *   synthbot-hk-person-1 (HKP), synthbot-hk-guardian-1 (HKG), synthbot-pa-guardian-1 (PAG).
 *
 *   S  start state (links, permissions, watch / inactivity / auto-trip settings, roles)
 *   C  contracts: /v1/protected/guardians, /v1/guardian/circle, watch, inactivity (1.0 + 1.1 Codables)
 *   W  inactivity settings (person) + guardian watch settings
 *   P  per-guardian permissions: each switch and what the guardian can then read
 *   I  invites: both directions, longCode, preview (auth / no auth), normalisation,
 *      self-accept, already linked, PLAN_LIMIT, superseded, bad ids
 *   R  remove guardian → effects → re-link (person's new invite; old one refused)
 *   R2 remove again → re-link by the guardian's invite made before the removal
 *   E  restore + verify end state = start state
 *
 * FL_PARTS=S,C,W,P,I,R,R2 picks parts (default all). Restores in finally.
 */
import { ApiClient, ApiResponse } from "../api";
import { resolveEnv } from "../env";
import { BotPool } from "../pool";

type Row = { part: string; step: string; ok: boolean; status: number | string; note?: string; kind?: string };
const rows: Row[] = [];
const started = new Date().toISOString();

function rec(part: string, step: string, ok: boolean, status: number | string, note?: string, kind?: string) {
  rows.push({ part, step, ok, status, note, kind });
  process.stdout.write(JSON.stringify({ part, step, ok, status, note, kind }) + "\n");
}
const st = (r: ApiResponse) => r.status;
const is = (r: ApiResponse, ...codes: number[]) => codes.includes(r.status);
const errOf = (r: ApiResponse) => (r.body && (r.body.code || r.body.error)) ? `${r.body.code ?? ""} ${r.body.error ?? ""}`.trim() : r.text?.slice(0, 120);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const isoOk = (v: unknown) => typeof v === "string" && !isNaN(Date.parse(v));
const PERM_KEYS = ["canSeeLocation", "canSeeBattery", "canSeeHealth", "canSeePhoneActivity", "canHearEmergencyAudio"] as const;
type Perms = Record<(typeof PERM_KEYS)[number], boolean>;

/** 1.0 / 1.1 `Guardian` (User.swift): synthesized decoder, so every non-optional key must be there with the right type */
function guardianContract(g: any): string[] {
  const e: string[] = [];
  if (typeof g?.id !== "string") e.push("id");
  if (typeof g?.user !== "object" || g.user === null || typeof g.user.id !== "string") e.push("user.id");
  if (g?.user && "phone" in g.user && g.user.phone) e.push("user.phone present");
  if (typeof g?.permissions !== "object" || g.permissions === null) e.push("permissions");
  else for (const k of PERM_KEYS) if (typeof g.permissions[k] !== "boolean") e.push(`permissions.${k}`);
  if (typeof g?.isOnDuty !== "boolean") e.push("isOnDuty");
  if (typeof g?.averageResponseTime !== "number") e.push("averageResponseTime");
  if (!isoOk(g?.linkedSince)) e.push("linkedSince");
  if (g?.dutySchedule !== null && g?.dutySchedule !== undefined) {
    const d = g.dutySchedule;
    if (typeof d.guardianId !== "string" || !Array.isArray(d.slots)) e.push("dutySchedule");
    else for (const s of d.slots) {
      if (!Number.isInteger(s.startHour) || !Number.isInteger(s.endHour) || typeof s.isConfirmed !== "boolean" ||
          !Array.isArray(s.dayOfWeek) || s.dayOfWeek.some((x: unknown) => !Number.isInteger(x))) e.push("dutySlot");
    }
  }
  return e;
}
function previewContract(p: any): string[] {
  const e: string[] = [];
  if (typeof p?.code !== "string") e.push("code");
  if (typeof p?.inviterRole !== "string") e.push("inviterRole");
  if (typeof p?.status !== "string") e.push("status");
  for (const k of ["inviterName", "avatarInitial", "expiresAt"]) if (p?.[k] !== null && p?.[k] !== undefined && typeof p[k] !== "string") e.push(k);
  if (p?.isOwnInvite !== undefined && p?.isOwnInvite !== null && typeof p.isOwnInvite !== "boolean") e.push("isOwnInvite");
  return e;
}
function createContract(c: any): string[] {
  return ["inviteId", "code", "expiresAt", "status"].filter((k) => typeof c?.[k] !== "string");
}
function acceptContract(a: any): string[] {
  const e = ["guardianId", "protectedPersonId", "linkId"].filter((k) => typeof a?.[k] !== "string");
  if (typeof a?.success !== "boolean") e.push("success");
  if (a?.acceptorRole !== undefined && typeof a.acceptorRole !== "string") e.push("acceptorRole");
  return e;
}
function inactivityContract(s: any): string[] {
  const e: string[] = [];
  for (const k of ["enabled", "shareActivityDetail"]) if (typeof s?.[k] !== "boolean") e.push(k);
  for (const k of ["sleepStart", "sleepEnd"]) if (typeof s?.[k] !== "string" || !/^\d\d:\d\d$/.test(s[k])) e.push(k);
  return e;
}

async function main() {
  if (process.env.SYNTH_ALLOW_PROD !== "1") throw new Error("SYNTH_ALLOW_PROD=1 required");
  const parts = new Set((process.env.FL_PARTS ?? "S,C,W,P,I,R,R2").split(",").map((s) => s.trim()));
  const env = resolveEnv({ target: "prod" }, process.env);
  const api = new ApiClient({ baseUrl: env.apiBase, timeoutMs: env.timeoutMs });
  const pool = new BotPool(env, api);
  const c = async (uid: string) => (await pool.get(uid)).client;

  const HKP = "synthbot-hk-person-1", HKG = "synthbot-hk-guardian-1", PAG = "synthbot-pa-guardian-1";
  const hkp = await c(HKP), hkg = await c(HKG), pag = await c(PAG);
  const clients: Array<[string, ApiClient]> = [[HKP, hkp], [HKG, hkg], [PAG, pag]];

  // ---------- helpers ----------
  const guardiansOfHKP = async () => {
    const r = await hkp.get("/v1/protected/guardians");
    const list: any[] = Array.isArray(r.body) ? r.body : [];
    return { r, list, hkg: list.find((g) => g.id === HKG) };
  };
  const linked = async () => {
    const a = await hkg.get("/v1/guardian/protected-persons");
    const g = await guardiansOfHKP();
    const row = (Array.isArray(a.body) ? a.body : []).find((x: any) => x.personId === HKP);
    return { g: !!row, p: !!g.hkg, row, entry: g.hkg, a, b: g.r };
  };
  const permsNow = async (): Promise<Perms | null> => (await guardiansOfHKP()).hkg?.permissions ?? null;
  const putPerms = (body: Record<string, unknown>) => hkp.put(`/v1/protected/guardians/${HKG}/permissions`, body);
  const codeOf = (r: ApiResponse): string | undefined => r.body?.code;

  // ---------- S. preflight + start state ----------
  for (const [uid, cl] of clients) {
    const m = await cl.get("/v1/auth/methods");
    rec("S", `${uid}: auth methods phone null`, m.ok && m.body?.phone === null, st(m));
    const ib = await cl.get("/v1/synthetic/inbox", { query: { limit: 1 } });
    rec("S", `${uid}: synthetic inbox 200 (guard live)`, ib.status === 200, st(ib));
    if (m.body?.phone !== null || ib.status !== 200) throw new Error(`preflight failed for ${uid}`);
  }
  const ec = await hkp.get("/v1/emergency-contacts");
  rec("S", "HKP: emergency contacts empty", ec.ok && Array.isArray(ec.body) && ec.body.length === 0, st(ec));

  if (process.env.FL_RESTORE_ONLY === "1") {
    // Recovery after an interrupted run: re-link the hk pair, permissions 11000, watch defaults
    let l = await linked();
    if (!l.g || !l.p) {
      const inv = await hkg.post("/v1/invite/create", { inviterRole: "guardian" });
      const acc = await hkp.post("/v1/invite/accept", { code: codeOf(inv) });
      rec("E", "recovery: re-link by guardian invite", is(acc, 200), st(acc), acc.ok ? undefined : errOf(acc));
      l = await linked();
    }
    const pr = await putPerms({ canSeeLocation: true, canSeeBattery: true, canSeeHealth: false, canSeePhoneActivity: false, canHearEmergencyAudio: false });
    rec("E", "recovery: permissions 11000", is(pr, 200), st(pr));
    const ws = await hkg.put(`/v1/guardian/watch/${HKP}/settings`, { enabled: true, thresholdHours: 12, askFirstMinutes: 30, realActivityOnly: false });
    rec("E", "recovery: watch settings default", is(ws, 200), st(ws), JSON.stringify(ws.body?.settings));
    const l2 = await linked();
    rec("E", "recovery: linked both sides", l2.g && l2.p, `${st(l2.a)}/${st(l2.b)}`, JSON.stringify(l2.entry?.permissions));
    for (const r of rows) process.stderr.write(`${r.ok ? "PASS" : "FAIL"}  ${r.part} ${r.status} ${r.step}${r.note ? "  — " + r.note : ""}\n`);
    process.exit(rows.every((r) => r.ok) ? 0 : 1);
  }
  const l0 = await linked();
  rec("S", "start: hk pair linked (both sides)", l0.g && l0.p, `${st(l0.a)}/${st(l0.b)}`);
  if (!l0.g || !l0.p) throw new Error("hk pair not linked at start: refusing to run");
  const P0: Perms = Object.fromEntries(PERM_KEYS.map((k) => [k, l0.entry.permissions[k]])) as Perms;
  const linkedSince0 = l0.entry.linkedSince;
  const w0r = await hkg.get(`/v1/guardian/watch/${HKP}`);
  const W0 = w0r.body?.settings;
  const i0r = await hkp.get("/v1/protected/inactivity-settings");
  const I0 = i0r.body;
  const a0r = await hkp.get("/v1/trip/auto/settings");
  const A0 = a0r.body;
  const roles0: Record<string, string> = {};
  for (const [uid, cl] of clients) roles0[uid] = (await cl.get("/v1/user/me")).body?.role;
  const pagLinks0 = await pag.get("/v1/guardian/protected-persons");
  const pagG0 = await pag.get("/v1/protected/guardians");
  const hkpOtherGuardians = (Array.isArray(l0.b.body) ? l0.b.body : []).map((g: any) => g.id).filter((id: string) => id !== HKG);
  rec("S", "start state recorded", !!W0 && !!I0 && !!A0, `${st(w0r)}/${st(i0r)}/${st(a0r)}`,
    `P0=${PERM_KEYS.map((k) => (P0[k] ? 1 : 0)).join("")} W0=${JSON.stringify(W0)} I0=${JSON.stringify(I0)} ` +
    `A0=${JSON.stringify({ e: A0?.enabled, r: A0?.recordPlaces, s: A0?.shareWithGuardians })} roles=${JSON.stringify(roles0)} ` +
    `pagPersons=${JSON.stringify(pagLinks0.body)} pagGuardians=${JSON.stringify(pagG0.body)} hkpOthers=${hkpOtherGuardians.join(",") || "none"}`);
  if (hkpOtherGuardians.some((id: string) => !id.startsWith("synthbot-"))) throw new Error("HKP has a non-bot guardian: refusing");

  let autoChanged = false, inactChanged = false, watchChanged = false;
  let postId: string | undefined;

  const restore = async () => {
    // Link
    let l = await linked();
    if (!l.g || !l.p) {
      rec("E", "restore: pair not linked → re-link by guardian invite", true, "-");
      const inv = await hkg.post("/v1/invite/create", { inviterRole: "guardian" });
      let acc = await hkp.post("/v1/invite/accept", { code: codeOf(inv) });
      if (acc.status === 429) {
        // The invite limiter counts per 10-minute window: wait for the next one, once
        await sleep(600_000 - (Date.now() % 600_000) + 3_000);
        acc = await hkp.post("/v1/invite/accept", { code: codeOf(inv) });
      }
      rec("E", "restore: re-link", is(acc, 200), st(acc), acc.ok ? undefined : errOf(acc));
      l = await linked();
    }
    // Permissions
    const pr = await putPerms(P0);
    rec("E", "restore: permissions P0", is(pr, 200), st(pr));
    // Watch settings
    const ws = await hkg.put(`/v1/guardian/watch/${HKP}/settings`, W0);
    rec("E", "restore: guardian watch settings W0", is(ws, 200) && JSON.stringify(ws.body?.settings) === JSON.stringify(W0), st(ws),
      JSON.stringify(ws.body?.settings));
    // Inactivity (only if a run changed it: a PUT stores the values explicitly)
    if (inactChanged) {
      const ir = await hkp.put("/v1/protected/inactivity-settings", I0);
      rec("E", "restore: inactivity I0", is(ir, 200) && JSON.stringify(ir.body) === JSON.stringify(I0), st(ir));
    }
    if (autoChanged) {
      const ar = await hkp.put("/v1/trip/auto/settings", { enabled: A0.enabled, recordPlaces: A0.recordPlaces, shareWithGuardians: A0.shareWithGuardians });
      rec("E", "restore: auto-trip settings A0", is(ar, 200) && ar.body?.shareWithGuardians === A0.shareWithGuardians && ar.body?.enabled === A0.enabled, st(ar));
    }
    if (postId) {
      const dp = await hkp.delete(`/v1/family/posts/${postId}`);
      rec("E", "restore: HKP deletes her post", is(dp, 200), st(dp));
    }
    // Verify
    const l2 = await linked();
    const p2 = l2.entry?.permissions;
    rec("E", "end: hk pair linked both sides", l2.g && l2.p, `${st(l2.a)}/${st(l2.b)}`);
    rec("E", "end: permissions = start", !!p2 && PERM_KEYS.every((k) => p2[k] === P0[k]), "-",
      p2 ? PERM_KEYS.map((k) => (p2[k] ? 1 : 0)).join("") : "none");
    const i2 = await hkp.get("/v1/protected/inactivity-settings");
    rec("E", "end: inactivity = start", JSON.stringify(i2.body) === JSON.stringify(I0), st(i2));
    const a2 = await hkp.get("/v1/trip/auto/settings");
    rec("E", "end: auto-trip = start", a2.body?.enabled === A0.enabled && a2.body?.shareWithGuardians === A0.shareWithGuardians && a2.body?.recordPlaces === A0.recordPlaces, st(a2));
    for (const [uid, cl] of clients) {
      const role = (await cl.get("/v1/user/me")).body?.role;
      rec("E", `end: ${uid} role unchanged (${roles0[uid]})`, role === roles0[uid], role ?? "-");
    }
    const pp = await pag.get("/v1/guardian/protected-persons");
    const pg = await pag.get("/v1/protected/guardians");
    rec("E", "end: PAG still unlinked", JSON.stringify(pp.body) === JSON.stringify(pagLinks0.body) && JSON.stringify(pg.body) === JSON.stringify(pagG0.body), `${st(pp)}/${st(pg)}`);
    rec("E", "end: linkedSince (info: re-link resets it)", true, "-", `${linkedSince0} → ${l2.entry?.linkedSince}`);
  };

  try {
    // ---------- C. contracts ----------
    if (parts.has("C")) {
      const errs = guardianContract(l0.entry);
      rec("C", "GET /v1/protected/guardians: Guardian decodes (1.0/1.1)", errs.length === 0, st(l0.b),
        errs.length ? errs.join(",") : `keys ${Object.keys(l0.entry).join(",")}; user ${Object.keys(l0.entry.user).join(",")}`, "contract-1.0");
      const circ = await hkg.get("/v1/guardian/circle", { query: { personId: HKP } });
      const cl: any[] = Array.isArray(circ.body) ? circ.body : [];
      const cerrs = cl.flatMap(guardianContract);
      rec("C", "circle: lists HKG, Guardian decodes", circ.ok && cl.some((g) => g.id === HKG) && cerrs.length === 0, st(circ), cerrs.join(",") || undefined, "contract-1.0");
      const circNo = await hkg.get("/v1/guardian/circle");
      rec("C", "circle without personId → 400", is(circNo, 400), st(circNo));
      const circPag = await pag.get("/v1/guardian/circle", { query: { personId: HKP } });
      rec("C", "circle by non-guardian PAG → 403", is(circPag, 403), st(circPag));
      const circSelf = await hkp.get("/v1/guardian/circle", { query: { personId: HKP } });
      rec("C", "circle of herself by HKP (not her own guardian) → 403", is(circSelf, 403), st(circSelf), errOf(circSelf));
      rec("C", "inactivity-settings shape", inactivityContract(I0).length === 0, st(i0r), inactivityContract(I0).join(",") || JSON.stringify(I0));
      const wb = w0r.body;
      const wok = w0r.ok && typeof wb?.settings?.enabled === "boolean" && Number.isInteger(wb?.settings?.thresholdHours) &&
        Number.isInteger(wb?.settings?.askFirstMinutes) && typeof wb?.settings?.realActivityOnly === "boolean" && typeof wb?.inactivity?.state === "string";
      rec("C", "guardian watch shape (1.1 GuardianWatch)", wok, st(w0r), Object.keys(wb ?? {}).join(","), "contract-1.1");
      const row = l0.row;
      rec("C", "dashboard row: personId + batteryState string (1.0 decode)", typeof row?.personId === "string" && typeof row?.batteryState === "string" && Number.isInteger(row?.protectionLayers), st(l0.a));
      rec("C", "dashboard row: no phone for bot", row?.phone === null, st(l0.a));
      const gp = await hkg.get("/v1/protected/guardians");
      rec("C", "HKG's own guardians list (none expected)", gp.ok && Array.isArray(gp.body), st(gp), `${(gp.body ?? []).length} guardian(s)`);
    }

    // ---------- W. inactivity settings + guardian watch settings ----------
    if (parts.has("W")) {
      for (const [label, body] of [
        ["enabled 'yes'", { enabled: "yes" }],
        ["sleepStart 25:00", { sleepStart: "25:00" }],
        ["sleepEnd 7:00 (no leading zero)", { sleepEnd: "7:00" }],
        ["shareActivityDetail 1", { shareActivityDetail: 1 }],
      ] as Array<[string, any]>) {
        const r = await hkp.put("/v1/protected/inactivity-settings", body);
        rec("W", `inactivity PUT ${label} → 400`, is(r, 400), st(r), errOf(r));
      }
      const empty = await hkp.put("/v1/protected/inactivity-settings", {});
      rec("W", "inactivity PUT {} → 200, unchanged", is(empty, 200) && JSON.stringify(empty.body) === JSON.stringify(I0), st(empty));
      const ok = await hkp.post("/v1/protected/inactivity/ok", {});
      rec("W", "POST /v1/protected/inactivity/ok → 200", is(ok, 200) && ok.body?.success === true, st(ok));
      const wAfterOk = await hkg.get(`/v1/guardian/watch/${HKP}`);
      rec("W", "after inactivity/ok: guardian watch activeToday true", wAfterOk.body?.activeToday === true, st(wAfterOk));
      // Toggle shareActivityDetail and check the guardian's watch block follows
      inactChanged = true;
      const flipped = !I0.shareActivityDetail;
      const t1 = await hkp.put("/v1/protected/inactivity-settings", { shareActivityDetail: flipped, sleepStart: "22:30" });
      rec("W", `inactivity PUT shareActivityDetail=${flipped}, sleepStart 22:30`, is(t1, 200) && t1.body?.shareActivityDetail === flipped && t1.body?.sleepStart === "22:30", st(t1));
      const g1 = await hkp.get("/v1/protected/inactivity-settings");
      rec("W", "inactivity GET reflects PUT", g1.body?.shareActivityDetail === flipped && g1.body?.sleepStart === "22:30", st(g1));
      const wv = await hkg.get(`/v1/guardian/watch/${HKP}`);
      rec("W", `guardian watch: activity detail keys ${flipped ? "present" : "absent"} after share=${flipped}`, wv.ok && ("lastActiveAt" in (wv.body ?? {})) === flipped, st(wv),
        `lastActiveAt=${wv.body?.lastActiveAt ?? "∅"} source=${wv.body?.activitySource ?? "∅"}`);
      const off = await hkp.put("/v1/protected/inactivity-settings", { enabled: false });
      const wOff = await hkg.get(`/v1/guardian/watch/${HKP}`);
      rec("W", "person turns inactivity off → guardian sees state off + turnedOffBy", is(off, 200) && wOff.body?.inactivity?.state === "off" &&
        typeof wOff.body?.inactivity?.turnedOffBy === "string", st(wOff), JSON.stringify(wOff.body?.inactivity));
      const back = await hkp.put("/v1/protected/inactivity-settings", I0);
      rec("W", "inactivity PUT back to start", is(back, 200) && JSON.stringify(back.body) === JSON.stringify(I0), st(back));
      const wv0 = await hkg.get(`/v1/guardian/watch/${HKP}`);
      rec("W", `guardian watch: activity detail keys with start share=${I0.shareActivityDetail}`, wv0.ok && ("lastActiveAt" in (wv0.body ?? {})) === I0.shareActivityDetail, st(wv0));
      rec("W", "guardian watch: inactivity state back from off", wv0.body?.inactivity?.state !== "off" || W0.enabled === false, st(wv0), JSON.stringify(wv0.body?.inactivity));

      // Guardian watch settings
      for (const [label, body] of [
        ["thresholdHours 5", { thresholdHours: 5 }],
        ["askFirstMinutes 45", { askFirstMinutes: 45 }],
        ["enabled 'no'", { enabled: "no" }],
        ["thresholdHours '12' (string)", { thresholdHours: "12" }],
      ] as Array<[string, any]>) {
        const r = await hkg.put(`/v1/guardian/watch/${HKP}/settings`, body);
        rec("W", `watch settings PUT ${label} → 400`, is(r, 400), st(r), errOf(r));
      }
      watchChanged = true;
      const newT = W0.thresholdHours === 24 ? 48 : 24;
      const newA = W0.askFirstMinutes === 15 ? 60 : 15;
      const ws = await hkg.put(`/v1/guardian/watch/${HKP}/settings`, { thresholdHours: newT, askFirstMinutes: newA, realActivityOnly: !W0.realActivityOnly });
      rec("W", `watch settings PUT threshold ${newT}, askFirst ${newA}, realActivityOnly flip`, is(ws, 200) &&
        ws.body?.settings?.thresholdHours === newT && ws.body?.settings?.askFirstMinutes === newA && ws.body?.settings?.realActivityOnly === !W0.realActivityOnly
        && ws.body?.settings?.enabled === W0.enabled, st(ws), JSON.stringify(ws.body?.settings));
      const wr = await hkg.get(`/v1/guardian/watch/${HKP}`);
      rec("W", "watch GET reflects PUT", wr.body?.settings?.thresholdHours === newT, st(wr));
      const dash = await hkg.get("/v1/guardian/protected-persons");
      const drow = (Array.isArray(dash.body) ? dash.body : []).find((x: any) => x.personId === HKP);
      rec("W", "dashboard row watch.settings matches", drow?.watch?.settings?.thresholdHours === newT, st(dash));
      const gOff = await hkg.put(`/v1/guardian/watch/${HKP}/settings`, { enabled: false });
      rec("W", "guardian turns his watch off → state off, no turnedOffBy", is(gOff, 200) && gOff.body?.inactivity?.state === "off" &&
        gOff.body?.inactivity?.turnedOffBy === undefined, st(gOff), JSON.stringify(gOff.body?.inactivity));
      const wsPag = await pag.put(`/v1/guardian/watch/${HKP}/settings`, { thresholdHours: 24 });
      rec("W", "watch settings PUT by non-guardian PAG → 403", is(wsPag, 403), st(wsPag));
      const wgPag = await pag.get(`/v1/guardian/watch/${HKP}`);
      rec("W", "watch GET by non-guardian PAG → 403", is(wgPag, 403), st(wgPag));
      const wSelf = await hkp.get(`/v1/guardian/watch/${HKP}`);
      rec("W", "watch GET of herself by HKP → 403", is(wSelf, 403), st(wSelf));
      const ackBad = await hkg.post(`/v1/guardian/watch/${HKP}/ack`, { kind: "nap", action: "safe" });
      rec("W", "watch ack bad kind → 400", is(ackBad, 400), st(ackBad));
      const ackPag = await pag.post(`/v1/guardian/watch/${HKP}/ack`, { kind: "offline", action: "contacting" });
      rec("W", "watch ack by non-guardian PAG → 403", is(ackPag, 403), st(ackPag));
      const wsBack = await hkg.put(`/v1/guardian/watch/${HKP}/settings`, W0);
      rec("W", "watch settings PUT back to start", is(wsBack, 200) && JSON.stringify(wsBack.body?.settings) === JSON.stringify(W0), st(wsBack));
    }

    // ---------- P. permissions ----------
    if (parts.has("P")) {
      const bad = await putPerms({ canSeeHealth: "yes" });
      rec("P", "permissions PUT non-boolean → 400", is(bad, 400), st(bad), errOf(bad));
      const byG = await hkg.put(`/v1/protected/guardians/${HKP}/permissions`, { canSeeLocation: false });
      rec("P", "guardian PUTs permissions on the reverse path → 404", is(byG, 404, 403), st(byG));
      const pagPut = await pag.put(`/v1/protected/guardians/${HKG}/permissions`, { canSeeLocation: false });
      rec("P", "PAG PUTs permissions for HKG (no such link) → 404", is(pagPut, 404), st(pagPut));
      const notMine = await hkp.put(`/v1/protected/guardians/${PAG}/permissions`, { canSeeHealth: true });
      rec("P", "HKP PUTs permissions for unlinked PAG → 404", is(notMine, 404), st(notMine));
      const unchanged = await permsNow();
      rec("P", "failed PUTs changed nothing", !!unchanged && PERM_KEYS.every((k) => unchanged[k] === P0[k]), "-");

      // Partial update keeps the others
      const part1 = await putPerms({ canSeeHealth: !P0.canSeeHealth });
      const p1 = await permsNow();
      rec("P", "partial PUT (health only) keeps others", is(part1, 200) && !!p1 && p1.canSeeHealth === !P0.canSeeHealth &&
        PERM_KEYS.filter((k) => k !== "canSeeHealth").every((k) => p1[k] === P0[k]), st(part1));

      // Autoshare on, so places/last-exit depend only on the link (restored at the end)
      autoChanged = true;
      const share = await hkp.put("/v1/trip/auto/settings", { enabled: A0.enabled, recordPlaces: A0.recordPlaces, shareWithGuardians: true });
      rec("P", "HKP shares automatic trips (for places check)", is(share, 200) && share.body?.shareWithGuardians === true, st(share));

      // All on
      const allOn = await putPerms({ canSeeLocation: true, canSeeBattery: true, canSeeHealth: true, canSeePhoneActivity: true, canHearEmergencyAudio: true });
      rec("P", "PUT all on", is(allOn, 200) && allOn.body?.success === true, st(allOn));
      const dashOn = await hkg.get("/v1/guardian/protected-persons");
      const rowOn = (Array.isArray(dashOn.body) ? dashOn.body : []).find((x: any) => x.personId === HKP);
      rec("P", "all on: dashboard row", !!rowOn, st(dashOn),
        `lat=${rowOn?.latitude != null} batt=${rowOn?.batteryLevel != null}/${rowOn?.batteryState} phoneAct=${rowOn?.lastPhoneActivity != null} acc=${rowOn?.locationAccuracy != null}`);
      const mcOn = await hkg.get(`/v1/medical-card/${HKP}`);
      rec("P", "health on → medical card 200", is(mcOn, 200), st(mcOn), mcOn.body === null ? "no card (null)" : `keys ${Object.keys(mcOn.body ?? {}).length}`);
      const recOn = await hkg.get("/v1/recordings", { query: { personId: HKP } });
      rec("P", "audio on → recordings 200", is(recOn, 200) && Array.isArray(recOn.body?.recordings), st(recOn));
      const tripsOn = await hkg.get("/v1/trip/list", { query: { userId: HKP } });
      rec("P", "location on → trip list 200", is(tripsOn, 200), st(tripsOn));
      const placesOn = await hkg.get("/v1/places/visits", { query: { userId: HKP } });
      rec("P", "location on + shared → places 200", is(placesOn, 200), st(placesOn));
      const exitOn = await hkg.get("/v1/trip/last-exit", { query: { userId: HKP } });
      rec("P", "location on + shared → last-exit 200", is(exitOn, 200), st(exitOn));
      const autoOn = await hkg.get("/v1/trip/auto/settings", { query: { userId: HKP } });
      rec("P", "location on → auto settings {shared} for guardian", is(autoOn, 200) && typeof autoOn.body?.shared === "boolean" && Object.keys(autoOn.body).length === 1, st(autoOn), JSON.stringify(autoOn.body));
      const tlOn = await hkg.get("/v1/timeline", { query: { personId: HKP, limit: 20 } });
      rec("P", "timeline 200", is(tlOn, 200), st(tlOn), `${tlOn.body?.entries?.length ?? 0} entries`);

      // Each off, one at a time
      const offCase = async (key: (typeof PERM_KEYS)[number]) => {
        const body: Record<string, boolean> = { canSeeLocation: true, canSeeBattery: true, canSeeHealth: true, canSeePhoneActivity: true, canHearEmergencyAudio: true };
        body[key] = false;
        const r = await putPerms(body);
        rec("P", `PUT ${key}=false`, is(r, 200), st(r));
        const p = await permsNow();
        rec("P", `${key}=false stored, others on`, !!p && PERM_KEYS.every((k) => p[k] === body[k]), "-");
      };

      await offCase("canSeeHealth");
      const mcOff = await hkg.get(`/v1/medical-card/${HKP}`);
      rec("P", "health off → medical card 403", is(mcOff, 403), st(mcOff));
      const mcPut = await hkg.put(`/v1/medical-card/${HKP}`, { bloodType: "O+" });
      rec("P", "health off → medical card PUT 403", is(mcPut, 403, 400), st(mcPut), errOf(mcPut));

      await offCase("canHearEmergencyAudio");
      const recOff = await hkg.get("/v1/recordings", { query: { personId: HKP } });
      rec("P", "audio off → recordings 403", is(recOff, 403), st(recOff));

      await offCase("canSeeBattery");
      const dashB = await hkg.get("/v1/guardian/protected-persons");
      const rowB = (Array.isArray(dashB.body) ? dashB.body : []).find((x: any) => x.personId === HKP);
      rec("P", "battery off → batteryLevel null, state unknown", rowB?.batteryLevel === null && rowB?.batteryState === "unknown", st(dashB),
        `level=${rowB?.batteryLevel} state=${rowB?.batteryState}`);

      await offCase("canSeePhoneActivity");
      const dashPA = await hkg.get("/v1/guardian/protected-persons");
      const rowPA = (Array.isArray(dashPA.body) ? dashPA.body : []).find((x: any) => x.personId === HKP);
      rec("P", "phone activity off → lastPhoneActivity null", rowPA?.lastPhoneActivity === null, st(dashPA));

      await offCase("canSeeLocation");
      const dashL = await hkg.get("/v1/guardian/protected-persons");
      const rowL = (Array.isArray(dashL.body) ? dashL.body : []).find((x: any) => x.personId === HKP);
      rec("P", "location off → lat/lng/address/accuracy/timestamp null",
        rowL?.latitude === null && rowL?.longitude === null && rowL?.locationAddress === null && rowL?.locationAccuracy === null && rowL?.locationTimestamp === null, st(dashL));
      const watchL = await hkg.get(`/v1/guardian/watch/${HKP}`);
      rec("P", "location off → watch activeTrip has no coordinates", !watchL.body?.activeTrip || watchL.body.activeTrip.latitude === undefined, st(watchL));
      const tripsL = await hkg.get("/v1/trip/list", { query: { userId: HKP } });
      rec("P", "location off → trip list 403", is(tripsL, 403), st(tripsL));
      const placesL = await hkg.get("/v1/places/visits", { query: { userId: HKP } });
      rec("P", "location off → places 403", is(placesL, 403), st(placesL));
      const exitL = await hkg.get("/v1/trip/last-exit", { query: { userId: HKP } });
      rec("P", "location off → last-exit 403", is(exitL, 403), st(exitL));
      const autoL = await hkg.get("/v1/trip/auto/settings", { query: { userId: HKP } });
      rec("P", "location off → auto settings shared=false", is(autoL, 200) && autoL.body?.shared === false, st(autoL), JSON.stringify(autoL.body));
      const tlL = await hkg.get("/v1/timeline", { query: { personId: HKP, limit: 20 } });
      const tlTxt = JSON.stringify(tlL.body?.entries ?? []);
      rec("P", "location off → timeline 200, no coordinates in entries", is(tlL, 200) && !/"(latitude|longitude|lat|lng)"\s*:\s*-?\d/.test(tlTxt), st(tlL));
      const sosL = await hkg.get("/v1/guardian/sos/active", { query: { personId: HKP } });
      rec("P", "location off → SOS status still 200 (no SOS open)", is(sosL, 200) && sosL.body?.active === false, st(sosL));

      // Unknown keys are ignored, all-off works
      const extra = await putPerms({ canSeeLocation: false, canSeeBattery: false, canSeeHealth: false, canSeePhoneActivity: false, canHearEmergencyAudio: false, canDriveCar: true });
      const pe = await permsNow();
      rec("P", "PUT all off + unknown key → 200, unknown key not stored", is(extra, 200) && !!pe && !("canDriveCar" in pe) && PERM_KEYS.every((k) => pe[k] === false), st(extra));
      const gl = await guardiansOfHKP();
      rec("P", "all off: Guardian still decodes", guardianContract(gl.hkg).length === 0, st(gl.r), guardianContract(gl.hkg).join(",") || undefined, "contract-1.0");

      const backP = await putPerms(P0);
      const pb = await permsNow();
      rec("P", "permissions back to start", is(backP, 200) && !!pb && PERM_KEYS.every((k) => pb[k] === P0[k]), st(backP));
    }

    // ---------- I. invites (no link changes) ----------
    if (parts.has("I")) {
      const g1 = await hkg.post("/v1/invite/create", { inviterRole: "guardian" });
      const c1 = codeOf(g1);
      rec("I", "HKG creates guardian invite → 201, 6 chars, Crockford", is(g1, 201) && /^[0-9A-HJKMNP-TV-Z]{6}$/.test(c1 ?? "") && g1.body?.inviterRole === "guardian", st(g1), `len ${c1?.length}`);
      rec("I", "create response decodes (CreateInviteResponse)", createContract(g1.body).length === 0, st(g1), createContract(g1.body).join(",") || undefined, "contract-1.0");
      const exp = Date.parse(g1.body?.expiresAt) - Date.now();
      rec("I", "expires in ~24 h", exp > 23.9 * 3600e3 && exp < 24.1 * 3600e3, st(g1), `${Math.round(exp / 60000)} min`);

      const gl = await hkg.post("/v1/invite/create", { inviterRole: "guardian", longCode: true });
      const cl = codeOf(gl);
      rec("I", "longCode invite → 10 chars", is(gl, 201) && (cl?.length ?? 0) === 10, st(gl), `len ${cl?.length}`);

      const p1 = await hkp.post("/v1/invite/create", { inviterRole: "protected" });
      const cp = codeOf(p1);
      rec("I", "HKP creates protected invite → 201", is(p1, 201) && !!cp && p1.body?.inviterRole === "protected", st(p1));

      const weird = await pag.post("/v1/invite/create", { inviterRole: "admin" });
      rec("I", "inviterRole 'admin' → falls back to account role (no 400)", is(weird, 201) && weird.body?.inviterRole === roles0[PAG], st(weird),
        `got ${weird.body?.inviterRole}`, "design");
      const cWeird = codeOf(weird);

      // Preview
      const noAuth = await api.get("/v1/invite/preview", { query: { code: c1 }, auth: false });
      rec("I", "preview without auth → 401", is(noAuth, 401), st(noAuth));
      const pv = await hkp.get("/v1/invite/preview", { query: { code: c1 } });
      rec("I", "preview by HKP → 200 pending, name shown, not own", is(pv, 200) && pv.body?.status === "pending" && pv.body?.isOwnInvite === false &&
        typeof pv.body?.inviterName === "string" && pv.body?.inviterRole === "guardian", st(pv));
      rec("I", "preview decodes (InvitePreviewResponse)", previewContract(pv.body).length === 0, st(pv), previewContract(pv.body).join(",") || undefined, "contract-1.0");
      const pvOwn = await hkg.get("/v1/invite/preview", { query: { code: c1 } });
      rec("I", "preview own invite → isOwnInvite true", is(pvOwn, 200) && pvOwn.body?.isOwnInvite === true, st(pvOwn));
      const pvLower = await hkp.get("/v1/invite/preview", { query: { code: `  ${c1!.toLowerCase()} ` } });
      rec("I", "preview lower-case + surrounding spaces → 200, normalised code", is(pvLower, 200) && pvLower.body?.code === c1, st(pvLower));
      // O / I / L typed for 0 / 1
      if (/[01]/.test(c1!)) {
        const typo = c1!.replace(/0/g, "O").replace(/1/g, "l");
        const pvTypo = await hkp.get("/v1/invite/preview", { query: { code: typo } });
        rec("I", "preview with O/l typed for 0/1 → 200", is(pvTypo, 200) && pvTypo.body?.code === c1, st(pvTypo));
      } else {
        rec("I", "preview with O/l typed for 0/1 (code has no 0/1: skipped)", true, "-");
      }
      const dashed = `${c1!.slice(0, 3)}-${c1!.slice(3)}`;
      const pvDash = await hkp.get("/v1/invite/preview", { query: { code: dashed } });
      rec("I", "preview with dash (app strips it; server does not) → 404", is(pvDash, 404), st(pvDash), errOf(pvDash), "test-expectation");
      const pvLong = await hkp.get("/v1/invite/preview", { query: { code: cl } });
      rec("I", "preview longCode → 200", is(pvLong, 200) && pvLong.body?.code === cl, st(pvLong));
      const pvP = await hkg.get("/v1/invite/preview", { query: { code: cp } });
      rec("I", "preview protected invite → inviterRole protected", is(pvP, 200) && pvP.body?.inviterRole === "protected", st(pvP));
      const pvUnknown = await hkp.get("/v1/invite/preview", { query: { code: "ZZZZZZ" } });
      rec("I", "preview unknown code → 404 NOT_FOUND", is(pvUnknown, 404) && pvUnknown.body?.code === "NOT_FOUND", st(pvUnknown));

      // Self-accept
      const self1 = await hkg.post("/v1/invite/accept", { code: c1 });
      rec("I", "accept own guardian invite → 400 SELF_ACCEPT", is(self1, 400) && self1.body?.code === "SELF_ACCEPT", st(self1), errOf(self1));
      const self2 = await hkp.post("/v1/invite/accept", { code: cp });
      rec("I", "accept own protected invite → 400 SELF_ACCEPT", is(self2, 400) && self2.body?.code === "SELF_ACCEPT", st(self2), errOf(self2));

      // Already linked
      const al1 = await hkp.post("/v1/invite/accept", { code: c1!.toLowerCase() });
      rec("I", "HKP accepts HKG's invite while linked → 409 ALREADY_LINKED", is(al1, 409) && al1.body?.code === "ALREADY_LINKED", st(al1), errOf(al1));
      const al2 = await hkg.post("/v1/invite/accept", { code: cp, criticalAlertConsent: true });
      rec("I", "HKG accepts HKP's invite while linked → 409 ALREADY_LINKED", is(al2, 409) && al2.body?.code === "ALREADY_LINKED", st(al2), errOf(al2));
      const pvAfter = await hkp.get("/v1/invite/preview", { query: { code: c1 } });
      rec("I", "refused accept leaves invite pending", pvAfter.body?.status === "pending", st(pvAfter));
      const permsAfterAl = await permsNow();
      rec("I", "refused accept leaves permissions", !!permsAfterAl && PERM_KEYS.every((k) => permsAfterAl[k] === P0[k]), "-");

      // PLAN_LIMIT both ways
      const pg = await pag.post("/v1/invite/create", { inviterRole: "guardian" });
      const cpg = codeOf(pg);
      const pl1 = await hkp.post("/v1/invite/accept", { code: cpg });
      rec("I", "HKP accepts PAG's guardian invite → 403 PLAN_LIMIT (guardians, max 1)", is(pl1, 403) && pl1.body?.code === "PLAN_LIMIT" &&
        pl1.body?.limit === "guardians" && pl1.body?.max === 1 && pl1.body?.maxGuardians === 1 && pl1.body?.upgrade === true, st(pl1),
        `limit=${pl1.body?.limit} max=${pl1.body?.max} planId=${pl1.body?.planId} guardianIsYou=${pl1.body?.guardianIsYou}`);
      if (pl1.ok) { const r = await hkp.delete(`/v1/protected/guardians/${PAG}`); rec("I", "cleanup unexpected PAG link", r.ok, st(r)); }
      const pl2 = await pag.post("/v1/invite/accept", { code: cp, criticalAlertConsent: false });
      rec("I", "PAG accepts HKP's protected invite → 403 PLAN_LIMIT", is(pl2, 403) && pl2.body?.code === "PLAN_LIMIT", st(pl2),
        `limit=${pl2.body?.limit} max=${pl2.body?.max} guardianIsYou=${pl2.body?.guardianIsYou}`);
      if (pl2.ok) { const r = await hkp.delete(`/v1/protected/guardians/${PAG}`); rec("I", "cleanup unexpected PAG link", r.ok, st(r)); }
      const pagRole = (await pag.get("/v1/user/me")).body?.role;
      rec("I", "PLAN_LIMIT refusal left PAG's role", pagRole === roles0[PAG], pagRole ?? "-");

      // Superseded: a person keeps at most 5 live invites; the 6th retires the oldest
      const pagCodes: string[] = [cWeird!, cpg!].filter(Boolean);
      for (let i = pagCodes.length; i < 6; i++) {
        const r = await pag.post("/v1/invite/create", { inviterRole: "guardian" });
        if (codeOf(r)) pagCodes.push(codeOf(r)!);
        else rec("I", `PAG create #${i + 1}`, false, st(r), errOf(r));
      }
      const first = await hkg.get("/v1/invite/preview", { query: { code: pagCodes[0] } });
      const second = await hkg.get("/v1/invite/preview", { query: { code: pagCodes[1] } });
      const sixth = await hkg.get("/v1/invite/preview", { query: { code: pagCodes[5] } });
      rec("I", "6th live invite retires the oldest (expired), 2nd + 6th still pending",
        first.body?.status === "expired" && second.body?.status === "pending" && sixth.body?.status === "pending", `${st(first)}/${st(second)}/${st(sixth)}`,
        `1st=${first.body?.status} 2nd=${second.body?.status} 6th=${sixth.body?.status}; expired name hidden=${first.body?.inviterName === null}`);
      const accRetired = await hkg.post("/v1/invite/accept", { code: pagCodes[0], criticalAlertConsent: true });
      rec("I", "accept retired invite → 410 INVITE_EXPIRED", is(accRetired, 410) && accRetired.body?.code === "INVITE_EXPIRED", st(accRetired), errOf(accRetired));
      // HKG two live invites (c1, cl): both still work (a new one does not cancel the previous below 5)
      const pvC1 = await hkp.get("/v1/invite/preview", { query: { code: c1 } });
      rec("I", "earlier invite still pending after a newer one (below 5 live)", pvC1.body?.status === "pending", st(pvC1), "superseding only beyond 5 live", "design");

      // Bad requests
      const none = await hkp.post("/v1/invite/accept", {});
      rec("I", "accept with no code / inviteId → 400", is(none, 400), st(none));
      if (process.env.FL_SLASH === "1") {
        const slash = await hkp.post("/v1/invite/accept", { inviteId: "zz/yy" });
        rec("I", "accept inviteId with '/' → 4xx (not 500)", slash.status >= 400 && slash.status < 500, st(slash), errOf(slash));
      }
      const byId = await hkp.post("/v1/invite/accept", { inviteId: g1.body?.inviteId });
      rec("I", "accept by inviteId while linked → 409 ALREADY_LINKED", is(byId, 409) && byId.body?.code === "ALREADY_LINKED", st(byId));
      const pk = await hkp.post("/v1/invite/accept", { code: c1, publicKey: "x".repeat(201) });
      rec("I", "accept with 201-char publicKey → 400", is(pk, 400), st(pk));
    }

    // ---------- R. remove guardian → effects → re-link ----------
    if (parts.has("R")) {
      // Give the guardian everything first, so losing it is visible
      const allOn = await putPerms({ canSeeLocation: true, canSeeBattery: true, canSeeHealth: true, canSeePhoneActivity: true, canHearEmergencyAudio: true });
      rec("R", "pre: permissions all on", is(allOn, 200), st(allOn));
      const wsSet = await hkg.put(`/v1/guardian/watch/${HKP}/settings`, { thresholdHours: 48 });
      watchChanged = true;
      rec("R", "pre: guardian watch threshold 48", is(wsSet, 200) && wsSet.body?.settings?.thresholdHours === 48, st(wsSet));
      // An invite of hers from BEFORE the removal, and one of his
      const pPre = await hkp.post("/v1/invite/create", { inviterRole: "protected" });
      const cPre = codeOf(pPre);
      rec("R", "pre: HKP protected invite made before removal", is(pPre, 201), st(pPre));
      await sleep(1100);

      // A family post of hers: he sees it while linked, PAG never
      const post = await hkp.post("/v1/family/posts", { text: "Bot family-links check", clientPostId: `synth-fl-${Date.now()}` });
      postId = post.body?.postId;
      rec("R", "pre: HKP posts to the family feed", is(post, 201) && !!postId, st(post), postId ? undefined : errOf(post));
      const feedHas = async (cl: ApiClient) => {
        const f = await cl.get("/v1/family/posts");
        const list: any[] = Array.isArray(f.body) ? f.body : f.body?.posts ?? [];
        return { f, has: list.some((x) => (x.id ?? x.postId) === postId) };
      };
      const fg = await feedHas(hkg);
      rec("R", "pre: HKG sees her post", fg.f.ok && fg.has, st(fg.f));
      const fp = await feedHas(pag);
      rec("R", "pre: PAG does not see her post", fp.f.ok && !fp.has, st(fp.f));
      const pagCm = await pag.post(`/v1/family/posts/${postId}/comments`, { text: "x" });
      rec("R", "pre: PAG can't comment on her post → 403", is(pagCm, 403), st(pagCm));
      const del = await hkp.delete(`/v1/protected/guardians/${HKG}`);
      rec("R", "HKP removes HKG → 200", is(del, 200) && del.body?.success === true, st(del));
      const del2 = await hkp.delete(`/v1/protected/guardians/${HKG}`);
      rec("R", "remove again → 404", is(del2, 404), st(del2));
      const delRev = await hkg.delete(`/v1/protected/guardians/${HKP}`);
      rec("R", "guardian can't use the person's remove (reverse path) → 404", is(delRev, 404), st(delRev));

      const lx = await linked();
      rec("R", "both sides unlinked", !lx.g && !lx.p, `${st(lx.a)}/${st(lx.b)}`);
      const lose = async (label: string, r: Promise<ApiResponse>, codes = [403]) => {
        const x = await r;
        rec("R", `after removal: ${label}`, codes.includes(x.status), st(x), x.status < 300 ? "STILL VISIBLE" : errOf(x));
      };
      await lose("watch 403", hkg.get(`/v1/guardian/watch/${HKP}`));
      await lose("watch settings PUT 403", hkg.put(`/v1/guardian/watch/${HKP}/settings`, { thresholdHours: 12 }));
      await lose("timeline 403", hkg.get("/v1/timeline", { query: { personId: HKP } }));
      await lose("trip list 403", hkg.get("/v1/trip/list", { query: { userId: HKP } }));
      await lose("places 403", hkg.get("/v1/places/visits", { query: { userId: HKP } }));
      await lose("last-exit 403", hkg.get("/v1/trip/last-exit", { query: { userId: HKP } }));
      await lose("auto settings 403", hkg.get("/v1/trip/auto/settings", { query: { userId: HKP } }));
      await lose("SOS status 403", hkg.get("/v1/guardian/sos/active", { query: { personId: HKP } }));
      await lose("circle 403", hkg.get("/v1/guardian/circle", { query: { personId: HKP } }));
      await lose("medical card 403 (health was on)", hkg.get(`/v1/medical-card/${HKP}`));
      await lose("recordings 403 (audio was on)", hkg.get("/v1/recordings", { query: { personId: HKP } }));
      await lose("safety check ask 403", hkg.post("/v1/safety-check", { personId: HKP, windowMinutes: 5 }), [403, 404]);
      await lose("permissions PUT 404", putPerms({ canSeeHealth: true }), [404]);
      if (postId) {
        const f2 = await hkg.get("/v1/family/posts");
        const l2: any[] = Array.isArray(f2.body) ? f2.body : f2.body?.posts ?? [];
        rec("R", "after removal: HKG no longer sees her post", f2.ok && !l2.some((x) => (x.id ?? x.postId) === postId), st(f2));
        const cm2 = await hkg.post(`/v1/family/posts/${postId}/comments`, { text: "x" });
        rec("R", "after removal: HKG can't comment → 403", is(cm2, 403), st(cm2), cm2.status < 300 ? "COMMENT WRITTEN" : undefined);
      }
      const ht = await hkg.get("/v1/home-timer/guardian");
      rec("R", "after removal: home timers don't list her", ht.ok && !JSON.stringify(ht.body).includes(HKP), st(ht));
      const wb = await hkg.get("/v1/watch-back");
      rec("R", "after removal: watch-back doesn't name her", wb.ok && !JSON.stringify(wb.body).includes(HKP), st(wb), JSON.stringify(wb.body).slice(0, 80));
      const rolesMid = { g: (await hkg.get("/v1/user/me")).body?.role, p: (await hkp.get("/v1/user/me")).body?.role };
      rec("R", "after removal: roles kept", rolesMid.g === roles0[HKG] && rolesMid.p === roles0[HKP], "-", JSON.stringify(rolesMid));

      // Her invite from before the removal stays dead for him
      const old = await hkg.post("/v1/invite/accept", { code: cPre, criticalAlertConsent: true });
      rec("R", "HKG accepts her pre-removal invite → 404 NOT_FOUND", is(old, 404) && old.body?.code === "NOT_FOUND", st(old), errOf(old));
      const pvOld = await hkg.get("/v1/invite/preview", { query: { code: cPre } });
      rec("R", "but preview of that code still shows it pending with her name (info)", true, st(pvOld),
        `status=${pvOld.body?.status} name=${pvOld.body?.inviterName ? "shown" : "hidden"}`, "design");

      // New invite of hers → he accepts
      const pNew = await hkp.post("/v1/invite/create", { inviterRole: "protected" });
      const cNew = codeOf(pNew);
      const acc = await hkg.post("/v1/invite/accept", { code: cNew, criticalAlertConsent: true });
      rec("R", "HKG accepts her new invite → 200 linked", is(acc, 200) && acc.body?.guardianId === HKG && acc.body?.protectedPersonId === HKP &&
        acc.body?.acceptorRole === "guardian" && acc.body?.linkId === `${HKG}_${HKP}`, st(acc), acc.ok ? undefined : errOf(acc));
      rec("R", "accept response decodes (AcceptInviteResponse)", acceptContract(acc.body).length === 0, st(acc), acceptContract(acc.body).join(",") || undefined, "contract-1.0");
      const ly = await linked();
      rec("R", "both sides linked again", ly.g && ly.p, `${st(ly.a)}/${st(ly.b)}`);
      const py = ly.entry?.permissions;
      rec("R", "re-linked guardian gets back the earlier permissions (all on), not defaults", !!py && PERM_KEYS.every((k) => py[k] === true), "-",
        py ? PERM_KEYS.map((k) => (py[k] ? 1 : 0)).join("") : "none");
      const wy = await hkg.get(`/v1/guardian/watch/${HKP}`);
      rec("R", "re-link keeps the guardian's watch settings (threshold 48)", wy.body?.settings?.thresholdHours === 48, st(wy),
        `threshold=${wy.body?.settings?.thresholdHours}`, "design");
      rec("R", "linkedSince after re-link", true, "-", `${linkedSince0} → ${ly.entry?.linkedSince}`);
      const mcBack = await hkg.get(`/v1/medical-card/${HKP}`);
      rec("R", "after re-link: medical card readable again (health on)", is(mcBack, 200), st(mcBack));
      if (postId) {
        const f3 = await hkg.get("/v1/family/posts");
        const l3: any[] = Array.isArray(f3.body) ? f3.body : f3.body?.posts ?? [];
        rec("R", "after re-link: HKG sees her post again", f3.ok && l3.some((x) => (x.id ?? x.postId) === postId), st(f3));
      }
      const reuse = await hkg.post("/v1/invite/accept", { code: cNew });
      rec("R", "same code again → 409 INVITE_USED", is(reuse, 409) && reuse.body?.code === "INVITE_USED", st(reuse), errOf(reuse));
      const reusePag = await pag.post("/v1/invite/accept", { code: cNew });
      rec("R", "spent code by PAG → 409 INVITE_USED", is(reusePag, 409) && reusePag.body?.code === "INVITE_USED", st(reusePag), errOf(reusePag));
      const pvUsed = await pag.get("/v1/invite/preview", { query: { code: cNew } });
      rec("R", "preview of spent code: status accepted, name hidden", is(pvUsed, 200) && pvUsed.body?.status === "accepted" && pvUsed.body?.inviterName === null, st(pvUsed));
      const oldAgain = await hkg.post("/v1/invite/accept", { code: cPre });
      rec("R", "pre-removal code now (linked) → 409 ALREADY_LINKED", is(oldAgain, 409), st(oldAgain), errOf(oldAgain));
      const oldPag = await pag.post("/v1/invite/accept", { code: cPre });
      rec("R", "pre-removal code by PAG → 403 PLAN_LIMIT", is(oldPag, 403) && oldPag.body?.code === "PLAN_LIMIT", st(oldPag), errOf(oldPag));
    }

    // ---------- R2. remove → re-link by the guardian's invite made before the removal ----------
    if (parts.has("R2")) {
      const gPre = await hkg.post("/v1/invite/create", { inviterRole: "guardian" });
      const cg = codeOf(gPre);
      rec("R2", "HKG guardian invite made before removal", is(gPre, 201), st(gPre));
      await sleep(1100);
      const del = await hkp.delete(`/v1/protected/guardians/${HKG}`);
      rec("R2", "HKP removes HKG again → 200", is(del, 200), st(del));
      const pv = await hkp.get("/v1/invite/preview", { query: { code: cg } });
      rec("R2", "HKP previews his invite", is(pv, 200) && pv.body?.status === "pending", st(pv));
      const acc = await hkp.post("/v1/invite/accept", { code: cg });
      rec("R2", "HKP accepts his (pre-removal) invite → 200: she lets him back", is(acc, 200) && acc.body?.acceptorRole === "protected", st(acc), acc.ok ? undefined : errOf(acc));
      const l = await linked();
      rec("R2", "both sides linked again", l.g && l.p, `${st(l.a)}/${st(l.b)}`);
      const p = l.entry?.permissions;
      rec("R2", "permissions kept across the second re-link", !!p && PERM_KEYS.every((k) => typeof p[k] === "boolean"), "-",
        p ? PERM_KEYS.map((k) => (p[k] ? 1 : 0)).join("") : "none");
    }
  } catch (e) {
    rec("X", "unexpected error", false, "-", (e as Error).message);
  } finally {
    await restore().catch((e) => rec("E", "restore error", false, "-", (e as Error).message));
  }

  // Inbox: nothing from linking / removing reaches the bots' inboxes unexpectedly
  for (const [uid, cl] of clients) {
    const ib = await cl.get("/v1/synthetic/inbox", { query: { since: started, limit: 200 } });
    const items: any[] = ib.body?.items ?? [];
    rec("Z", `${uid}: inbox since start`, ib.ok, st(ib), `${items.length}: ` + items.slice(0, 8).map((i) => `${i.channel}:${i.label ?? i.title}`).join(" | "));
  }
  // Slow answers
  for (const [uid, cl] of clients) {
    const slow = cl.log.filter((r) => r.latencyMs > 3000);
    rec("Z", `${uid}: answers over 3 s`, slow.length === 0, slow.length, slow.map((r) => `${r.method} ${r.path} ${r.latencyMs}ms`).join("; ") || undefined);
    const five = cl.log.filter((r) => r.status >= 500);
    rec("Z", `${uid}: no 5xx`, five.length === 0, five.length, five.map((r) => `${r.method} ${r.path} ${r.status}`).join("; ") || undefined);
  }
  const total = clients.reduce((n, [, cl]) => n + cl.log.length, 0) + api.log.length;

  const fails = rows.filter((r) => !r.ok);
  process.stderr.write(`\n${rows.length} checks, ${rows.length - fails.length} pass, ${fails.length} fail, ${total} requests\n`);
  for (const r of rows) process.stderr.write(`${r.ok ? "PASS" : "FAIL"}  ${r.part.padEnd(2)} ${String(r.status).padEnd(7)} ${r.step}${r.note ? "  — " + r.note : ""}\n`);
  process.exit(fails.length ? 1 : 0);
}

main().catch((e) => { process.stderr.write(`ERROR ${(e as Error).message}\n`); process.exit(2); });
