import * as admin from "firebase-admin";
import * as crypto from "crypto";
import { alertCrewOfSOS, crewResponsesFor } from "./crew";
import {
  sendSOSAlert,
  sendSOSAcknowledgedToGuardian,
  sendSOSAcknowledgedToProtected,
} from "./fcm";
import { cancelActiveCalls } from "./twilio";
import { localTime, onDutyAt } from "./localTime";
import { toIso } from "./time";
import { GUARDIANS_ONLY, sosHiddenFromPerson } from "./timelinePrivacy";
import { sosVehicleExitOut } from "./autoTrips";
import { sameSyntheticWorld, sameWorldRecipients, syntheticTag } from "./synthetic";
import { getDocsById } from "./batchRead";
import { pLimit as pLimitLocal } from "./concurrency";
import { enqueue } from "./taskDispatch";
import {
  LEASE_MS, CLAIM_STALE_MS, isTargetDone, isActiveSOS, logLength, logRecord, sosRef, finishTarget,
  alertDetailsFor, linkSeesLocation, linkSeesBattery,
} from "./escalationStore";
import { queueSosSms, queueSosCall, emergencyContactsOf } from "./escalationDelivery";

export { linkSeesLocation, linkSeesBattery };

const db = admin.firestore();

/**
 * SOS escalation as a durable state machine on the sos_events document.
 *
 *   hop1   +0s    push the on-duty guardian(s) (SMS if push fails)
 *   crew   +0s    a rider's crew mates (nearest first)
 *   hop2   +30s   push every guardian (SMS if no app / push fails)
 *   voice1 +90s   phone call to every guardian ("press 1 = I'm handling it")
 *   share  +120s  SMS every guardian; those allowed to see location get their own 48 h link
 *   voice2 +210s  call again
 *   voice3 +330s  call again (last round) → "exhausted"
 *
 * Who drives it (nobody sleeps waiting for the next step):
 *   - onSOSCreated runs the steps due at once (hop1, crew) and enqueues one Cloud
 *     Task per step at triggeredAt + offset (runEscalationStep);
 *   - each task runs whatever is due, and schedules a wake-up task when the next
 *     step moved (a slow or failed step);
 *   - the advanceEscalations scheduler (every minute) pages through everything
 *     due as the backstop.
 *
 * Exactly-once-ish: a runner claims the step with a random lease token (and pushes
 * escalationNextAt past the lease, so a running SOS drops out of the backstop
 * query); every target is claimed in its own transaction that checks the token and
 * renews the lease ("pending" → "queued" / "sent" / "failed", see escalationStore.ts);
 * progress is committed only by the token's owner. A step that throws is retried
 * with exponential backoff, and skipped after MAX_STEP_ATTEMPTS so one broken step
 * never blocks the rest of the chain (or the backstop) for a day.
 *
 * Texts and calls go through rate-limited task queues (services/escalationDelivery.ts).
 * Acknowledging (app button or keypad 1) freezes the machine and cancels calls
 * that have not been answered yet.
 */

export type EscalationStep = "hop1" | "crew" | "hop2" | "voice1" | "share" | "voice2" | "voice3";

export const ESCALATION_PLAN: { step: EscalationStep; offsetMs: number; state: string }[] = [
  { step: "hop1", offsetMs: 0, state: "hop1_notified" },
  { step: "crew", offsetMs: 0, state: "hop1_notified" },
  { step: "hop2", offsetMs: 30_000, state: "hop2_allNotified" },
  { step: "voice1", offsetMs: 90_000, state: "hop3_voiceCalling" },
  { step: "share", offsetMs: 120_000, state: "hop4_shareSent" },
  { step: "voice2", offsetMs: 210_000, state: "hop3_voiceCalling" },
  { step: "voice3", offsetMs: 330_000, state: "hop3_voiceCalling" },
];
export const VOICE_ROUNDS = 3;
/** A step that keeps failing is given up after this many attempts (the next step goes on). */
export const MAX_STEP_ATTEMPTS = 5;
/** Guardians sent to at once within one step */
export const FAN_OUT = 5;
/** Least gap between two steps at different offsets (a late step never fires right after the previous one) */
const MIN_STEP_GAP_MS = 5_000;

/** 5 s, 10 s, 20 s, 40 s … (at most 2 min) before retrying a step that threw. */
export function stepBackoffMs(attempt: number): number {
  return Math.min(5_000 * 2 ** Math.max(0, attempt - 1), 120_000);
}

export { LEASE_MS };

export const RESOLUTIONS = [
  "guardianConfirmedSafe",
  "protectedCancelled",
  "responderHandled",
  "falseAlarm",
  "timeout",
] as const;
export type Resolution = typeof RESOLUTIONS[number];

/**
 * How the person ended their own SOS on the phone (POST /v1/sos/resolve `endedVia`):
 * Face ID / Touch ID, the device passcode, `deviceAuth` (Face ID or passcode — the
 * phone can't tell which: the system sheet offered both), their safe code, a typed confirmation (a
 * phone with no passcode and no code), or the pre-send countdown. `duress` is the
 * duress code: the SOS is NOT resolved — see routes/sos.ts.
 */
