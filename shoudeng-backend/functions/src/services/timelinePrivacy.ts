/**
 * What a guardian sees of the person's timeline when the person hid their
 * location from them: the events stay (an SOS, a missed check-in, a timer that ran
 * out), the places named in them do not.
 */

/**
 * Timeline entry types whose text names a place (arrival place, home-timer
 * destination or label, itinerary cities and flight number), with the wording
 * shown instead to a guardian the person hid their location from.
 */
const PLACE_FREE_TEXT: Record<string, { description: string; keepDetail: boolean }> = {
  arrivalReport: { description: "已安全到达", keepDetail: false },
  homeTimerSet: { description: "设置了回家计时", keepDetail: true }, // detail = deadline
  homeTimerExpired: { description: "回家计时器已超时", keepDetail: false }, // detail = destination
  itineraryAdded: { description: "添加了行程", keepDetail: false }, // detail = flight number
};

export function withoutPlaces<T extends { type: string; description: string; detail: unknown }>(entry: T): T {
  const safe = PLACE_FREE_TEXT[entry.type];
  if (!safe) return entry;
  return { ...entry, description: safe.description, detail: safe.keepDetail ? entry.detail : null };
}

/**
 * `audience` on a timeline entry that only the person's guardians may see. Written
 * for what happens to an SOS the person's own phone must show as over or never
 * started (a duress "end", a silent / duress SOS): a guardian taking it over, a
 * guardian closing it later, the silent SOS starting. The person's own timeline
 * (GET /v1/timeline without personId) and data export leave these out, so nothing on
 * or from the phone tells whoever holds it that the SOS went on.
 */
export const GUARDIANS_ONLY = "guardians";

/** The person may see this entry of their own timeline */
export function visibleToSelf(entry: object): boolean {
  return (entry as { audience?: unknown }).audience !== GUARDIANS_ONLY;
}

// ---------------------------------------------------------------------------
// The person's own copy of an SOS / a safety check (data export)
// ---------------------------------------------------------------------------
//
// Whoever forced the duress code may make the person download their data. Their own
// copy always shows what a real end would have shown; the truth stays for guardians
// (GET /v1/guardian/sos/active, the guardian's safety-check view).

type Doc = Record<string, unknown>;

function millis(v: unknown): number | null {
  if (v && typeof v === "object" && typeof (v as { toMillis?: unknown }).toMillis === "function") {
    return (v as { toMillis: () => number }).toMillis();
  }
  if (v instanceof Date) return v.getTime();
  if (typeof v === "string") {
    const ms = Date.parse(v);
    return Number.isNaN(ms) ? null : ms;
  }
  if (typeof v === "number" && Number.isFinite(v)) return v;
  return null;
}

/** Recorded failed attempts to end the SOS (and that the guardians were alerted) */
const END_FAILED_FIELDS = ["endFailedAttempts", "endFailedAt", "endFailedAlertedAt"];

/**
 * On an SOS "ended" with the duress code: what the escalation had sent at that moment
 * (routes/sos.ts writes it with duressCancelled). The escalation goes on after it, and
 * its later sends land in escalationSent / escalationSms, which carry no time — so the
 * person's own copy takes these two from here.
 */
export const DURESS_ESCALATION_AT_END = "duressEscalationAtEnd";

/**
 * An SOS as its person's own export shows it. Failed attempts to end it are left out.
 * One "ended" with the duress code shows as ended right then with the safe word (the
 * field the duress code is typed into): resolved, escalation over, no later guardian
 * acknowledgement, escalation steps or trail points.
 */
