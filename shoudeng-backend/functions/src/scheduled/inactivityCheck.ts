import { onSchedule } from "firebase-functions/v2/scheduler";
import * as admin from "firebase-admin";
import { PUSH_SECRETS } from "../config/params";
import {
  Budget, Stats, bump, deliverOutbox, displayNameOf, forEachDue, logStats, millisOf, openOutbox, startBudget,
  telemetryRef, tsOf,
} from "../services/dueAt";
import {
  GuardianWatchSettings, L3_AFTER_MS, OFFLINE_AFTER_MS, addAwakeMs, baselineFor, guardianWatchSettingsOf, inactivityOpen,
  inactivityPrefOn, personInactivitySettingsOf,
} from "../services/watch";
import { endGuardianAlertActivity, sendInactivityAlert, sendInactivityCheck } from "../services/watchPush";
import { getDocsById } from "../services/batchRead";
import { deliverableTo } from "../services/synthetic";
import { openSosQuery } from "../services/telemetryState";

type Data = FirebaseFirestore.DocumentData;

const db = () => admin.firestore();
const PREFIX = "inactivityOutbox";
const TIMEOUT_SECONDS = 300;
const BUDGET_MS = 240_000;
const MIN = 60_000;
const HOUR = 60 * MIN;
/** Looked at again while an SOS is open / the rider is on shift (no alert meanwhile) */
const SOS_RECHECK_MS = 15 * MIN;
const SHIFT_RECHECK_MS = 30 * MIN;
/** Nothing scheduled (nobody to tell, everything sent): looked at again after a day */
const IDLE_RECHECK_MS = 24 * HOUR;

const isoOf = (ms: number) => new Date(ms).toISOString();

/**
 * Every 15 minutes: "no sign of activity" (docs/design/inactivity-next-stop-api.md §6).
 *
 * Per person (who reports activity, and has not turned the check off) and per guardian:
 * the guardian's threshold counts waking hours only (the person's sleep window, in
 * their time zone, is skipped) from the newest activity that guardian counts.
 *   L1  at the earliest guardian's due time the person is asked "Are you OK?" — unless
 *       every due guardian chose to be told straight away (askFirstMinutes 0);
 *   L2  each guardian, after their own wait: "no activity for N h (phone online /
 *       offline M h)", plus their lock-screen Live Activity;
 *   L3  6 h after the first L2 with nothing new and nobody "contacting": every guardian
 *       again, and the Live Activity again. No SMS (user decision 2026-12-08).
 * Fresh activity (or a guardian's "safe") ends the episode; "contacting" stops it
 * from going further. Nothing while an SOS is open or the rider is on shift.
 *
 * Reads only user_telemetry docs with inactivityDueAt <= now; every step is claimed
 * in a transaction and sent through an outbox (services/dueAt.ts), so overlapping
 * runs never send twice and a run that dies mid-send is finished by a later one.
 */
export const checkInactivity = onSchedule({
  schedule: "every 15 minutes",
  secrets: PUSH_SECRETS,
  timeoutSeconds: TIMEOUT_SECONDS,
  memory: "512MiB",
  retryCount: 0,
}, async () => {
  await runInactivityCheck();
});

export async function runInactivityCheck(now: Date = new Date(), budget: Budget = startBudget(BUDGET_MS)): Promise<Stats> {
  const stats: Stats = {};
  const nowTs = tsOf(now.getTime());
  try {
    await forEachDue("Inactivity", db().collection("user_telemetry").where("inactivityDueAt", "<=", nowTs).orderBy("inactivityDueAt"),
      async (doc) => {
        const outcome = await claimInactivity(doc.id, now);
        if (outcome === "armed") bump(stats, `delivery_${(await deliverInactivity(doc.id, now)).status}`);
        return outcome;
      }, { budget, stats });
    await forEachDue("Inactivity", db().collection("user_telemetry").where(`${PREFIX}Until`, "<=", nowTs).orderBy(`${PREFIX}Until`),
      async (doc) => `recovered_${(await deliverInactivity(doc.id, now)).status}`, { budget, stats });
  } catch (error) {
    console.error("[Inactivity] run failed:", error);
  }
  logStats("Inactivity", stats);
  return stats;
}

// ---------------------------------------------------------------------------
// The plan (pure): what to send now, and the state to keep
// ---------------------------------------------------------------------------

export interface InactivityGuardian {
  id: string;
  settings: GuardianWatchSettings;
  /** Their "no activity" notifications are on */
  prefOn: boolean;
}

export interface InactivityContext {
  personId: string;
  person: Data;
  guardians: InactivityGuardian[];
  sosActive: boolean;
  onShift: boolean;
}