export const END_METHODS = ["biometric", "passcode", "deviceAuth", "safeCode", "duress", "precancel", "confirmation"] as const;
export type EndMethod = typeof END_METHODS[number];

/** Failed attempts to end an SOS on the phone after which the guardians are told */
export const MAX_END_FAILURES = 5;

function planIndex(step: string | null | undefined): number {
  return ESCALATION_PLAN.findIndex((p) => p.step === step);
}

/** Fields written on a new SOS so the scheduler can drive it even if onCreate never fires. */
export function initialEscalationFields(now: admin.firestore.Timestamp) {
  return {
    escalationState: "initiated",
    escalationNextStep: "hop1" as EscalationStep,
    escalationNextAt: now,
    escalationLeaseUntil: null,
    escalationLeaseToken: null,
    escalationSent: {} as Record<string, unknown>,
    escalationLog: [],
  };
}

function ts(ms: number) {
  return admin.firestore.Timestamp.fromMillis(ms);
}

function millis(v: unknown): number | null {
  const t = v as { toMillis?: () => number } | null;
  return t && typeof t.toMillis === "function" ? t.toMillis() : null;
}

interface SOSDoc {
  protectedPersonId: string;
  triggeredAt: admin.firestore.Timestamp;
  resolvedAt: admin.firestore.Timestamp | null;
  escalationState: string;
  escalationNextStep: EscalationStep | null;
  escalationNextAt: admin.firestore.Timestamp | null;
  escalationLeaseUntil: admin.firestore.Timestamp | null;
  escalationLeaseToken?: string | null;
  escalationAttempts?: number;
  escalationSent?: Record<string, unknown>;
  escalationPending?: Record<string, number>;
  /** Guardians already texted about this SOS (any SMS step) */
  escalationSms?: Record<string, boolean>;
  latitude?: number | null;
  longitude?: number | null;
  batteryLevel?: number | null;
  acknowledgedBy?: string | null;
}

export interface AdvanceResult {
  ran: EscalationStep | null;
  /** When the next step is due (ms epoch), or null when the machine has stopped. */
  nextAt: number | null;
  /** The step due at nextAt */
  nextStep?: EscalationStep | null;
  /** When that step was planned (triggeredAt + offset): a task is already scheduled then */
  plannedAt?: number | null;
}

type Clock = () => Date;

/** A fixed time (tests), a clock, or the real time read afresh on every use. */
function clockOf(now?: Date | Clock): Clock {
  if (typeof now === "function") return now;
  if (now instanceof Date) return () => now;
  return () => new Date();
}

/** Another runner took the step over (our lease expired): stop without touching anything. */
class LeaseLost extends Error {}
/** The SOS was acknowledged or resolved mid-step: stop sending. */
class Halted extends Error {}

/**
 * Run the due step of one SOS, if any. Safe to call concurrently and repeatedly.
 * `now`: a fixed time (tests) or a clock; default the real time, read afresh for
 * every claim.
 */
