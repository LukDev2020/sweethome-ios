import { localeFromPhone, normalizeLocale } from "./locale";
import * as admin from "firebase-admin";
import { twilioConfig, missingTwilioParams, reportMissingConfig, TWILIO_SMS_FROM } from "../config/params";
import { messagingServiceSid } from "../config/sosParams";
import { isSyntheticUid, recordSyntheticDelivery } from "./synthetic";
import {
  TWILIO_CLIENT_OPTIONS, classifyTwilioError, describeTwilioError, isAmbiguousTwilioError, TransientSendError,
} from "./twilioErrors";
import { findRecentMessage } from "./twilioLookup";

const db = admin.firestore();

// Per-locale SMS templates
const smsStrings: Record<string, {
  sosBody: (name: string, url?: string) => string;
  /** To an emergency contact who is not an app user (no guardians set up). */
  contactSosBody: (name: string, url?: string) => string;
  checkinBody: (name: string) => string;
  verifyBody: (code: string) => string;
}> = {
  zh: {
    sosBody: (name, url) => url
      ? `【守灯紧急通知】${name}正在求助！请立即查看详情：${url}`
      : `【守灯紧急通知】${name}正在求助！请立即打开守灯应用查看。`,
    contactSosBody: (name, url) => `【守灯紧急通知】${name}将您设为紧急联系人，现在正在求助。${url ? "最新位置：" + url + "。" : ""}如无法联系上本人，请拨打当地紧急电话。`,
    checkinBody: (name) => `【守灯提醒】${name}今天尚未报平安，请关注。`,
    verifyBody: (code) => `【守灯】您的验证码是 ${code}，5 分钟内有效。`,
  },
  "zh-Hant": {
    sosBody: (name, url) => url
      ? `【守燈緊急通知】${name}正在求助！請立即檢視詳情：${url}`
      : `【守燈緊急通知】${name}正在求助！請立即開啟守燈應用檢視。`,
    contactSosBody: (name, url) => `【守燈緊急通知】${name}將您設為緊急聯絡人，現在正在求助。${url ? "最新位置：" + url + "。" : ""}如無法聯絡上本人，請撥打當地緊急電話。`,
    checkinBody: (name) => `【守燈提醒】${name}今天尚未報平安，請關注。`,
    verifyBody: (code) => `【守燈】您的驗證碼是 ${code}，5 分鐘內有效。`,
  },
  en: {
    sosBody: (name, url) => url
      ? `[Beaconify SOS] ${name} is calling for help! View details: ${url}`
      : `[Beaconify SOS] ${name} is calling for help! Open the Beaconify app now.`,
    contactSosBody: (name, url) => `[Beaconify SOS] ${name} listed you as an emergency contact and is calling for help now.${url ? " Latest location: " + url + "." : ""} If you can't reach them, call local emergency services.`,
    checkinBody: (name) => `[Beaconify] ${name} hasn't checked in today. Please follow up.`,
    verifyBody: (code) => `[Beaconify] Your verification code is ${code}. Valid for 5 minutes.`,
  },
  fr: {
    sosBody: (name, url) => url
      ? `[Beaconify SOS] ${name} demande de l'aide ! Voir les détails : ${url}`
      : `[Beaconify SOS] ${name} demande de l'aide ! Ouvrez l'application Beaconify maintenant.`,
    contactSosBody: (name, url) => `[Beaconify SOS] ${name} vous a désigné(e) comme contact d'urgence et demande de l'aide.${url ? " Dernière position : " + url + "." : ""} Si vous ne pouvez pas le/la joindre, appelez les secours.`,
    checkinBody: (name) => `[Beaconify] ${name} n'a pas donné signe de vie aujourd'hui.`,
    verifyBody: (code) => `[Beaconify] Votre code de vérification est ${code}. Valide 5 minutes.`,
  },
  ja: {
    sosBody: (name, url) => url
      ? `【Beaconify SOS】${name}さんが助けを求めています。詳細をすぐにご確認ください：${url}`
      : `【Beaconify SOS】${name}さんが助けを求めています。今すぐBeaconifyアプリを開いてご確認ください。`,
    contactSosBody: (name, url) => `【Beaconify SOS】${name}さんがあなたを緊急連絡先に登録しており、現在助けを求めています。${url ? "最新の位置情報：" + url + " " : ""}ご本人と連絡が取れない場合は、現地の緊急通報番号（日本国内は救急119・警察110）に連絡してください。`,
    checkinBody: (name) => `【Beaconify】${name}さんから今日の無事報告がまだありません。ご確認をお願いします。`,
    verifyBody: (code) => `【Beaconify】認証コードは ${code} です。有効期限は5分間です。`,
  },
};

