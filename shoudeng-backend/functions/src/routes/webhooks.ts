import { Router, Request, Response } from "express";
import * as admin from "firebase-admin";
import * as functions from "firebase-functions";
import { verifyTwilioSignature, voiceCallRef } from "../services/twilio";
import { settleVoiceCall } from "../services/fairUse";

const router = Router();
const db = admin.firestore();

// --- Twilio Signature Verification ---
// Computed over the public URL (region + /api function prefix), which
// req.headers.host + req.originalUrl does not reproduce inside Cloud Functions.
function verifyTwilio(req: Request): boolean {
  return verifyTwilioSignature(
    req.headers["x-twilio-signature"] as string | undefined,
    req.originalUrl,
    (req.body ?? {}) as Record<string, unknown>
  );
}

/**
 * POST /v1/webhooks/twilio/call-status
 * Twilio call status callback — tracks voice call delivery and duration.
 * Called by Twilio when a call's status changes.
 * Verified via X-Twilio-Signature.
 */
router.post("/twilio/call-status", async (req: Request, res: Response) => {
  if (!verifyTwilio(req)) {
    console.error("[Webhook] Invalid Twilio signature for call-status");
    res.status(403).json({ error: "Invalid signature" });
    return;
  }

  const {
    CallSid,
    CallStatus,    // "queued" | "ringing" | "in-progress" | "completed" | "busy" | "failed" | "no-answer"
    CallDuration,
    To,
    From,
  } = req.body;

  console.log(`[Webhook] Twilio call status: ${CallSid} → ${CallStatus}`);

  try {
    // By the `?vc` token the call was placed with (older calls: by CallSid)
    const callRef = voiceCallRef(req.query.vc, CallSid);
    const call = callRef ? await callRef.get() : null;
    if (!callRef || !call?.exists) {
      res.status(204).send();
      return;
    }
    await callRef.update({
      status: CallStatus, duration: CallDuration ?? null, to: To ?? null, from: From ?? null,
      // A call whose create request timed out learns its sid here
      ...(!call.data()?.callSid && typeof CallSid === "string" && CallSid && { callSid: CallSid }),
    });
    // Fair use: replace the minute reserved for this call with the billed minutes
    await settleVoiceCall(callRef.id, String(CallStatus), Number(CallDuration ?? 0));

    // Mirror onto the SOS escalation log entry for this call
    const sosRef = db.collection("sos_events").doc(call.data()!.sosEventId);
    await db.runTransaction(async (tx) => {
      const sos = await tx.get(sosRef);
      if (!sos.exists) return;
      const log = [...(sos.data()!.escalationLog || [])];
      const idx = log.findIndex((e: { callSid?: string }) => e.callSid === CallSid);
      if (idx < 0) return;
      const now = admin.firestore.Timestamp.now();
      const entry = { ...log[idx] };
      switch (CallStatus) {
        case "ringing": entry.deliveredAt = now; break;
        case "in-progress": entry.readAt = now; break;
        case "completed": entry.respondedAt = now; entry.response = `completed_${CallDuration}s`; break;
        case "busy": case "failed": case "no-answer": entry.response = CallStatus; break;
      }
      log[idx] = entry;
      // Escalation state is owned by services/escalation.ts — only the log changes here
      tx.update(sosRef, { escalationLog: log });
    });

    res.status(204).send();
  } catch (error) {
    console.error("[Webhook] Twilio call status error:", error);
    res.status(500).json({ error: "Failed to process callback" });
  }
});

/**
 * POST /v1/webhooks/twilio/sms-status
 * Twilio SMS delivery status callback.
 * Verified via X-Twilio-Signature.
 */
router.post("/twilio/sms-status", async (req: Request, res: Response) => {
  if (!verifyTwilio(req)) {
    console.error("[Webhook] Invalid Twilio signature for sms-status");
    res.status(403).json({ error: "Invalid signature" });
    return;
  }

  const { MessageSid, MessageStatus, To, ErrorCode } = req.body;

  console.log(`[Webhook] Twilio SMS status: ${MessageSid} → ${MessageStatus}`);

  if (ErrorCode) {
    console.error(`[Webhook] SMS error ${ErrorCode} for ${To}`);
  }

  // Log SMS delivery for monitoring
  try {
    await db.collection("sms_delivery_log").add({
      messageSid: MessageSid,
      status: MessageStatus,
      to: To,
      errorCode: ErrorCode || null,
      timestamp: admin.firestore.Timestamp.now(),
    });
  } catch (error) {
    console.error("[Webhook] Failed to log SMS status:", error);
  }

  res.status(204).send();
});

/**
 * POST /v1/webhooks/apple/subscription
 * Apple App Store Server Notification v2 — alternative webhook endpoint (App Store
 * Connect should point at /v1/payment/apple-webhook). Same handler and the same
 * answers: a payload that fails verification gets 401 (forged) or 503 (Apple's
 * certificate checks unreachable, retry), never a generic 500.
 */
router.post("/apple/subscription", async (req: Request, res: Response) => {
  const { signedPayload } = req.body ?? {};

  if (!signedPayload || typeof signedPayload !== "string") {
    res.status(400).json({ error: "signedPayload is required" });
    return;
  }

  // Loaded on first use: the Apple verification library is only needed here
  let payment: typeof import("../services/payment") | undefined;
  try {
    payment = await import("../services/payment");
    const result = await payment.handleAppleNotification(signedPayload);
    res.json({ success: true, outcome: result.outcome });
  } catch (error) {
    if (payment && error instanceof payment.AppleVerificationError) {
      res.status(error.retryable ? 503 : 401).json({ error: "Notification could not be verified" });
      return;
    }
    console.error("[Webhook] Apple subscription error:", error);
    res.status(500).json({ error: "Webhook processing failed" });
  }
});

export default router;