export async function advanceEscalation(sosId: string, now?: Date | Clock): Promise<AdvanceResult> {
  const clock = clockOf(now);
  const ref = sosRef(sosId);
  const token = crypto.randomUUID();

  // 1. Claim the due step
  const claim = await db.runTransaction(async (tx) => {
    const nowMs = clock().getTime();
    const snap = await tx.get(ref);
    if (!snap.exists) return { kind: "stop" as const };
    const d = snap.data() as SOSDoc;
    if (!isActiveSOS(d) || !d.escalationNextStep || planIndex(d.escalationNextStep) < 0) {
      // Nothing left to run: make sure the backstop stops finding it
      if (!d.resolvedAt && d.escalationNextAt) tx.update(ref, { escalationNextAt: null });
      return { kind: "stop" as const };
    }
    const dueAt = millis(d.escalationNextAt) ?? nowMs;
    if (dueAt > nowMs) return { kind: "wait" as const, nextAt: dueAt, nextStep: d.escalationNextStep };
    const leaseUntil = millis(d.escalationLeaseUntil);
    if (leaseUntil && leaseUntil > nowMs) return { kind: "wait" as const, nextAt: leaseUntil, nextStep: d.escalationNextStep };
    tx.update(ref, {
      escalationLeaseToken: token,
      escalationLeaseUntil: ts(nowMs + LEASE_MS),
      // Out of the backstop's "due" query while this runner holds it; due again if it dies
      escalationNextAt: ts(nowMs + LEASE_MS),
    });
    return { kind: "run" as const, step: d.escalationNextStep, data: d };
  });

  if (claim.kind === "stop") return { ran: null, nextAt: null, nextStep: null };
  if (claim.kind === "wait") return { ran: null, nextAt: claim.nextAt, nextStep: claim.nextStep };

  const { step, data } = claim;
  const ctx: StepContext = { sosId, ref, token, clock, sos: data, personId: data.protectedPersonId };
  let outcome: StepOutcome | null = null;
  let failure: unknown = null;
  let halted = false;
  try {
    outcome = await runStep(ctx, step);
  } catch (err) {
    if (err instanceof LeaseLost) {
      console.warn(`[Escalation] ${sosId} step ${step}: lease taken over by another runner`);
      return { ran: null, nextAt: null, nextStep: null };
    }
    if (err instanceof Halted) halted = true;
    else failure = err;
  }

  // 2. Commit progress — only while we still own the lease
  const idx = planIndex(step);
  const cur = ESCALATION_PLAN[idx];
  return db.runTransaction(async (tx): Promise<AdvanceResult> => {
    const nowMs = clock().getTime();
    const snap = await tx.get(ref);
    const d = snap.data() as SOSDoc | undefined;
    if (!d || d.escalationLeaseToken !== token) return { ran: null, nextAt: null, nextStep: null };
    const release = { escalationLeaseUntil: null, escalationLeaseToken: null };

    if (halted || !isActiveSOS(d)) {
      tx.update(ref, { ...release, escalationNextStep: null, escalationNextAt: null });
      return { ran: step, nextAt: null, nextStep: null };
    }

    const update: Record<string, unknown> = { ...release };
    if (failure) {
      const attempts = (d.escalationAttempts ?? 0) + 1;
      const reason = String((failure as Error)?.message ?? failure).slice(0, 200);
      if (attempts < MAX_STEP_ATTEMPTS) {
        const retryAt = nowMs + stepBackoffMs(attempts);
        console.error(`[Escalation] ${sosId} step ${step} failed (attempt ${attempts}), retry in ${retryAt - nowMs} ms:`, failure);
        tx.update(ref, { ...update, escalationAttempts: attempts, escalationNextAt: ts(retryAt), escalationLastError: reason });
        return { ran: null, nextAt: retryAt, nextStep: step, plannedAt: null };
      }
      // Give up on this step; the next one still goes out
      console.error(`[Escalation] ${sosId} step ${step} failed ${attempts} times; moving on:`, failure);
      update.escalationLastError = reason;
      update.escalationLog = admin.firestore.FieldValue.arrayUnion(logRecord({ hop: "step_failed", step }));
    }

    const triggeredMs = millis(d.triggeredAt) ?? nowMs;
    const next = outcome?.stop ? undefined : ESCALATION_PLAN[idx + 1];
    const plannedAt = next ? triggeredMs + next.offsetMs : null;
    // A late guardian step keeps a short gap before the next one (no two alerts back to
    // back); the crew step alerts nobody on the guardian side, so no gap after it
    const gap = next && next.offsetMs !== cur.offsetMs && cur.step !== "crew" ? MIN_STEP_GAP_MS : 0;
    const nextAtMs = next ? Math.max(plannedAt!, nowMs + gap) : null;
    update.escalationAttempts = 0;
    update.escalationNextStep = next ? next.step : null;
    update.escalationNextAt = nextAtMs === null ? null : ts(nextAtMs);
    update.escalationState = outcome?.state ?? (next ? cur.state : "exhausted");
    tx.update(ref, update);
    return { ran: failure ? null : step, nextAt: nextAtMs, nextStep: next?.step ?? null, plannedAt };
  });
}

// ---------------------------------------------------------------------------
// Steps
// ---------------------------------------------------------------------------

interface StepOutcome { stop: boolean; state?: string }

interface StepContext {
  sosId: string;
  ref: admin.firestore.DocumentReference;
  /** Our lease token: every target claim checks it */
  token: string;
  clock: Clock;
  /** The SOS as read when the step was claimed */
  sos: SOSDoc;
  personId: string;
}

type ClaimResult = { result: "claimed"; logLen: number } | { result: "done" | "busy" };

/**
 * Claim one target of the running step: checks our lease token, skips a target
 * already done (or being sent by someone else), marks it "pending", renews the lease.
 */
async function claimTarget(ctx: StepContext, key: string): Promise<ClaimResult> {
  return db.runTransaction(async (tx): Promise<ClaimResult> => {
    const nowMs = ctx.clock().getTime();
    const d = (await tx.get(ctx.ref)).data() as SOSDoc | undefined;
    if (!d || d.escalationLeaseToken !== ctx.token) throw new LeaseLost();
    if (!isActiveSOS(d)) throw new Halted();
    const status = d.escalationSent?.[key];
    if (isTargetDone(status)) return { result: "done" };
    if (status === "pending") {
      const at = d.escalationPending?.[key];
      if (typeof at === "number" && nowMs - at < CLAIM_STALE_MS) return { result: "busy" };
    }
    tx.update(ctx.ref, {
      [`escalationSent.${key}`]: "pending",
      [`escalationPending.${key}`]: nowMs,
      escalationLeaseUntil: ts(nowMs + LEASE_MS),
      escalationNextAt: ts(nowMs + LEASE_MS),
    });
    return { result: "claimed", logLen: logLength(d) };
  });
}

