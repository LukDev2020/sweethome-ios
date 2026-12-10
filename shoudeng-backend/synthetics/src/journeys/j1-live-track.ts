/**
 * J1 Live Track (design §6 J1, every 30 min, real time): the person records a trip
 * the way the app does; the guardian watches the line grow; the summary, GPX and PDF
 * numbers match what was sent; nobody else can see it.
 *
 *   1  person   POST /v1/trip/start {}                       → 201 {tripId (uuid), startTime}
 *   2  guardian GET  /v1/trip/list?userId=<person>           → the trip, status "recording" (SLO 3 s)
 *   3  person   POST /v1/trip/:id/points {points[≤100]}      → 200 {success, added}   (replay: 30 pts / 30 s)
 *   4  guardian GET  /v1/trip/:id after every upload         → count never shrinks, equals what was sent,
 *                                                              newest timestamp = last sent, ascending (SLO 3 s)
 *   5  outsider GET  /v1/trip/:id                            → 403
 *   6  person   POST /v1/trip/:id/end {}                     → pointCount, distance == the server's track rule
 *                                                              (serverTrack.ts: accuracy, smoothing, jumps) on the
 *                                                              points sent; duration ≈ wall time ±10 s
 *   7  guardian GET  /v1/trip/:id                            → completed, mode = speed band, endTime set
 *   8  guardian GET  /v1/trip/:id/export                     → GPX with one <trkpt> per point
 *   9  PDF data: TripStats of the points the guardian got  → finite, non-negative, speeds plausible; the PDF
 *                                                              prints the server's total, which the same rule on
 *                                                              the guardian's copy of the points reproduces
 *  10  person   POST /v1/trip/:id/points after the end       → 200, added 0 (a resent batch is a duplicate:
 *                                                              late batches are taken since c1c6a48, retries are no-ops)
 *  11  person   DELETE /v1/trip/:id for all but the newest 3 manual trips (cleanup)
 */
import * as fs from "fs";
import * as path from "path";
import { check } from "../assert";
import { relativeError, reportStats, reportStatsProblems, serverTripSummary, traceExpectations } from "../expected";
import { serverTrackDistance } from "../serverTrack";
import { parseGpx, replayTrip, resample, TripPointJson } from "../replay";
import type { Journey, JourneyContext } from "./types";
import { clockOf, fleetOf, guardianFor, isoInstant, optionsOf, OUTSIDER, pollUntil, recorderFor, signIn } from "./util";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function traceFile(name: string): string {
  return path.join(__dirname, "..", "..", "traces", name);
}

interface Variant {
  name: string;
  person: string;
  trace: string;
  /** How far the server's distance may be from the noise-free trace (noise inflates a walk) */
  traceTolerance: number;
  summary: string;
}

const VARIANTS: Variant[] = [
  { name: "live", person: "synthbot-sh-person-1", trace: "shanghai-walk-jingan-peoples-square.gpx", traceTolerance: 0.10,
    summary: "Live Track: Shanghai walk, guardian watches, summary/GPX/PDF data" },
  { name: "live-toronto", person: "synthbot-to-person-1", trace: "toronto-bike-union-highpark.gpx", traceTolerance: 0.05,
    summary: "Live Track variant J1b: Toronto bike (cycling band), Montréal guardian" },
];

function makeLiveTrack(v: Variant): Journey {
  return {
    name: v.name,
    id: "J1",
    summary: v.summary,
    plan({ env }) {
      const b = env.apiBase;
      return [
        `sign in ${v.person}, its guardian and ${OUTSIDER} (shared sessions)`,
        `POST ${b}/v1/trip/start {} → 201 {tripId, startTime}`,
        `guardian GET ${b}/v1/trip/list?userId=${v.person} until the trip is listed as recording (SLO 3 s)`,
        `replay traces/${v.trace} in real time (1 Hz, noise, 2 % drops): POST /v1/trip/:id/points at 30 points / 30 s, ≤100 per request`,
        `after each upload: guardian GET /v1/trip/:id → points never shrink, equal what was sent, newest = last sent (freshness SLO 3 s)`,
        `outsider GET /v1/trip/:id → 403`,
        `POST /v1/trip/:id/end → pointCount + distance == server track rule on the points sent; duration ≈ wall time ±10 s`,
        `guardian GET /v1/trip/:id → completed, mode = speed band; GET /v1/trip/:id/export → one <trkpt> per point`,
        `PDF data (TripStats) from the guardian's copy: finite, non-negative, plausible speeds`,
        `POST /v1/trip/:id/points after the end → 400; DELETE manual trips beyond the newest ${optionsOf({ env } as JourneyContext).keepTrips}`,
      ];
    },
    run: (ctx) => runLiveTrack(v, ctx),
  };
}

export const liveTrack = makeLiveTrack(VARIANTS[0]);
export const liveTrackToronto = makeLiveTrack(VARIANTS[1]);

