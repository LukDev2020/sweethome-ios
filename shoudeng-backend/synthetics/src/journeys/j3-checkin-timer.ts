/**
 * J3 Check-in and home timer (design §6 J3, hourly).
 *
 * Check-in:
 *   person   POST /v1/checkin {userId, note:"Bot ok"}           → 200 {checkInId, timestamp, guardiansNotified}
 *   guardian GET  /v1/guardian/protected-persons                → lastCheckIn == that time (±2 s)
 *   guardian GET  /v1/timeline?personId=…&limit=5              → a "checkIn" entry at that time
 *   guardian inbox                                              → "checkin_safe" push (when not deduped: 10 min)
 *
 * Home timer, "expire" half (even UTC hours, or SYNTH_TIMER_MODE=expire|both):
 *   person   POST /v1/home-timer {deadline:+120 s, label, latitude, longitude} → 201
 *   guardian GET  /v1/home-timer/guardian                       → the person, status "active"
 *   wait for the deadline; the 1-minute scheduler escalates it:
 *   guardian GET  /v1/timeline?personId=…                       → "homeTimerExpired" (SLO ≤ 2 min after the deadline)
 *   person   GET  /v1/home-timer                                 → null (no longer active)
 *   guardian inbox                                              → "home_timer_expired" for this person
 *   person   POST /v1/home-timer/dismiss                         → 200 (cleanup: "I'm home")
 *
 * "dismiss" half (odd hours): set a timer, dismiss it at once, wait past the deadline:
 *   no "homeTimerExpired" and no "home_timer_expired" push; a "home_timer_dismissed" push instead.
 */
import { check } from "../assert";
import type { PersonStatus } from "../api";
import { botSpec, fixedPoint } from "../fleet";
import { utcHour } from "../options";
import type { Journey, JourneyContext } from "./types";
import { clockOf, fleetOf, guardianFor, inboxSince, isoAt, itemAction, optionsOf, pollUntil, recorderFor, signIn } from "./util";

export const PERSON = "synthbot-sh-person-1";
const TIMER_LEAD_MS = 120_000;
const LABEL = "Bot home";

export const checkinTimer: Journey = {
  name: "checkin",
  id: "J3",
  summary: "check-in + home timer overdue / dismissed",
  plan({ env }) {
    const b = env.apiBase;
    return [
      `sign in ${PERSON} and its guardian`,
      `POST ${b}/v1/checkin {userId, note:"Bot ok"} → 200; guardian sees lastCheckIn, a checkIn timeline entry and a checkin_safe push (inbox)`,
      `even UTC hour: POST ${b}/v1/home-timer {deadline:+120 s} → 201; guardian /v1/home-timer/guardian lists it; ` +
        `after the deadline: homeTimerExpired on the timeline within 2 min, home_timer_expired in the guardian inbox; then /dismiss`,
      `odd UTC hour: set a timer and dismiss it at once; past the deadline there is no homeTimerExpired, and a home_timer_dismissed push`,
      `SYNTH_TIMER_MODE=expire|dismiss|both overrides the hour rule`,
    ];
  },
  run: runCheckinTimer,
};

