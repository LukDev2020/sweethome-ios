import * as admin from "firebase-admin";
import * as crypto from "crypto";
import { Lang, userLang } from "./locale";
import type { VoiceReservation } from "./fairUse";
import { twilioConfig, missingTwilioParams, reportMissingConfig } from "../config/params";
import { isSyntheticUid, recordSyntheticDelivery } from "./synthetic";
import {
  TWILIO_CLIENT_OPTIONS, classifyTwilioError, describeTwilioError, isAmbiguousTwilioError, TransientSendError,
} from "./twilioErrors";
import { findRecentCall, findRecentCalls } from "./twilioLookup";

const db = admin.firestore();

// Twilio client — initialized lazily from the TWILIO_* params (config/params.ts)
let twilioClient: ReturnType<typeof createTwilioClient> | null = null;

function createTwilioClient() {
  const cfg = twilioConfig();
  const missing = missingTwilioParams("voice", cfg);
  if (missing.length > 0) {
    reportMissingConfig("SOS voice calls", missing, "Guardians get a push reminder instead of each call.");
    return null;
  }
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const twilio = require("twilio");
  // Retries 429s itself; a 10 s timeout so one slow request never holds up an SOS
  return twilio(cfg.accountSid, cfg.authToken, { ...TWILIO_CLIENT_OPTIONS });
}

function getClient() {
  if (!twilioClient) {
    twilioClient = createTwilioClient();
  }
  return twilioClient;
}

/** Test hook. */
export function __setTwilioClientForTests(client: unknown) {
  twilioClient = client as ReturnType<typeof createTwilioClient>;
}

/**
 * Public base URL of the `api` HTTPS function, e.g.
 * https://us-central1-<project>.cloudfunctions.net/api — Twilio must call back
 * through the function name prefix and region, and signatures are computed over
 * this exact URL. Override with PUBLIC_API_BASE_URL (custom domain / hosting rewrite).
 */
export function publicApiBaseUrl(): string {
  if (process.env.PUBLIC_API_BASE_URL) return process.env.PUBLIC_API_BASE_URL.replace(/\/$/, "");
  const project = process.env.GCLOUD_PROJECT || process.env.GCP_PROJECT || "sweethome-b4e82";
  const region = process.env.FUNCTION_REGION || "us-central1";
  return `https://${region}-${project}.cloudfunctions.net/api`;
}

/**
 * Base URL for links people open in a browser (evidence share, incident-report
 * verification). Set PUBLIC_LINK_BASE_URL to the Hong Kong relay
 * (https://api.<domain>, docs/ops/CHINA-RELAY.md) so the links also open on
 * mainland-China networks; empty = publicApiBaseUrl().
 * Twilio webhooks deliberately stay on publicApiBaseUrl() (Google directly):
 * Twilio is in the US, and SOS calls must not depend on the relay being up.
 */
export function publicLinkBaseUrl(): string {
  const v = process.env.PUBLIC_LINK_BASE_URL?.trim();
  return v ? v.replace(/\/$/, "") : publicApiBaseUrl();
}

/**
 * Verify X-Twilio-Signature: base64(HMAC-SHA1(authToken, url + sorted(key+value))).
 * `path` is the request path *inside* the api function (req.originalUrl).
 */
