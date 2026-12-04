/**
 * J4 Automatic trips / drop-off (design §6 J4, hourly; 1.1 backend).
 *
 *   0 driver   GET  /v1/trip/auto/settings              → enabled + shared (provisioned)
 *   1 driver   POST /v1/trip/auto {clientTripId, startTime, endTime, start, exit, segments, points[≤450]}
 *                                                       → 201 {tripId:"auto_<clientTripId>", created:true}
 *              the same body again                       → 200 {created:false} (idempotent)
 *   2 guardian GET  /v1/trip/last-exit?userId=…         → exit at the point sent, same tripId (SLO 3 s)
 *   3 guardian GET  /v1/trip/list?userId=…&source=auto  → the ride with its exit; GET /v1/trip/auto/settings?userId= → {shared:true}
 *     guardian GET  /v1/trip/:id/export                  → GPX "automotive" with the exit waypoint, one <trkpt> per point
 *   4 driver   PUT  /v1/trip/:id/exit {parked:true}      → 200; guardian sees exit.parked
 *   5 daily    privacy flip: shareWithGuardians:false → guardian last-exit 403, no auto rides listed; flipped back
 *   6          outsider GET /v1/trip/last-exit?userId=… → 403
 *     weekly   guardian POST /v1/trip/auto/request {personId} → 200 (driver inbox: auto_trip_request) or 429 retryAfterDays
 *   8 cleanup  driver DELETE /v1/trip/:id (the ride of this run); J9 also sweeps DELETE /v1/trip/auto/all daily
 */
import * as fs from "fs";
import { check } from "../assert";
import { pathLength } from "../geo";
import { decide, isDailySlot, isWeeklySlot } from "../options";
import { parseGpx, resample, stamp } from "../replay";
import { traceFile } from "./j1-live-track";
import type { Journey, JourneyContext } from "./types";
import { clockOf, fleetOf, guardianFor, inboxSince, isoAt, itemAction, optionsOf, OUTSIDER, pollUntil, recorderFor, signIn } from "./util";

export const DRIVER = "synthbot-sh-driver-1";
const TRACE = "shanghai-drive-xuhui-lujiazui.gpx";
const MAX_RIDE_POINTS = 450;

export const autoTrip: Journey = {
  name: "auto",
  id: "J4",
  summary: "automatic trips / drop-off: upload, last exit, parked, privacy, cleanup",
  plan({ env }) {
    const b = env.apiBase;
    return [
      `sign in ${DRIVER}, its guardian and ${OUTSIDER}; driver GET ${b}/v1/trip/auto/settings → enabled + shared`,
      `driver POST ${b}/v1/trip/auto {clientTripId:"synth-<yyyymmddhhmm>-sh1", … ≤${MAX_RIDE_POINTS} points from traces/${TRACE}} → 201 created; same body → 200 created:false`,
      `guardian GET ${b}/v1/trip/last-exit?userId=${DRIVER} → exit == sent (SLO 3 s); /v1/trip/list?source=auto has it; /v1/trip/auto/settings?userId → shared; GPX export`,
      `driver PUT ${b}/v1/trip/:id/exit {parked:true} → guardian sees parked`,
      `daily (00 UTC or SYNTH_AUTO_PRIVACY_FLIP=on): shareWithGuardians:false → guardian 403 / no auto rides; then back to true`,
      `outsider GET /v1/trip/last-exit → 403; weekly (SYNTH_AUTO_REQUEST=on): guardian POST /v1/trip/auto/request → 200 or 429`,
      `cleanup: driver DELETE ${b}/v1/trip/:id`,
    ];
  },
  run: runAutoTrip,
};