function getSmsStrings(locale: string) {
  // normalizeLocale keeps "zh-Hant" (Hong Kong, Macao, Taiwan) apart from "zh".
  const lang = normalizeLocale(locale) ?? "zh";
  return smsStrings[lang] || smsStrings.zh;
}

// Twilio client for SMS — initialized lazily from the TWILIO_* params (config/params.ts)
let twilioClient: ReturnType<typeof createClient> | null = null;

function createClient() {
  const cfg = twilioConfig();
  // With a Messaging Service the sender comes from its number pool: no from-number needed
  const missing = missingTwilioParams("sms", cfg)
    .filter((m) => !(messagingServiceSid() && m.includes(TWILIO_SMS_FROM.name)));
  if (missing.length > 0) {
    reportMissingConfig("SMS", missing, "SOS reaches guardians by push only; emergency contacts get no text.");
    return null;
  }
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const twilio = require("twilio");
  // Retries 429s itself; a 10 s timeout so one slow request never holds up an SOS
  return twilio(cfg.accountSid, cfg.authToken, { ...TWILIO_CLIENT_OPTIONS });
}

/** Who an SMS is sent from: the Messaging Service when configured, else the from-number. */
function senderFields(): { messagingServiceSid: string } | { from: string } | null {
  const service = messagingServiceSid();
  if (service) return { messagingServiceSid: service };
  const from = twilioConfig().smsFrom;
  return from ? { from } : null;
}

export interface SmsSendOptions {
  /**
   * Throw TransientSendError when Twilio is busy or unreachable (429, 5xx, timeout)
   * instead of answering false, so a task queue can retry. Permanent failures (invalid
   * number, unsubscribed…) still answer false: retrying them is pointless.
   */
  throwOnTransient?: boolean;
  /**
   * An earlier attempt of this text timed out at this time (ms): first look for a
   * text it may have sent (same number, same words, since then) and count that as
   * sent. If Twilio can't be asked, the text is retried later (throwOnTransient) —
   * or, on the very last attempt, sent anyway (a text twice beats none).
   */
  dedupeSince?: number;
}

/** Create one message. true = accepted by Twilio. */
async function createMessage(
  client: NonNullable<ReturnType<typeof createClient>>, to: string, body: string, label: string, opts: SmsSendOptions = {},
): Promise<boolean> {
  const sender = senderFields();
  if (!sender) return false;
  if (typeof opts.dedupeSince === "number") {
    try {
      const earlier = await findRecentMessage(client, { to, sender, sinceMs: opts.dedupeSince, body });
      if (earlier) {
        console.log(`[SMS] ${label}: sent by an earlier attempt (${earlier.sid ?? "-"}), not sent again`);
        return true;
      }
    } catch (error) {
      console.error(`[SMS] ${label}: could not check an earlier attempt (${describeTwilioError(error)})`);
      // Retry only after the same check; with no retry left, send (twice beats never)
      if (opts.throwOnTransient) throw new TransientSendError("sms", error, opts.dedupeSince);
    }
  }
  const attemptStart = Date.now();
  try {
    const message = await client.messages.create({ body, to, ...sender });
    console.log(`[SMS] ${label} sent: ${message?.sid ?? "-"}`);
    return true;
  } catch (error) {
    const kind = classifyTwilioError(error);
    // Never log the error text itself: Twilio puts the phone number in it
    console.error(`[SMS] ${label} failed (${kind}): ${describeTwilioError(error)}`);
    if (isAmbiguousTwilioError(error)) {
      // Timed out: Twilio may have taken it. Look before anything is retried.
      try {
        const found = await findRecentMessage(client, { to, sender, sinceMs: attemptStart, body });
        if (found) {
          console.log(`[SMS] ${label} timed out but was sent: ${found.sid ?? "-"}`);
          return true;
        }
      } catch (lookupError) {
        console.error(`[SMS] ${label}: could not check the timed-out attempt (${describeTwilioError(lookupError)})`);
      }
      // Not found (yet) or not checkable: the retry checks again before sending
      if (opts.throwOnTransient) throw new TransientSendError("sms", error, attemptStart);
      return false;
    }
    if (kind === "transient" && opts.throwOnTransient) throw new TransientSendError("sms", error);
    return false;
  }
}

