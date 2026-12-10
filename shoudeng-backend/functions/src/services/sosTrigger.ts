import * as admin from "firebase-admin";
import { v4 as uuidv4 } from "uuid";
import { initialEscalationFields } from "./escalation";
import { hasOpenContactTexts } from "./escalationStore";
import { vehicleExitForSOS } from "./autoTrips";
import { syntheticTag } from "./synthetic";
import { markActiveSos } from "./telemetryState";
import { GUARDIANS_ONLY, SILENT_TRIGGER_METHODS } from "./timelinePrivacy";
import { cleanBatteryLevel } from "./deviceFields";
import { RateLimitConfig, rateLimitRef, storedCount, countWrite } from "../middleware/rateLimit";

// ---------------------------------------------------------------------------
// Creating an SOS
// ---------------------------------------------------------------------------
//
// One path for every SOS: the phone (POST /v1/sos/trigger) and the server's own
// fallbacks (a fall nobody answered — safetyEvents.ts). While an SOS is open a new
// trigger joins it instead of starting a second one, and the device-side ids are
// remembered, so a phone and the server firing for the same fall end up as one SOS.
// onSOSCreated starts the escalation to guardians.

export const CLIENT_ID_RE = /^[A-Za-z0-9-]{8,64}$/;

/**
 * Every trigger method the app (SOSTriggerMethod in Events.swift) or the server sends.
 * Anything else is stored as "other" (the raw text kept in triggerMethodRaw): an SOS
 * never fails because of an unknown method.
 */
export const SOS_TRIGGER_METHODS = [
  "longPress", "watchQuickAction", "bluetoothButton", "duressPassword", "fallDetection",
  "voiceWakeWord", "audioDistress", "voiceCommand", "widgetTap", "deadManSwitch", "crashReport",
  // Silent: nothing shows on the person's phone (see SILENT_TRIGGER_METHODS)
  "lockScreenSilent", "disguiseReveal", "fakeCall",
  "other",
] as const;
export type SOSTriggerMethod = typeof SOS_TRIGGER_METHODS[number];

/** The method as stored: a known one, "longPress" when none was sent, else "other" */
export function cleanTriggerMethod(v: unknown): { method: SOSTriggerMethod; raw: string | null } {
  if (v === undefined || v === null || v === "") return { method: "longPress", raw: null };
  if (typeof v === "string" && (SOS_TRIGGER_METHODS as readonly string[]).includes(v)) {
    return { method: v as SOSTriggerMethod, raw: null };
  }
  return { method: "other", raw: typeof v === "string" ? v.slice(0, 40) : String(v).slice(0, 40) };
}

/**
 * The phone's own time of the press: a Timestamp when it is an ISO time with a zone
 * (Z or ±hh:mm), else null. The raw text is kept beside it either way.
 */
export function parseClientTriggeredAt(v: unknown): { at: admin.firestore.Timestamp | null; raw: string | null } {
  if (typeof v !== "string" || !v) return { at: null, raw: null };
  const raw = v.slice(0, 40);
  const zoned = /(Z|[+-]\d{2}:?\d{2})$/i.test(raw);
  const ms = zoned ? Date.parse(raw) : NaN;
  return { at: Number.isFinite(ms) ? admin.firestore.Timestamp.fromMillis(ms) : null, raw };
}

/** An open SOS older than this no longer absorbs a new press */
export const SOS_JOIN_WINDOW_MS = 30 * 60 * 1000;

/**
 * Whether an open SOS is finished in all but name: its escalation ran out (or
 * there was nobody to escalate to), or it is older than the join window.
 * A new trigger then starts a fresh SOS instead of silently joining this one.
 * An SOS without guardians whose emergency-contact texts are still going out is
 * not finished: a second press joins it (closing it would cost nothing — the
 * texts are sent anyway, see escalationDelivery — but texting every contact a
 * second time for the same emergency helps nobody).
 */
