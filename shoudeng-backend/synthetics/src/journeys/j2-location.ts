/**
 * J2 Location sharing and staleness (design §6 J2, every 5 min, fixed points).
 *
 *   1 person   POST /v1/heartbeat {userId, timestamp, source:"synthetic", batteryLevel:0.81, …}  → 200
 *   2 person   POST /v1/location/report {userId, latitude, longitude, accuracy:10, speed:0, timestamp, isInSafeZone:false}
 *              → 200 (a 503 `retryable` is a BigQuery blip: counted, not a failure)
 *   3 guardian GET /v1/guardian/protected-persons → the person's row: same lat/lng, locationTimestamp
 *              within ±5 s of the report, batteryLevel 0.81, status normal/pendingCheckIn/overdue,
 *              locationAddress set (production only: the geocoder key exists there)            (SLO 3 s)
 *   5 hourly   POST /v1/location/pause {paused:true, expiresAt:+5 min} then {paused:false}        → 200
 *   6 hourly   offline replay: a report stamped 10 min ago at another point must not replace the
 *              newer one. KNOWN FAILING today (finding F1: the server ignores `timestamp`).
 *              The fresh position is sent again afterwards, so the guardian is left correct.
 *   7          outsider GET /v1/guardian/protected-persons → []; outsider reports for the person → 403
 *
 * Points rotate through 6 fixed coordinates per city (geocoding cache, finding F9).
 */
import { check } from "../assert";
import type { PersonStatus } from "../api";
import { botSpec, fixedPoint } from "../fleet";
import { decide, isFirstRunOfHour } from "../options";
import type { Journey, JourneyContext } from "./types";
import { clockOf, fleetOf, guardianFor, isoAt, optionsOf, OUTSIDER, recorderFor, signIn } from "./util";

export const KNOWN_F1 = "F1: /v1/location/report ignores the report's own timestamp, so a replayed (offline-queue) report overwrites a newer position";
const BATTERY = 0.81;

interface Variant { name: string; person: string; summary: string }

function makeLocation(v: Variant): Journey {
  return {
    name: v.name,
    id: "J2",
    summary: v.summary,
    plan({ env }) {
      const b = env.apiBase;
      return [
        `sign in ${v.person}, its guardian and ${OUTSIDER}`,
        `POST ${b}/v1/heartbeat {userId, timestamp, source:"synthetic", batteryLevel:${BATTERY}, batteryState:"unplugged", latitude, longitude, accuracy:10}`,
        `POST ${b}/v1/location/report {userId, latitude, longitude, accuracy:10, speed:0, timestamp, isInSafeZone:false} at this slot's fixed point`,
        `guardian GET ${b}/v1/guardian/protected-persons → same position, locationTimestamp ±5 s, battery ${BATTERY}, status ok` +
          (env.target === "prod" ? ", address set" : ""),
        `first run of the hour (or SYNTH_LOCATION_EXTRAS=all): POST /v1/location/pause on then off; offline-replay check (known failing, F1)`,
        `outsider GET /v1/guardian/protected-persons → []; outsider POST /v1/location/report for the person → 403`,
      ];
    },
    run: (ctx) => runLocation(v, ctx),
  };
}

export const location = makeLocation({ name: "location", person: "synthbot-sh-person-1", summary: "location sharing + staleness (Shanghai pair)" });
export const locationToronto = makeLocation({ name: "location-toronto", person: "synthbot-to-person-1", summary: "location sharing + staleness (Toronto / Montréal pair)" });

