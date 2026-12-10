/**
 * Ad-hoc production check (2026-12-10), bots only:
 *   A. Adding family: remove the hk pair's link, re-add it by a guardian's invite,
 *      then again by the person's invite; reused / foreign / bad codes; second
 *      guardian on the free plan.
 *   B. Everything a guardian sees or does for synthbot-sh-person-1, plus the
 *      outsider's 403s.
 * Leaves the fleet as it found it (hk pair linked, posts deleted).
 *
 *   SYNTH_ALLOW_PROD=1 node dist/adhoc/family-guardian.js
 */
import { ApiClient, ApiResponse } from "../api";
import { resolveEnv } from "../env";
import { BotPool } from "../pool";

type Row = { part: string; step: string; ok: boolean; status: number | string; note?: string };
const rows: Row[] = [];
const started = new Date().toISOString();

function rec(part: string, step: string, ok: boolean, status: number | string, note?: string) {
  rows.push({ part, step, ok, status, note });
  process.stdout.write(JSON.stringify({ part, step, ok, status, note }) + "\n");
}
const st = (r: ApiResponse) => r.status;
const is = (r: ApiResponse, ...codes: number[]) => codes.includes(r.status);
const errOf = (r: ApiResponse) => (r.body && (r.body.code || r.body.error)) ? `${r.body.code ?? ""} ${r.body.error ?? ""}`.trim() : r.text?.slice(0, 120);
const idsOf = (b: any): string[] => (Array.isArray(b) ? b : b?.guardians ?? b?.persons ?? b?.protectedPersons ?? [])
  .map((x: any) => x.personId ?? x.id ?? x.userId ?? x.guardianId).filter(Boolean);