async function runCheckinTimer(ctx: JourneyContext) {
  const rec = recorderFor("checkin", ctx);
  const clock = clockOf(ctx);
  const opts = optionsOf(ctx);
  const fleet = fleetOf(ctx);
  const spec = botSpec(fleet, PERSON);
  const guardianUid = guardianFor(fleet, PERSON);
  const person = await signIn(rec, ctx, PERSON, "person");
  const guardian = guardianUid ? await signIn(rec, ctx, guardianUid, "guardian") : undefined;
  if (!person || !guardian) return rec.finish({ aborted: "sign-in" });
  const point = fixedPoint(spec.city, clock.now());

  // A timer left from an earlier, broken run would make this one meaningless
  const before = await person.client.homeTimerGet();
  if (before.status === 200 && before.body) {
    const d = await person.client.homeTimerDismiss();
    rec.record("stale_timer_dismissed", { res: d, checks: [check.status(d, 200)], detail: { left_by_earlier_run: true } });
  }

  // --- Check-in ---------------------------------------------------------------
  const sentAt = clock.now();
  const ci = await person.client.checkin({ userId: PERSON, note: "Bot ok" });
  const ciBody = ci.body as { checkInId?: string; timestamp?: string; guardiansNotified?: number } | undefined;
  rec.record("checkin", {
    res: ci,
    checks: [check.status(ci, 200), check.truthy("checkInId", ciBody?.checkInId), check.isoTime("timestamp", ciBody?.timestamp)],
    slo: "write",
    detail: { guardiansNotified: ciBody?.guardiansNotified },
  });
  const ciMs = ciBody?.timestamp ? Date.parse(ciBody.timestamp) : sentAt;

  const dash = await guardian.client.protectedPersons();
  const row = Array.isArray(dash.body) ? (dash.body as PersonStatus[]).find((p) => p.personId === PERSON) : undefined;
  rec.record("guardian_last_checkin", {
    res: dash,
    checks: [
      check.status(dash, 200),
      check.atMost("lastCheckIn vs check-in (ms)", row?.lastCheckIn ? Math.abs(Date.parse(row.lastCheckIn) - ciMs) : NaN, 2_000),
    ],
    slo: "guardian_read",
  });

  const tl = await guardian.client.timeline(PERSON, 5);
  const entry = tl.body?.entries?.find((e) => e.type === "checkIn" && Math.abs(Date.parse(e.timestamp) - ciMs) <= 2_000);
  rec.record("guardian_timeline_checkin", {
    res: tl,
    checks: [check.status(tl, 200), check.truthy("checkIn entry at that time", !!entry)],
    slo: "guardian_read",
  });

  if ((ciBody?.guardiansNotified ?? 0) > 0) {
    const got = await pollUntil(clock, () => inboxSince(guardian.client, sentAt),
      (r) => r.status === 200 && r.body.items.some((i) => itemAction(i) === "checkin_safe"),
      { timeoutMs: 10_000, intervalMs: 1_000 });
    rec.record("guardian_push_checkin_safe", {
      res: got.value,
      latencyMs: got.elapsedMs,
      checks: [check.status(got.value, 200), check.truthy("checkin_safe in inbox", got.met)],
    });
  } else {
    rec.record("guardian_push_checkin_safe", { detail: { skipped: "deduped (one home-safe push per 10 min)" } });
  }

  // --- Home timer -------------------------------------------------------------
  const mode = opts.timerMode === "auto" ? (utcHour(clock.now()) % 2 === 0 ? "expire" : "dismiss") : opts.timerMode;
  if (mode === "expire" || mode === "both") await expireHalf();
  if (mode === "dismiss" || mode === "both") await dismissHalf();

  return rec.finish({ person: PERSON, timer_mode: mode });

  async function setTimer(stepName: string): Promise<{ setAt: number; deadline: number } | undefined> {
    const setAt = clock.now();
    const deadline = setAt + TIMER_LEAD_MS;
    const r = await person!.client.homeTimerSet({ deadline: isoAt(deadline), label: LABEL, latitude: point.latitude, longitude: point.longitude });
    rec.record(stepName, { res: r, checks: [check.status(r, 201)], slo: "write" });
    return r.status === 201 ? { setAt, deadline } : undefined;
  }

  async function expireHalf() {
    const t = await setTimer("timer_set");
    if (!t) return;
    try {
      const g = await guardian!.client.homeTimersAsGuardian();
      const mine = Array.isArray(g.body) ? g.body.find((x) => x.userId === PERSON) : undefined;
      rec.record("guardian_sees_timer", {
        res: g,
        checks: [check.status(g, 200), check.equals("status", mine?.status, "active"), check.isoTime("deadline", mine?.deadline)],
        slo: "guardian_read",
      });

      const wait = t.deadline - clock.now();
      if (wait > 0) await clock.sleep(wait);
      const seen = await pollUntil(clock, () => guardian!.client.timeline(PERSON, 10),
        (r) => r.status === 200 && r.body.entries.some((e) => e.type === "homeTimerExpired" && Date.parse(e.timestamp) >= t.setAt - 1000),
        { timeoutMs: 240_000, intervalMs: 10_000 });
      const expired = seen.value.body?.entries?.find((e) => e.type === "homeTimerExpired" && Date.parse(e.timestamp) >= t.setAt - 1000);
      const overdueMs = expired ? Date.parse(expired.timestamp) - t.deadline : NaN;
      rec.record("overdue_visible", {
        res: seen.value,
        latencyMs: seen.met ? Math.max(0, clock.now() - t.deadline) : undefined,
        checks: [check.truthy("homeTimerExpired on the guardian's timeline", seen.met), check.atLeast("escalated after the deadline (ms)", overdueMs, 0)],
        slo: "home_timer_overdue",
        detail: { escalated_after_deadline_ms: Number.isFinite(overdueMs) ? overdueMs : null },
      });

      const mineNow = await person!.client.homeTimerGet();
      rec.record("timer_no_longer_active", { res: mineNow, checks: [check.status(mineNow, 200), check.equals("GET /v1/home-timer", mineNow.body, null)] });

      const inbox = await pollUntil(clock, () => inboxSince(guardian!.client, t.setAt),
        (r) => r.status === 200 && r.body.items.some((i) => itemAction(i) === "home_timer_expired" && i.data?.userId === PERSON),
        { timeoutMs: 30_000, intervalMs: 2_000 });
      rec.record("guardian_push_overdue", {
        res: inbox.value,
        checks: [check.status(inbox.value, 200), check.truthy("home_timer_expired in inbox", inbox.met)],
      });
    } finally {
      const d = await person!.client.homeTimerDismiss();
      rec.record("cleanup_dismiss", { res: d, checks: [check.status(d, [200, 404])] });
    }
  }

  async function dismissHalf() {
    // Baseline: entries / pushes that already exist (the expire half may have run just
    // before, in the same second on a simulated clock) never count against this half
    const before = await guardian!.client.timeline(PERSON, 20);
    const seenEntries = new Set((before.body?.entries ?? []).map((e) => e.id));
    const seenItems = new Set(((await inboxSince(guardian!.client, clock.now() - 15 * 60_000)).body?.items ?? []).map((i) => i.id));
    const t = await setTimer("timer_set_for_dismiss");
    if (!t) return;
    const d = await person!.client.homeTimerDismiss();
    rec.record("dismiss", { res: d, checks: [check.status(d, 200)], slo: "write" });
    const g = await guardian!.client.homeTimersAsGuardian();
    rec.record("guardian_timer_gone", {
      res: g,
      checks: [check.status(g, 200), check.truthy("not listed", Array.isArray(g.body) && !g.body.some((x) => x.userId === PERSON))],
    });
    const wait = t.deadline + 70_000 - clock.now();
    if (wait > 0) await clock.sleep(wait);
    const tl2 = await guardian!.client.timeline(PERSON, 10);
    const inbox = await inboxSince(guardian!.client, t.setAt);
    const items = (inbox.body?.items ?? []).filter((i) => !seenItems.has(i.id));
    rec.record("no_overdue_after_dismiss", {
      res: tl2,
      checks: [
        check.status(tl2, 200),
        check.truthy("no homeTimerExpired", !(tl2.body?.entries ?? []).some((e) => e.type === "homeTimerExpired" && !seenEntries.has(e.id))),
        check.status(inbox, 200),
        check.truthy("no home_timer_expired push", !items.some((i) => itemAction(i) === "home_timer_expired" && i.data?.userId === PERSON)),
        check.truthy("home_timer_dismissed push", items.some((i) => itemAction(i) === "home_timer_dismissed")),
      ],
    });
  }
}
