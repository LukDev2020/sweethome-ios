/**
 * After deploying 66aa863 (2026-12-10): the multi-agent run's fixes, checked on prod
 * with the bots only. Leaves the fleet as it found it (name, timer, pause, shift).
 *
 *   SYNTH_ALLOW_PROD=1 npx ts-node --transpile-only src/adhoc/prod-fixes-verify.ts
 */
import { ApiClient, ApiResponse } from "../api";
import { resolveEnv } from "../env";
import { BotPool } from "../pool";

type Row = { step: string; ok: boolean; status: number | string; note?: string };
const rows: Row[] = [];
function rec(step: string, ok: boolean, status: number | string, note?: string) {
  rows.push({ step, ok, status, note });
  process.stdout.write(JSON.stringify({ step, ok, status, note }) + "\n");
}
const errOf = (r: ApiResponse) => (r.body?.error ? String(r.body.error) : r.text?.slice(0, 120));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
  if (process.env.SYNTH_ALLOW_PROD !== "1") throw new Error("SYNTH_ALLOW_PROD=1 required");
  const env = resolveEnv({ target: "prod" }, process.env);
  const api = new ApiClient({ baseUrl: env.apiBase, timeoutMs: env.timeoutMs });
  const pool = new BotPool(env, api);
  const c = async (uid: string) => (await pool.get(uid)).client;
  const base = env.apiBase.replace(/\/+$/, "");

  const P = "synthbot-to-person-1", G = "synthbot-to-guardian-1", OUT = "synthbot-outsider-1";
  const R2 = "synthbot-sh-rider-2", R3 = "synthbot-sh-rider-3";
  const p = await c(P), g = await c(G), out = await c(OUT), r2 = await c(R2), r3 = await c(R3);

  // --- Public routes
  const health = await fetch(`${base}/health`);
  rec("SEC-7 no X-Powered-By", health.headers.get("x-powered-by") === null, health.status, health.headers.get("x-powered-by") ?? undefined);
  const share = await fetch(`${base}/v1/evidence/share/__x__`);
  rec("SEC-3 share/__x__ → 404", share.status === 404, share.status);
  const en = await (await fetch(`${base}/v1/emergency-text/en`)).text();
  const ctor = await fetch(`${base}/v1/emergency-text/constructor`);
  rec("HS-5 emergency-text/constructor → English", (await ctor.text()) === en, ctor.status);

  // --- Bad input: 400, not 500
  const bad = async (label: string, r: Promise<ApiResponse>, want = 400) => {
    const x = await r;
    rec(label, x.status === want, x.status, errOf(x));
  };
  await bad("SEC-2 circle?personId=a/b → 400", out.get("/v1/guardian/circle", { query: { personId: "a/b" } }));
  await bad("FL-1 accept inviteId zz/yy → 400", out.post("/v1/invite/accept", { inviteId: "zz/yy" }));
  await bad("SOS-3 home-timer deadline 'soon' → 400", out.post("/v1/home-timer", { deadline: "soon" }));
  await bad("SOS-4 home-timer label 12345 → 400", out.post("/v1/home-timer", { deadline: new Date(Date.now() + 3600_000).toISOString(), label: 12345 }));
  await bad("TA-1 itinerary city {x:1} → 400", out.post("/v1/itinerary", {
    type: "flight", departureCity: { x: 1 }, arrivalCity: "Bot B", departureTime: new Date(Date.now() + 7200_000).toISOString(),
  }));
  await bad("TA-2 itinerary bad date → 400", out.post("/v1/itinerary", {
    type: "flight", departureCity: "Bot A", arrivalCity: "Bot B", departureTime: "not-a-date",
  }));
  await bad("SEC-4 claim-report 9999 → 400", out.post("/v1/insurance/claim-report", { incidentDate: "9999-12-31T23:30:00Z" }));
  await bad("TA-4 arrival zone-less → 400", out.post("/v1/arrival-report", { placeName: "Bot", arrivedAt: "2026-12-10T14:25:00" }));

  // --- HS-1 consent 'skipped' in a mixed batch
  const at = new Date().toISOString();
  const rec1 = (action: string) => ({ item: "synth.verify_check", copyVersion: "v1.0", action, at, appVersion: "synth", locale: "en", deviceId: "synth" });
  const cons = await p.post("/v1/user/consent", { records: [rec1("granted"), rec1("skipped"), rec1("paired_beacon")] });
  rec("HS-1 consent [granted, skipped, paired_beacon] → 200", cons.status === 200 && cons.body?.recorded === 3, cons.status, errOf(cons));

  // --- SEC-1 emoji name (restored after)
  const me = await out.get("/v1/user/me");
  const original: string = me.body?.displayName ?? me.body?.user?.displayName ?? "Bot outsider-1";
  const emoji = await out.put("/v1/user/me", { displayName: "😀 Bot outsider-1" });
  const after = await out.get("/v1/user/me");
  const initial = after.body?.avatarInitial ?? after.body?.user?.avatarInitial;
  rec("SEC-1 displayName '😀 …' → 200, initial 😀", emoji.status === 200 && initial === "😀", emoji.status, `initial ${JSON.stringify(initial)}`);
  const cjk = await out.put("/v1/user/me", { displayName: "𠮷田" });
  rec("SEC-1 displayName '𠮷田' → 200", cjk.status === 200, cjk.status, errOf(cjk));
  const restore = await out.put("/v1/user/me", { displayName: original });
  rec("restore outsider name", restore.status === 200, restore.status, original);

  // --- SOS-7 home timer: no expire before the deadline
  const set = await out.post("/v1/home-timer", { deadline: new Date(Date.now() + 20 * 60_000).toISOString(), label: "Bot verify" });
  rec("home timer set +20 min → 201", set.status === 201, set.status, errOf(set));
  const early = await out.post("/v1/home-timer/expire", { destination: "Bot Place" });
  rec("SOS-7 expire 20 min early → 409", early.status === 409, early.status, errOf(early));
  const dis = await out.post("/v1/home-timer/dismiss", {});
  rec("cleanup: dismiss → 200", dis.status === 200, dis.status, errOf(dis));

  // --- HS-2 / HS-3 guardian dashboard
  const rowOf = async () => {
    const r = await g.get("/v1/guardian/protected-persons");
    const list = Array.isArray(r.body) ? r.body : r.body?.persons ?? r.body?.protectedPersons ?? [];
    return list.find((x: any) => x.personId === P);
  };
  const before = await rowOf();
  const addr: string | null = before?.locationAddress ?? null;
  rec("HS-2 Toronto address in local order", !!addr && !/[a-z][A-Z]/.test(addr) && addr.includes(", "), 200, addr ?? "none");
  const pause = await p.post("/v1/location/pause", { userId: P, paused: true, expiresAt: new Date(Date.now() + 10 * 60_000).toISOString() });
  rec("pause sharing 10 min → 200", pause.status === 200, pause.status, errOf(pause));
  const paused = await rowOf();
  rec("HS-3 paused: no lat/lng/address on the dashboard",
    paused && paused.latitude === null && paused.longitude === null && paused.locationAddress === null, 200,
    JSON.stringify({ lat: paused?.latitude, addr: paused?.locationAddress }));
  const unpause = await p.post("/v1/location/pause", { userId: P, paused: false });
  rec("cleanup: unpause → 200", unpause.status === 200, unpause.status, errOf(unpause));
  const back = await rowOf();
  rec("unpaused: position back", back?.latitude !== null && back?.latitude !== undefined, 200, String(back?.latitude));

  // --- RC-2 "on my way" ends with the shift
  const shift = await r3.post("/v1/crew/shift", { onShift: true, plannedEnd: new Date(Date.now() + 30 * 60_000).toISOString() });
  rec("rider-3 shift on → 200", shift.status === 200, shift.status, errOf(shift));
  const trip = await r3.post("/v1/trip/start", {
    destination: { name: "SYNTH verify depot" }, eta: new Date(Date.now() + 30 * 60_000).toISOString(), mode: "bike", shareWithCrew: true,
  });
  const tripId: string | undefined = trip.body?.tripId ?? trip.body?.id;
  rec("rider-3 trip shared with crew → 201", trip.status === 201 && trip.body?.sharedWithCrew === true, trip.status, tripId);
  const seen = async () => ((await r2.get("/v1/crew/alerts")).body?.departs ?? []).some((d: any) => d.tripId === tripId);
  rec("rider-2 sees the depart", await seen(), 200);
  const off = await r3.post("/v1/crew/shift", { onShift: false });
  rec("rider-3 shift off → 200", off.status === 200, off.status, errOf(off));
  rec("RC-2 rider-2 no longer sees it", !(await seen()), 200);
  if (tripId) {
    const del = await r3.delete(`/v1/trip/${tripId}`);
    rec("cleanup: delete the trip → 200", del.status === 200, del.status, errOf(del));
  }
  await sleep(200);

  const fails = rows.filter((r) => !r.ok);
  process.stderr.write(`\n${rows.length} checks, ${rows.length - fails.length} pass, ${fails.length} fail\n`);
  for (const r of rows) process.stderr.write(`${r.ok ? "PASS" : "FAIL"}  ${String(r.status).padEnd(5)} ${r.step}${r.note ? "  — " + r.note : ""}\n`);
  process.exit(fails.length ? 1 : 0);
}

main().catch((e) => { process.stderr.write(`ERROR ${(e as Error).message}\n`); process.exit(2); });
