/**
 * Independent verification of the home-social findings (2026-12-10), bots only:
 * synthbot-to-person-1 (P) and synthbot-to-guardian-1 (G). Restores pause and
 * medical card; deletes the posts it creates; revokes the share link.
 *
 *   SYNTH_ALLOW_PROD=1 npx ts-node --transpile-only src/adhoc/home-social-verify.ts
 */
import { ApiClient, ApiResponse } from "../api";
import { resolveEnv } from "../env";
import { BotPool } from "../pool";

type Row = { id: string; step: string; status: number | string; ms?: number; note?: string };
const rows: Row[] = [];
function rec(id: string, step: string, r: ApiResponse | number | string, note?: string) {
  const status = typeof r === "object" ? r.status : r;
  const ms = typeof r === "object" ? r.latencyMs : undefined;
  const row = { id, step, status, ms, note };
  rows.push(row);
  process.stdout.write(JSON.stringify(row) + "\n");
}
const errOf = (r: ApiResponse) => (r.body && (r.body.code || r.body.error)) ? `${r.body.code ?? ""} ${r.body.error ?? ""}`.trim() : (r.text ?? "").slice(0, 120);

async function main() {
  if (process.env.SYNTH_ALLOW_PROD !== "1") throw new Error("SYNTH_ALLOW_PROD=1 required");
  const only = (process.env.ONLY ?? "").split(",").filter(Boolean);
  const want = (id: string) => only.length === 0 || only.includes(id);
  const env = resolveEnv({ target: "prod" }, process.env);
  const api = new ApiClient({ baseUrl: env.apiBase, timeoutMs: env.timeoutMs, retries: 0 });
  const pool = new BotPool(env, api);
  const P = "synthbot-to-person-1", G = "synthbot-to-guardian-1";
  const p = (await pool.get(P)).client, g = (await pool.get(G)).client;
  const restore: Array<{ what: string; fn: () => Promise<void> }> = [];

  try {
    // ---------- HS-1 consent actions ----------
    if (want("HS-1")) {
      const rec1 = (action: string, item = "synth.verify_check") => ({
        item, copyVersion: "v1.0", action, at: new Date().toISOString(), appVersion: "synth", locale: "en_CA", deviceId: "synth",
      });
      const me0 = await p.get("/v1/user/me");
      const control = await p.post("/v1/user/consent", { records: [rec1("granted")] });
      rec("HS-1", "control: action granted", control, control.ok ? undefined : errOf(control));
      for (const a of ["skipped", "enabled", "sharing_changed_guardians"]) {
        const r = await p.post("/v1/user/consent", { records: [rec1(a)] });
        rec("HS-1", `action '${a}'`, r, errOf(r));
      }
      const mixed = await p.post("/v1/user/consent", { records: [rec1("granted"), rec1("skipped")] });
      rec("HS-1", "batch [granted, skipped]", mixed, errOf(mixed));
      const me1 = await p.get("/v1/user/me");
      rec("HS-1", "termsVersion unchanged", me1, `${me0.body?.termsVersion ?? "-"} → ${me1.body?.termsVersion ?? "-"}`);
    }

    // ---------- HS-2 dashboard address ----------
    const dashRow = async () => {
      const r = await g.get("/v1/guardian/protected-persons");
      const list = Array.isArray(r.body) ? r.body : r.body?.persons ?? [];
      return { r, row: list.find((x: any) => x.personId === P) };
    };
    if (want("HS-2")) {
      const { r, row } = await dashRow();
      rec("HS-2", "dashboard address", r, row ? `addr=${JSON.stringify(row.locationAddress)} city=${row.cityName} lat=${row.latitude}` : "row missing");
      const meG = await g.get("/v1/user/me");
      rec("HS-2", "guardian language/country", meG, `lang=${meG.body?.language ?? meG.body?.preferredLanguage ?? "-"} country=${meG.body?.countryCode}`);
    }

    // ---------- HS-3 pause vs dashboard ----------
    if (want("HS-3")) {
      const pause = await p.post("/v1/location/pause", { userId: P, paused: true, expiresAt: new Date(Date.now() + 10 * 60_000).toISOString() });
      rec("HS-3", "P pauses 10 min", pause, pause.ok ? `until ${pause.body?.pausedUntil}` : errOf(pause));
      restore.push({ what: "unpause", fn: async () => { const r = await p.post("/v1/location/pause", { userId: P, paused: false }); rec("END", "unpause", r); } });
      if (pause.ok) {
        const { r, row } = await dashRow();
        const keys = row ? Object.keys(row) : [];
        rec("HS-3", "dashboard while paused", r, row ? `lat=${row.latitude} lng=${row.longitude} ts=${row.locationTimestamp} addr=${row.locationAddress ? "present" : "null"} pausedKey=${keys.filter((k) => /pause/i.test(k)).join("|") || "none"}` : "row missing");
        const w = await g.get(`/v1/guardian/watch/${P}`);
        rec("HS-3", "watch block while paused", w, w.ok ? `keys ${Object.keys(w.body ?? {}).join(",")}` : errOf(w));
        const tl = await g.get("/v1/trip/list", { query: { userId: P } });
        rec("HS-3", "trip/list while paused", tl, errOf(tl));
      }
      const un = restore.pop()!; await un.fn();
      const after = await dashRow();
      rec("HS-3", "dashboard after unpause", after.r, after.row ? `lat=${after.row.latitude}` : "row missing");
    }

    // ---------- HS-4 blank post ----------
    if (want("HS-4")) {
      const tag = `synth-hsv-${Date.now()}`;
      const blank = await g.post("/v1/family/posts", { text: "   ", mediaURLs: [], clientPostId: `${tag}-blank` });
      const id = blank.body?.postId ?? blank.body?.id;
      rec("HS-4", "post text '   '", blank, blank.ok ? `postId ${id ? "yes" : "no"}` : errOf(blank));
      if (id) { const d = await g.delete(`/v1/family/posts/${id}`); rec("HS-4", "deleted blank post", d); }
      const nl = await g.post("/v1/family/posts", { text: "\n\t ", mediaURLs: [], clientPostId: `${tag}-nl` });
      const id2 = nl.body?.postId ?? nl.body?.id;
      rec("HS-4", "post text newline/tab", nl, nl.ok ? "accepted" : errOf(nl));
      if (id2) { const d = await g.delete(`/v1/family/posts/${id2}`); rec("HS-4", "deleted nl post", d); }
      const empty = await g.post("/v1/family/posts", { text: "", mediaURLs: [] });
      rec("HS-4", "control: text ''", empty, errOf(empty));
    }

    // ---------- HS-5 emergency text prototype keys ----------
    if (want("HS-5")) {
      for (const lang of ["constructor", "toString", "__proto__", "hasOwnProperty", "xx", "fr"]) {
        const r = await api.get(`/v1/emergency-text/${lang}`, { auth: false });
        rec("HS-5", `GET emergency-text/${lang}`, r, `len=${(r.text ?? "").length} body=${(r.text ?? "").slice(0, 50)}`);
      }
    }

    // ---------- HS-6 nearby cold cells ----------
    if (want("HS-6")) {
      for (const [lat, lng, name] of [[31.3021, 121.5517, "Shanghai-NE"], [30.6598, 104.0633, "Chengdu"], [30.6598, 104.0633, "Chengdu again"]] as const) {
        const r = await g.get("/v1/nearby/alerts", { query: { lat, lng, radiusKm: 30 } });
        rec("HS-6", `nearby ${name}`, r, r.ok ? `${r.latencyMs} ms disaster=${r.body?.coverage?.disaster?.status} src=${(r.body?.coverage?.disaster?.sources ?? []).join("+")}` : errOf(r));
      }
    }

    // ---------- HS-7 orphan photo (read-only: is it still referenced by any post?) ----------
    if (want("HS-7")) {
      for (const [who, cl] of [["G", g], ["P", p]] as const) {
        const r = await cl.get("/v1/family/posts");
        const list = Array.isArray(r.body) ? r.body : r.body?.posts ?? [];
        rec("HS-7", `feed ${who}`, r, `posts=${list.length} referencing 1796913310479.jpg=${list.filter((x: any) => JSON.stringify(x).includes("1796913310479")).length}`);
      }
    }

    // ---------- HS-8 watch attention (read-only) ----------
    if (want("HS-8")) {
      const w = await g.get(`/v1/guardian/watch/${P}`);
      rec("HS-8", "watch attention now", w, w.ok ? `attention=${JSON.stringify(w.body?.attention)} offlineSince=${w.body?.offlineSince} inactivity=${w.body?.inactivity?.state} trip=${w.body?.activeTrip ? "yes" : "none"}` : errOf(w));
    }

    // ---------- HS-9 medical card share ----------
    if (want("HS-9")) {
      const c0 = await p.get("/v1/medical-card");
      const fields = ["bloodType", "allergies", "medications", "medicationItems", "conditions", "insuranceProvider", "insurancePolicyNumber", "emergencyNote", "organDonor", "weight", "height"];
      const orig: Record<string, unknown> = {};
      for (const f of fields) orig[f] = c0.body?.[f] ?? null;
      rec("HS-9", "own card read", c0, c0.ok ? `meds=${JSON.stringify(orig.medications)} items=${(orig.medicationItems as any[] | null)?.length ?? 0}` : errOf(c0));
      if (c0.ok) {
        restore.push({ what: "card", fn: async () => { const r = await p.put("/v1/medical-card", orig); rec("END", "card restored", r, r.ok ? undefined : errOf(r)); } });
        restore.push({ what: "share", fn: async () => { const r = await p.delete("/v1/medical-card/share"); rec("END", "share revoked", r, `revoked=${r.body?.revoked}`); } });
        const put = await p.put("/v1/medical-card", { ...orig, medications: [], medicationItems: [{ id: "synth-1", name: "SynthMed", storageLocation: "bag", dosage: "1", isEmergency: true }] });
        rec("HS-9", "PUT card with medicationItems (medications [])", put, put.ok ? undefined : errOf(put));
        const sh = await p.post("/v1/medical-card/share", {});
        rec("HS-9", "create share link", sh, sh.ok ? "token ok" : errOf(sh));
        if (sh.body?.token) {
          const pub = await api.get(`/v1/medical-card/share/${sh.body.token}`, { auth: false });
          rec("HS-9", "public page", pub, pub.ok ? `keys=${Object.keys(pub.body ?? {}).join(",")} medications=${JSON.stringify(pub.body?.medications)}` : errOf(pub));
        }
      }
    }

    // ---------- HS-10 badges ----------
    if (want("HS-10b")) {
      const post = await g.post("/v1/family/posts", { text: "Bot badge check", mediaURLs: [], clientPostId: `synth-hsv-${Date.now()}-badge` });
      const id = post.body?.postId ?? post.body?.id;
      rec("HS-10", "G posts", post, id ? undefined : errOf(post));
      if (id) {
        restore.push({ what: "badge post", fn: async () => { const d = await g.delete(`/v1/family/posts/${id}`); rec("END", "badge post deleted", d); } });
        const b1 = await p.get("/v1/badges");
        rec("HS-10", "P badges after post", b1, JSON.stringify(b1.body));
        const feed = await p.get("/v1/family/posts");
        rec("HS-10", "P reads feed", feed, `posts=${(Array.isArray(feed.body) ? feed.body : feed.body?.posts ?? []).length}`);
        const b2 = await p.get("/v1/badges");
        rec("HS-10", "P badges after reading", b2, JSON.stringify(b2.body));
      }
    }
    if (want("HS-10")) {
      for (const [who, cl] of [["P", p], ["G", g]] as const) {
        const r = await cl.get("/v1/badges");
        rec("HS-10", `badges ${who}`, r, r.ok ? JSON.stringify(r.body) : errOf(r));
      }
    }
  } finally {
    for (const r of restore.reverse()) {
      try { await r.fn(); } catch (e) { rec("END", `restore ${r.what} FAILED`, "ERR", (e as Error).message); }
    }
    const fin = await p.get("/v1/medical-card");
    rec("END", "card now", fin, fin.ok ? `items=${(fin.body?.medicationItems ?? []).length} meds=${JSON.stringify(fin.body?.medications)}` : errOf(fin));
  }
  for (const r of rows) process.stderr.write(`${r.id.padEnd(6)} ${String(r.status).padEnd(5)} ${String(r.ms ?? "").padEnd(6)} ${r.step}${r.note ? "  — " + r.note : ""}\n`);
}

main().catch((e) => { process.stderr.write(`ERROR ${(e as Error).message}\n`); process.exit(2); });