/** A send that threw: give the target back so the step's retry sends it. */
async function releaseTarget(ctx: StepContext, key: string): Promise<void> {
  await ctx.ref.update({
    [`escalationSent.${key}`]: admin.firestore.FieldValue.delete(),
    [`escalationPending.${key}`]: admin.firestore.FieldValue.delete(),
  }).catch((err) => console.warn(`[Escalation] could not release ${key} of ${ctx.sosId}:`, err));
}

/**
 * Claim and send every target, FAN_OUT at a time. Waits for all of them; then
 * rethrows the first failure (a lost lease or a halt first). A target someone
 * else is still sending makes the step retry later instead of skipping it.
 */
async function forEachTarget(
  ctx: StepContext,
  targets: { key: string; id: string }[],
  send: (id: string, key: string, logLen: number) => Promise<void>,
): Promise<void> {
  const limit = pLimitLocal(FAN_OUT);
  let busy = false;
  const errors: unknown[] = [];
  await Promise.all(targets.map((t) => limit(async () => {
    try {
      const c = await claimTarget(ctx, t.key);
      if (c.result === "busy") { busy = true; return; }
      if (c.result !== "claimed") return;
      try {
        await send(t.id, t.key, c.logLen);
      } catch (err) {
        await releaseTarget(ctx, t.key);
        throw err;
      }
    } catch (err) {
      errors.push(err);
    }
  })));
  const first = errors.find((e) => e instanceof LeaseLost) ?? errors.find((e) => e instanceof Halted) ?? errors[0];
  if (first) throw first;
  if (busy) throw new Error("a target is still being sent by another runner");
}

/**
 * Who an SOS escalates to. Only guardians in the person's world: a bot's drill never
 * pushes, texts or calls a real person, and a real SOS never goes to a bot (with no
 * real guardian left it goes to the emergency contacts, as with no guardian at all).
 */
async function activeGuardianIds(personId: string): Promise<string[]> {
  return [...(await activeGuardianLinks(personId)).keys()];
}

/**
 * The same guardians, each with their link (for what they may see: location and
 * battery follow the link's permissions, read at send time — never from a snapshot).
 */
export async function activeGuardianLinks(
  personId: string, label = "SOS escalation"
): Promise<Map<string, admin.firestore.DocumentData>> {
  const links = await db
    .collection("guardian_links")
    .where("protectedPersonId", "==", personId)
    .where("status", "==", "active")
    .get();
  const ok = new Set(sameWorldRecipients(personId, links.docs.map((d) => d.data().guardianId as string), label));
  const out = new Map<string, admin.firestore.DocumentData>();
  for (const d of links.docs) {
    const gid = d.data().guardianId as string;
    if (ok.has(gid) && !out.has(gid)) out.set(gid, d.data());
  }
  return out;
}

/** Guardians on duty right now in the protected person's local time. */
export async function onDutyGuardians(
  personId: string,
  guardianIds: string[],
  personTimeZone: string | null | undefined,
  now: Date
): Promise<string[]> {
  const t = localTime(now, personTimeZone);
  const slotsOf = await dutySlotsByGuardian(personId);
  // No schedule = always on duty
  return guardianIds.filter((gid) => {
    const slots = slotsOf.get(gid) ?? [];
    return slots.length === 0 || onDutyAt(slots, t);
  });
}

export interface DutySlotDoc { startHour: number; endHour: number; dayOfWeek: number; [key: string]: unknown }

/** Every active duty slot for this person, by guardian: one query for all guardians. */
export async function dutySlotsByGuardian(personId: string): Promise<Map<string, DutySlotDoc[]>> {
  const schedules = await db
    .collection("duty_schedules")
    .where("protectedPersonId", "==", personId)
    .where("isActive", "==", true)
    .get();
  const byGuardian = new Map<string, DutySlotDoc[]>();
  for (const d of schedules.docs) {
    const slot = d.data() as DutySlotDoc;
    const gid = slot.guardianId as string | undefined;
    if (!gid) continue;
    byGuardian.set(gid, [...(byGuardian.get(gid) ?? []), slot]);
  }
  return byGuardian;
}