export interface PlanEvent {
  to: string;
  kind: "ask" | "alert" | "end";
  level?: 2 | 3;
  /** Since the activity this guardian counts */
  inactiveMinutes?: number;
}

export interface InactivityPlan {
  outcome: string;
  writes: Data;
  events: PlanEvent[];
}

export function planInactivity(tel: Data, ctx: InactivityContext, nowMs: number): InactivityPlan {
  const open = inactivityOpen(tel);
  const stored = (tel.inactivity ?? null) as Data | null;
  const own = personInactivitySettingsOf(ctx.person);
  // Closing an open episode ends the alert cards of everyone who got one
  const close = (outcome: string, dueMs: number | null, state: "ok" | "off" = "ok"): InactivityPlan => ({
    outcome,
    writes: {
      inactivity: { state, ...(open && { endedAt: isoOf(nowMs), episode: stored?.episode ?? null }) },
      inactivityDueAt: dueMs === null ? null : tsOf(dueMs),
    },
    events: open ? Object.keys((stored?.told ?? {}) as Data).map((g) => ({ to: g, kind: "end" as const })) : [],
  });

  if (!own.enabled) return close("off", null, "off");
  // The phone never reported activity (an app without it): nothing to judge by
  if (millisOf(tel.activityReportedAt) === null) return { outcome: "not_reporting", writes: { inactivityDueAt: null }, events: [] };
  // An SOS is louder; a rider on shift has "Still OK?". Looked at again later.
  if (ctx.sosActive) return { outcome: "sos_active", writes: { inactivityDueAt: tsOf(nowMs + SOS_RECHECK_MS) }, events: [] };
  if (ctx.onShift) return { outcome: "on_shift", writes: { inactivityDueAt: tsOf(nowMs + SHIFT_RECHECK_MS) }, events: [] };

  const rows = ctx.guardians.filter((g) => g.settings.enabled && g.prefOn).map((g) => {
    const baseline = baselineFor(tel, g.settings.realActivityOnly)!;
    const due = addAwakeMs(baseline, g.settings.thresholdHours * HOUR, own.sleepStart, own.sleepEnd, ctx.person.timeZone);
    return { ...g, baseline, due };
  });
  if (rows.length === 0) return close("no_guardians", nowMs + IDLE_RECHECK_MS);
  const due = rows.filter((r) => r.due <= nowMs);
  if (due.length === 0) {
    const next = Math.min(...rows.map((r) => r.due));
    return open ? close("ended", next) : { outcome: "not_due", writes: { inactivityDueAt: tsOf(next) }, events: [] };
  }

  const start = Math.min(...due.map((r) => r.due));
  const ep: Data = open
    ? { ...stored, told: { ...((stored?.told ?? {}) as Data) } }
    : { episode: isoOf(start), since: isoOf(start), askedAt: null, told: {}, l2At: null, l3At: null };
  const told = ep.told as Record<string, number>;
  const events: PlanEvent[] = [];

  // Told earlier, but the activity they count moved on since (or they left): their card ends
  for (const g of Object.keys(told)) {
    const r = due.find((x) => x.id === g);
    if (!r || r.baseline > told[g]) {
      events.push({ to: g, kind: "end" });
      delete told[g];
    }
  }
  if (Object.keys(told).length === 0) { ep.l2At = null; ep.l3At = null; }

  const ack = (tel.attentionByKind as Data | undefined)?.inactivity as Data | undefined;
  const contacting = ack?.action === "contacting" && ack.period === ep.episode;
  const next: number[] = rows.filter((r) => r.due > nowMs).map((r) => r.due);
  const minutesSince = (baseline: number) => Math.max(0, Math.round((nowMs - baseline) / MIN));

  if (!contacting) {
    // L1: ask the person once per episode, unless every due guardian wants to be told at once
    if (ep.askedAt == null && due.some((r) => r.settings.askFirstMinutes > 0)) {
      events.push({ to: ctx.personId, kind: "ask" });
      ep.askedAt = nowMs;
    }
    // L2: each due guardian after their own wait
    for (const r of due) {
      if (told[r.id] !== undefined) continue;
      const wait = r.settings.askFirstMinutes * MIN;
      const readyAt = wait === 0 ? r.due : Math.max(r.due, (ep.askedAt as number | null) ?? nowMs) + wait;
      if (nowMs >= readyAt) {
        events.push({ to: r.id, kind: "alert", level: 2, inactiveMinutes: minutesSince(r.baseline) });
        told[r.id] = r.baseline;
        ep.l2At ??= nowMs;
      } else {
        next.push(readyAt);
      }
    }
    // L3: 6 h after the first L2, every guardian again
    if (ep.l2At != null && ep.l3At == null) {
      if (nowMs >= (ep.l2At as number) + L3_AFTER_MS) {
        for (const r of rows) {
          // A second alert in the same run is enough (an L2 just sent is not repeated as L3)
          if (events.some((e) => e.to === r.id && e.kind === "alert")) continue;
          events.push({ to: r.id, kind: "alert", level: 3, inactiveMinutes: minutesSince(r.baseline) });
          told[r.id] ??= r.baseline;
        }
        ep.l3At = nowMs;
      } else {
        next.push((ep.l2At as number) + L3_AFTER_MS);
      }
    }
  }
  ep.state = ep.l3At != null ? "escalated" : ep.l2At != null ? "alerted" : "asking";
  const nextMs = next.length ? Math.min(...next) : nowMs + IDLE_RECHECK_MS;
  return {
    outcome: events.length ? "armed" : contacting ? "contacting" : "waiting",
    writes: { inactivity: ep, inactivityDueAt: tsOf(nextMs) },
    events,
  };
}

