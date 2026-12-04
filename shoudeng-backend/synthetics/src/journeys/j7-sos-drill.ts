/**
 * J7 SOS drill (design §6 J7, twice a day; only after WP1 is deployed and verified).
 *
 * Hard guards — the drill refuses to trigger anything unless ALL hold:
 *   (c) SYNTH_SOS_DRILL=on
 *   (a) GET /v1/synthetic/inbox answers 200 for the person (the WP1 guard is live, so
 *       pushes go to the sink and SMS / calls are never placed for bots)
 *   (b) the person and every guardian have no phone: GET /v1/auth/methods → phone null
 *       for each, the guardian's dashboard row shows phone null, and the person has no
 *       emergency contacts (GET /v1/emergency-contacts → [])
 *   plus: everyone who looks after the person (GET /v1/guardian/circle) and everyone in
 *   their crew is a synthbot-* account, so no real person can be alerted.
 *
 * Steps:
 *   1 person   GET  /v1/sos/active → active:false (else resolve it: "stale drill", a failure)
 *   2 person   POST /v1/sos/trigger {protectedPersonId, triggerMethod:"synthetic-drill", latitude, longitude,
 *              batteryLevel:0.8, clientSOSId:"synth-<uuid>", clientTriggeredAt} → 201 (< 2 s)
 *   3          the same body again → 200 "SOS already active", same id (dedupe)
 *   4 guardian GET  /v1/guardian/sos/active?personId= → active, same lat/lng (SLO 3 s); dashboard status "alert"
 *     not-a-guardian (pa-guardian-1) → 403
 *   5 guardian inbox: "sos_alert" for this SOS (hop 1, SLO 10 s); person reports a new point → sos.trail grows
 *   6 guardian POST /v1/sos/acknowledge → acknowledgedBy, alreadyAcknowledged:false (before +90 s, voice 1);
 *              again → alreadyAcknowledged:true; not-a-guardian → 403; person inbox "sos_acknowledged"
 *   7 wait 3 min: no "sos_alert" push and no SMS / call for this SOS after the ack (escalation frozen)
 *   8 finally: resolve (person "protectedCancelled" or guardian "falseAlarm", alternating) → active:false;
 *              when the person ends it the guardian's inbox has "sos_resolved_by_person"
 */
import * as crypto from "crypto";
import { check } from "../assert";
import type { InboxItem, PersonStatus } from "../api";
import { botSpec, fixedPoint, guardiansOf, isBotUid } from "../fleet";
import { utcHour } from "../options";
import type { SignedIn } from "../pool";
import type { Journey, JourneyContext } from "./types";
import { clockOf, fleetOf, inboxSince, isoAt, itemAction, optionsOf, pollUntil, recorderFor, signIn } from "./util";

export const SOS_PERSON = "synthbot-sh-person-1";
export const NOT_A_GUARDIAN = "synthbot-pa-guardian-1";

export const sosDrill: Journey = {
  name: "sos",
  id: "J7",
  summary: "SOS drill with hard guards (WP1 live, no phones, bots only, SYNTH_SOS_DRILL=on)",
  plan({ env }) {
    const b = env.apiBase;
    return [
      `guard: SYNTH_SOS_DRILL=on (now ${env.sosDrill ? "on" : "OFF: the drill will refuse"})`,
      `guard: person GET ${b}/v1/synthetic/inbox → 200 (WP1 deployed)`,
      `guard: person + guardians GET ${b}/v1/auth/methods → phone null; GET /v1/emergency-contacts → []; ` +
        `guardian /v1/guardian/circle and person /v1/crew list only synthbot-* accounts`,
      `person GET /v1/sos/active → false; POST ${b}/v1/sos/trigger {protectedPersonId:"${SOS_PERSON}", triggerMethod:"synthetic-drill", clientSOSId:"synth-<uuid>", …} → 201; same body → 200 same id`,
      `guardian GET /v1/guardian/sos/active?personId=${SOS_PERSON} → active (SLO 3 s); inbox sos_alert (SLO 10 s); new point → trail grows`,
      `guardian POST /v1/sos/acknowledge (before +90 s) → acknowledgedBy; again → alreadyAcknowledged; ${NOT_A_GUARDIAN} → 403`,
      `wait SYNTH_SOS_QUIET_MS (3 min): nothing more for this SOS after the ack (no sos_alert, SMS or call)`,
      `finally POST /v1/sos/resolve (person protectedCancelled / guardian falseAlarm, alternating) → /v1/sos/active false`,
    ];
  },
  run: runSosDrill,
};