export function isStaleSOS(data: admin.firestore.DocumentData, nowMs: number): boolean {
  if (data.escalationState === "exhausted") return true;
  if (data.escalationState === "no_guardians" && !hasOpenContactTexts(data)) return true;
  const at = data.triggeredAt as { toMillis?: () => number } | undefined;
  const triggeredMs = at && typeof at.toMillis === "function" ? at.toMillis() : nowMs;
  return nowMs - triggeredMs > SOS_JOIN_WINDOW_MS;
}

export interface SOSTriggerInput {
  personId: string;
  triggerMethod?: unknown;
  latitude?: unknown;
  longitude?: unknown;
  batteryLevel?: unknown;
  clientSOSId?: unknown;
  clientTriggeredAt?: unknown;
  /** Where the person last got out of a vehicle (automatic trips), sent by the phone */
  lastVehicleExit?: unknown;
  /** Nothing about it shows on the person's phone (lock-screen silent SOS) */
  silent?: boolean;
  /**
   * Raised by the server on the person's behalf (a fall nobody answered, the dead-man
   * timer, a duress answer to a safety check): never joins an SOS a guardian already
   * acknowledged (see createSOSEvent).
   */
  serverRaised?: boolean;
  /**
   * Count a NEW SOS against this limit (the phone's POST /v1/sos/trigger:
   * RATE_LIMITS.sosTrigger, keyed by the person). Checked inside the trigger's
   * transaction after the join check: joining the open SOS never counts. Past it the
   * SOS is still created (marked `triggerLimited`), never refused.
   */
  rateLimit?: RateLimitConfig;
}

/** A guardian said "I've got it": the escalation stopped, nobody is being alerted. */
export const isAcknowledgedSOS = (data: admin.firestore.DocumentData): boolean =>
  data.escalationState === "frozen" || !!data.acknowledgedBy;

export interface SOSTriggerResult {
  sosEventId: string;
  escalationState: string;
  /** false when an SOS was already open and this trigger joined it */
  created: boolean;
}

