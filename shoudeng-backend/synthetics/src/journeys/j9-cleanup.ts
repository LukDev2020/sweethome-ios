/**
 * J9 Cleanup and daily summary (design §6 J9, daily 04:00 UTC).
 *
 * Sweep (each bot only touches its own data):
 *   - persons with manual trips: abandoned "recording" trips older than 30 min → cancel
 *     (finding F6: the server never closes them); completed manual trips beyond the newest 3 → DELETE
 *   - drivers (autoTrips in the fleet): DELETE /v1/trip/auto/all → {deletedTrips, deletedVisits}
 *   - every protected bot: an open SOS → resolved "protectedCancelled" (a FAILURE: J7 always resolves)
 *   - every protected bot: an active home timer past its deadline → dismissed
 *   - crews: anyone still on shift → POST /v1/crew/shift {onShift:false}
 *   - Toronto bot never checks in: its guardian's timeline has at most one "missedCheckIn" per
 *     local day (sim-world finding "checkin-local-day": the server uses the UTC day → known failing)
 * Summary: the JSON lines of the last 24 h (SYNTH_RESULTS_FILE / --results) → summary/YYYY-MM-DD.json
 * (per journey: runs, failures, p50/p95 latency, SLO breaches). WP7 copies it to Cloud Storage.
 */
import * as fs from "fs";
import * as path from "path";
import type { JourneyResult, StepLine } from "../assert";
import { check } from "../assert";
import { guardiansOf } from "../fleet";
import { summarize, writeSummary } from "../report";
import { pruneManualTrips } from "./j1-live-track";
import type { Journey, JourneyContext } from "./types";
import { clockOf, fleetOf, optionsOf, recorderFor, signIn } from "./util";

export const KNOWN_CHECKIN_LOCAL_DAY = "sim-world finding checkin-local-day: the missed check-in rule counts UTC days, not the person's local day";
const MISSED_CHECKIN_BOT = "synthbot-to-person-1";

export const cleanup: Journey = {
  name: "cleanup",
  id: "J9",
  summary: "daily sweep (trips, auto rides, open SOS, timers, shifts) + summary file",
  plan({ env }) {
    const b = env.apiBase;
    return [
      `persons with J1: cancel "recording" trips older than 30 min; DELETE ${b}/v1/trip/:id beyond the newest 3 manual trips`,
      `drivers: DELETE ${b}/v1/trip/auto/all`,
      `every protected bot: GET /v1/sos/active → resolve if open (failure); GET /v1/home-timer → dismiss if overdue`,
      `crews: POST /v1/crew/shift {onShift:false} for anyone still on shift`,
      `${MISSED_CHECKIN_BOT}'s guardian: GET /v1/timeline → ≤ 1 missedCheckIn per local day (known failing: UTC day)`,
      `summary of SYNTH_RESULTS_FILE (last 24 h) → ${"SYNTH_SUMMARY_DIR"}/YYYY-MM-DD.json`,
    ];
  },
  run: runCleanup,
};