/** A whole ride as the 1.1 app uploads it (TripDetector → AutoTripUploader). */
export function buildRide(nowMs: number, seed: number) {
  const trace = parseGpx(fs.readFileSync(traceFile(TRACE), "utf8"));
  const fixes = resample(trace, { seed, dropRate: 0 });
  const step = Math.ceil(fixes.length / MAX_RIDE_POINTS);
  const kept = fixes.filter((_, i) => i % step === 0);
  const durationMs = fixes[fixes.length - 1].offsetMs;
  const endMs = Math.floor((nowMs - 120_000) / 1000) * 1000;
  const startMs = endMs - durationMs;
  const pts = stamp(fixes, startMs).filter((_, i) => i % step === 0);
  const first = pts[0];
  const last = pts[pts.length - 1];
  const stampStr = isoAt(nowMs).replace(/[-:T]/g, "").slice(0, 12);
  const clientTripId = `synth-${stampStr}-sh1`;
  const distanceMeters = Math.round(pathLength(kept.map((f) => ({ latitude: f.point.latitude, longitude: f.point.longitude }))));
  return {
    clientTripId,
    body: {
      clientTripId,
      startTime: isoAt(startMs),
      endTime: last.timestamp,
      start: { latitude: first.latitude, longitude: first.longitude, accuracy: 12, placeName: "Bot home" },
      exit: {
        latitude: last.latitude, longitude: last.longitude, accuracy: 9, time: last.timestamp,
        precision: "precise", confidence: "high", placeName: "Bot office", likelyOwnVehicle: false,
      },
      segments: [{ startTime: isoAt(startMs), endTime: last.timestamp, transportMode: "automotive", distanceMeters, pointCount: pts.length }],
      points: pts.map((p) => ({ ...p, activityType: "automotive" })),
    },
    exit: { latitude: last.latitude, longitude: last.longitude },
    pointCount: pts.length,
  };
}