async function runSosDrill(ctx: JourneyContext) {
  const rec = recorderFor("sos", ctx);
  const clock = clockOf(ctx);
  const opts = optionsOf(ctx);
  const fleet = fleetOf(ctx);

  // Guard (c) first: no sign-in, nothing sent, when the drill is off
  if (!ctx.env.sosDrill) {
    rec.record("guard_drill_enabled", { checks: [check.truthy("SYNTH_SOS_DRILL=on", false)], detail: { refused: true } });
    return rec.finish({ refused: "SYNTH_SOS_DRILL is not on" });
  }
  rec.record("guard_drill_enabled", { checks: [check.truthy("SYNTH_SOS_DRILL=on", true)] });

  const guardianIds = guardiansOf(fleet, SOS_PERSON);
  const person = await signIn(rec, ctx, SOS_PERSON, "person");
  const guardians: Array<SignedIn | undefined> = [];
  for (const g of guardianIds) guardians.push(await signIn(rec, ctx, g, "guardian"));
  const stranger = await signIn(rec, ctx, NOT_A_GUARDIAN, "not_a_guardian");
  if (!person || guardians.some((g) => !g) || !guardians.length || !stranger) {
    return rec.finish({ refused: "sign-in" });
  }
  const g0 = guardians[0]!;

  // --- Guards (a), (b), bots only ------------------------------------------------
  const refuse = (why: string) => rec.finish({ refused: why });
  const inbox = await person.client.syntheticInbox(new Date(clock.now()).toISOString(), 1);
  rec.record("guard_wp1_live", { res: inbox, checks: [check.status(inbox, 200)] });
  if (inbox.status !== 200) return refuse("GET /v1/synthetic/inbox did not answer 200: the WP1 guard is not live");

  const phones: Record<string, unknown> = {};
  for (const s of [person, ...guardians]) {
    const m = await s!.client.authMethods();
    phones[s!.uid] = m.status === 200 ? m.body?.phone ?? null : `HTTP ${m.status}`;
  }
  const contacts = await person.client.emergencyContacts();
  const dash = await g0.client.protectedPersons();
  const row = Array.isArray(dash.body) ? (dash.body as PersonStatus[]).find((p) => p.personId === SOS_PERSON) : undefined;
  const noPhones = Object.values(phones).every((p) => p === null) && row?.phone === null;
  rec.record("guard_no_phones", {
    checks: [
      check.equals("phones (auth/methods)", phones, Object.fromEntries(Object.keys(phones).map((k) => [k, null]))),
      check.truthy("dashboard row phone null", !!row && row.phone === null),
      check.status(contacts, 200),
      check.equals("emergency contacts", Array.isArray(contacts.body) ? contacts.body.length : -1, 0),
    ],
  });
  if (!noPhones || contacts.status !== 200 || (Array.isArray(contacts.body) && contacts.body.length > 0)) {
    return refuse("a participant has a phone number or emergency contacts");
  }

  const circle = await g0.client.guardianCircle(SOS_PERSON);
  const circleIds = Array.isArray(circle.body) ? circle.body.map((c) => c.id) : [];
  const crewView = await person.client.crew();
  const crewIds = crewView.body?.crew?.members?.map((m) => m.id) ?? [];
  const allBots = circle.status === 200 && circleIds.length > 0 && circleIds.every(isBotUid) && crewIds.every(isBotUid) &&
    crewView.status === 200;
  rec.record("guard_bots_only", {
    res: circle,
    checks: [
      check.status(circle, 200),
      check.truthy("every guardian is a bot", circleIds.length > 0 && circleIds.every(isBotUid)),
      check.status(crewView, 200),
      check.truthy("every crew mate is a bot", crewIds.every(isBotUid)),
    ],
    detail: { guardians: circleIds, crew: crewIds },
  });
  if (!allBots) return refuse("someone who would be alerted is not a bot");

  // --- Drill --------------------------------------------------------------------
  const point = fixedPoint(botSpec(fleet, SOS_PERSON).city, clock.now());
  const pre = await person.client.sosActive();
  if (pre.body?.active && pre.body.sos) {
    const r = await person.client.sosResolve(pre.body.sos.sosEventId, "protectedCancelled");
    rec.record("stale_drill", { res: r, checks: [check.truthy("no SOS was open before the drill", false)], detail: { resolved: pre.body.sos.sosEventId } });
  } else {
    rec.record("no_open_sos", { res: pre, checks: [check.status(pre, 200), check.equals("active", pre.body?.active, false)] });
  }

  const byPerson = opts.sosResolver === "person" || (opts.sosResolver === "auto" && utcHour(clock.now()) % 2 === 0);
  const body = {
    protectedPersonId: SOS_PERSON, triggerMethod: "synthetic-drill", latitude: point.latitude, longitude: point.longitude,
    batteryLevel: 0.8, clientSOSId: `synth-${crypto.randomUUID()}`, clientTriggeredAt: isoAt(clock.now()),
  };
  const triggeredAt = clock.now();
  let sosId: string | undefined;
  let resolved = false;
  const main = async () => {
    const t = await person.client.sosTrigger(body);
    sosId = t.body?.sosEventId;
    rec.record("trigger", {
      res: t,
      checks: [check.status(t, 201), check.truthy("sosEventId", sosId), check.equals("escalationState", t.body?.escalationState, "initiated")],
      slo: 2_000,
    });
    if (!sosId) return;
    const id = sosId;

    const dup = await person.client.sosTrigger(body);
    rec.record("trigger_dedupe", {
      res: dup,
      checks: [check.status(dup, 200), check.equals("same id", dup.body?.sosEventId, id), check.equals("message", dup.body?.message, "SOS already active")],
    });

    const seen = await pollUntil(clock, () => g0.client.guardianSosActive(SOS_PERSON),
      (r) => r.status === 200 && r.body.active && r.body.sos?.sosEventId === id, { timeoutMs: 10_000, intervalMs: 500 });
    const sos = seen.value.body?.sos;
    rec.record("guardian_sees_sos", {
      res: seen.value,
      latencyMs: seen.elapsedMs,
      checks: [check.truthy("active, same SOS", seen.met), check.equals("latitude", sos?.latitude, point.latitude), check.equals("longitude", sos?.longitude, point.longitude)],
      slo: "sos_trigger_to_guardian",
    });
    const dash2 = await g0.client.protectedPersons();
    const row2 = Array.isArray(dash2.body) ? (dash2.body as PersonStatus[]).find((p) => p.personId === SOS_PERSON) : undefined;
    rec.record("guardian_dashboard_alert", { res: dash2, checks: [check.status(dash2, 200), check.equals("status", row2?.status, "alert")] });
    const nosy = await stranger.client.guardianSosActive(SOS_PERSON);
    rec.record("not_a_guardian_forbidden", { res: nosy, checks: [check.status(nosy, 403)] });

    // 5 hop 1 in the sink
    const forThis = (i: InboxItem) => i.data?.sos_id === id || i.data?.sosEventId === id;
    const hop1 = await pollUntil(clock, () => inboxSince(g0.client, triggeredAt),
      (r) => r.status === 200 && r.body.items.some((i) => itemAction(i) === "sos_alert" && forThis(i)), { timeoutMs: 30_000, intervalMs: 1_000 });
    rec.record("guardian_push_hop1", {
      res: hop1.value,
      latencyMs: hop1.elapsedMs,
      checks: [check.truthy("sos_alert in the guardian inbox", hop1.met)],
      slo: "sos_push_recorded",
    });
    const before = sos?.trail?.length ?? 0;
    const moved = fixedPoint(botSpec(fleet, SOS_PERSON).city, clock.now(), 1);
    const rep = await person.client.locationReport({ userId: SOS_PERSON, latitude: moved.latitude, longitude: moved.longitude, accuracy: 10, timestamp: isoAt(clock.now()) });
    const trail = await g0.client.guardianSosActive(SOS_PERSON);
    rec.record("trail_grows", {
      res: rep,
      checks: [check.status(rep, [200, 503]), check.atLeast("trail length", trail.body?.sos?.trail?.length ?? 0, before + 1),
        check.equals("position follows", [trail.body?.sos?.latitude, trail.body?.sos?.longitude], [moved.latitude, moved.longitude])],
    });

    // 6 acknowledge (before voice 1 at +90 s)
    const ackAt = clock.now();
    const ack = await g0.client.sosAcknowledge(id);
    rec.record("acknowledge", {
      res: ack,
      checks: [check.status(ack, 200), check.equals("acknowledgedBy", ack.body?.acknowledgedBy, g0.uid),
        check.equals("alreadyAcknowledged", ack.body?.alreadyAcknowledged, false), check.atMost("before voice 1 (ms after trigger)", ackAt - triggeredAt, 90_000)],
      slo: "write",
    });
    const second = guardians[1] ?? g0;
    const ack2 = await second!.client.sosAcknowledge(id);
    rec.record("acknowledge_again", {
      res: ack2,
      checks: [check.status(ack2, 200), check.equals("alreadyAcknowledged", ack2.body?.alreadyAcknowledged, true), check.equals("acknowledgedBy", ack2.body?.acknowledgedBy, g0.uid)],
    });
    const ack3 = await stranger.client.sosAcknowledge(id);
    rec.record("not_a_guardian_cannot_ack", { res: ack3, checks: [check.status(ack3, 403)] });
    const told = await pollUntil(clock, () => inboxSince(person.client, triggeredAt),
      (r) => r.status === 200 && r.body.items.some((i) => itemAction(i) === "sos_acknowledged"), { timeoutMs: 10_000, intervalMs: 1_000 });
    rec.record("person_told_acknowledged", { res: told.value, checks: [check.truthy("sos_acknowledged in the person's inbox", told.met)] });

    // 7 nothing after the ack
    await clock.sleep(opts.sosQuietMs);
    const after: Record<string, string[]> = {};
    for (const g of guardians) {
      const r = await inboxSince(g!.client, ackAt + 1000);
      after[g!.uid] = (r.body?.items ?? []).filter((i) => forThis(i) && (itemAction(i) === "sos_alert" || i.channel !== "push"))
        .map((i) => `${i.channel}:${i.label}`);
    }
    const all = await inboxSince(g0.client, triggeredAt);
    const smsOrCalls = (all.body?.items ?? []).filter((i) => i.channel !== "push").map((i) => `${i.channel}:${i.label}`);
    rec.record("nothing_after_ack", {
      latencyMs: opts.sosQuietMs,
      checks: [
        check.equals("sos pushes / SMS / calls after the ack", Object.values(after).flat(), []),
        check.equals("SMS / calls during the drill (acked before voice 1)", smsOrCalls, []),
      ],
      detail: { quiet_ms: opts.sosQuietMs },
    });

    // 8 resolve (also in finally)
    await resolve(id);
  };

  const resolve = async (id: string) => {
    if (resolved) return;
    const closer = byPerson ? person : g0;
    const resolution = byPerson ? "protectedCancelled" : "falseAlarm";
    const closedAt = clock.now();
    const r = await closer.client.sosResolve(id, resolution);
    resolved = r.status === 200;
    const act = await person.client.sosActive();
    const checks = [check.status(r, 200), check.status(act, 200), check.equals("active after resolve", act.body?.active, false)];
    if (byPerson) {
      const told = await pollUntil(clock, () => inboxSince(g0.client, closedAt),
        (x) => x.status === 200 && x.body.items.some((i) => itemAction(i) === "sos_resolved_by_person"), { timeoutMs: 10_000, intervalMs: 1_000 });
      checks.push(check.truthy("guardian told the person ended it", told.met));
    } else {
      const told = await pollUntil(clock, () => inboxSince(person.client, closedAt),
        (x) => x.status === 200 && x.body.items.some((i) => itemAction(i) === "sos_resolved"), { timeoutMs: 10_000, intervalMs: 1_000 });
      checks.push(check.truthy("person told the guardian closed it", told.met));
    }
    rec.record("resolve", { res: r, checks, detail: { by: closer.uid, resolution } });
  };

  try {
    await main();
  } catch (e) {
    rec.record("unexpected", { error: (e as Error).message });
  } finally {
    if (sosId && !resolved) {
      try { await resolve(sosId); } catch (e) { rec.record("resolve", { error: (e as Error).message }); }
    }
  }
  return rec.finish({ sosEventId: sosId, resolver: byPerson ? "person" : "guardian" });
}