async function runCleanup(ctx: JourneyContext) {
  const rec = recorderFor("cleanup", ctx);
  const clock = clockOf(ctx);
  const opts = optionsOf(ctx);
  const fleet = fleetOf(ctx);
  const protectedBots = fleet.bots.filter((b) => b.role === "protected");
  const tripPeople = new Set(fleet.bots.filter((b) => b.journeys?.includes("J1")).map((b) => b.uid));
  const crewsSeen = new Set<string>();

  for (const b of protectedBots) {
    const s = await signIn(rec, ctx, b.uid, b.uid.replace("synthbot-", ""));
    if (!s) continue;
    if (tripPeople.has(b.uid)) {
      const list = await s.client.tripList(undefined, "manual");
      const stale = (list.body?.trips ?? []).filter((t) => t.status === "recording" && clock.now() - Date.parse(t.startTime) > 30 * 60_000);
      for (const t of stale) await s.client.tripCancel(t.id);
      rec.record(`abandoned_trips_${b.uid}`, { res: list, checks: [check.status(list, 200)], detail: { cancelled: stale.length } });
      await pruneManualTrips(rec, s.client, opts.keepTrips);
    }
    if (b.autoTrips?.enabled) {
      const del = await s.client.autoDeleteAll();
      rec.record(`auto_rides_${b.uid}`, { res: del, checks: [check.status(del, 200)], detail: del.body ?? undefined });
    }
    const sos = await s.client.sosActive();
    if (sos.body?.active && sos.body.sos) {
      const r = await s.client.sosResolve(sos.body.sos.sosEventId, "protectedCancelled");
      rec.record(`open_sos_${b.uid}`, { res: r, checks: [check.truthy("no SOS left open", false)], detail: { resolved: sos.body.sos.sosEventId, status: r.status } });
    } else {
      rec.record(`open_sos_${b.uid}`, { res: sos, checks: [check.status(sos, 200)] });
    }
    const timer = await s.client.homeTimerGet();
    if (timer.body && Date.parse(timer.body.deadline) < clock.now()) {
      const d = await s.client.homeTimerDismiss();
      rec.record(`stale_timer_${b.uid}`, { res: d, checks: [check.status(d, 200)] });
    }
    if (b.crew) {
      const c = await s.client.crew();
      const crew = c.body?.crew;
      if (crew && !crewsSeen.has(crew.id)) {
        crewsSeen.add(crew.id);
        const onShift = crew.members.filter((m) => m.onShift).map((m) => m.id);
        for (const id of onShift) {
          const mate = await signIn(rec, ctx, id, id.replace("synthbot-", ""));
          if (mate) await mate.client.crewShift({ onShift: false });
        }
        rec.record(`shifts_${crew.name}`, { res: c, checks: [check.status(c, 200)], detail: { ended: onShift } });
      }
    }
  }

  // Missed check-ins: at most one per local day
  const g = guardiansOf(fleet, MISSED_CHECKIN_BOT)[0];
  const spec = fleet.bots.find((x) => x.uid === MISSED_CHECKIN_BOT);
  if (g && spec) {
    const gs = await signIn(rec, ctx, g, "missed_checkin_guardian");
    if (gs) {
      const tl = await gs.client.timeline(MISSED_CHECKIN_BOT, 100);
      const since = clock.now() - 48 * 3600_000;
      const days = new Map<string, number>();
      for (const e of tl.body?.entries ?? []) {
        if (e.type !== "missedCheckIn" || Date.parse(e.timestamp) < since) continue;
        const day = new Intl.DateTimeFormat("en-CA", { timeZone: spec.tz }).format(new Date(e.timestamp));
        days.set(day, (days.get(day) ?? 0) + 1);
      }
      const twice = [...days.entries()].filter(([, n]) => n > 1);
      rec.record("missed_checkin_once_per_local_day", {
        res: tl,
        checks: [check.status(tl, 200), check.equals("local days with more than one", twice, [])],
        knownFailing: twice.length && tl.status === 200 ? KNOWN_CHECKIN_LOCAL_DAY : undefined,
        detail: { per_local_day: Object.fromEntries(days) },
      });
    }
  }

  // Daily summary
  let summaryFile: string | null = null;
  if (opts.resultsFile) {
    try {
      const lines = readResults(opts.resultsFile, clock.now() - 24 * 3600_000);
      const sum = summarize(lines);
      const dir = opts.summaryDir ?? path.join(path.dirname(opts.resultsFile), "summary");
      summaryFile = writeSummary(dir, sum, new Date(clock.now()).toISOString().slice(0, 10));
      rec.record("summary", { detail: { file: summaryFile, journeys: sum.journeys.length, lines: lines.length } });
    } catch (e) {
      rec.record("summary", { error: (e as Error).message });
    }
  } else {
    rec.record("summary", { detail: { skipped: "no SYNTH_RESULTS_FILE / --results" } });
  }
  return rec.finish({ summary: summaryFile });
}

/** JSON lines written by `synth run --results <file>` since `sinceMs`. */
export function readResults(file: string, sinceMs: number): Array<StepLine | JourneyResult> {
  if (!fs.existsSync(file)) return [];
  const out: Array<StepLine | JourneyResult> = [];
  for (const raw of fs.readFileSync(file, "utf8").split("\n")) {
    if (!raw.trim()) continue;
    try {
      const l = JSON.parse(raw) as StepLine | JourneyResult;
      const at = "journey_result" in l ? Date.parse(l.started_at) : Date.parse(l.at);
      if (Number.isFinite(at) && at >= sinceMs) out.push(l);
    } catch { /* a torn last line */ }
  }
  return out;
}