export async function createSOSEvent(input: SOSTriggerInput): Promise<SOSTriggerResult> {
  const db = admin.firestore();
  const { personId, triggerMethod, latitude, longitude, batteryLevel, clientSOSId, clientTriggeredAt } = input;
  const clientId = typeof clientSOSId === "string" && CLIENT_ID_RE.test(clientSOSId) ? clientSOSId : null;
  const { method, raw: methodRaw } = cleanTriggerMethod(triggerMethod);
  // Silent when the phone says so, or by its method (an older app sends only one of them)
  const silent = input.silent === true || SILENT_TRIGGER_METHODS.includes(method);
  const clientAt = parseClientTriggeredAt(clientTriggeredAt);
  const sosId = uuidv4();
  const now = admin.firestore.Timestamp.now();
  // Outside the transaction; never throws (an SOS must not fail because of it)
  const lastVehicleExit = await vehicleExitForSOS(personId, input.lastVehicleExit, now.toMillis());

  const limit = input.rateLimit;
  const limitRef = limit ? rateLimitRef(limit, `uid:${personId}`, now.toMillis()) : null;

  const existing = await db.runTransaction(async (tx) => {
    const active = await tx.get(
      db.collection("sos_events")
        .where("protectedPersonId", "==", personId)
        .where("resolvedAt", "==", null)
        .limit(1)
    );
    if (!active.empty) {
      const doc = active.docs[0];
      const data = doc.data();
      const sameTrigger = clientId !== null && Array.isArray(data.clientSOSIds) && data.clientSOSIds.includes(clientId);
      // A new emergency the server detected (a fall, the dead-man timer, duress) about
      // an SOS a guardian acknowledged but nobody closed: joining it would alert nobody
      // (its escalation is frozen), so it starts a fresh SOS that alerts everyone again
      const reAlert = input.serverRaised === true && !sameTrigger && isAcknowledgedSOS(data);
      if (sameTrigger || (!reAlert && !isStaleSOS(data, now.toMillis()))) {
        // Remember this device-side id too, so a later resolve sent with it maps here
        // A new press (not a replay of the same one): note when, so a cancel already
        // on its way doesn't close the SOS this press now relies on (routes/sos.ts)
        if (!sameTrigger) {
          tx.update(doc.ref, {
            ...(clientId ? { clientSOSIds: admin.firestore.FieldValue.arrayUnion(clientId) } : {}),
            lastJoinAt: admin.firestore.Timestamp.now(),
          });
        }
        return { sosEventId: doc.id, escalationState: data.escalationState as string };
      }
    }
    // A new SOS: only now does the limit apply (read before any write). Check, then
    // count, in this same transaction. Past the limit the SOS is STILL created and its
    // guardians still get every push — a real emergency is never refused. It only loses
    // the paid safety floor (the forced first fallback text and first call per guardian,
    // see escalationDelivery.ts), which is what a trigger→cancel loop would burn.
    let triggerLimited = false;
    if (limit && limitRef) {
      if (storedCount(await tx.get(limitRef)) >= limit.maxRequests) {
        triggerLimited = true;
      } else {
        tx.set(limitRef, countWrite(limit, now.toMillis()), { merge: true });
      }
    }
    if (!active.empty) {
      const doc = active.docs[0];
      // An old SOS nobody closed (escalation finished, or a guardian said
      // "I've got it" long ago): a new press is a new emergency and must alert
      // everyone again, so close the old one and fall through to a fresh SOS.
      // Closed by the system (resolvedBy "system"): its emergency-contact texts
      // still waiting in the queue are sent all the same.
      tx.update(doc.ref, {
        resolvedAt: now,
        resolvedBy: "system",
        resolution: "timeout",
        supersededBy: sosId,
        escalationNextStep: null,
        escalationNextAt: null,
        escalationLeaseUntil: null,
      });
    }
    tx.set(db.collection("sos_events").doc(sosId), {
      protectedPersonId: personId,
      triggeredAt: now,
      createdAt: now,
      triggerMethod: method,
      ...(methodRaw !== null ? { triggerMethodRaw: methodRaw } : {}),
      // Nothing about it shows on the person's phone: every push to them about it is
      // content-available only, every timeline entry for the guardians only
      silent,
      latitude: typeof latitude === "number" ? latitude : null,
      longitude: typeof longitude === "number" ? longitude : null,
      accuracy: null,
      batteryLevel: cleanBatteryLevel(batteryLevel),
      resolvedAt: null,
      resolvedBy: null,
      resolution: null,
      acknowledgedBy: null,
      clientSOSIds: clientId ? [clientId] : [],
      clientTriggeredAt: clientAt.at,
      clientTriggeredAtRaw: clientAt.raw,
      lastVehicleExit,
      // Past the per-hour limit: pushes as usual, no forced paid text/call (see above)
      ...(triggerLimited ? { triggerLimited: true } : {}),
      ...initialEscalationFields(now),
      ...syntheticTag(personId),
    });
    return null;
  });

  // "I've crashed — hurt": the crash report may have reached the server first
  const linkCrash = async (sosEventId: string) => {
    if (method !== "crashReport" || !clientId) return;
    const crash = db.collection("safety_events").doc(`${personId}_${clientId}`);
    try {
      const snap = await crash.get();
      if (snap.exists && !snap.data()?.sosEventId) await crash.update({ sosEventId });
    } catch (error) {
      console.warn("[SOS] crash report link failed:", (error as Error).message);
    }
  };

  if (existing) {
    await linkCrash(existing.sosEventId);
    return { ...existing, created: false };
  }
  await linkCrash(sosId);
  // The next location report follows this SOS at once (the sos_events trigger also
  // sets it, with a lag). Non-fatal: markActiveSos catches and logs, never throws.
  await markActiveSos(personId, sosId);

  // Informational, outside the transaction
  await db.collection("timeline_entries").add({
    userId: personId,
    timestamp: now,
    type: "sosTriggered",
    description: `SOS triggered (${method})`,
    detail: null,
    // Structured: the app words it in the reader's language
    params: { method, ...(silent ? { silent: "true" } : {}) },
    // A silent / duress SOS shows nothing on the person's phone: neither does its entry
    ...(silent ? { audience: GUARDIANS_ONLY } : {}),
    ...syntheticTag(personId),
  });
  return { sosEventId: sosId, escalationState: "initiated", created: true };
}