// ---------------------------------------------------------------------------
// Claim and delivery
// ---------------------------------------------------------------------------

async function loadContext(personId: string): Promise<InactivityContext> {
  const [personDoc, links, openSos] = await Promise.all([
    db().collection("users").doc(personId).get(),
    db().collection("guardian_links").where("protectedPersonId", "==", personId).where("status", "==", "active").get(),
    openSosQuery(personId).get(),
  ]);
  const person = personDoc.data() ?? {};
  const linkRows = links.docs.map((d) => d.data())
    .filter((l) => typeof l.guardianId === "string" && deliverableTo(personId, l.guardianId, "inactivity"));
  const users = await getDocsById("users", linkRows.map((l) => l.guardianId as string));
  return {
    personId,
    person,
    guardians: linkRows.map((l) => ({
      id: l.guardianId as string,
      settings: guardianWatchSettingsOf(l),
      prefOn: inactivityPrefOn(users.get(l.guardianId)),
    })),
    sosActive: !openSos.empty,
    onShift: person.riderOnShift === true,
  };
}

const eventKey = (e: PlanEvent) => `${e.kind}:${e.level ?? 0}:${e.to}`;

/**
 * Work out and claim this run's step for the person (one transaction). An outbox
 * still being delivered is left to finish first ("busy").
 */
export async function claimInactivity(personId: string, now: Date): Promise<string> {
  const ctx = await loadContext(personId);
  const ref = telemetryRef(personId);
  const nowMs = now.getTime();
  return db().runTransaction(async (tx) => {
    const tel = (await tx.get(ref)).data();
    if (!tel) return "gone";
    if (tel[PREFIX]) return "busy";
    const plan = planInactivity(tel, ctx, nowMs);
    const episode = (plan.writes.inactivity as Data | undefined)?.episode ?? (tel.inactivity as Data | undefined)?.episode ?? null;
    tx.update(ref, {
      ...plan.writes,
      ...(plan.events.length > 0 && openOutbox(PREFIX, `${episode}#${nowMs}`, nowMs, { episode, events: plan.events })),
    });
    return plan.events.length > 0 ? "armed" : plan.outcome;
  });
}

export function deliverInactivity(personId: string, now: Date) {
  return deliverOutbox(telemetryRef(personId), {
    prefix: PREFIX,
    now: now.getTime(),
    // Only card ends are still worth sending once the episode is over
    wanted: (data, outbox) => {
      const events = (outbox.events ?? []) as PlanEvent[];
      if (events.every((e) => e.kind === "end")) return true;
      return inactivityOpen(data) && data.inactivity?.episode === outbox.episode;
    },
    prepare: async (data, outbox) => {
      const events = (outbox.events ?? []) as PlanEvent[];
      const byKey = new Map(events.map((e) => [eventKey(e), e]));
      const name = await displayNameOf(personId);
      const last = millisOf(data.lastHeartbeat);
      const offlineMinutes = last !== null && now.getTime() - last > OFFLINE_AFTER_MS ? Math.round((now.getTime() - last) / MIN) : null;
      const since = String(data.inactivity?.since ?? outbox.episode ?? isoOf(now.getTime()));
      const alerts = events.filter((e) => e.kind === "alert").length;
      if (alerts > 0) console.log(`[Inactivity] ${personId}: ${alerts} alert(s), episode ${outbox.episode}`);
      return {
        recipients: [...byKey.keys()],
        send: async (key) => {
          const e = byKey.get(key)!;
          if (e.kind === "ask") return sendInactivityCheck(personId);
          if (e.kind === "end") return endGuardianAlertActivity(e.to, personId, "inactivity");
          return sendInactivityAlert(e.to, {
            personId, personName: name, level: e.level ?? 2, inactiveMinutes: e.inactiveMinutes ?? 0, offlineMinutes, since,
          });
        },
      };
    },
  });
}