async function runStep(ctx: StepContext, step: EscalationStep): Promise<StepOutcome> {
  const { sosId, personId, sos } = ctx;
  const links = await activeGuardianLinks(personId);
  const guardianIds = [...links.keys()];

  if (step === "crew") {
    await runCrewAlert(ctx);
    // Nobody else to escalate to after the crew
    return guardianIds.length === 0 ? { stop: true, state: "no_guardians" } : { stop: false };
  }

  // Each user read once for the whole step (language, consent, number), not per send
  const users = await getDocsById("users", [personId, ...guardianIds]);
  const user = users.get(personId) ?? {};
  const personName: string = user.displayName || "Protected Person";
  const at = ctx.clock().getTime();

  if (guardianIds.length === 0) {
    if (step !== "hop1") return { stop: true };
    return notifyWithoutGuardians(ctx);
  }

  const alert = (gid: string) =>
    sendSOSAlert(gid, personName, sosId, alertDetailsFor(personId, sos, links.get(gid)), users.get(gid) ?? {});
  const each = (ids: string[], prefix: string) => ids.map((id) => ({ key: `${prefix}:${id}`, id }));

  switch (step) {
    case "hop1": {
      const onDuty = await onDutyGuardians(personId, guardianIds, user.timeZone, ctx.clock());
      const targets = onDuty.length > 0 ? onDuty : guardianIds;
      await forEachTarget(ctx, each(targets, "hop1"), async (gid, key, logLen) => {
        const push = await alert(gid);
        if (push.allFailed) {
          await queueSosSms({ sosId, key, kind: "fallback", hop: 1, guardianId: gid, failChannel: "failed", at });
        } else {
          await finishTarget(sosId, key, "sent", { hop: 1, targetId: gid, channel: "push" }, logLen);
        }
      });
      return { stop: false };
    }
    case "hop2": {
      await forEachTarget(ctx, each(guardianIds, "hop2"), async (gid, key, logLen) => {
        const push = await alert(gid);
        // The push already looked up the guardian's devices: none = no app
        const hasApp = (push.deviceCount ?? push.successCount + push.failureCount) > 0;
        if (!hasApp || push.allFailed) {
          await queueSosSms({
            sosId, key, kind: "fallback", hop: 2, guardianId: gid, failChannel: hasApp ? "push_failed" : "sms_failed", at,
          });
        } else {
          await finishTarget(sosId, key, "sent", { hop: 2, targetId: gid, channel: "push" }, logLen);
        }
      });
      return { stop: false };
    }
    case "voice1":
    case "voice2":
    case "voice3": {
      const round = Number(step.slice(5));
      // Each call is its own task: it re-checks the SOS is still open right before dialling
      await forEachTarget(ctx, each(guardianIds, step), (gid, key) =>
        queueSosCall({ sosId, key, guardianId: gid, round, isLastRound: round === VOICE_ROUNDS, at }));
      return { stop: false };
    }
    case "share": {
      if (isTargetDone(sos.escalationSent?.["share:link"])) return { stop: false };
      // One link per recipient, and only for a guardian allowed to see the location;
      // the others are texted about the SOS without a link
      await forEachTarget(ctx, each(guardianIds, "share"), (gid, key) =>
        queueSosSms({ sosId, key, kind: "share", hop: 4, guardianId: gid, withLink: linkSeesLocation(links.get(gid)), at }));
      await ctx.ref.update({
        shareLinkSentAt: admin.firestore.Timestamp.now(),
        "escalationSent.share:link": "sent",
      });
      return { stop: false };
    }
  }
  return { stop: false };
}

/** The crew step: a rider's crew mates, once per SOS (also when there are no guardians). */
async function runCrewAlert(ctx: StepContext): Promise<void> {
  await forEachTarget(ctx, [{ key: "crew:alert", id: "crew" }], async (_id, key) => {
    const fresh = (await ctx.ref.get()).data() ?? ctx.sos;
    // Never throws (a crew failure must not stop the guardian escalation)
    await alertCrewOfSOS(ctx.sosId, fresh);
    await finishTarget(ctx.sosId, key, "sent", null, 0);
  });
}

/**
 * Nobody to escalate to: text the user's personal emergency contacts (each their own
 * emergency link) and mark the SOS so the app tells the user to call the local
 * emergency number instead of claiming "family notified".
 */
async function notifyWithoutGuardians(ctx: StepContext): Promise<StepOutcome> {
  const { sosId, personId, sos } = ctx;
  const contacts = await emergencyContactsOf(personId);
  const sent = sos.escalationSent ?? {};
  const already = contacts.filter((c) => {
    const s = sent[`contact:${c.id}`];
    return s === true || s === "sent";
  }).length;
  // Each delivered text adds one (escalationDelivery.ts)
  await ctx.ref.update({ noGuardians: true, emergencyContactsNotified: already });
  const at = ctx.clock().getTime();
  // The only way anyone hears of this SOS: outside the monthly allowance (only a
  // per-day ceiling against abuse, see sendContactSms)
  await forEachTarget(ctx, contacts.map((c) => ({ key: `contact:${c.id}`, id: c.id })), (contactId, key) =>
    queueSosSms({ sosId, key, kind: "contact", hop: 1, contactId, at }));
  console.warn(`[Escalation] SOS ${sosId}: no guardians; texting ${contacts.length} emergency contact(s)`);
  // The crew step still follows (a rider's crew mates), then the machine stops
  return { stop: false, state: "no_guardians" };
}

// ---------------------------------------------------------------------------
// Drivers: trigger, task queue, scheduler
// ---------------------------------------------------------------------------

/**
 * One Cloud Task per escalation step at triggeredAt + offset (de-duplicated by
 * id, so a re-delivered trigger enqueues nothing new). Never throws.
 */