async function main() {
  if (process.env.SYNTH_ALLOW_PROD !== "1") throw new Error("SYNTH_ALLOW_PROD=1 required");
  const env = resolveEnv({ target: "prod" }, process.env);
  const api = new ApiClient({ baseUrl: env.apiBase, timeoutMs: env.timeoutMs });
  const pool = new BotPool(env, api);
  const c = async (uid: string) => (await pool.get(uid)).client;

  const HKG = "synthbot-hk-guardian-1", HKP = "synthbot-hk-person-1";
  const PAG = "synthbot-pa-guardian-1", OUT = "synthbot-outsider-1";
  const G = "synthbot-sh-guardian-1", P = "synthbot-sh-person-1";

  // ---------- A. Adding family ----------
  const hkg = await c(HKG), hkp = await c(HKP), pag = await c(PAG), out = await c(OUT);

  const linked = async () => {
    const a = await hkg.get("/v1/guardian/protected-persons");
    const b = await hkp.get("/v1/protected/guardians");
    return { g: idsOf(a.body).includes(HKP), p: idsOf(b.body).includes(HKG), a, b };
  };
  let l = await linked();
  rec("A", "pre: hk pair linked (both sides)", l.g && l.p, `${st(l.a)}/${st(l.b)}`);

  const unlink = async (label: string) => {
    const r = await hkp.delete(`/v1/protected/guardians/${HKG}`);
    rec("A", `${label}: person removes guardian`, is(r, 200), st(r), r.ok ? undefined : errOf(r));
    const x = await linked();
    rec("A", `${label}: both sides no longer linked`, !x.g && !x.p, `${st(x.a)}/${st(x.b)}`);
  };

  // A1 guardian invites
  await unlink("A1");
  const inv = await hkg.post("/v1/invite/create", { inviterRole: "guardian" });
  const code: string | undefined = inv.body?.code ?? inv.body?.inviteCode;
  rec("A", "A1: guardian creates invite code", is(inv, 200, 201) && !!code, st(inv), code ? `code length ${code.length}` : errOf(inv));
  const pv = await hkp.get("/v1/invite/preview", { query: { code } });
  rec("A", "A1: person previews the invite", is(pv, 200), st(pv), pv.ok ? undefined : errOf(pv));
  const acc = await hkp.post("/v1/invite/accept", { code, criticalAlertConsent: true });
  rec("A", "A1: person accepts → linked", is(acc, 200, 201), st(acc), acc.ok ? undefined : errOf(acc));
  l = await linked();
  rec("A", "A1: both sides see each other", l.g && l.p, `${st(l.a)}/${st(l.b)}`);
  const again = await hkp.post("/v1/invite/accept", { code });
  rec("A", "A1: same code twice is refused", again.status >= 400 && again.status < 500, st(again), errOf(again));
  const foreign = await out.post("/v1/invite/accept", { code });
  rec("A", "A1: outsider can't use a spent code", foreign.status >= 400 && foreign.status < 500, st(foreign), errOf(foreign));
  const bad = await hkp.post("/v1/invite/accept", { code: "ZZZZZZ" });
  rec("A", "A1: unknown code → 404", is(bad, 404, 400), st(bad), errOf(bad));

  // A2 second guardian on the free plan
  const inv2 = await pag.post("/v1/invite/create", { inviterRole: "guardian" });
  const code2: string | undefined = inv2.body?.code ?? inv2.body?.inviteCode;
  const acc2 = await hkp.post("/v1/invite/accept", { code: code2 });
  rec("A", "A2: 2nd guardian on free plan → 403 PLAN_LIMIT", acc2.status === 403, st(acc2), errOf(acc2));
  if (acc2.ok) { const r = await hkp.delete(`/v1/protected/guardians/${PAG}`); rec("A", "A2: cleanup unexpected link", r.ok, st(r)); }

  // A3 person invites guardian (reverse direction)
  await unlink("A3");
  const inv3 = await hkp.post("/v1/invite/create", { inviterRole: "protected" });
  const code3: string | undefined = inv3.body?.code ?? inv3.body?.inviteCode;
  rec("A", "A3: person creates invite code", is(inv3, 200, 201) && !!code3, st(inv3), code3 ? undefined : errOf(inv3));
  const acc3 = await hkg.post("/v1/invite/accept", { code: code3, criticalAlertConsent: true });
  rec("A", "A3: guardian accepts → linked", is(acc3, 200, 201), st(acc3), acc3.ok ? undefined : errOf(acc3));
  l = await linked();
  rec("A", "A3: both sides see each other", l.g && l.p, `${st(l.a)}/${st(l.b)}`);

  // ---------- B. Guardian features (sh-guardian-1 → sh-person-1) ----------
  const g = await c(G), p = await c(P);
  const get = async (label: string, cl: ApiClient, path: string, query?: Record<string, any>, okCodes = [200]) => {
    const r = await cl.get(path, { query });
    rec("B", label, okCodes.includes(r.status), st(r), r.ok ? undefined : errOf(r));
    return r;
  };

  const pp = await get("dashboard: protected-persons lists her", g, "/v1/guardian/protected-persons");
  const me = (Array.isArray(pp.body) ? pp.body : []).find((x: any) => (x.personId ?? x.id ?? x.userId) === P);
  rec("B", "dashboard row has status fields", !!me && ("lastSeen" in me || "status" in me || "battery" in me || "location" in me), pp.status,
    me ? Object.keys(me).slice(0, 14).join(",") : "row missing");
  await get("watch view", g, `/v1/guardian/watch/${P}`);
  const ack = await g.post(`/v1/guardian/watch/${P}/ack`, { kind: "inactivity", action: "safe" });
  rec("B", "watch: acknowledge", is(ack, 200), st(ack), ack.ok ? undefined : errOf(ack));
  await get("circle (other guardians)", g, "/v1/guardian/circle", { personId: P });
  await get("SOS status for her", g, "/v1/guardian/sos/active", { personId: P });
  await get("timeline", g, "/v1/timeline", { personId: P, limit: 20 });
  await get("home timers", g, "/v1/home-timer/guardian");
  await get("arrival notices", g, "/v1/arrival-report/recent");
  await get("trips list", g, "/v1/trip/list", { userId: P });
  await get("last drop-off (she does not share auto trips → 403)", g, "/v1/trip/last-exit", { userId: P }, [403]);
  await get("auto-trip settings", g, "/v1/trip/auto/settings", { userId: P });
  await get("places visits", g, "/v1/places/visits", { userId: P }, [200, 403]);
  await get("medical card (needs her health permission)", g, `/v1/medical-card/${P}`, undefined, [200, 403, 404]);
  await get("recordings (needs her audio permission)", g, "/v1/recordings", { personId: P }, [200, 403]);
  await get("safety check: latest", g, "/v1/safety-check/latest", { personId: P });
  await get("watch-back", g, "/v1/watch-back");
  await get("nearby alerts (Shanghai)", g, "/v1/nearby/alerts", { lat: 31.2304, lng: 121.4737, radiusKm: 30 });
  await get("advisories", g, "/v1/advisories/current", undefined, [200, 404]);
  await get("consulates", g, "/v1/consulate");
  await get("emergency text", g, "/v1/emergency-text");
  await get("badges", g, "/v1/badges");
  await get("widget data", g, "/v1/widget/data");
  await get("plans", g, "/v1/payment/plans");
  await get("seat pricing", g, "/v1/payment/seats/pricing");
  await get("crew alerts (not a rider)", g, "/v1/crew/alerts", undefined, [200, 404]);

  // Family feed: post, she sees it, she comments, delete
  const post = await g.post("/v1/family/posts", { text: "Bot check 2026-12-10", clientPostId: `synth-${Date.now()}` });
  const postId = post.body?.id ?? post.body?.postId ?? post.body?.post?.id;
  rec("B", "family: guardian posts", is(post, 200, 201) && !!postId, st(post), postId ? undefined : errOf(post));
  if (postId) {
    const feed = await p.get("/v1/family/posts");
    const list = Array.isArray(feed.body) ? feed.body : feed.body?.posts ?? [];
    rec("B", "family: she sees the post", list.some((x: any) => (x.id ?? x.postId) === postId), st(feed));
    const cm = await p.post(`/v1/family/posts/${postId}/comments`, { text: "👍" });
    rec("B", "family: she comments", is(cm, 200, 201), st(cm), cm.ok ? undefined : errOf(cm));
    const del = await g.delete(`/v1/family/posts/${postId}`);
    rec("B", "family: guardian deletes post", is(del, 200, 204), st(del), del.ok ? undefined : errOf(del));
  }

  // Safety check: ask, she answers by device, guardian sees the answer
  const sc = await g.post("/v1/safety-check", { personId: P, windowMinutes: 5 });
  const scId = sc.body?.id ?? sc.body?.checkId ?? sc.body?.check?.id;
  rec("B", "safety check: guardian asks", is(sc, 200, 201) && !!scId, st(sc), scId ? undefined : errOf(sc));
  if (scId) {
    const pend = await p.get("/v1/safety-check/pending");
    rec("B", "safety check: she has it pending", pend.ok && JSON.stringify(pend.body).includes(scId), st(pend));
    const ans = await p.post(`/v1/safety-check/${scId}/respond`, { outcome: "device", latitude: 31.2304, longitude: 121.4737 });
    rec("B", "safety check: she answers (device)", is(ans, 200), st(ans), ans.ok ? undefined : errOf(ans));
    const one = await g.get(`/v1/safety-check/${scId}`);
    rec("B", "safety check: guardian sees answered", one.ok && /confirmed|device|safe|answered/i.test(JSON.stringify(one.body)), st(one),
      one.ok ? JSON.stringify(one.body).slice(0, 100) : errOf(one));
  }

  // Outsider must see nothing
  const deny = async (label: string, r: Promise<ApiResponse>) => {
    const x = await r;
    rec("B", `outsider blocked: ${label}`, x.status === 403 || x.status === 404, st(x), x.status < 400 ? "LEAK" : undefined);
  };
  await deny("watch", out.get(`/v1/guardian/watch/${P}`));
  await deny("timeline", out.get("/v1/timeline", { query: { personId: P } }));
  await deny("SOS status", out.get("/v1/guardian/sos/active", { query: { personId: P } }));
  await deny("trips", out.get("/v1/trip/list", { query: { userId: P } }));
  await deny("last drop-off", out.get("/v1/trip/last-exit", { query: { userId: P } }));
  await deny("medical card", out.get(`/v1/medical-card/${P}`));
  await deny("recordings", out.get("/v1/recordings", { query: { personId: P } }));
  await deny("places", out.get("/v1/places/visits", { query: { userId: P } }));
  await deny("safety check ask", out.post("/v1/safety-check", { personId: P, windowMinutes: 5 }));
  await deny("circle", out.get("/v1/guardian/circle", { query: { personId: P } }));

  // Pushes landed in bot inboxes (not real phones)
  const ib = await p.get("/v1/synthetic/inbox", { query: { since: started, limit: 200 } });
  const items = ib.body?.items ?? [];
  rec("B", "her bot inbox got the pushes (safety check / post)", ib.ok && items.length > 0, st(ib),
    items.slice(0, 6).map((i: any) => `${i.channel}:${i.label ?? i.title}`).join(" | "));

  const fails = rows.filter((r) => !r.ok);
  process.stderr.write(`\n${rows.length} checks, ${rows.length - fails.length} pass, ${fails.length} fail\n`);
  for (const r of rows) process.stderr.write(`${r.ok ? "PASS" : "FAIL"}  ${r.part}  ${String(r.status).padEnd(7)} ${r.step}${r.note ? "  — " + r.note : ""}\n`);
  process.exit(fails.length ? 1 : 0);
}

main().catch((e) => { process.stderr.write(`ERROR ${(e as Error).message}\n`); process.exit(2); });
