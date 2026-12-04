/**
 * J8 China / HK probe as a journey (design §6 J8): the reachability matrix of
 * `synth travel` (j8-reachability.ts) recorded as steps, then — when a relay is
 * configured (SYNTH_RELAY_BASE) — J0 + J2 through the relay with the HK bot pair.
 *
 * Only the API (and relay) paths can fail the journey: the other targets (Google /
 * Apple hosts, web pages, controls) are advisory, because from mainland China some of
 * them are expected to be blocked (that is what the probe is for).
 */
import { ApiClient, PersonStatus } from "../api";
import { check } from "../assert";
import { BotPool } from "../pool";
import { defaultTargets, runTravel } from "./j8-reachability";
import type { Journey, JourneyContext } from "./types";
import { clockOf, isoAt, recorderFor } from "./util";

export const HK_PERSON = "synthbot-hk-person-1";
export const HK_GUARDIAN = "synthbot-hk-guardian-1";
const HK_POINT = { latitude: 31.2304, longitude: 121.4737 };

export const reach: Journey = {
  name: "reach",
  id: "J8",
  summary: "reachability matrix (DNS/TCP/TLS/HTTP) + J0/J2 through the HK relay when configured",
  plan({ env }) {
    return [
      `probe ${env.apiBase}/health and the sign-in, Apple, web and control hosts (timed DNS / TCP / TLS / HTTP, nothing sent but GETs of public pages)`,
      env.relayBase
        ? `through the relay ${env.relayBase}: sign in ${HK_PERSON} + ${HK_GUARDIAN}, GET /v1/user/me, heartbeat + location report, guardian dashboard sees it`
        : "no relay configured (SYNTH_RELAY_BASE): relay steps skipped",
    ];
  },
  run: runReach,
};

async function runReach(ctx: JourneyContext) {
  const rec = recorderFor("reach", ctx);
  const clock = clockOf(ctx);
  const targets = ctx.probe?.targets ?? defaultTargets({ apiBase: ctx.env.apiBase, relayBase: ctx.env.relayBase, via: ["direct", "relay"] });
  const report = await runTravel({ targets, samples: ctx.probe?.samples ?? 2, timeoutMs: ctx.probe?.timeoutMs ?? 8000, deps: ctx.probe?.deps, via: ["direct", "relay"] });
  for (const r of report.results) {
    const required = r.group === "api" || r.group === "relay";
    rec.record(`probe_${r.id}`, {
      latencyMs: r.total_ms,
      checks: [check.truthy(`${r.label} reachable`, r.ok)],
      ...(required ? {} : { advisory: r.ok ? undefined : `${r.label}: ${r.outcome}` }),
      detail: { outcome: r.outcome, dns_ms: r.dns_ms, tcp_ms: r.tcp_ms, tls_ms: r.tls_ms, ttfb_ms: r.ttfb_ms, status: r.status, ok_samples: r.ok_samples, samples: r.samples },
    });
  }

  if (ctx.env.relayBase) {
    const relayApi = new ApiClient({ baseUrl: ctx.env.relayBase, timeoutMs: ctx.env.timeoutMs });
    const pool = new BotPool(ctx.env, relayApi, ctx.authDeps, clock);
    try {
      const person = await pool.get(HK_PERSON);
      const guardian = await pool.get(HK_GUARDIAN);
      const me = await person.client.me();
      rec.record("relay_user_me", { res: me, checks: [check.status(me, 200), check.equals("id", me.body?.id, HK_PERSON)], slo: "guardian_read" });
      const hb = await person.client.heartbeat({ userId: HK_PERSON, timestamp: isoAt(clock.now()), source: "synthetic", batteryLevel: 0.5, ...HK_POINT, accuracy: 10 });
      const rep = await person.client.locationReport({ userId: HK_PERSON, ...HK_POINT, accuracy: 10, speed: 0, timestamp: isoAt(clock.now()), isInSafeZone: false });
      rec.record("relay_location", { res: rep, checks: [check.status(hb, 200), check.status(rep, [200, 503])], slo: "write" });
      const dash = await guardian.client.protectedPersons();
      const row = Array.isArray(dash.body) ? (dash.body as PersonStatus[]).find((p) => p.personId === HK_PERSON) : undefined;
      rec.record("relay_guardian_dashboard", {
        res: dash,
        checks: [check.status(dash, 200), check.equals("latitude", row?.latitude, HK_POINT.latitude), check.equals("longitude", row?.longitude, HK_POINT.longitude)],
        slo: "guardian_read",
      });
    } catch (e) {
      rec.record("relay_sign_in", { error: (e as Error).message });
    }
  }
  return rec.finish({ verdicts: report.verdicts });
}