export async function enqueueEscalationTasks(sosId: string, triggeredMs: number): Promise<void> {
  const offsets = [...new Set(ESCALATION_PLAN.map((p) => p.offsetMs))];
  await Promise.all(offsets.map((offset) =>
    enqueue("runEscalationStep", { sosId }, { id: `step|${sosId}|${offset}`, scheduleTime: new Date(triggeredMs + offset) })
      .catch((err) => console.error(`[Escalation] could not enqueue step +${offset / 1000}s of ${sosId}:`, err))));
}

/** A wake-up task at `atMs` (a step that moved: slow, retried after a failure). Never throws. */
async function enqueueWake(sosId: string, atMs: number): Promise<void> {
  await enqueue("runEscalationStep", { sosId }, { id: `wake|${sosId}|${atMs}`, scheduleTime: new Date(atMs) })
    .catch((err) => console.error(`[Escalation] could not enqueue wake-up of ${sosId}:`, err));
}

/**
 * Run every step of this SOS that is due now (catching up after a delay), then make
 * sure something wakes it for the next one. Used by the trigger, the step tasks and
 * the backstop. Returns how many steps ran.
 */
export async function runDueSteps(sosId: string, opts: { clock?: Clock } = {}): Promise<number> {
  const clock = opts.clock ?? (() => new Date());
  let ran = 0;
  let last: AdvanceResult = { ran: null, nextAt: null };
  for (let i = 0; i < ESCALATION_PLAN.length * 2; i++) {
    last = await advanceEscalation(sosId, clock);
    if (last.ran) ran++;
    if (!last.ran || last.nextAt === null || last.nextAt > clock().getTime()) break;
  }
  // The planned step tasks cover the plan's own times; anything else needs its own wake-up
  if (last.nextAt !== null && last.nextAt !== last.plannedAt) await enqueueWake(sosId, last.nextAt);
  return ran;
}

/** onSOSCreated: schedule the step tasks and run what is due right away (hop1, crew). */
export async function startEscalation(sosId: string, triggeredMs: number, clock?: Clock): Promise<void> {
  await Promise.all([
    enqueueEscalationTasks(sosId, triggeredMs),
    runDueSteps(sosId, { clock }),
  ]);
}

export interface BackstopOptions {
  /** Fixed time (tests); default: the real time, read afresh for every page and step */
  now?: Date;
  pageSize?: number;
  /** Stop starting new pages after this long (the function times out at 300 s) */
  budgetMs?: number;
  /** SOS advanced at once */
  concurrency?: number;
}

/**
 * Scheduler body (every minute): advance every unresolved SOS whose next step is
 * due, a page at a time (oldest due first, startAfter the last one) until none is
 * left or the time budget runs out — no fixed cap that could starve the newest SOS.
 * A running or failing SOS has escalationNextAt in the future, so it does not hold
 * up the others.
 */
export async function advanceDueEscalations(opts: BackstopOptions | Date = {}): Promise<number> {
  const o: BackstopOptions = opts instanceof Date ? { now: opts } : opts;
  const clock = clockOf(o.now);
  const pageSize = o.pageSize ?? 100;
  const budgetMs = o.budgetMs ?? 240_000;
  const started = Date.now();
  let ran = 0;
  let cursor: admin.firestore.DocumentSnapshot | undefined;
  for (;;) {
    if (Date.now() - started > budgetMs) {
      console.warn(`[Escalation] backstop stopped after ${budgetMs} ms; the next run continues`);
      break;
    }
    let q = db.collection("sos_events")
      .where("resolvedAt", "==", null)
      .where("escalationNextAt", "<=", admin.firestore.Timestamp.fromDate(clock()))
      .orderBy("escalationNextAt")
      .limit(pageSize);
    if (cursor) q = q.startAfter(cursor);
    const page = await q.get();
    if (page.empty) break;
    // Each SOS on its own: one slow SOS must not hold up the others
    const limit = pLimitLocal(o.concurrency ?? 10);
    const counts = await Promise.all(page.docs.map((doc) => limit(async () => {
      try {
        return await runDueSteps(doc.id, { clock });
      } catch (err) {
        console.error(`[Escalation] scheduler failed for ${doc.id}:`, err);
        return 0;
      }
    })));
    ran += counts.reduce((a, b) => a + b, 0);
    cursor = page.docs[page.docs.length - 1];
    if (page.size < pageSize) break;
  }
  return ran;
}

// ---------------------------------------------------------------------------
// Acknowledge ("I've got it" / keypad 1)
// ---------------------------------------------------------------------------

export type AckResult =
  | { status: "acknowledged"; acknowledgedBy: string; alreadyAcknowledged: boolean }
  | { status: "not_found" | "resolved" | "forbidden" };

