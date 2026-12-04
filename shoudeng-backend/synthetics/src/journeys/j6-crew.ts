/**
 * J6 Crew mode (design §6 J6, hourly). Crew "SYNTH Jing'an" = riders 1–3 (bots only).
 *
 *   0 rider-1  GET  /v1/crew → the provisioned crew with riders 2 and 3; rider-3 POST /v1/crew/shift {onShift:false}
 *   1 rider-1  POST /v1/crew/shift {onShift:true, plannedEnd:+20 min, watcherIds:[rider-2]}   → 200
 *   2 rider-1 + rider-2 POST /v1/location/report at fixed Jing'an points
 *     rider-2  GET  /v1/crew → rider-1 onShift, same lat/lng, locationAt fresh (≤ 5 s), distanceM ±50 m
 *   3          rider-3 (off shift) has latitude null
 *   4 rider-1  POST /v1/crew/caution {latitude, longitude, note, ttlHours:2}  → 201 {id}; rider-2 sees it
 *     outsider GET /v1/crew → {crew:null}
 *   5 rider-1  POST /v1/crew/shift/ok → 200 {answered}; POST /v1/crew/shift {onShift:false}
 *     rider-2  GET  /v1/crew → rider-1 latitude null
 *   6 weekly   overdue shift: plannedEnd 16 min ago with graceMinutes 15 → rider-2's inbox gets
 *              "shift_overdue" within 2 min (1-minute scheduler); the shift is ended afterwards.
 * Cleanup: shifts end in `finally`. Caution spots cannot be deleted through the API: the
 * shortest lifetime (2 h) is used and the nightly synthetic purge removes them.
 */
import { check } from "../assert";
import type { CrewBody } from "../api";
import { distance } from "../geo";
import { decide, isWeeklySlot } from "../options";
import type { Journey, JourneyContext } from "./types";
import { clockOf, inboxSince, isoAt, itemAction, optionsOf, OUTSIDER, pollUntil, recorderFor, signIn } from "./util";

export const RIDERS = ["synthbot-sh-rider-1", "synthbot-sh-rider-2", "synthbot-sh-rider-3"] as const;
const R1_POINT = { latitude: 31.2236, longitude: 121.4456 }; // Jing'an Temple
const R2_POINT = { latitude: 31.225, longitude: 121.448 }; // ~280 m north-east

export const crew: Journey = {
  name: "crew",
  id: "J6",
  summary: "rider crew: shift, positions, caution spot, shift end, weekly overdue alert",
  plan({ env }) {
    const b = env.apiBase;
    return [
      `sign in ${RIDERS.join(", ")} and ${OUTSIDER}; rider-1 GET ${b}/v1/crew → provisioned crew with all three`,
      `rider-1 POST ${b}/v1/crew/shift {onShift:true, plannedEnd:+20 min, watcherIds:[rider-2]}; riders 1+2 POST /v1/location/report`,
      `rider-2 GET ${b}/v1/crew → rider-1 on shift at the point sent (≤ 5 s old), distanceM ±50 m; rider-3 latitude null`,
      `rider-1 POST ${b}/v1/crew/caution {…, ttlHours:2} → 201; rider-2 sees it; outsider GET /v1/crew → {crew:null}`,
      `rider-1 POST /v1/crew/shift/ok; POST /v1/crew/shift {onShift:false} → rider-2 sees latitude null`,
      `weekly (Mon 00 UTC or SYNTH_CREW_OVERDUE=on): overdue shift → rider-2 inbox "shift_overdue" within 2 min; shift ended`,
    ];
  },
  run: runCrew,
};