export function sosEventForSelf<T extends Doc>(sos: T): T {
  const out: Doc = { ...sos };
  for (const f of END_FAILED_FIELDS) delete out[f];
  const atEnd = out[DURESS_ESCALATION_AT_END] as Doc | null | undefined;
  delete out[DURESS_ESCALATION_AT_END];
  if (out.duressCancelled !== true) {
    delete out.duressCancelled;
    delete out.duressCancelledAt;
    return out as T;
  }
  const cancelledAt = out.duressCancelledAt ?? null;
  const cutoff = millis(cancelledAt) ?? Infinity;
  const before = (v: unknown) => (millis(v) ?? 0) <= cutoff;
  delete out.duressCancelled;
  delete out.duressCancelledAt;
  Object.assign(out, {
    resolvedAt: cancelledAt,
    resolvedBy: out.protectedPersonId ?? null,
    resolution: "protectedCancelled",
    endedVia: "safeCode",
    escalationState: "resolved",
    escalationNextStep: null,
    escalationNextAt: null,
  });
  // Who had been sent what when it "ended" (later steps, texts and the share link went
  // out after it); nothing is still being sent
  if (atEnd && typeof atEnd === "object") {
    out.escalationSent = atEnd.escalationSent ?? {};
    if (out.escalationSms !== undefined || atEnd.escalationSms !== undefined) out.escalationSms = atEnd.escalationSms ?? {};
  }
  if (out.escalationPending !== undefined) out.escalationPending = {};
  if (out.escalationLeaseUntil !== undefined) out.escalationLeaseUntil = null;
  if (out.escalationLeaseToken !== undefined) out.escalationLeaseToken = null;
  if (out.shareLinkSentAt !== undefined && !before(out.shareLinkSentAt)) delete out.shareLinkSentAt;
  if (out.acknowledgedAt !== undefined && !before(out.acknowledgedAt)) {
    out.acknowledgedBy = null;
    out.acknowledgedAt = null;
    delete out.acknowledgedVia;
  }
  if (Array.isArray(out.escalationLog)) {
    out.escalationLog = (out.escalationLog as Doc[]).filter((e) => before(e?.sentAt ?? e?.respondedAt));
  }
  if (Array.isArray(out.trail)) out.trail = (out.trail as Doc[]).filter((p) => before(p?.at));
  if (Array.isArray(out.trailPoints)) out.trailPoints = (out.trailPoints as Doc[]).filter((p) => before(p?.atMs ?? p?.at));
  if (Array.isArray(out.crewResponses)) out.crewResponses = (out.crewResponses as Doc[]).filter((r) => before(r?.at));
  return out as T;
}

/**
 * Whether the person's own copy (data export, their own incident report or claim
 * materials) lists this SOS at all. One raised by a duress answer ("duressPassword")
 * never shows on the person's phone — its timeline entry is for the guardians only
 * (sosTrigger.ts) — so their own copies leave it out too.
 */
export function sosShownToSelf(sos: object): boolean {
  return (sos as { triggerMethod?: unknown }).triggerMethod !== "duressPassword";
}

/**
 * A safety check about the person, as their own export shows it: a duress answer
 * reads like a real safe-word answer (no SOS id, no outbox state naming "duress").
 */
export function safetyCheckForSelf<T extends Doc>(check: T): T {
  const out: Doc = { ...check };
  for (const f of ["notify", "notifyUntil", "escalation", "escalationUntil"]) delete out[f];
  if (out.status === "duress") {
    out.status = "confirmed";
    out.sosEventId = null;
  }
  return out as T;
}

/**
 * The person's telemetry document as their own export shows it ("lastKnownLocation").
 * activeSosId / activeSosVerifiedAt are server bookkeeping that stays set through an
 * SOS "ended" with the duress code (and one raised by a duress answer, which the
 * person's copies never list), so the file would show an SOS the phone says is over.
 * The SOS itself is exported, filtered, under sosEvents.
 */
export function telemetryForSelf<T extends Doc>(telemetry: T | null | undefined): T | null {
  if (!telemetry) return null;
  const out: Doc = { ...telemetry };
  delete out.activeSosId;
  delete out.activeSosVerifiedAt;
  return out as T;
}