export async function acknowledgeSOS(
  sosId: string,
  guardianId: string,
  via: "app" | "voice" | "push_action"
): Promise<AckResult> {
  const ref = db.collection("sos_events").doc(sosId);

  const result = await db.runTransaction(async (tx): Promise<AckResult & { personId?: string; hidden?: boolean }> => {
    const snap = await tx.get(ref);
    if (!snap.exists) return { status: "not_found" };
    const d = snap.data()!;
    if (d.resolvedAt) return { status: "resolved" };
    const link = await tx.get(db.collection("guardian_links").doc(`${guardianId}_${d.protectedPersonId}`));
    if (!link.exists || link.data()?.status !== "active") return { status: "forbidden" };
    // A bot can never stop a real person's escalation (nor a real user a bot's drill)
    if (!sameSyntheticWorld(guardianId, d.protectedPersonId)) return { status: "forbidden" };
    if (d.acknowledgedBy) {
      return { status: "acknowledged", acknowledgedBy: d.acknowledgedBy, alreadyAcknowledged: true };
    }
    const now = admin.firestore.Timestamp.now();
    tx.update(ref, {
      escalationState: "frozen",
      acknowledgedBy: guardianId,
      acknowledgedAt: now,
      acknowledgedVia: via,
      escalationNextStep: null,
      escalationNextAt: null,
      escalationLeaseUntil: null,
      escalationLog: admin.firestore.FieldValue.arrayUnion({
        hop: "ack",
        targetId: guardianId,
        sentAt: now,
        respondedAt: now,
        response: `acknowledged_${via}`,
      }),
    });
    return {
      status: "acknowledged", acknowledgedBy: guardianId, alreadyAcknowledged: false,
      // Silent SOS or a duress "end": nothing about it may reach the person's phone
      personId: d.protectedPersonId, hidden: sosHiddenFromPerson(d),
    };
  });

  if (result.status === "acknowledged" && !result.alreadyAcknowledged && result.personId) {
    const personId = result.personId;
    // Phones still ringing for this SOS stop now (an answered call is left alone). Never throws.
    const cancelling = cancelActiveCalls(sosId);
    try {
      const [guardianDoc, personDoc] = await Promise.all([
        db.collection("users").doc(guardianId).get(),
        db.collection("users").doc(personId).get(),
      ]);
      const guardianName = guardianDoc.data()?.displayName || "Guardian";
      const personName = personDoc.data()?.displayName || "";
      await db.collection("timeline_entries").add({
        userId: personId,
        timestamp: admin.firestore.Timestamp.now(),
        type: "guardianAlert",
        description: `${guardianName} is handling the SOS`,
        detail: via,
        params: { guardianName, via },
        // After a duress "end" the person's phone shows the SOS as over (a silent SOS
        // never showed on it): this entry would tell whoever holds it that it never
        // was (guardians still see it)
        ...(result.hidden ? { audience: GUARDIANS_ONLY } : {}),
        ...syntheticTag(personId),
      });
      const others = (await activeGuardianIds(personId)).filter((g) => g !== guardianId);
      await Promise.all([
        ...others.map((g) => sendSOSAcknowledgedToGuardian(g, guardianName, personName, sosId, personId)),
        // Not after a duress cancel or for a silent SOS: the phone shows no SOS, and
        // "Sarah is responding" on it would tell whoever holds it that there is one
        ...(result.hidden ? [] : [sendSOSAcknowledgedToProtected(personId, guardianName, sosId)]),
      ]);
    } catch (err) {
      console.error(`[Escalation] ack notifications for ${sosId} failed:`, err);
    }
    await cancelling;
  }
  if (result.status === "acknowledged") {
    return { status: "acknowledged", acknowledgedBy: result.acknowledgedBy, alreadyAcknowledged: result.alreadyAcknowledged };
  }
  return { status: result.status };
}

// ---------------------------------------------------------------------------
// Read model shared by the guardian + protected views
// ---------------------------------------------------------------------------

export interface SOSStatus {
  sosEventId: string;
  protectedPersonId: string;
  personName: string;
  triggeredAt: string | null;
  triggerMethod: string | null;
  latitude: number | null;
  longitude: number | null;
  batteryLevel: number | null;
  escalationState: string;
  nextStep: string | null;
  nextStepAt: string | null;
  guardiansNotified: number;
  /** Which guardians a push or SMS actually reached (the SOS screen shows each) */
  notifiedGuardianIds: string[];
  callsPlaced: number;
  shareLinkSent: boolean;
  noGuardians: boolean;
  emergencyContactsNotified: number;
  acknowledgedBy: string | null;
  acknowledgedByName: string | null;
  acknowledgedAt: string | null;
  elapsedSeconds: number;
  /** Live position updated during the SOS (null before the first update) */
  locationUpdatedAt: string | null;
  /** Thinned path since the SOS started */
  trail: { latitude: number; longitude: number; at: string }[];
  /** Where the person said they are heading, if they shared a route */
  route: { name: string; latitude: number; longitude: number; mode: string; sharedAt: string } | null;
  /** Rider crews: how many crew mates were alerted, and who answered */
  crewNotified: number;
  crewResponses: { memberId: string; name: string; response: string; at: string | null; distanceM: number | null }[];
  /**
   * Where the person last got out of a vehicle before the SOS (automatic trips).
   * Absent when there is none or this guardian may not see the person's location.
   */
  lastVehicleExit?: NonNullable<ReturnType<typeof sosVehicleExitOut>>;
  /** The person "ended" it with the duress code: their phone shows it over, it is not */
  duressCancelled: boolean;
  /** Failed attempts to end it on the phone (Face ID / passcode / code), as reported */
  endFailedAttempts: number;
}

