import { Router, Request, Response } from "express";
import { acknowledgeSOS } from "../services/escalation";
import {
  buildVoiceTwiml, publicApiBaseUrl, verifyTwilioSignature, voiceReplyTwiml, voiceCallRef, VOICE_TOKEN_RE,
} from "../services/twilio";
import { normalizeLocale, Lang } from "../services/locale";
import { createRateLimiter, RATE_LIMITS } from "../middleware/rateLimit";

/**
 * Public Twilio voice endpoints (no app auth — Twilio signs every request).
 *   POST /v1/voice-callback  keypad result from the escalation call's <Gather>
 *   POST /v1/voice-replay    replays the message (digit 2)
 * The call is matched to its voice_calls record by the `?vc=<token>` the call was
 * placed with (written before dialling, so even a call whose create request timed
 * out maps back), or — calls placed before the token existed — by CallSid. "1"
 * acknowledges exactly that SOS for that guardian.
 */
const router = Router();
// Per route (never router.use): this router is mounted at bare /v1. Counted per
// call (CallSid), and only for requests Twilio really signed; unsigned ones go
// straight to the handler's 403 without touching the limiter.
const callLimit = createRateLimiter(RATE_LIMITS.webhook, (req) => `call:${String(req.body?.CallSid ?? "none")}`);
const limit = (req: Request, res: Response, next: () => void) => (signed(req) ? callLimit(req, res, next) : next());

/** `?vc=<token>` of this request, to carry on to the next URL of the same call */
function tokenQuery(req: Request): string {
  const vc = req.query.vc;
  return typeof vc === "string" && VOICE_TOKEN_RE.test(vc) ? `?vc=${vc}` : "";
}

/** The call's voice_calls record (by token, else CallSid); fills in the CallSid if the record lacks it */
async function lookUpCall(req: Request): Promise<FirebaseFirestore.DocumentSnapshot | null> {
  const callSid = req.body?.CallSid;
  const ref = voiceCallRef(req.query.vc, callSid);
  if (!ref) return null;
  const doc = await ref.get();
  if (doc.exists && !doc.data()?.callSid && typeof callSid === "string" && callSid && ref.id !== callSid) {
    await ref.update({ callSid }).catch((err) => console.warn("[Voice] CallSid not recorded:", err));
  }
  return doc;
}

function twiml(res: Response, xml: string) {
  res.set("Content-Type", "text/xml");
  res.send(xml);
}

function signed(req: Request): boolean {
  return verifyTwilioSignature(
    req.headers["x-twilio-signature"] as string | undefined,
    req.originalUrl,
    (req.body ?? {}) as Record<string, unknown>
  );
}

/**
 * The signature is checked first: it costs no Firestore write, so unsigned traffic
 * never touches (or exhausts) the rate-limit bucket real Twilio callbacks share.
 */
function requireSignature(label: string) {
  return (req: Request, res: Response, next: () => void) => {
    if (!signed(req)) {
      console.warn(`[${label}] Rejected request with invalid Twilio signature`);
      res.status(403).send("Forbidden");
      return;
    }
    next();
  };
}

router.post("/voice-callback", requireSignature("VoiceCallback"), limit, async (req: Request, res: Response) => {
  const { Digits, CallSid } = req.body ?? {};
  let callDoc: FirebaseFirestore.DocumentSnapshot | null = null;
  try {
    callDoc = await lookUpCall(req);
  } catch (err) {
    // Still answer Twilio; a guardian pressing 1 must never meet silence
    console.error("[VoiceCallback] call lookup failed:", err);
  }
  const call = callDoc?.exists ? callDoc.data()! : null;
  const lang: Lang = normalizeLocale(call?.lang) ?? normalizeLocale(req.query.lang) ?? "zh";

  if (!call) {
    console.warn(`[VoiceCallback] Unknown CallSid ${CallSid}`);
    twiml(res, voiceReplyTwiml(lang, "invalid"));
    return;
  }

  if (Digits === "1") {
    try {
      const r = await acknowledgeSOS(call.sosEventId, call.guardianId, "voice");
      await callDoc!.ref.update({ acknowledged: r.status === "acknowledged", digits: "1" });
      console.log(`[VoiceCallback] ${CallSid}: guardian ${call.guardianId} → ${r.status}`);
    } catch (err) {
      console.error("[VoiceCallback] acknowledge failed:", err);
    }
    twiml(res, voiceReplyTwiml(lang, "ack"));
    return;
  }

  if (Digits === "2") {
    twiml(res, `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Redirect method="POST">${publicApiBaseUrl()}/v1/voice-replay${tokenQuery(req)}</Redirect>
</Response>`);
    return;
  }

  twiml(res, voiceReplyTwiml(lang, "invalid"));
});

router.post("/voice-replay", requireSignature("VoiceReplay"), limit, async (req: Request, res: Response) => {
  let callDoc: FirebaseFirestore.DocumentSnapshot | null = null;
  try {
    callDoc = await lookUpCall(req);
  } catch (err) {
    console.error("[VoiceReplay] call lookup failed:", err);
  }
  const call = callDoc?.exists ? callDoc.data()! : null;
  if (!call) {
    twiml(res, voiceReplyTwiml(normalizeLocale(req.query.lang) ?? "zh", "invalid"));
    return;
  }
  twiml(res, buildVoiceTwiml({
    lang: normalizeLocale(call.lang) ?? "zh",
    personName: call.personName ?? "",
    isLastRound: call.isLastRound === true,
    gatherUrl: `${publicApiBaseUrl()}/v1/voice-callback${tokenQuery(req)}`,
  }));
});

export default router;
