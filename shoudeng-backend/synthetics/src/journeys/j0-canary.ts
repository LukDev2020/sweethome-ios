/**
 * J0 canary (design §6, every 5 min): the API is up, a bot can sign in, Firestore
 * answers, and a session refresh works.
 *   1. GET /health → 200, status "ok"                       (SLO p95 < 1.5 s)
 *   2. sign in as synthbot-sh-person-1 (custom token → idToken → /v1/auth/login)  (< 3 s)
 *   3. GET /v1/user/me → 200, id == the bot (proves a Firestore read)
 *   4. POST /v1/auth/refresh → new access token; GET /v1/user/me with it → 200
 */
import { check, JourneyRecorder } from "../assert";
import { describeLoginPath, loginBot, BotSession } from "../auth";
import type { ApiClient } from "../api";
import type { Journey } from "./types";
import { poolOf } from "./util";

export const DEFAULT_CANARY_BOT = "synthbot-sh-person-1";

export const canary: Journey = {
  name: "canary",
  id: "J0",
  summary: "health + sign-in + Firestore read + session refresh",
  plan({ env, bot }) {
    const uid = bot ?? DEFAULT_CANARY_BOT;
    return [
      `GET ${env.apiBase}/health → 200 {status:"ok"} (SLO 1.5 s)`,
      ...describeLoginPath(env).map((l) => `sign in ${uid}: ${l}`),
      `GET ${env.apiBase}/v1/user/me → 200, id == ${uid}`,
      `POST ${env.apiBase}/v1/auth/refresh → new access token; GET /v1/user/me with it → 200`,
    ];
  },
  async run(ctx) {
    const uid = ctx.bot ?? DEFAULT_CANARY_BOT;
    const rec = new JourneyRecorder("canary", { vantage: ctx.env.vantage, target: ctx.env.target, emit: ctx.emit });

    let release: string | undefined;
    const health = await ctx.api.health();
    release = health.body?.timestamp;
    rec.record("health", {
      res: health,
      checks: [check.status(health, 200), check.equals("body.status", health.body?.status, "ok")],
      slo: "health",
    });

    let session: BotSession | undefined;
    let client: ApiClient | undefined;
    const t0 = performance.now();
    try {
      const out = await loginBot(uid, ctx.env, ctx.api, ctx.authDeps);
      session = out.session;
      client = out.client;
      // The rest of the run (J2 in the canary suite) reuses this sign-in
      poolOf(ctx).adopt({ uid, session: out.session, client: out.client, timing: out.timing, waitedMs: 0 });
      rec.record("login", {
        latencyMs: Math.round(performance.now() - t0),
        slo: "auth",
        detail: { path: out.timing.path, mint_ms: out.timing.mintMs, idtoken_ms: out.timing.idTokenMs, login_ms: out.timing.loginMs },
      });
    } catch (e) {
      rec.record("login", { latencyMs: Math.round(performance.now() - t0), error: (e as Error).message });
    }

    if (client && session) {
      const me = await client.me();
      rec.record("user_me", {
        res: me,
        checks: [check.status(me, 200), check.equals("id", me.body?.id, uid)],
        slo: "guardian_read",
      });

      const before = session.refreshCount;
      const t1 = performance.now();
      try {
        await session.refresh();
        const again = await client.me();
        rec.record("refresh", {
          latencyMs: Math.round(performance.now() - t1),
          checks: [
            check.equals("refreshed", session.refreshCount, before + 1),
            check.status(again, 200),
            check.equals("id", again.body?.id, uid),
          ],
          slo: "auth",
        });
      } catch (e) {
        rec.record("refresh", { latencyMs: Math.round(performance.now() - t1), error: (e as Error).message });
      }
    }

    return rec.finish({ bot: uid, release });
  },
};