export function verifyTwilioSignature(
  signature: string | undefined,
  path: string,
  params: Record<string, unknown>,
  authToken = twilioConfig().authToken
): boolean {
  if (process.env.FUNCTIONS_EMULATOR === "true") return true;
  if (!authToken || !signature) return false;
  const url = publicApiBaseUrl() + path;
  const data = url + Object.keys(params).sort().map((k) => k + String(params[k] ?? "")).join("");
  const expected = crypto.createHmac("sha1", authToken).update(Buffer.from(data, "utf-8")).digest("base64");
  const a = Buffer.from(signature, "utf-8");
  const b = Buffer.from(expected, "utf-8");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/**
 * Get the emergency number based on country code.
 */
function getEmergencyNumber(countryCode: string): string {
  // Same table as the iOS app (RegionalEmergencyInfo): ambulance first.
  const map: Record<string, string> = {
    US: "911", CA: "911", HK: "999", MO: "999", TW: "119", SG: "995", AU: "000", NZ: "111",
    MY: "999", TH: "1669", PH: "911", JP: "119",
    CN: "120", GB: "999", FR: "15", DE: "112", KR: "119", UA: "112",
  };
  return map[countryCode.toUpperCase()] || "112"; // 112 works from most mobile phones
}

/**
 * Twilio <Say> language for the guardian's app language.
 */
function getTwimlLanguage(lang: Lang): string {
  return { en: "en-US", zh: "cmn-CN", "zh-Hant": "cmn-TW", fr: "fr-FR", ja: "ja-JP" }[lang];
}

/**
 * Escape a string for safe interpolation into XML/TwiML.
 */
export function escapeXml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

const VOICE_COPY: Record<Lang, {
  intro: (name: string) => string;
  keys: string;
  prompt: string;
  /** What happens if nobody presses 1 — must match the escalation plan. */
  noAnswer: (isLastRound: boolean) => string;
  ack: string;
  invalid: string;
}> = {
  en: {
    intro: (n) => `Beaconify emergency. ${n}, who you look after, is calling for help. Please open the Beaconify app now.`,
    keys: "Press 1 if you are handling it. This stops the automatic calls and tells the rest of the family. Press 2 to hear this again.",
    prompt: "Please press a key.",
    noAnswer: (last) => last
      ? "No response received. Your family has also been sent a link with the latest location."
      : "No response received. We will call again in about two minutes until someone responds.",
    ack: "Thank you. The others have been told you are handling it, and the automatic calls have stopped. Please open the app to see the location.",
    invalid: "Invalid key.",
  },
  zh: {
    intro: (n) => `守灯紧急通知。您守护的${n}正在求助。请立即打开守灯应用查看详情。`,
    keys: "按 1 表示由您处理，系统将停止自动呼叫并通知其他家人。按 2 重听此消息。",
    prompt: "请按键。",
    noAnswer: (last) => last
      ? "未收到回应。家人已收到包含最新位置的链接短信。"
      : "未收到回应。约两分钟后系统将再次拨打，直到有人回应。",
    ack: "谢谢。已通知其他家人由您处理，自动呼叫已停止。请打开应用查看位置。",
    invalid: "无效按键。",
  },
  "zh-Hant": {
    intro: (n) => `守燈緊急通知。您守護的${n}正在求助。請立即開啟守燈應用檢視詳情。`,
    keys: "按 1 表示由您處理，系統將停止自動呼叫並通知其他家人。按 2 重聽此訊息。",
    prompt: "請按鍵。",
    noAnswer: (last) => last
      ? "未收到回應。家人已收到包含最新位置的連結簡訊。"
      : "未收到回應。約兩分鐘後系統將再次撥打，直到有人回應。",
    ack: "謝謝。已通知其他家人由您處理，自動呼叫已停止。請開啟應用檢視位置。",
    invalid: "無效按鍵。",
  },
  fr: {
    intro: (n) => `Urgence Beaconify. ${n}, que vous protégez, demande de l'aide. Ouvrez l'application Beaconify maintenant.`,
    keys: "Appuyez sur 1 si vous vous en occupez. Les appels automatiques s'arrêteront et le reste de la famille sera prévenu. Appuyez sur 2 pour réécouter.",
    prompt: "Veuillez appuyer sur une touche.",
    noAnswer: (last) => last
      ? "Aucune réponse. Votre famille a aussi reçu un lien avec la dernière position."
      : "Aucune réponse. Nous rappellerons dans environ deux minutes jusqu'à ce que quelqu'un réponde.",
    ack: "Merci. Les autres ont été prévenus que vous vous en occupez et les appels automatiques sont arrêtés. Ouvrez l'application pour voir la position.",
    invalid: "Touche invalide.",
  },
  ja: {
    intro: (n) => `Beaconify緊急通知です。あなたが見守っている${n}さんが助けを求めています。今すぐBeaconifyアプリを開いてください。`,
    keys: "対応できる場合は1を押してください。自動発信が停止し、ほかのご家族にお知らせします。もう一度聞く場合は2を押してください。",
    prompt: "番号を押してください。",
    noAnswer: (last) => last
      ? "応答がありませんでした。ご家族には最新の位置情報へのリンクも送信済みです。"
      : "応答がありませんでした。どなたかが応答するまで、約2分後に再度おかけします。",
    ack: "ありがとうございます。あなたが対応することをほかのご家族にお知らせし、自動発信を停止しました。アプリを開いて位置情報をご確認ください。",
    invalid: "無効な番号です。",
  },
};

export function buildVoiceTwiml(opts: {
  lang: Lang;
  personName: string;
  isLastRound: boolean;
  gatherUrl: string;
}): string {
  const c = VOICE_COPY[opts.lang];
  const l = escapeXml(getTwimlLanguage(opts.lang));
  return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Say language="${l}">${escapeXml(c.intro(opts.personName))}</Say>
  <Pause length="1"/>
  <Gather numDigits="1" action="${escapeXml(opts.gatherUrl)}" method="POST">
    <Say language="${l}">${escapeXml(c.keys)}</Say>
    <Say language="${l}">${escapeXml(c.prompt)}</Say>
  </Gather>
  <Say language="${l}">${escapeXml(c.noAnswer(opts.isLastRound))}</Say>
</Response>`;
}

export function voiceReplyTwiml(lang: Lang, kind: "ack" | "invalid"): string {
  const c = VOICE_COPY[lang];
  return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Say language="${escapeXml(getTwimlLanguage(lang))}">${escapeXml(kind === "ack" ? c.ack : c.invalid)}</Say>
</Response>`;
}

// ---------------------------------------------------------------------------
// Placing a call
// ---------------------------------------------------------------------------
//
// voice_calls/{token}: written BEFORE dialling, with a random token that is also in
// the call's <Gather> action and status-callback URLs (`?vc=<token>`). Whatever
// happens to the create request (timeout, crash right after), every call Twilio
// actually places carries the token back in its callbacks and maps to exactly this
// SOS and guardian. Twilio signs the full URL, query included, so the signature
// check still covers it.
//
//   status  "dialling"          record written, create request in flight
//           "cancel_requested"  the SOS was acknowledged while dialling: hang up on success
//           "queued" … "completed" / "busy" / … (Twilio's status, from the callback)
//           "unknown"           the create timed out and Twilio could not be asked
//           "not_placed"        Twilio refused, or the create timed out and no call exists
//           "canceled"
//   callSid  Twilio's id once known (from the create answer, the lookup, or the first callback)
//
// Records from before the token (doc id = CallSid, no `token`) are still found by
// their id (callbacks without `?vc`).

/** voice_calls token: "vc_" + 32 hex characters */
export const VOICE_TOKEN_RE = /^vc_[0-9a-f]{32}$/;

export function newVoiceToken(): string {
  return `vc_${crypto.randomBytes(16).toString("hex")}`;
}

/** The voice_calls record a Twilio callback belongs to: by `?vc` token, else (older calls) by CallSid. */
export function voiceCallRef(token: unknown, callSid: unknown): admin.firestore.DocumentReference | null {
  if (typeof token === "string" && VOICE_TOKEN_RE.test(token)) return db.collection("voice_calls").doc(token);
  if (typeof callSid === "string" && /^CA[0-9A-Za-z]{1,64}$/.test(callSid)) return db.collection("voice_calls").doc(callSid);
  return null;
}

/** Twilio's CallSid of a record (older records are keyed by it). */
export function callSidOf(doc: { id: string; data(): admin.firestore.DocumentData | undefined }): string | null {
  const sid = doc.data()?.callSid;
  if (typeof sid === "string" && sid) return sid;
  return doc.id.startsWith("CA") ? doc.id : null;
}

export interface VoiceCallResult {
  /** Twilio's CallSid when the call is known to exist */
  callSid: string | null;
  /**
   * placed      the call exists
   * unknown     the create timed out and Twilio could not be asked: it may ring.
   *             Never retried (a second call would ring twice).
   * not_placed  no call (not configured, no number, refused, or none found after a timeout)
   */
  outcome: "placed" | "unknown" | "not_placed";
  /** voice_calls doc id of this attempt (null when none was written) */
  token: string | null;
}

const NOT_PLACED: VoiceCallResult = { callSid: null, outcome: "not_placed", token: null };

/**
 * Call a guardian as part of the SOS escalation. Returns the CallSid, or null if
 * the call could not be placed (or may have been: see placeVoiceCall).
 */
export async function initiateVoiceCall(
  guardianId: string,
  sosEventId: string,
  protectedPersonName: string,
  opts: VoiceCallOptions = { round: 1, isLastRound: false }
): Promise<string | null> {
  return (await placeVoiceCall(guardianId, sosEventId, protectedPersonName, opts)).callSid;
}

export interface VoiceCallOptions {
  round: number;
  isLastRound: boolean;
  fairUse?: VoiceReservation;
  /** Throw TransientSendError on 429 / 5xx / timeout (a task queue retries) instead of answering not_placed */
  throwOnTransient?: boolean;
  /** The guardian's user document, when the caller already read it */
  recipient?: admin.firestore.DocumentData | null;
  /**
   * An earlier attempt timed out at this time (ms): look for a call it may have
   * placed before dialling again. If Twilio can't be asked, nothing is dialled.
   */
  dedupeSince?: number;
}

/** Whether a call sid already belongs to another SOS / guardian's record. */
async function belongsElsewhere(sid: string, sosEventId: string, guardianId: string): Promise<boolean> {
  const snap = await db.collection("voice_calls").where("callSid", "==", sid).limit(5).get();
  return snap.docs.some((d) => d.data().sosEventId !== sosEventId || d.data().guardianId !== guardianId);
}

export async function placeVoiceCall(
  guardianId: string,
  sosEventId: string,
  protectedPersonName: string,
  opts: VoiceCallOptions = { round: 1, isLastRound: false }
): Promise<VoiceCallResult> {
  // Bot accounts (synthbot-*): never call Twilio. The call is recorded in the
  // bot's inbox and reported as not placed, so the caller releases the
  // fair-use minute and reminds by push (also to the inbox), as when Twilio is down.
  if (isSyntheticUid(guardianId)) {
    await recordSyntheticDelivery(guardianId, {
      channel: "voice", label: `voice_round_${opts.round}`, body: protectedPersonName,
      data: { sosEventId, round: opts.round, isLastRound: opts.isLastRound },
    });
    return NOT_PLACED;
  }
  const client = getClient();
  if (!client) return NOT_PLACED; // not configured — reported once by createTwilioClient

  // One read of the guardian for both the number and the language (or none: passed in)
  const guardian = opts.recipient ?? (await db.collection("users").doc(guardianId).get()).data();
  const phone: string | null = guardian?.phone ?? null;
  if (!phone) {
    console.warn(`[Twilio] No phone number for guardian ${guardianId}`);
    return NOT_PLACED;
  }
  const fromNumber = twilioConfig().voiceFrom;
  if (!fromNumber) return NOT_PLACED;
  const exclude = (sid: string) => belongsElsewhere(sid, sosEventId, guardianId);

  // An earlier attempt timed out: did its call go out after all?
  if (typeof opts.dedupeSince === "number") {
    try {
      const earlier = await findRecentCall(client, { to: phone, from: fromNumber, sinceMs: opts.dedupeSince, exclude });
      if (earlier?.sid) {
        console.log(`[Twilio] Call ${earlier.sid} of an earlier attempt found for guardian ${guardianId}: not dialling again`);
        return { callSid: earlier.sid, outcome: "placed", token: null };
      }
    } catch (error) {
      // Can't tell whether the guardian's phone is already ringing: never ring it twice
      console.error(`[Twilio] Could not check earlier call to ${guardianId}: ${describeTwilioError(error)}; not dialling again`);
      return { callSid: null, outcome: "unknown", token: null };
    }
  }

  const lang = userLang(guardian);
  const base = publicApiBaseUrl();
  const token = newVoiceToken();
  const ref = db.collection("voice_calls").doc(token);
  const twiml = buildVoiceTwiml({
    lang,
    personName: protectedPersonName,
    isLastRound: opts.isLastRound,
    gatherUrl: `${base}/v1/voice-callback?vc=${token}`,
  });

  // The record first: any call Twilio places maps back to this SOS and guardian
  let recorded = true;
  try {
    await ref.set({
      sosEventId,
      guardianId,
      token,
      callSid: null,
      to: phone,
      from: fromNumber,
      lang,
      personName: protectedPersonName,
      round: opts.round,
      isLastRound: opts.isLastRound,
      fairUse: opts.fairUse ?? null, // minute reserved by fair use; settled by the status callback
      createdAt: admin.firestore.Timestamp.now(),
      status: "dialling",
    });
  } catch (error) {
    if (opts.throwOnTransient) throw new TransientSendError("voice", error);
    // Last attempt: ring anyway (keypad 1 then can't be matched; the app button still acknowledges)
    recorded = false;
    console.error(`[Twilio] call record for guardian ${guardianId} not written; dialling anyway:`, error);
  }
  const note = (fields: Record<string, unknown>) => (recorded
    ? ref.update(fields).catch((err) => console.error(`[Twilio] call record ${token} not updated:`, err))
    : Promise.resolve());

  const attemptStart = Date.now();
  let call: { sid: string };
  try {
    call = await client.calls.create({
      twiml,
      to: phone,
      from: fromNumber,
      statusCallback: `${base}/v1/webhooks/twilio/call-status?vc=${token}`,
      statusCallbackEvent: ["ringing", "answered", "completed"],
    });
  } catch (error) {
    const kind = classifyTwilioError(error);
    // Never log the error text itself: Twilio puts the phone number in it
    console.error(`[Twilio] Failed to call ${guardianId} (${kind}): ${describeTwilioError(error)}`);
    if (!isAmbiguousTwilioError(error)) {
      await note({ status: "not_placed" });
      if (kind === "transient" && opts.throwOnTransient) throw new TransientSendError("voice", error);
      return { callSid: null, outcome: "not_placed", token };
    }
    // Timed out: the call may exist. Ask Twilio before anything is retried.
    let found: { sid?: string } | null;
    try {
      found = await findRecentCall(client, { to: phone, from: fromNumber, sinceMs: attemptStart, exclude });
    } catch (lookupError) {
      console.error(`[Twilio] Call to ${guardianId} timed out and Twilio could not be asked ` +
        `(${describeTwilioError(lookupError)}): recorded as unknown, not retried`);
      await note({ status: "unknown" });
      return { callSid: null, outcome: "unknown", token };
    }
    if (found?.sid) {
      console.log(`[Twilio] Call to ${guardianId} timed out but was placed: ${found.sid}`);
      call = { sid: found.sid };
    } else {
      await note({ status: "not_placed" });
      if (opts.throwOnTransient) throw new TransientSendError("voice", error, attemptStart);
      return { callSid: null, outcome: "not_placed", token };
    }
  }

  // Placed: record the CallSid, unless the SOS was acknowledged while we dialled (hang up)
  let cancel = false;
  if (recorded) {
    try {
      cancel = await db.runTransaction(async (t) => {
        const cur = (await t.get(ref)).data();
        const wanted = cur?.status === "cancel_requested";
        t.update(ref, { callSid: call.sid, status: wanted ? "canceled" : (cur?.status === "dialling" ? "queued" : cur?.status ?? "queued") });
        return wanted;
      });
    } catch (error) {
      // The call is ringing: report it placed even if its record could not be updated
      // (its callbacks still find the record by token)
      console.error(`[Twilio] Call ${call.sid} placed but not recorded:`, error);
    }
  }
  if (cancel) await hangUp(client, call.sid);
  console.log(`[Twilio] Call ${call.sid} placed to guardian ${guardianId} (round ${opts.round})`);
  return { callSid: call.sid, outcome: "placed", token: recorded ? token : null };
}

async function hangUp(client: NonNullable<ReturnType<typeof getClient>>, sid: string): Promise<boolean> {
  try {
    await client.calls(sid).update({ status: "canceled" });
    return true;
  } catch (error) {
    // 21220: the call already moved on (answered / ended) — nothing to cancel
    console.warn(`[Twilio] cancel of call ${sid} failed: ${describeTwilioError(error)}`);
    return false;
  }
}

/** Call states Twilio can still cancel (an answered call is left alone: that guardian is listening). */
const CANCELLABLE_CALL_STATES = new Set(["queued", "initiated", "ringing"]);
/** Records whose call may exist without us knowing its sid */
const UNSURE_STATES = new Set(["dialling", "cancel_requested", "unknown"]);

/**
 * The SOS was acknowledged, resolved or cancelled: stop its calls that have not been
 * answered yet (`calls(sid).update({ status: "canceled" })`). A call still being
 * dialled is flagged so it is hung up the moment Twilio answers the create; one whose
 * create timed out is looked up at Twilio (to / from / since the attempt) and hung
 * up too. Never throws. Returns how many calls were cancelled.
 */
export async function cancelActiveCalls(sosEventId: string): Promise<number> {
  try {
    const snap = await db.collection("voice_calls").where("sosEventId", "==", sosEventId).get();
    const relevant = snap.docs.filter((d) => {
      const status = String(d.data().status ?? "queued");
      return !isSyntheticUid(d.data().guardianId) && (CANCELLABLE_CALL_STATES.has(status) || UNSURE_STATES.has(status));
    });
    if (relevant.length === 0) return 0;
    const client = getClient();
    if (!client) return 0;
    const done = new Set<string>();
    const results = await Promise.all(relevant.map(async (d) => {
      const data = d.data();
      const status = String(data.status ?? "queued");
      const sid = callSidOf(d);
      if (sid && CANCELLABLE_CALL_STATES.has(status)) {
        if (done.has(sid)) return 0;
        done.add(sid);
        if (!(await hangUp(client, sid))) return 0;
        await d.ref.update({ status: "canceled", canceledAt: admin.firestore.Timestamp.now() }).catch(() => undefined);
        return 1;
      }
      if (!UNSURE_STATES.has(status)) return 0;
      // Still dialling: hang up as soon as the create answers (placeVoiceCall checks this flag)
      if (status === "dialling") {
        await db.runTransaction(async (t) => {
          if ((await t.get(d.ref)).data()?.status === "dialling") t.update(d.ref, { status: "cancel_requested" });
        }).catch(() => undefined);
      }
      // A call whose sid we never learned (timeout): find it at Twilio
      if (sid || typeof data.to !== "string" || typeof data.from !== "string") return 0;
      const since = (data.createdAt as { toMillis?: () => number } | undefined)?.toMillis?.() ?? Date.now() - 10 * 60_000;
      let n = 0;
      try {
        const calls = await findRecentCalls(client, {
          to: data.to, from: data.from, sinceMs: since,
          exclude: (s) => belongsElsewhere(s, sosEventId, String(data.guardianId)),
        });
        for (const c of calls) {
          if (!c.sid || done.has(c.sid) || !CANCELLABLE_CALL_STATES.has(String(c.status ?? ""))) continue;
          done.add(c.sid);
          if (await hangUp(client, c.sid)) n++;
        }
        if (n > 0) await d.ref.update({ status: "canceled", canceledAt: admin.firestore.Timestamp.now() }).catch(() => undefined);
      } catch (error) {
        console.warn(`[Twilio] lookup of unconfirmed call ${d.id} failed: ${describeTwilioError(error)}`);
      }
      return n;
    }));
    const n = results.reduce((a, b) => a + b, 0);
    if (n > 0) console.log(`[Twilio] cancelled ${n} unanswered call(s) of SOS ${sosEventId}`);
    return n;
  } catch (error) {
    console.error(`[Twilio] cancelling calls of SOS ${sosEventId} failed:`, error);
    return 0;
  }
}

/**
 * Cancel one call (placed just as the SOS was acknowledged). `recordId`: its
 * voice_calls doc (token), when known. Never throws.
 */
export async function cancelCall(callSid: string, recordId?: string | null): Promise<boolean> {
  const client = getClient();
  if (!client) return false;
  if (!(await hangUp(client, callSid))) return false;
  await db.collection("voice_calls").doc(recordId || callSid)
    .update({ status: "canceled", canceledAt: admin.firestore.Timestamp.now() })
    .catch(() => undefined);
  return true;
}

export { getEmergencyNumber, getTwimlLanguage };