export async function sosStatus(
  doc: admin.firestore.DocumentSnapshot,
  now: Date = new Date()
): Promise<SOSStatus> {
  const d = doc.data()!;
  const log: { hop?: unknown; targetId?: string; channel?: string }[] = d.escalationLog ?? [];
  const notified = new Set(
    log.filter((e) => (e.hop === 1 || e.hop === 2) && e.channel && !String(e.channel).includes("failed"))
      .map((e) => e.targetId)
  );
  const [personDoc, ackDoc] = await Promise.all([
    db.collection("users").doc(d.protectedPersonId).get(),
    d.acknowledgedBy ? db.collection("users").doc(d.acknowledgedBy).get() : Promise.resolve(null),
  ]);
  const triggered = millis(d.triggeredAt);
  return {
    sosEventId: doc.id,
    protectedPersonId: d.protectedPersonId,
    personName: personDoc.data()?.displayName ?? "",
    triggeredAt: toIso(d.triggeredAt),
    triggerMethod: d.triggerMethod ?? null,
    latitude: typeof d.latitude === "number" ? d.latitude : null,
    longitude: typeof d.longitude === "number" ? d.longitude : null,
    batteryLevel: typeof d.batteryLevel === "number" ? d.batteryLevel : null,
    escalationState: d.escalationState ?? "initiated",
    nextStep: d.escalationNextStep ?? null,
    nextStepAt: toIso(d.escalationNextAt),
    guardiansNotified: [...notified].filter((t) => t && !String(t).startsWith("contact:")).length,
    notifiedGuardianIds: [...notified].filter((t): t is string => !!t && !String(t).startsWith("contact:")),
    callsPlaced: log.filter((e) => e.hop === 3 && e.channel === "voice").length,
    shareLinkSent: !!d.shareLinkSentAt,
    noGuardians: d.noGuardians === true,
    emergencyContactsNotified: d.emergencyContactsNotified ?? 0,
    acknowledgedBy: d.acknowledgedBy ?? null,
    acknowledgedByName: ackDoc?.data()?.displayName ?? null,
    acknowledgedAt: toIso(d.acknowledgedAt),
    elapsedSeconds: triggered ? Math.max(0, Math.round((now.getTime() - triggered) / 1000)) : 0,
    locationUpdatedAt: toIso(d.locationUpdatedAt),
    trail: Array.isArray(d.trail) ? d.trail : [],
    route: d.route ?? null,
    crewNotified: Array.isArray(d.crewNotified) ? d.crewNotified.length : 0,
    crewResponses: d.crewResponses ? await crewResponsesFor(d) : [],
    duressCancelled: d.duressCancelled === true,
    endFailedAttempts: typeof d.endFailedAttempts === "number" ? d.endFailedAttempts : 0,
    ...withVehicleExit(d.lastVehicleExit),
  };
}

/**
 * What a guardian may see of an SOS. Every guardian-facing SOS payload goes through
 * this: without location access there are no coordinates, trail, destination or
 * vehicle exit; without battery access no battery. The SOS itself (who, when,
 * escalation, who is handling it) is always shown. Returns a filtered copy.
 */
export function sosFor(link: admin.firestore.DocumentData | undefined | null, sos: SOSStatus): SOSStatus {
  const out: SOSStatus = { ...sos };
  if (!linkSeesLocation(link)) {
    out.latitude = null;
    out.longitude = null;
    out.trail = [];
    out.route = null;
    delete out.lastVehicleExit;
  }
  if (!linkSeesBattery(link)) out.batteryLevel = null;
  return out;
}

/** `lastVehicleExit` only when the SOS has one (older clients never saw the key) */
function withVehicleExit(v: unknown): Pick<SOSStatus, "lastVehicleExit"> {
  const exit = sosVehicleExitOut(v);
  return exit ? { lastVehicleExit: exit } : {};
}

/** The person's unresolved SOS, newest first (there should be at most one). */
export async function activeSOSDoc(personId: string): Promise<admin.firestore.DocumentSnapshot | null> {
  const snap = await db
    .collection("sos_events")
    .where("protectedPersonId", "==", personId)
    .where("resolvedAt", "==", null)
    .get();
  if (snap.empty) return null;
  return [...snap.docs].sort((a, b) => (millis(b.data().triggeredAt) ?? 0) - (millis(a.data().triggeredAt) ?? 0))[0];
}
