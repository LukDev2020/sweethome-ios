/**
 * After deploying 271924e (2026-12-11): the route probes' finds F1–F3, checked on
 * prod with the bots only. Writes nothing that stays: every bad call is refused.
 *
 *   SYNTH_ALLOW_PROD=1 npx ts-node --transpile-only src/adhoc/probe-fixes-verify.ts
 */
import { ApiClient, ApiResponse } from "../api";
import { resolveEnv } from "../env";
import { BotPool } from "../pool";

const rows: { step: string; ok: boolean }[] = [];
function rec(step: string, ok: boolean, status: number | string, note?: string) {
  rows.push({ step, ok });
  process.stdout.write(JSON.stringify({ step, ok, status, note }) + "\n");
}
const errOf = (r: ApiResponse) => (r.body?.error ? String(r.body.error) : r.text?.slice(0, 120));

async function main() {
  if (process.env.SYNTH_ALLOW_PROD !== "1") throw new Error("SYNTH_ALLOW_PROD=1 required");
  const env = resolveEnv({ target: "prod" }, process.env);
  const api = new ApiClient({ baseUrl: env.apiBase, timeoutMs: env.timeoutMs });
  const pool = new BotPool(env, api);
  const base = env.apiBase.replace(/\/+$/, "");
  const p = (await pool.get("synthbot-to-person-1")).client;
  const g = (await pool.get("synthbot-to-guardian-1")).client;

  // F2: sign-up with a bad idToken (no account is made)
  for (const signupToken of ["", 0, null]) {
    const r = await fetch(`${base}/v1/auth/signup`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ idToken: "not-a-real-token", signupToken, displayName: "Bot probe", role: "protected" }),
    });
    rec(`F2 signup signupToken=${JSON.stringify(signupToken)} + bad idToken → 401`, r.status === 401, r.status);
  }

  // F1: duty schedule with slots not a list (refused before anything is read or written)
  for (const slots of [-1, true, { startHour: 9, endHour: 17 }, "9-17"]) {
    const r = await p.put("/v1/duty-schedule", { guardianId: "synthbot-to-guardian-1", slots });
    rec(`F1 duty-schedule slots=${JSON.stringify(slots)} → 400`, r.status === 400, r.status, errOf(r));
  }

  // F3: real accounts still are accounts — /me answers every field the app decodes
  for (const [name, c] of [["person", p], ["guardian", g]] as const) {
    const me = await c.get("/v1/user/me");
    const b = me.body ?? {};
    const fields = ["id", "displayName", "role", "avatarInitial", "timeZone", "countryCode", "cityName", "createdAt"];
    const missing = fields.filter((f) => typeof b[f] !== "string");
    rec(`F3 /me ${name} → 200, all fields`, me.status === 200 && missing.length === 0, me.status, missing.join(",") || undefined);
  }
  const at = new Date().toISOString();
  const cons = await p.post("/v1/user/consent", { records: [{ item: "synth.verify_check", copyVersion: "v1.0", action: "granted", at, appVersion: "synth", locale: "en", deviceId: "synth" }] });
  rec("F3 consent from a real account → 200", cons.status === 200, cons.status, errOf(cons));

  const failed = rows.filter((r) => !r.ok).length;
  process.stdout.write(`\n${rows.length - failed}/${rows.length} passed\n`);
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(2); });
