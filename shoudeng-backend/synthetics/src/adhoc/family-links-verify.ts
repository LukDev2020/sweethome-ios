/**
 * Independent verifier (2026-12-10) for the family-links findings FL-1/2/3/6.
 * Bots: synthbot-hk-person-1 (HKP), synthbot-hk-guardian-1 (HKG), synthbot-pa-guardian-1 (PAG).
 * Restores links, permissions and HKG's watch settings in finally.
 */
import { ApiClient, ApiResponse } from "../api";
import { resolveEnv } from "../env";
import { BotPool } from "../pool";

const rows: any[] = [];
function rec(id: string, step: string, status: number | string, note?: unknown) {
  const row = { id, step, status, note: typeof note === "string" ? note : note === undefined ? undefined : JSON.stringify(note) };
  rows.push(row);
  process.stdout.write(JSON.stringify(row) + "\n");
}
const errOf = (r: ApiResponse) => (r.body && (r.body.code || r.body.error)) ? `${r.body.code ?? ""} ${r.body.error ?? ""}`.trim() : r.text?.slice(0, 120);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const PERM_KEYS = ["canSeeLocation", "canSeeBattery", "canSeeHealth", "canSeePhoneActivity", "canHearEmergencyAudio"];
const ids = (b: any): string[] => (Array.isArray(b) ? b : []).map((x: any) => x.personId ?? x.id ?? x.userId ?? x.user?.id).filter(Boolean);

async function main() {
  if (process.env.SYNTH_ALLOW_PROD !== "1") throw new Error("SYNTH_ALLOW_PROD=1 required");
  const env = resolveEnv({ target: "prod" }, process.env);
  const api = new ApiClient({ baseUrl: env.apiBase, timeoutMs: env.timeoutMs });
  const pool = new BotPool(env, api);
  const HKG = "synthbot-hk-guardian-1", HKP = "synthbot-hk-person-1", PAG = "synthbot-pa-guardian-1";
  const hkg = (await pool.get(HKG)).client, hkp = (await pool.get(HKP)).client, pag = (await pool.get(PAG)).client;

  const state = async () => {
    const a = await hkg.get("/v1/guardian/protected-persons");
    const b = await hkp.get("/v1/protected/guardians");
    const mine = (Array.isArray(b.body) ? b.body : []).find((x: any) => (x.id ?? x.user?.id) === HKG);
    const w = await hkg.get(`/v1/guardian/watch/${HKP}`);
    return {
      g: ids(a.body).includes(HKP), p: !!mine,
      perms: mine?.permissions ? Object.fromEntries(PERM_KEYS.map((k) => [k, mine.permissions[k]])) : null,
      linkedSince: mine?.linkedSince,
      watch: w.ok ? w.body?.settings : null, watchStatus: w.status,
    };
  };
  const s0 = await state();
  rec("S", "start", `${s0.g}/${s0.p}`, s0);
  const wb0h = await hkp.get("/v1/watch-back"), wb0g = await hkg.get("/v1/watch-back");
  rec("S", "watch-back start (HKP/HKG)", `${wb0h.status}/${wb0g.status}`, JSON.stringify([wb0h.body, wb0g.body]).slice(0, 300));
  if (!s0.g || !s0.p || !s0.watch) throw new Error("hk pair not linked at start; aborting");

  try {
    // ---- FL-1 ----
    const ctl = await hkp.post("/v1/invite/accept", { inviteId: "verifyNoSuchInvite" });
    rec("FL-1", "control inviteId no slash", ctl.status, errOf(ctl));
    const sl = await hkp.post("/v1/invite/accept", { inviteId: "zz/yy" });
    rec("FL-1", "inviteId zz/yy", sl.status, `${errOf(sl)} ${sl.latencyMs}ms`);

    // ---- FL-6 ----
    const adm = await pag.post("/v1/invite/create", { inviterRole: "admin" });
    rec("FL-6", "PAG create inviterRole=admin", adm.status, { inviterRole: adm.body?.inviterRole, hasCode: !!adm.body?.code });

    // ---- FL-2 + FL-3 ----
    const target = s0.watch.thresholdHours === 48 ? 24 : 48;
    const pw = await hkg.put(`/v1/guardian/watch/${HKP}/settings`, { thresholdHours: target });
    rec("FL-2", `HKG sets thresholdHours=${target}`, pw.status, pw.body?.settings);
    const cx = await hkp.post("/v1/invite/create", { inviterRole: "protected" });
    const X = cx.body?.code;
    rec("FL-3", "HKP creates pre-removal invite X", cx.status, X ? "ok" : errOf(cx));
    await sleep(1200);
    const rm = await hkp.delete(`/v1/protected/guardians/${HKG}`);
    rec("FL-3", "HKP removes HKG", rm.status, errOf(rm));
    const pv = await hkg.get("/v1/invite/preview", { query: { code: X } });
    rec("FL-3", "HKG previews X", pv.status, { status: pv.body?.status, inviterNameShown: !!pv.body?.inviterName, inviterRole: pv.body?.inviterRole });
    const ax = await hkg.post("/v1/invite/accept", { code: X, criticalAlertConsent: true });
    rec("FL-3", "HKG accepts X", ax.status, errOf(ax));
    await sleep(1200);
    const cy = await hkp.post("/v1/invite/create", { inviterRole: "protected" });
    const Y = cy.body?.code;
    rec("FL-2", "HKP creates post-removal invite Y", cy.status, Y ? "ok" : errOf(cy));
    const ay = await hkg.post("/v1/invite/accept", { code: Y, criticalAlertConsent: true });
    rec("FL-2", "HKG accepts Y", ay.status, ay.ok ? undefined : errOf(ay));
    const s1 = await state();
    rec("FL-2", "after re-link", `${s1.g}/${s1.p}`, { perms: s1.perms, watch: s1.watch, linkedSince: s1.linkedSince });
    const wb1h = await hkp.get("/v1/watch-back");
    rec("FL-2", "watch-back after re-link (HKP)", wb1h.status, JSON.stringify(wb1h.body).slice(0, 300));
  } finally {
    // ---- restore ----
    let s = await state();
    if (!s.g || !s.p) {
      const c = await hkp.post("/v1/invite/create", { inviterRole: "protected" });
      const a = await hkg.post("/v1/invite/accept", { code: c.body?.code, criticalAlertConsent: true });
      rec("E", "re-link in finally", `${c.status}/${a.status}`);
    }
    const w = await hkg.put(`/v1/guardian/watch/${HKP}/settings`, s0.watch);
    rec("E", "restore watch settings", w.status, w.body?.settings);
    if (s0.perms) {
      const p = await hkp.put(`/v1/protected/guardians/${HKG}/permissions`, s0.perms);
      rec("E", "restore permissions", p.status);
    }
    s = await state();
    const same = s.g && s.p && JSON.stringify(s.perms) === JSON.stringify(s0.perms) && JSON.stringify(s.watch) === JSON.stringify(s0.watch);
    rec("E", "end state = start", same ? "SAME" : "DIFF", { perms: s.perms, watch: s.watch });
    const pa = await pag.get("/v1/guardian/protected-persons");
    rec("E", "PAG links", pa.status, ids(pa.body));
  }
}

main().catch((e) => { process.stderr.write(`ERROR ${(e as Error).message}\n`); process.exit(2); });