async function runLocation(v: Variant, ctx: JourneyContext) {
  const rec = recorderFor(v.name, ctx);
  const clock = clockOf(ctx);
  const opts = optionsOf(ctx);
  const fleet = fleetOf(ctx);
  const spec = botSpec(fleet, v.person);
  const guardianUid = guardianFor(fleet, v.person);
  const person = await signIn(rec, ctx, v.person, "person");
  const guardian = guardianUid ? await signIn(rec, ctx, guardianUid, "guardian") : undefined;
  const outsider = await signIn(rec, ctx, OUTSIDER, "outsider");
  if (!person || !guardian || !outsider) return rec.finish({ person: v.person, aborted: "sign-in" });

  const point = fixedPoint(spec.city, clock.now());
  const report = (p: { latitude: number; longitude: number }, atMs: number) => person.client.locationReport({
    userId: v.person, latitude: p.latitude, longitude: p.longitude, accuracy: 10, speed: 0,
    timestamp: isoAt(atMs), isInSafeZone: false,
  });

  // 1 heartbeat
  const hb = await person.client.heartbeat({
    userId: v.person, timestamp: isoAt(clock.now()), source: "synthetic", batteryLevel: BATTERY, batteryState: "unplugged",
    latitude: point.latitude, longitude: point.longitude, accuracy: 10,
  });
  rec.record("heartbeat", { res: hb, checks: [check.status(hb, 200)], slo: "write" });

  // 2 report
  const r = await report(point, clock.now());
  const reportedAt = clock.now();
  const transient = r.status === 503 && (r.body as { retryable?: boolean } | undefined)?.retryable === true;
  rec.record("location_report", {
    res: r,
    checks: [check.status(r, transient ? [200, 503] : 200)],
    slo: "write",
    detail: { point: point.name, ...(transient ? { bigquery_transient: true } : {}) },
  });

  // 3 guardian dashboard
  const rowOf = (list: unknown) => (Array.isArray(list) ? (list as PersonStatus[]).find((p) => p.personId === v.person) : undefined);
  const dash = await guardian.client.protectedPersons();
  const row = rowOf(dash.body);
  const locAge = row?.locationTimestamp ? Math.abs(Date.parse(row.locationTimestamp) - reportedAt) : NaN;
  const expectAddress = ctx.env.target === "prod";
  rec.record("guardian_dashboard", {
    res: dash,
    checks: [
      check.status(dash, 200),
      check.truthy("row for the person", !!row),
      check.equals("latitude", row?.latitude, point.latitude),
      check.equals("longitude", row?.longitude, point.longitude),
      check.atMost("locationTimestamp vs report (ms)", locAge, 5_000),
      check.equals("batteryLevel", row?.batteryLevel, BATTERY),
      check.oneOf("status", row?.status, ["normal", "pendingCheckIn", "overdue"]),
      ...(expectAddress ? [check.truthy("locationAddress (geocoder)", row?.locationAddress)] : []),
    ],
    slo: "guardian_read",
    detail: { location_age_ms: Number.isFinite(locAge) ? locAge : null, status: row?.status, address: row?.locationAddress ?? null },
  });
  rec.record("location_freshness", { latencyMs: Number.isFinite(locAge) ? locAge : undefined, slo: "location_freshness",
    checks: [check.truthy("measured", Number.isFinite(locAge))] });

  // 5 + 6 hourly extras
  const extras = opts.locationExtras === "all" || (opts.locationExtras === "auto" && decide("auto", isFirstRunOfHour(clock.now())));
  if (extras) {
    const on = await person.client.locationPause({ userId: v.person, paused: true, expiresAt: isoAt(clock.now() + 5 * 60_000) });
    rec.record("pause", { res: on, checks: [check.status(on, 200), check.isoTime("pausedUntil", (on.body as { pausedUntil?: string })?.pausedUntil)], slo: "write" });
    const off = await person.client.locationPause({ userId: v.person, paused: false });
    rec.record("resume", { res: off, checks: [check.status(off, 200), check.equals("pausedUntil", (off.body as { pausedUntil?: unknown })?.pausedUntil, null)], slo: "write" });

    const stalePoint = fixedPoint(spec.city, clock.now(), 3);
    const stale = await report(stalePoint, clock.now() - 10 * 60_000);
    const again = await guardian.client.protectedPersons();
    const r2 = rowOf(again.body);
    const kept = r2?.latitude === point.latitude && r2?.longitude === point.longitude;
    rec.record("offline_replay_kept_newer", {
      res: again,
      checks: [
        check.status(stale, [200, 503]),
        check.truthy("position is still the newer report", kept),
      ],
      // Known failing only for the F1 symptom; any other breakage fails the journey
      knownFailing: !kept && [200, 503].includes(stale.status) && again.status === 200 && !!r2 ? KNOWN_F1 : undefined,
      detail: { stale_point: stalePoint.name, shown: r2 ? { latitude: r2.latitude, longitude: r2.longitude, at: r2.locationTimestamp } : null },
    });
    // Leave the guardian with the right position
    const fix = await report(point, clock.now());
    rec.record("restore_position", { res: fix, checks: [check.status(fix, [200, 503])] });
  }

  // 7 negatives
  const outDash = await outsider.client.protectedPersons();
  rec.record("outsider_sees_nobody", {
    res: outDash,
    checks: [check.status(outDash, 200), check.equals("rows", Array.isArray(outDash.body) ? outDash.body.length : -1, 0)],
  });
  const spoof = await outsider.client.locationReport({ userId: v.person, latitude: point.latitude, longitude: point.longitude, accuracy: 10, timestamp: isoAt(clock.now()) });
  rec.record("outsider_cannot_report", { res: spoof, checks: [check.status(spoof, 403)] });

  return rec.finish({ person: v.person, point: point.name, extras });
}