async function runAutoTrip(ctx: JourneyContext) {
  const rec = recorderFor("auto", ctx);
  const clock = clockOf(ctx);
  const opts = optionsOf(ctx);
  const fleet = fleetOf(ctx);
  const guardianUid = guardianFor(fleet, DRIVER);
  const driver = await signIn(rec, ctx, DRIVER, "driver");
  const guardian = guardianUid ? await signIn(rec, ctx, guardianUid, "guardian") : undefined;
  const outsider = await signIn(rec, ctx, OUTSIDER, "outsider");
  if (!driver || !guardian || !outsider) return rec.finish({ aborted: "sign-in" });

  // 0 provisioned state
  const settings = await driver.client.autoSettings();
  const enabled = settings.body?.enabled === true;
  rec.record("settings", {
    res: settings,
    checks: [check.status(settings, 200), check.truthy("enabled (run `synth provision` if not)", enabled)],
    detail: { shareWithGuardians: settings.body?.shareWithGuardians },
  });
  if (!enabled) return rec.finish({ aborted: "automatic trips are off for the driver" });
  if (settings.body?.shareWithGuardians !== true) {
    // An earlier run died inside the privacy flip: put the provisioned state back
    const fix = await driver.client.autoSettingsPut({ enabled: true, shareWithGuardians: true });
    rec.record("settings_restored", { res: fix, checks: [check.status(fix, 200)], detail: { left_unshared_by_earlier_run: true } });
  }

  const ride = buildRide(clock.now(), Math.floor(clock.now() / 1000) % 100_000);
  const tripId = `auto_${ride.clientTripId}`;
  let created = false;
  let flipped = false;
  const main = async () => {
    // 1 upload + retry
    const up = await driver.client.autoRide(ride.body);
    created = up.status === 201;
    rec.record("upload_ride", {
      res: up,
      checks: [check.status(up, 201), check.equals("tripId", up.body?.tripId, tripId), check.equals("created", up.body?.created, true)],
      slo: "write",
      detail: { points: ride.pointCount },
    });
    if (!created) return;
    const again = await driver.client.autoRide(ride.body);
    rec.record("upload_retry_idempotent", {
      res: again,
      checks: [check.status(again, 200), check.equals("created", again.body?.created, false), check.equals("tripId", again.body?.tripId, tripId)],
      slo: "write",
    });

    // 2 last exit
    const le = await pollUntil(clock, () => guardian.client.lastExit(DRIVER),
      (r) => r.status === 200 && r.body.exit?.tripId === tripId, { timeoutMs: 10_000, intervalMs: 500 });
    const exit = le.value.body?.exit;
    rec.record("guardian_last_exit", {
      res: le.value,
      latencyMs: le.elapsedMs,
      checks: [
        check.status(le.value, 200),
        check.equals("tripId", exit?.tripId, tripId),
        check.equals("exit.latitude", exit?.latitude, ride.exit.latitude),
        check.equals("exit.longitude", exit?.longitude, ride.exit.longitude),
        check.equals("exit.precision", exit?.precision, "precise"),
      ],
      slo: 3_000,
    });

    // 3 list, shared flag, GPX
    const list = await guardian.client.tripList(DRIVER, "auto");
    const listed = list.body?.trips?.find((t) => t.id === tripId);
    rec.record("guardian_list_auto", {
      res: list,
      checks: [check.status(list, 200), check.truthy("ride listed", !!listed), check.equals("source", listed?.source, "auto"),
        check.truthy("exit summary", !!listed?.exit), check.equals("pointCount", listed?.pointCount, ride.pointCount)],
      slo: "guardian_read",
    });
    const shared = await guardian.client.autoSettings(DRIVER);
    rec.record("guardian_shared_flag", { res: shared, checks: [check.status(shared, 200), check.equals("shared", shared.body, { shared: true })] });
    const gpx = await guardian.client.tripExport(tripId);
    rec.record("guardian_gpx", {
      res: gpx,
      checks: [
        check.status(gpx, 200),
        check.truthy("automotive track", gpx.text.includes("<type>automotive</type>")),
        check.truthy("exit waypoint", gpx.text.includes("<type>vehicle_exit</type>")),
        check.equals("trkpt count", (gpx.text.match(/<trkpt /g) ?? []).length, ride.pointCount),
      ],
    });

    // 4 parked
    const pk = await driver.client.tripExit(tripId, { parked: true });
    const le2 = await guardian.client.lastExit(DRIVER);
    rec.record("parked", {
      res: pk,
      checks: [check.status(pk, 200), check.status(le2, 200), check.equals("guardian sees exit.parked", le2.body?.exit?.parked, true)],
      slo: "write",
    });

    // 5 privacy flip (daily)
    if (decide(opts.autoPrivacyFlip, isDailySlot(clock.now()))) {
      const off = await driver.client.autoSettingsPut({ enabled: true, shareWithGuardians: false });
      flipped = off.status === 200;
      const hidden = await guardian.client.lastExit(DRIVER);
      const list2 = await guardian.client.tripList(DRIVER, "auto");
      const shared2 = await guardian.client.autoSettings(DRIVER);
      rec.record("privacy_unshared", {
        res: off,
        checks: [
          check.status(off, 200),
          check.status(hidden, 403),
          check.status(list2, 200),
          check.equals("auto rides visible", (list2.body?.trips ?? []).filter((t) => t.source === "auto").length, 0),
          check.equals("shared", shared2.body, { shared: false }),
        ],
      });
      const on = await driver.client.autoSettingsPut({ enabled: true, shareWithGuardians: true });
      flipped = on.status !== 200;
      const back = await guardian.client.lastExit(DRIVER);
      rec.record("privacy_shared_again", { res: on, checks: [check.status(on, 200), check.status(back, 200), check.equals("tripId", back.body?.exit?.tripId, tripId)] });
    }

    // 6 outsider + weekly request
    const out = await outsider.client.lastExit(DRIVER);
    rec.record("outsider_forbidden", { res: out, checks: [check.status(out, 403)] });
    if (decide(opts.autoRequest, isWeeklySlot(clock.now()))) {
      const askedAt = clock.now();
      const req = await guardian.client.autoRequest(DRIVER);
      const inbox = req.status === 200
        ? await pollUntil(clock, () => inboxSince(driver.client, askedAt),
          (r) => r.status === 200 && r.body.items.some((i) => itemAction(i) === "auto_trip_request"), { timeoutMs: 10_000, intervalMs: 1_000 })
        : undefined;
      rec.record("guardian_request", {
        res: req,
        checks: [check.status(req, [200, 429]), ...(inbox ? [check.truthy("auto_trip_request in driver inbox", inbox.met)] : [])],
        detail: req.status === 429 ? { retryAfterDays: (req.body as { retryAfterDays?: number })?.retryAfterDays } : undefined,
      });
    }
  };
  try {
    await main();
  } catch (e) {
    rec.record("unexpected", { error: (e as Error).message });
  } finally {
    if (flipped) {
      const on = await driver.client.autoSettingsPut({ enabled: true, shareWithGuardians: true }).catch(() => undefined);
      rec.record("cleanup_share", on ? { res: on } : { error: "could not share again" });
    }
    if (created) {
      const del = await driver.client.tripDelete(tripId);
      rec.record("cleanup_delete_ride", { res: del, checks: [check.status(del, 200)] });
    }
  }
  return rec.finish({ tripId });
}