async function runLiveTrack(v: Variant, ctx: JourneyContext) {
  const rec = recorderFor(v.name, ctx);
  const clock = clockOf(ctx);
  const opts = optionsOf(ctx);
  const fleet = fleetOf(ctx);
  const guardianUid = guardianFor(fleet, v.person);
  const trace = parseGpx(fs.readFileSync(traceFile(v.trace), "utf8"));
  const seed = Math.floor(clock.now() / 1000) % 100_000;
  const fixes = resample(trace, { seed }).filter((f) => f.offsetMs < opts.liveMinutes * 60_000);

  const person = await signIn(rec, ctx, v.person, "person");
  const guardian = guardianUid ? await signIn(rec, ctx, guardianUid, "guardian") : undefined;
  const outsider = await signIn(rec, ctx, OUTSIDER, "outsider");
  if (!guardianUid) rec.record("fleet", { error: `${v.person} has no guardian in the fleet` });
  if (!person || !guardian || !outsider) return rec.finish({ person: v.person, aborted: "sign-in" });

  let tripId: string | undefined;
  let ended = false;
  let aborted: string | undefined;
  const main = async () => {
    // 1 start
    const start = await person.client.tripStart();
    tripId = start.body?.tripId;
    rec.record("start", {
      res: start,
      checks: [check.status(start, 201), check.truthy("tripId is a uuid", UUID.test(tripId ?? "")), check.isoTime("startTime", start.body?.startTime)],
      slo: "write",
      detail: { tripId },
    });
    if (start.status !== 201 || !tripId) {
      aborted = "start";
      return;
    }
    const startedAt = clock.now();

    // 2 discovery
    const found = await pollUntil(clock, () => guardian.client.tripList(v.person),
      (r) => r.status === 200 && r.body.trips.some((t) => t.id === tripId && t.status === "recording"),
      { timeoutMs: 10_000, intervalMs: 500 });
    rec.record("guardian_discovers", {
      res: found.value,
      latencyMs: found.elapsedMs,
      checks: [check.status(found.value, 200), check.truthy("listed as recording", found.met)],
      slo: "trip_discovery",
      detail: { polls: found.polls },
    });

    // 3 + 4 replay, guardian polls after each upload
    let accepted = 0;
    let lastSeen = 0;
    let shrank = false;
    const freshness: number[] = [];
    const id = tripId;
    const result = await replayTrip({
      fixes,
      clock,
      sink: async (points: TripPointJson[]) => {
        const r = await person.client.tripPoints(id, points);
        rec.record("upload", {
          res: r,
          checks: [check.status(r, 200), check.equals("added", r.body?.added, points.length)],
          slo: "write",
          detail: { size: points.length },
        });
        return { ok: r.ok, status: r.status, latencyMs: r.latencyMs };
      },
      onFlush: async (f) => {
        if (!f.ok) return;
        accepted += f.size;
        const t0 = clock.now();
        const p0 = performance.now();
        const seen = await pollUntil(clock, () => guardian.client.tripGet(id),
          (g) => g.status === 200 && g.body.points.length >= accepted &&
            isoInstant(g.body.points[g.body.points.length - 1]?.timestamp) === isoInstant(f.lastTimestamp),
          { timeoutMs: 10_000, intervalMs: 500 });
        const g = seen.value;
        const pts = g.body?.points ?? [];
        if (pts.length < lastSeen) shrank = true;
        lastSeen = pts.length;
        // Real elapsed on a real clock; on the simulated one, poll granularity
        const fresh = seen.polls === 1 ? Math.round(performance.now() - p0) : clock.now() - t0;
        freshness.push(fresh);
        rec.record("guardian_poll", {
          res: g,
          latencyMs: fresh,
          checks: [
            check.status(g, 200),
            check.equals("trip.status", g.body?.trip?.status, "recording"),
            check.equals("points visible", pts.length, accepted),
            check.equals("newest timestamp", isoInstant(pts[pts.length - 1]?.timestamp), isoInstant(f.lastTimestamp)),
            check.ascending("points ascending", pts.map((p) => p.timestamp)),
            check.truthy("never shrinks", !shrank),
          ],
          slo: "live_track_freshness",
          detail: { visible: pts.length },
        });
      },
    });
    rec.record("replay_done", {
      checks: [check.equals("unsent", result.unsent, 0), check.equals("sent", result.sent, fixes.length)],
      detail: { fixes: fixes.length, flushes: result.flushes.length, seed, trace: v.trace },
    });

    // 5 outsider
    const out = await outsider.client.tripGet(id);
    rec.record("outsider_forbidden", { res: out, checks: [check.status(out, 403)] });

    // 6 end
    const end = await person.client.tripEnd(id);
    ended = end.status === 200;
    const want = serverTripSummary(result.sentPoints);
    const wallSec = (clock.now() - startedAt) / 1000;
    const ideal = traceExpectations(trace);
    const idealPrefix = serverTripSummary(resample(trace, { noise: "none", dropRate: 0, speedJitter: 0 })
      .filter((f) => f.offsetMs < opts.liveMinutes * 60_000)
      .map((f) => ({ ...f.point, timestamp: new Date(Date.UTC(2026, 0, 1) + f.offsetMs).toISOString() })));
    const traceErr = relativeError(end.body?.totalDistanceMeters ?? NaN, idealPrefix.totalDistanceMeters);
    rec.record("end", {
      res: end,
      checks: [
        check.status(end, 200),
        check.equals("pointCount", end.body?.pointCount, result.sent),
        check.within("totalDistanceMeters (server track rule, points sent)", end.body?.totalDistanceMeters ?? NaN, Math.round(serverTrackDistance(result.sentPoints)), { abs: 1 }),
        check.atMost("distance error vs trace", traceErr, v.traceTolerance),
        check.within("durationSeconds", end.body?.durationSeconds ?? NaN, wallSec, { abs: 10 }),
      ],
      slo: "write",
      detail: { distance_m: end.body?.totalDistanceMeters, trace_error: Math.round(traceErr * 1000) / 1000, wall_s: Math.round(wallSec) },
    });

    // 7 guardian sees the completed trip
    const after = await guardian.client.tripGet(id);
    const pts = after.body?.points ?? [];
    rec.record("guardian_completed", {
      res: after,
      checks: [
        check.status(after, 200),
        check.equals("trip.status", after.body?.trip?.status, "completed"),
        check.equals("primaryTransportMode", after.body?.trip?.primaryTransportMode, want.primaryTransportMode),
        check.isoTime("endTime", after.body?.trip?.endTime),
        check.equals("points", pts.length, result.sent),
      ],
      slo: "guardian_read",
    });

    // 8 GPX
    const gpx = await guardian.client.tripExport(id);
    rec.record("gpx_export", {
      res: gpx,
      checks: [check.status(gpx, 200), check.equals("trkpt count", (gpx.text.match(/<trkpt /g) ?? []).length, result.sent)],
      slo: "guardian_read",
    });

    // 9 PDF numbers (the app builds the report from exactly this copy)
    const stats = reportStats(pts);
    const problems = reportStatsProblems(stats);
    rec.record("pdf_data", {
      checks: [
        check.equals("no bad numbers", problems, []),
        check.within("distance vs server (track rule on the guardian's points)", serverTrackDistance(pts), end.body?.totalDistanceMeters ?? 0, { abs: 1 }),
        check.atMost("max speed plausible (m/s)", stats.maxSpeed, ideal.maxSpeed * 1.35),
        check.atLeast("moving time (s)", stats.movingSeconds, 1),
      ],
      detail: {
        distance_m: Math.round(stats.distanceMeters), avg_speed: round2(stats.averageSpeed), max_speed: round2(stats.maxSpeed),
        elevation_gain: round2(stats.elevationGain), duration_s: stats.durationSeconds,
        modelled_guardian_staleness_s: 30 + 15 + Math.round(Math.max(0, ...freshness) / 1000),
      },
    });

    // 10 a resent batch after the end: taken as a duplicate, nothing added
    const late = await person.client.tripPoints(id, result.sentPoints.slice(-1));
    rec.record("points_after_end", {
      res: late,
      checks: [check.status(late, 200), check.equals("added", (late.body as { added?: number } | undefined)?.added, 0)],
    });
  };
  try {
    await main();
  } catch (e) {
    rec.record("unexpected", { error: (e as Error).message });
  } finally {
    // A trip that never ended would stay "live" for the guardian (finding F6)
    if (tripId && !ended) {
      const c = await person.client.tripCancel(tripId).catch(() => undefined);
      rec.record("cleanup_cancel", { ...(c ? { res: c } : { error: "cancel failed" }) });
    }
    await pruneManualTrips(rec, person.client, opts.keepTrips);
  }
  return rec.finish({ person: v.person, tripId, ...(aborted ? { aborted } : {}) });
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/** Keep the newest `keep` manual trips (design §5: kept for debugging), delete the rest. */
export async function pruneManualTrips(rec: ReturnType<typeof recorderFor>, client: import("../api").ApiClient, keep: number): Promise<void> {
  const list = await client.tripList(undefined, "manual");
  if (list.status !== 200) {
    rec.record("cleanup_trips", { res: list });
    return;
  }
  const done = list.body.trips.filter((t) => t.status === "completed")
    .sort((a, b) => (a.startTime < b.startTime ? 1 : -1));
  const extra = done.slice(keep);
  let deleted = 0;
  const failed: number[] = [];
  for (const t of extra) {
    const d = await client.tripDelete(t.id);
    if (d.status === 200) deleted++;
    else failed.push(d.status);
  }
  rec.record("cleanup_trips", {
    checks: [check.equals("delete failures", failed, [])],
    detail: { kept: Math.min(keep, done.length), deleted },
  });
}