/** Tests only. */
export function __setSmsClientForTests(client: unknown) {
  twilioClient = client as ReturnType<typeof createClient>;
}

function getClient() {
  if (!twilioClient) {
    twilioClient = createClient();
  }
  return twilioClient;
}

/**
 * Send an SMS to a guardian who may not have the app installed.
 * Used as a fallback in the SOS escalation chain.
 */
export async function sendSOSSms(
  guardianId: string,
  protectedPersonName: string,
  sosEventId: string,
  shareUrl?: string,
  opts: SmsSendOptions & { recipient?: FirebaseFirestore.DocumentData | null } = {}
): Promise<boolean> {
  // Bot accounts (synthbot-*): never call Twilio; record the text in their inbox
  if (isSyntheticUid(guardianId)) {
    return recordSyntheticDelivery(guardianId, {
      channel: "sms", label: "sos_sms", body: protectedPersonName,
      data: { sosEventId, withShareLink: !!shareUrl }, // the link itself is a secret: not stored
    });
  }
  const client = getClient();
  if (!client) return false;

  // One read of the guardian for both the number and the language (or none: passed in)
  const user = opts.recipient !== undefined && opts.recipient !== null
    ? opts.recipient
    : (await db.collection("users").doc(guardianId).get()).data();
  const phone: string | null = user?.phone ?? null;
  if (!phone) {
    console.warn(`[SMS] No phone for guardian ${guardianId}`);
    return false;
  }

  const s = getSmsStrings(user?.locale || "zh");
  const body = s.sosBody(protectedPersonName, shareUrl);
  return createMessage(client, phone, body, `SOS SMS to ${guardianId} (${sosEventId})`, opts);
}

/**
 * SOS text to an emergency contact (a phone number, not an app user), in the
 * protected person's language. `forUserId`: the person whose contact this is —
 * required, so the bot guard cannot be skipped by leaving it out (a bot's contacts
 * are never texted).
 */
export async function sendEmergencyContactSms(
  phone: string,
  protectedPersonName: string,
  locale: string,
  shareUrl: string | undefined,
  forUserId: string,
  opts: SmsSendOptions = {}
): Promise<boolean> {
  if (isSyntheticUid(forUserId)) {
    return recordSyntheticDelivery(forUserId, {
      channel: "sms", label: "contact_sms", body: protectedPersonName,
      data: { locale, withShareLink: !!shareUrl }, // no number, no link
    });
  }
  const client = getClient();
  if (!client) return false;
  return createMessage(client, phone, getSmsStrings(locale).contactSosBody(protectedPersonName, shareUrl),
    `emergency contact SMS for ${forUserId}`, opts);
}

/**
 * Send a check-in reminder SMS.
 */
export async function sendCheckinReminderSms(
  guardianId: string,
  protectedPersonName: string
): Promise<boolean> {
  if (isSyntheticUid(guardianId)) {
    return recordSyntheticDelivery(guardianId, { channel: "sms", label: "checkin_sms", body: protectedPersonName });
  }
  const client = getClient();
  if (!client) return false;

  const userDoc = await db.collection("users").doc(guardianId).get();
  const phone: string | null = userDoc.data()?.phone ?? null;
  if (!phone) return false;

  const s = getSmsStrings(userDoc.data()?.locale || "zh");
  return createMessage(client, phone, s.checkinBody(protectedPersonName), `check-in reminder to ${guardianId}`);
}

/**
 * Send a verification code SMS (for custom SMS provider flow). `forUserId`: the
 * account it is for, or null before there is one — required, so a bot's code is
 * recorded in its inbox (without the code) instead of texted.
 */
export async function sendVerificationSms(
  phone: string,
  code: string,
  forUserId: string | null
): Promise<boolean> {
  if (isSyntheticUid(forUserId)) {
    return recordSyntheticDelivery(forUserId, { channel: "sms", label: "verification_sms" }); // no number, no code
  }
  const client = getClient();
  if (!client) return false;

  // Verification SMS uses phone's country to guess locale (no userId available)
  const s = getSmsStrings(localeFromPhone(phone));
  return createMessage(client, phone, s.verifyBody(code), "verification SMS");
}

/**
 * Check if a guardian has the app installed (has device tokens).
 * SOS escalation no longer asks: the push result's deviceCount says the same
 * without another query. Kept for other callers.
 */
export async function hasAppInstalled(userId: string): Promise<boolean> {
  const tokens = await db
    .collection("device_tokens")
    .where("userId", "==", userId)
    .limit(1)
    .get();
  return !tokens.empty;
}