async function runCrew(ctx: JourneyContext) {
  const rec = recorderFor("crew", ctx);
  const clock = clockOf(ctx);
  const opts = optionsOf(ctx);
  const r1 = await signIn(rec, ctx, RIDERS[0], "rider1");
  const r2 = await signIn(rec, ctx, RIDERS[1], "rider2");
  const r3 = await signIn(rec, ctx, RIDERS[2], "rider3");
  const outsider = await signIn(rec, ctx, OUTSIDER, "outsider");
  if (!r1 || !r2 || !r3 || !outsider) return rec.finish({ aborted: "sign-in" });

  const view0 = await r1.client.crew();
  const ids = view0.body?.crew?.members?.map((m) => m.id) ?? [];
  const ready = !!view0.body?.crew && RIDERS.every((r) => ids.includes(r));
  rec.record("crew_provisioned", {
    res: view0,
    checks: [check.status(view0, 200), check.truthy("crew with riders 1-3 (run `synth provision` if not)", ready),
      check.truthy("bots only", ids.every((id) => id.startsWith("synthbot-")))],
  });
  if (!ready) return rec.finish({ aborted: "crew not provisioned" });
  const off3 = await r3.client.crewShift({ onShift: false });
  rec.record("rider3_off_shift", { res: off3, checks: [check.status(off3, 200)] });

  const member = (c: CrewBody | null | undefined, id: string) => c?.members?.find((m) => m.id === id);
  let onShift = false;
  try {
    // 1 shift
    const sh = await r1.client.crewShift({ onShift: true, plannedEnd: isoAt(clock.now() + 20 * 60_000), watcherIds: [RIDERS[1]] });
    onShift = sh.status === 200;
    rec.record("shift_start", { res: sh, checks: [check.status(sh, 200)], slo: "write" });

    // 2 positions
    const p1 = await r1.client.locationReport({ userId: RIDERS[0], ...R1_POINT, accuracy: 8, speed: 0, timestamp: isoAt(clock.now()) });
    const p2 = await r2.client.locationReport({ userId: RIDERS[1], ...R2_POINT, accuracy: 8, speed: 0, timestamp: isoAt(clock.now()) });
    const reportedAt = clock.now();
    rec.record("positions", { res: p1, checks: [check.status(p1, [200, 503]), check.status(p2, [200, 503])], slo: "write" });
    const v = await r2.client.crew();
    const m1 = member(v.body?.crew, RIDERS[0]);
    const m3 = member(v.body?.crew, RIDERS[2]);
    const want = Math.round(distance(R1_POINT, R2_POINT));
    const age = m1?.locationAt ? Math.abs(Date.parse(m1.locationAt) - reportedAt) : NaN;
    rec.record("mate_sees_rider", {
      res: v,
      checks: [
        check.status(v, 200),
        check.equals("onShift", m1?.onShift, true),
        check.equals("latitude", m1?.latitude, R1_POINT.latitude),
        check.equals("longitude", m1?.longitude, R1_POINT.longitude),
        check.atMost("locationAt age (ms)", age, 5_000),
        check.within("distanceM", m1?.distanceM ?? NaN, want, { abs: 50 }),
      ],
      slo: "guardian_read",
    });
    // 3 off shift = no position
    rec.record("off_shift_hidden", { checks: [check.truthy("rider-3 listed", !!m3), check.equals("rider-3 latitude", m3?.latitude, null)] });

    // 4 caution
    const cau = await r1.client.crewCaution({ ...R1_POINT, note: "Bot check", ttlHours: 2 });
    const v2 = await r2.client.crew();
    rec.record("caution", {
      res: cau,
      checks: [check.status(cau, 201), check.truthy("id", cau.body?.id),
        check.truthy("rider-2 sees it", !!v2.body?.crew?.cautions?.some((c) => c.id === cau.body?.id))],
      slo: "write",
    });
    const out = await outsider.client.crew();
    rec.record("outsider_no_crew", { res: out, checks: [check.status(out, 200), check.equals("crew", out.body?.crew, null)] });

    // 5 shift end
    const ok = await r1.client.crewShiftOk();
    rec.record("still_ok", { res: ok, checks: [check.status(ok, 200), check.truthy("answered is boolean", typeof ok.body?.answered === "boolean")] });
    const end = await r1.client.crewShift({ onShift: false });
    onShift = end.status !== 200;
    const v3 = await r2.client.crew();
    rec.record("shift_end", {
      res: end,
      checks: [check.status(end, 200), check.equals("rider-1 onShift", member(v3.body?.crew, RIDERS[0])?.onShift, false),
        check.equals("rider-1 latitude", member(v3.body?.crew, RIDERS[0])?.latitude, null)],
    });

    // 6 weekly overdue
    if (decide(opts.crewOverdue, isWeeklySlot(clock.now()))) {
      const startedAt = clock.now();
      const late = await r1.client.crewShift({
        onShift: true, plannedEnd: isoAt(clock.now() - 16 * 60_000), graceMinutes: 15, watcherIds: [RIDERS[1]],
      });
      onShift = late.status === 200;
      const got = await pollUntil(clock, () => inboxSince(r2.client, startedAt),
        (r) => r.status === 200 && r.body.items.some((i) => itemAction(i) === "shift_overdue" && i.data?.rider_id === RIDERS[0]),
        { timeoutMs: 240_000, intervalMs: 10_000 });
      rec.record("overdue_shift_alert", {
        res: got.value,
        latencyMs: got.elapsedMs,
        checks: [check.status(late, 200), check.truthy("shift_overdue in rider-2 inbox", got.met)],
        slo: 120_000,
      });
    }
  } catch (e) {
    rec.record("unexpected", { error: (e as Error).message });
  } finally {
    if (onShift) {
      const end = await r1.client.crewShift({ onShift: false }).catch(() => undefined);
      rec.record("cleanup_shift", end ? { res: end } : { error: "could not end the shift" });
    }
  }
  return rec.finish({});
}
