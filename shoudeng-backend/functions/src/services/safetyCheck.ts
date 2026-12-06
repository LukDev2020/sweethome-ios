import * as admin from "firebase-admin";
import { guardianAccess } from "./access";
import { createSOSEvent, CLIENT_ID_RE } from "./sosTrigger";
import {
  Budget, Stats, DeliverStatus, forEachDue, logStats, startBudget, deliverOutbox, openOutbox,
  guardiansToTell, displayNameOf, millisOf, tsOf,
} from "./dueAt";
import { sendPushToUser } from "./push";
import { Lang, userLang } from "./locale";

// ---------------------------------------------------------------------------
// Safety check (确认平安) — against "virtual kidnapping" scams
// ---------------------------------------------------------------------------
//
// A scammer calls a parent: "your child has been kidnapped, pay now" — often after
// talking the child into going silent. The parent taps "Are you safe?" on the
// person; the person answers on their own phone with their safe codeword (set up
// in advance, kept on the phone only — like the duress code, it is checked on the
// phone and never sent: the request only carries the outcome).
//
//   codeword → guardian: "confirmed safe at <time>" (+ place if they may see it)
//   device   → no codeword set: Face ID / passcode, "confirmed (no codeword)"
//   unverified → no codeword and no passcode on the phone: one tap could be anyone,
//              "replied, but not verified" (confirmed_unverified)
//   codeword with a safe word changed in the last 24 h (users.safeWordChangedAt,
//              POST /v1/safety-check/safe-word) → "confirmed_recent_word": weaker
//   duress   → the duress code: the person's screen shows the same "sent" as a
//              real answer; every guardian is told and the SOS is raised (the one
//              SOS path, createSOSEvent, joined with the phone's own silent SOS by
//              clientSOSId)
//   wrong    → counted here; the 3rd makes the check "failed" (= no answer, flagged)
//   nothing by dueAt → "no_response" (scheduled: checkSafetyDeadlines)
//
// safety_checks/{id} (server only — firestore.rules default deny):
//   { personId, guardianId (null when proactive), guardianName, audience: [uid],
//     proactive, status, windowMinutes, createdAt, dueAt, respondedAt, wrongAttempts,
//     answerLocation?, sosEventId, escalatedAt, escalatedBy, expireAt (TTL, 30 d),
//     notify / notifyUntil (outbox: tell guardians the result),
//     escalation / escalationUntil (outbox: tell the other guardians) }
//
// Every guardian notice goes through the due-at outbox (services/dueAt.ts): claim in
// a transaction, send, mark each recipient; a crashed or failed delivery is finished
// by the next scheduled run (`<prefix>Until <= now`).

export const SAFETY_CHECKS = "safety_checks";
/** The guardian picks how long the person has to answer */
export const SAFETY_CHECK_WINDOWS_MIN = [5, 10, 30] as const;
export const DEFAULT_WINDOW_MIN = 10;
/** Per guardian and person: a safety check is time sensitive, so it is rate limited */
export const MAX_CHECKS_PER_HOUR = 3;
/** Per guardian and person, rolling 24 h */
export const MAX_CHECKS_PER_DAY = 6;
/** Per person across all their guardians, rolling 24 h */
export const MAX_CHECKS_PER_PERSON_PER_DAY = 12;
/** "Tell the other guardians" per guardian and person, rolling 24 h */
export const MAX_ESCALATIONS_PER_DAY = 2;
/** A safe word changed this recently answers a check only as "confirmed_recent_word" */
export const RECENT_SAFE_WORD_MS = 24 * 60 * 60 * 1000;
/** A name in someone else's push: at most this many characters, no links or line breaks */
export const PUSH_NAME_MAX = 30;
export const MAX_WRONG_ATTEMPTS = 3;
/** After "no response" the person can still answer for this long (the guardian is told) */
export const LATE_ANSWER_MS = 24 * 60 * 60 * 1000;
/** The guardian's "latest check" card shows checks this recent */
export const LATEST_MAX_AGE_MS = 24 * 60 * 60 * 1000;
/** Firestore TTL deletes checks this long after they were made */
export const SAFETY_CHECK_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const db = () => admin.firestore();
const col = () => db().collection(SAFETY_CHECKS);

export type CheckStatus = "pending" | "confirmed" | "confirmed_no_codeword" | "confirmed_unverified" |
  "confirmed_recent_word" | "duress" | "no_response" | "failed";
export type Outcome = "codeword" | "device" | "unverified" | "duress" | "wrong";
const OUTCOMES = new Set<Outcome>(["codeword", "device", "unverified", "duress", "wrong"]);
const ANSWERED = new Set<CheckStatus>(["confirmed", "confirmed_no_codeword", "confirmed_unverified", "confirmed_recent_word", "duress"]);

export class SafetyCheckError extends Error {
  constructor(public status: number, message: string, public code: string, public extra: Record<string, unknown> = {}) {
    super(message);
  }
}

type Data = FirebaseFirestore.DocumentData;
type DocRef = FirebaseFirestore.DocumentReference;

function validId(v: unknown): v is string {
  return typeof v === "string" && v.length > 0 && v.length <= 128 && !v.includes("/");
}

function coordinate(lat: unknown, lng: unknown): { latitude: number; longitude: number } | null {
  if (typeof lat !== "number" || typeof lng !== "number" || !Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return null;
  return { latitude: lat, longitude: lng };
}

const iso = (v: unknown): string | null => {
  const ms = millisOf(v);
  return ms === null ? null : new Date(ms).toISOString();
};

/** `recentWord`: the person's safe word was changed in the last 24 h */
function statusFor(outcome: Exclude<Outcome, "wrong">, recentWord = false): CheckStatus {
  switch (outcome) {
    case "codeword": return recentWord ? "confirmed_recent_word" : "confirmed";
    case "device": return "confirmed_no_codeword";
    case "unverified": return "confirmed_unverified";
    default: return "duress";
  }
}

/** The person changed (set, removed) their safe word in the last 24 h */
async function safeWordRecentlyChanged(personId: string, now: number): Promise<boolean> {
  const user = (await db().collection("users").doc(personId).get()).data();
  const at = millisOf(user?.safeWordChangedAt);
  return at !== null && now - at < RECENT_SAFE_WORD_MS;
}

/**
 * A display name as it goes into someone else's push: names are free text (100
 * characters) that a guardian picks, so no line breaks or control characters (a
 * fake second line), no links or domains, at most PUSH_NAME_MAX characters.
 */
export function pushSafeName(raw: unknown, max = PUSH_NAME_MAX): string {
  if (typeof raw !== "string") return "";
  let s = raw.normalize("NFKC")
    // Control, zero-width and bidi characters
    .replace(/[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u2028-\u202E\u2060-\u206F\uFEFF]/g, " ")
    .replace(/(?:[a-z][a-z0-9+.-]*:\/\/|www\.)\S*/gi, " ")
    .replace(/\S+\.(?:com|net|org|cn|io|me|co|info|xyz|top|cc|ly|link|app|site|online|shop|vip|club|tk|ru|hk|tw|jp|fr)\b\S*/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
  const chars = Array.from(s);
  if (chars.length > max) s = chars.slice(0, max - 1).join("").trimEnd() + "…";
  return s;
}

/** Still answerable by the person: waiting, or "no response" not too long ago. */
export function answerable(data: Data, now: number): boolean {
  if (data.status === "pending") return true;
  if (data.status !== "no_response") return false;
  return now - (millisOf(data.createdAt) ?? 0) <= LATE_ANSWER_MS;
}

// ---------------------------------------------------------------------------
// Push copy (recipient's language)
// ---------------------------------------------------------------------------

export type SafeWordChange = "set" | "changed" | "removed";

interface CheckCopy {
  someone: string;
  requestTitle: string;
  requestBody: (guardian: string, minutes: number) => string;
  confirmedTitle: (name: string) => string;
  confirmedBody: string;
  proactiveBody: string;
  noCodewordTitle: (name: string) => string;
  noCodewordBody: string;
  unverifiedTitle: (name: string) => string;
  unverifiedBody: string;
  recentWordTitle: (name: string) => string;
  recentWordBody: string;
  safeWordTitle: (name: string, change: SafeWordChange) => string;
  safeWordBody: string;
  duressTitle: (name: string) => string;
  duressBody: string;
  noResponseTitle: (name: string) => string;
  noResponseBody: string;
  failedTitle: (name: string) => string;
  failedBody: string;
  escalatedTitle: (guardian: string, name: string) => string;
  escalatedBody: (name: string) => string;
}

const COPY: Record<Lang, CheckCopy> = {
  zh: {
    someone: "你的家人",
    requestTitle: "确认平安",
    requestBody: (g, m) => `${g}请你确认平安。请在 ${m} 分钟内用你的平安暗号回答。`,
    confirmedTitle: (n) => `✅ ${n}已确认平安`,
    confirmedBody: "已用平安暗号确认。",
    proactiveBody: "主动报平安，已用平安暗号确认。",
    noCodewordTitle: (n) => `${n}已确认平安（未设暗号）`,
    noCodewordBody: "用面容 ID 或锁屏密码确认，未使用平安暗号，可信度较低。",
    unverifiedTitle: (n) => `${n}回复了，但未经验证`,
    unverifiedBody: "对方手机未设锁屏密码也未设平安暗号：任何拿着手机的人都能点这一下。请打电话确认。",
    recentWordTitle: (n) => `${n}已确认（暗号刚更改过）`,
    recentWordBody: "用 24 小时内刚更改的平安暗号确认，可信度较低。请打电话确认。",
    safeWordTitle: (n, c) => c === "removed" ? `${n}删除了平安暗号` : c === "set" ? `${n}设置了平安暗号` : `${n}更改了平安暗号`,
    safeWordBody: "如果不是本人操作，请联系对方。",
    duressTitle: (n) => `⚠️ ${n}可能正受到胁迫`,
    duressBody: "对方输入了胁迫密码，已静默发出 SOS。不要用可能暴露对方的方式联系，请立即报警。",
    noResponseTitle: (n) => `${n}没有回应平安确认`,
    noResponseBody: "请打电话给对方。不要向任何人付款。联系不上请报警或拨打 12308。",
    failedTitle: (n) => `${n}的平安确认未通过`,
    failedBody: "暗号连续输错 3 次，按未回应处理：请打电话给对方，不要付款，报警或拨打 12308。",
    escalatedTitle: (g, n) => `${g}联系不上${n}`,
    escalatedBody: (n) => `${n}没有回应平安确认。请试着打电话给对方。有人来电要钱，不要付款。请报警或拨打 12308。`,
  },
  "zh-Hant": {
    someone: "你的家人",
    requestTitle: "確認平安",
    requestBody: (g, m) => `${g}請你確認平安。請在 ${m} 分鐘內用你的平安暗號回答。`,
    confirmedTitle: (n) => `✅ ${n}已確認平安`,
    confirmedBody: "已用平安暗號確認。",
    proactiveBody: "主動報平安，已用平安暗號確認。",
    noCodewordTitle: (n) => `${n}已確認平安（未設暗號）`,
    noCodewordBody: "用 Face ID 或鎖定畫面密碼確認，未使用平安暗號，可信度較低。",
    unverifiedTitle: (n) => `${n}回覆了，但未經驗證`,
    unverifiedBody: "對方手機未設鎖定畫面密碼也未設平安暗號：任何拿著手機的人都能點這一下。請打電話確認。",
    recentWordTitle: (n) => `${n}已確認（暗號剛更改過）`,
    recentWordBody: "用 24 小時內剛更改的平安暗號確認，可信度較低。請打電話確認。",
    safeWordTitle: (n, c) => c === "removed" ? `${n}刪除了平安暗號` : c === "set" ? `${n}設定了平安暗號` : `${n}更改了平安暗號`,
    safeWordBody: "如果不是本人操作，請聯絡對方。",
    duressTitle: (n) => `⚠️ ${n}可能正受到脅迫`,
    duressBody: "對方輸入了脅迫密碼，已靜默發出 SOS。不要用可能暴露對方的方式聯絡，請立即報警。",
    noResponseTitle: (n) => `${n}沒有回應平安確認`,
    noResponseBody: "請打電話給對方。不要向任何人付款。聯絡不上請報警或撥打 12308。",
    failedTitle: (n) => `${n}的平安確認未通過`,
    failedBody: "暗號連續輸錯 3 次，按未回應處理：請打電話給對方，不要付款，報警或撥打 12308。",
    escalatedTitle: (g, n) => `${g}聯絡不上${n}`,
    escalatedBody: (n) => `${n}沒有回應平安確認。請試著打電話給對方。有人來電要錢，不要付款。請報警或撥打 12308。`,
  },
  en: {
    someone: "Your family member",
    requestTitle: "Are you safe?",
    requestBody: (g, m) => `${g} is asking you to confirm you're safe. Answer with your safe word within ${m} min.`,
    confirmedTitle: (n) => `✅ ${n} confirmed they're safe`,
    confirmedBody: "Confirmed with their safe word.",
    proactiveBody: "Sent on their own, confirmed with their safe word.",
    noCodewordTitle: (n) => `${n} confirmed (no safe word)`,
    noCodewordBody: "Confirmed with Face ID or passcode, not a safe word: a weaker check.",
    unverifiedTitle: (n) => `${n} replied, but not verified`,
    unverifiedBody: "Their phone has no passcode and no safe word: anyone holding it could have tapped this. Call them.",
    recentWordTitle: (n) => `${n} confirmed (safe word just changed)`,
    recentWordBody: "Confirmed with a safe word changed in the last 24 hours: a weaker check. Call them.",
    safeWordTitle: (n, c) => c === "removed" ? `${n} removed their safe word` : c === "set" ? `${n} set a safe word` : `${n} changed their safe word`,
    safeWordBody: "If it wasn't them, get in touch.",
    duressTitle: (n) => `⚠️ ${n} may be under duress`,
    duressBody: "They answered with their duress code. A silent SOS has started. Don't contact them in a way that could expose them; call the police now.",
    noResponseTitle: (n) => `${n} didn't answer the safety check`,
    noResponseBody: "Call them. Don't pay anyone. If you can't reach them, call the police (Chinese citizens abroad: 12308).",
    failedTitle: (n) => `${n}'s safety check failed`,
    failedBody: "Wrong safe word 3 times. Treat it as no answer: call them, don't pay anyone, call the police or 12308.",
    escalatedTitle: (g, n) => `${g} can't reach ${n}`,
    escalatedBody: (n) => `${n} didn't answer a safety check. Try calling them. Don't pay anyone who calls about them. Call the police or 12308.`,
  },
  fr: {
    someone: "Votre proche",
    requestTitle: "Êtes-vous en sécurité ?",
    requestBody: (g, m) => `${g} vous demande de confirmer que vous allez bien. Répondez avec votre mot de sécurité d'ici ${m} min.`,
    confirmedTitle: (n) => `✅ ${n} a confirmé être en sécurité`,
    confirmedBody: "Confirmé avec son mot de sécurité.",
    proactiveBody: "Envoyé de sa propre initiative, confirmé avec son mot de sécurité.",
    noCodewordTitle: (n) => `${n} a confirmé (sans mot de sécurité)`,
    noCodewordBody: "Confirmé avec Face ID ou le code, pas avec un mot de sécurité : vérification plus faible.",
    unverifiedTitle: (n) => `${n} a répondu, sans vérification`,
    unverifiedBody: "Son téléphone n'a ni code ni mot de sécurité : n'importe qui le tenant a pu toucher ce bouton. Appelez-le.",
    recentWordTitle: (n) => `${n} a confirmé (mot de sécurité tout juste changé)`,
    recentWordBody: "Confirmé avec un mot de sécurité changé dans les dernières 24 h : vérification plus faible. Appelez-le.",
    safeWordTitle: (n, c) => c === "removed" ? `${n} a supprimé son mot de sécurité` : c === "set" ? `${n} a défini un mot de sécurité` : `${n} a changé son mot de sécurité`,
    safeWordBody: "Si ce n'était pas lui, prenez contact.",
    duressTitle: (n) => `⚠️ ${n} est peut-être sous la contrainte`,
    duressBody: "Réponse avec le code de contrainte. Un SOS silencieux a démarré. Ne le contactez pas d'une façon qui pourrait l'exposer ; appelez la police.",
    noResponseTitle: (n) => `${n} n'a pas répondu à la vérification`,
    noResponseBody: "Appelez-le. Ne payez personne. Sans nouvelles, appelez la police (citoyens chinois à l'étranger : 12308).",
    failedTitle: (n) => `La vérification de ${n} a échoué`,
    failedBody: "Mot de sécurité faux 3 fois. Considérez-le comme sans réponse : appelez-le, ne payez personne, appelez la police ou le 12308.",
    escalatedTitle: (g, n) => `${g} n'arrive pas à joindre ${n}`,
    escalatedBody: (n) => `${n} n'a pas répondu à une vérification de sécurité. Essayez de l'appeler. Ne payez personne qui vous appelle à son sujet. Appelez la police ou le 12308.`,
  },
  ja: {
    someone: "ご家族",
    requestTitle: "無事ですか？",
    requestBody: (g, m) => `${g}さんが無事の確認を求めています。${m}分以内に合言葉で答えてください。`,
    confirmedTitle: (n) => `✅ ${n}さんの無事を確認しました`,
    confirmedBody: "合言葉で確認されました。",
    proactiveBody: "ご本人から送信され、合言葉で確認されました。",
    noCodewordTitle: (n) => `${n}さんが確認しました（合言葉なし）`,
    noCodewordBody: "合言葉ではなく Face ID またはパスコードでの確認です。確実性は低めです。",
    unverifiedTitle: (n) => `${n}さんが応答しました（未確認）`,
    unverifiedBody: "本人の電話にはパスコードも合言葉もありません。電話を持っている誰でも押せます。本人に電話してください。",
    recentWordTitle: (n) => `${n}さんが確認しました（合言葉を変更したばかり）`,
    recentWordBody: "24時間以内に変更された合言葉での確認です。確実性は低めです。本人に電話してください。",
    safeWordTitle: (n, c) => c === "removed" ? `${n}さんが合言葉を削除しました` : c === "set" ? `${n}さんが合言葉を設定しました` : `${n}さんが合言葉を変更しました`,
    safeWordBody: "本人の操作でなければ、連絡を取ってください。",
    duressTitle: (n) => `⚠️ ${n}さんが脅されている可能性があります`,
    duressBody: "強要コードで回答されました。サイレント SOS を開始しました。本人が危険にさらされる方法で連絡せず、すぐに警察に通報してください。",
    noResponseTitle: (n) => `${n}さんから無事確認の応答がありません`,
    noResponseBody: "本人に電話してください。誰にもお金を払わないでください。連絡がつかなければ警察へ（中国籍の方は 12308）。",
    failedTitle: (n) => `${n}さんの無事確認が失敗しました`,
    failedBody: "合言葉を3回間違えました。応答なしとして扱い、本人に電話し、お金は払わず、警察または 12308 に連絡してください。",
    escalatedTitle: (g, n) => `${g}さんが${n}さんと連絡を取れません`,
    escalatedBody: (n) => `${n}さんが無事確認に応答していません。本人に電話してみてください。本人のことで電話してきた相手にお金を払わないでください。警察または 12308 に連絡してください。`,
  },
};

async function copyFor(uid: string): Promise<CheckCopy> {
  const user = (await db().collection("users").doc(uid).get()).data();
  return COPY[userLang(user)];
}

/** Time sensitive: breaks through Focus, never a critical alert (those are for SOS only). */
const TIME_SENSITIVE = { sound: "default", "interruption-level": "time-sensitive", "relevance-score": 0.9 };

/** A push that reached no phone while the person has phones: worth retrying later. */
function throwIfFailed(r: { allFailed: boolean; deviceCount?: number }, what: string): void {
  if (r.allFailed && (r.deviceCount ?? 0) > 0) throw new Error(`${what}: push failed on every device`);
}

async function sendRequestPush(personId: string, guardianName: string, checkId: string, windowMinutes: number, dueAtMs: number) {
  const c = await copyFor(personId);
  const title = c.requestTitle;
  const body = c.requestBody(pushSafeName(guardianName) || c.someone, windowMinutes);
  return sendPushToUser(personId, {
    notification: { title, body },
    pushType: "alert",
    priority: 10,
    aps: { ...TIME_SENSITIVE, category: "SAFETY_CHECK", alert: { title, body }, "content-available": 1 },
    data: { action: "safety_check_request", check_id: checkId, due_at: new Date(dueAtMs).toISOString() },
  }, "safety check");
}

async function sendResultPush(to: string, check: Data, checkId: string, status: CheckStatus, personName: string) {
  const c = await copyFor(to);
  const name = pushSafeName(personName) || c.someone;
  let title: string;
  let body: string;
  switch (status) {
    case "confirmed": title = c.confirmedTitle(name); body = check.proactive ? c.proactiveBody : c.confirmedBody; break;
    case "confirmed_no_codeword": title = c.noCodewordTitle(name); body = c.noCodewordBody; break;
    case "confirmed_unverified": title = c.unverifiedTitle(name); body = c.unverifiedBody; break;
    case "confirmed_recent_word": title = c.recentWordTitle(name); body = c.recentWordBody; break;
    case "duress": title = c.duressTitle(name); body = c.duressBody; break;
    case "failed": title = c.failedTitle(name); body = c.failedBody; break;
    default: title = c.noResponseTitle(name); body = c.noResponseBody; break;
  }
  const r = await sendPushToUser(to, {
    notification: { title, body },
    pushType: "alert",
    priority: 10,
    aps: { ...TIME_SENSITIVE, alert: { title, body } },
    data: { action: "safety_check_result", check_id: checkId, person_id: String(check.personId), status },
  }, "safety check result");
  throwIfFailed(r, "safety check result");
}

// ---------------------------------------------------------------------------
// Outboxes
// ---------------------------------------------------------------------------

/** Who hears about the result: the guardian(s) who asked; everyone for duress or once escalated. */
export async function resultRecipients(check: Data, status: CheckStatus): Promise<string[]> {
  const active = await guardiansToTell(String(check.personId), "safety check");
  if (status === "duress") return active;
  const audience = new Set<string>(Array.isArray(check.audience) ? check.audience : []);
  if (check.escalatedAt && ANSWERED.has(status)) return active;
  return active.filter((g) => audience.has(g));
}

export async function deliverResult(ref: DocRef, now: number): Promise<DeliverStatus> {
  const r = await deliverOutbox(ref, {
    prefix: "notify",
    now,
    prepare: async (data, outbox) => {
      const status = outbox.window as CheckStatus;
      const recipients = await resultRecipients(data, status);
      const personName = await displayNameOf(String(data.personId));
      return { recipients, send: (to) => sendResultPush(to, data, ref.id, status, personName) };
    },
  });
  return r.status;
}

export async function deliverEscalation(ref: DocRef, now: number): Promise<DeliverStatus> {
  const r = await deliverOutbox(ref, {
    prefix: "escalation",
    now,
    prepare: async (data) => {
      const personId = String(data.personId);
      const by = String(data.escalatedBy ?? "");
      const recipients = (await guardiansToTell(personId, "safety check escalation")).filter((g) => g !== by);
      const [personName, byName] = await Promise.all([displayNameOf(personId), displayNameOf(by)]);
      return {
        recipients,
        send: async (to) => {
          const c = await copyFor(to);
          const name = pushSafeName(personName) || c.someone;
          const title = c.escalatedTitle(pushSafeName(byName) || c.someone, name);
          const body = c.escalatedBody(name);
          const res = await sendPushToUser(to, {
            notification: { title, body },
            pushType: "alert",
            priority: 10,
            aps: { ...TIME_SENSITIVE, alert: { title, body } },
            data: { action: "safety_check_escalated", check_id: ref.id, person_id: personId },
          }, "safety check escalation");
          throwIfFailed(res, "safety check escalation");
        },
      };
    },
  });
  return r.status;
}

// ---------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------

/** What the person sees of a check: never the status a guardian sees (duress stays hidden). */
export function personView(id: string, data: Data, now: number) {
  const status = data.status as CheckStatus;
  const wrong = typeof data.wrongAttempts === "number" ? data.wrongAttempts : 0;
  let state: "open" | "answered" | "locked" | "closed";
  if (answerable(data, now)) state = "open";
  else if (ANSWERED.has(status)) state = "answered";
  else if (status === "failed") state = "locked";
  else state = "closed";
  return {
    id,
    state,
    guardianName: typeof data.guardianName === "string" ? pushSafeName(data.guardianName) : null,
    createdAt: iso(data.createdAt),
    dueAt: iso(data.dueAt),
    triesLeft: Math.max(0, MAX_WRONG_ATTEMPTS - wrong),
  };
}

/** What a guardian sees: the real status, and a place only if the person shares location with them. */
export async function guardianView(id: string, data: Data, guardianId: string, canSeeLocation: boolean) {
  let location: Record<string, unknown> | null = null;
  if (canSeeLocation) {
    const answer = data.answerLocation as { latitude?: number; longitude?: number; at?: unknown } | undefined;
    if (answer && typeof answer.latitude === "number" && typeof answer.longitude === "number") {
      location = { latitude: answer.latitude, longitude: answer.longitude, at: iso(answer.at), source: "answer" };
    } else {
      const tel = (await db().collection("user_telemetry").doc(String(data.personId)).get()).data();
      const fix = coordinate(tel?.latitude, tel?.longitude);
      if (fix) location = { ...fix, at: iso(tel?.locationTimestamp), source: "lastKnown" };
    }
  }
  return {
    id,
    personId: String(data.personId),
    status: data.status as CheckStatus,
    proactive: data.proactive === true,
    requestedByMe: data.guardianId === guardianId,
    windowMinutes: typeof data.windowMinutes === "number" ? data.windowMinutes : null,
    createdAt: iso(data.createdAt),
    dueAt: iso(data.dueAt),
    respondedAt: iso(data.respondedAt),
    wrongAttempts: typeof data.wrongAttempts === "number" ? data.wrongAttempts : 0,
    escalatedAt: iso(data.escalatedAt),
    sosEventId: typeof data.sosEventId === "string" ? data.sosEventId : null,
    location,
  };
}

// ---------------------------------------------------------------------------
// Guardian: ask
// ---------------------------------------------------------------------------

/**
 * POST /v1/safety-check { personId, windowMinutes? }. Needs an active guardian link
 * whose person hasn't turned this guardian's requests off (403 TURNED_OFF).
 * One open check per guardian and person (asking again returns it); at most
 * MAX_CHECKS_PER_HOUR an hour and MAX_CHECKS_PER_DAY a day per guardian, and
 * MAX_CHECKS_PER_PERSON_PER_DAY a day per person from all guardians (429).
 */
export async function createSafetyCheck(guardianId: string, body: Record<string, unknown>, now = Date.now()) {
  const personId = body.personId;
  if (!validId(personId)) throw new SafetyCheckError(400, "personId is required", "INVALID");
  let windowMinutes: number = DEFAULT_WINDOW_MIN;
  if (body.windowMinutes !== undefined && body.windowMinutes !== null) {
    if (!(SAFETY_CHECK_WINDOWS_MIN as readonly number[]).includes(body.windowMinutes as number)) {
      throw new SafetyCheckError(400, "windowMinutes must be 5, 10 or 30", "INVALID");
    }
    windowMinutes = body.windowMinutes as number;
  }
  const access = await guardianAccess(guardianId, personId);
  if (!access.active) throw new SafetyCheckError(403, "No active guardian link for this person", "NOT_LINKED");
  if (access.link?.safetyChecksOff === true) {
    throw new SafetyCheckError(403, "This person turned off safety checks from you", "TURNED_OFF");
  }

  const guardianName = pushSafeName(await displayNameOf(guardianId));
  const ref = col().doc();
  const dueAt = now + windowMinutes * 60_000;
  const limited = (message: string, code: string, times: number[], window: number) => {
    const oldest = Math.min(...times);
    return new SafetyCheckError(429, message, code,
      { retryAfterSeconds: Math.max(1, Math.ceil((oldest + window - now) / 1000)) });
  };
  const result = await db().runTransaction(async (tx) => {
    const mine = await tx.get(col()
      .where("personId", "==", personId)
      .where("guardianId", "==", guardianId)
      .where("createdAt", ">=", tsOf(now - DAY)));
    const open = mine.docs.find((d) => d.data().status === "pending" && (millisOf(d.data().dueAt) ?? 0) > now);
    if (open) return { created: false as const, id: open.id, data: open.data() };
    const myTimes = mine.docs.map((d) => millisOf(d.data().createdAt) ?? now);
    const lastHour = myTimes.filter((t) => t >= now - HOUR);
    if (lastHour.length >= MAX_CHECKS_PER_HOUR) {
      throw limited("Too many safety checks for this person; try again later", "RATE_LIMITED", lastHour, HOUR);
    }
    if (myTimes.length >= MAX_CHECKS_PER_DAY) {
      throw limited("Too many safety checks for this person today", "DAILY_LIMIT", myTimes, DAY);
    }
    // Everyone's requests together: a family can't flood one person either
    const all = await tx.get(col()
      .where("personId", "==", personId)
      .where("createdAt", ">=", tsOf(now - DAY)));
    const asked = all.docs.filter((d) => d.data().proactive !== true).map((d) => millisOf(d.data().createdAt) ?? now);
    if (asked.length >= MAX_CHECKS_PER_PERSON_PER_DAY) {
      throw limited("This person has had too many safety checks today", "DAILY_LIMIT", asked, DAY);
    }
    const data: Data = {
      personId,
      guardianId,
      guardianName,
      audience: [guardianId],
      proactive: false,
      status: "pending",
      windowMinutes,
      createdAt: tsOf(now),
      dueAt: tsOf(dueAt),
      respondedAt: null,
      wrongAttempts: 0,
      sosEventId: null,
      escalatedAt: null,
      escalatedBy: null,
      notify: null,
      notifyUntil: null,
      escalation: null,
      escalationUntil: null,
      expireAt: tsOf(now + SAFETY_CHECK_RETENTION_MS),
    };
    tx.create(ref, data);
    return { created: true as const, id: ref.id, data };
  });

  let pushed = false;
  if (result.created) {
    const r = await sendRequestPush(personId, guardianName, result.id, windowMinutes, dueAt);
    pushed = !r.allFailed;
    console.log(`[SafetyCheck] ${result.id}: ${guardianId} asked ${personId} (${windowMinutes} min), push ${pushed ? "sent" : "not delivered"}`);
  }
  return {
    created: result.created,
    pushed,
    check: await guardianView(result.id, result.data, guardianId, access.can("location")),
  };
}

// ---------------------------------------------------------------------------
// Person: answer
// ---------------------------------------------------------------------------

function parseOutcome(v: unknown): Outcome {
  if (typeof v !== "string" || !OUTCOMES.has(v as Outcome)) {
    throw new SafetyCheckError(400, "outcome must be codeword, device, unverified, duress or wrong", "INVALID");
  }
  return v as Outcome;
}

/** The duress SOS: the one SOS path, joined with the phone's own silent SOS (same clientSOSId). */
async function raiseDuressSOS(ref: DocRef, personId: string, body: Record<string, unknown>): Promise<string | null> {
  try {
    const { sosEventId } = await createSOSEvent({
      personId,
      triggerMethod: "duressPassword",
      latitude: body.latitude,
      longitude: body.longitude,
      batteryLevel: body.batteryLevel,
      clientSOSId: typeof body.clientSOSId === "string" && CLIENT_ID_RE.test(body.clientSOSId) ? body.clientSOSId : undefined,
    });
    await ref.update({ sosEventId });
    return sosEventId;
  } catch (error) {
    // The phone raised its own silent SOS too; this one is the backup
    console.error(`[SafetyCheck] ${ref.id}: duress SOS failed:`, error);
    return null;
  }
}

/** The same body for a real answer and a duress answer: nothing tells them apart. */
const RECEIVED = { received: true };

/**
 * POST /v1/safety-check/:id/respond { outcome, clientSOSId?, latitude?, longitude?, batteryLevel? }
 * The codeword itself never leaves the phone.
 */
export async function respondToSafetyCheck(personId: string, checkId: string, body: Record<string, unknown>, now = Date.now()) {
  const outcome = parseOutcome(body.outcome);
  if (!validId(checkId)) throw new SafetyCheckError(404, "Safety check not found", "NOT_FOUND");
  const ref = col().doc(checkId);
  const at = coordinate(body.latitude, body.longitude);
  const recentWord = outcome === "codeword" && await safeWordRecentlyChanged(personId, now);

  const step = await db().runTransaction(async (tx) => {
    const data = (await tx.get(ref)).data();
    if (!data || data.personId !== personId) throw new SafetyCheckError(404, "Safety check not found", "NOT_FOUND");
    const status = data.status as CheckStatus;
    const wrong = typeof data.wrongAttempts === "number" ? data.wrongAttempts : 0;

    if (outcome === "duress") {
      // Always goes through, whatever state the check is in
      if (status === "duress") return { kind: "already" as const };
      tx.update(ref, {
        status: "duress", respondedAt: tsOf(now),
        ...(at && { answerLocation: { ...at, at: tsOf(now) } }),
        ...openOutbox("notify", "duress", now),
      });
      return { kind: "duress" as const };
    }
    if (ANSWERED.has(status)) return { kind: "already" as const };
    if (status === "failed") return { kind: "locked" as const };
    if (!answerable(data, now)) throw new SafetyCheckError(409, "This safety check is closed", "CLOSED");

    if (outcome === "wrong") {
      const n = wrong + 1;
      if (n >= MAX_WRONG_ATTEMPTS) {
        tx.update(ref, { wrongAttempts: n, status: "failed", respondedAt: tsOf(now), ...openOutbox("notify", "failed", now) });
        return { kind: "locked" as const, notify: true };
      }
      tx.update(ref, { wrongAttempts: n });
      return { kind: "wrong" as const, triesLeft: MAX_WRONG_ATTEMPTS - n };
    }
    const next = statusFor(outcome, recentWord);
    tx.update(ref, {
      status: next, respondedAt: tsOf(now),
      ...(at && { answerLocation: { ...at, at: tsOf(now) } }),
      ...openOutbox("notify", next, now),
    });
    return { kind: "answered" as const };
  });

  switch (step.kind) {
    case "duress":
      console.warn(`[SafetyCheck] ${checkId}: answered with the duress code — raising SOS`);
      await raiseDuressSOS(ref, personId, body);
      await deliverResult(ref, now).catch((e) => console.error(`[SafetyCheck] ${checkId}: duress notice failed:`, e));
      return RECEIVED;
    case "answered":
      await deliverResult(ref, now).catch((e) => console.error(`[SafetyCheck] ${checkId}: result notice failed:`, e));
      return RECEIVED;
    case "already":
      return RECEIVED;
    case "wrong":
      return { received: false, triesLeft: step.triesLeft, locked: false };
    case "locked":
      if (step.notify) {
        console.warn(`[SafetyCheck] ${checkId}: wrong codeword ${MAX_WRONG_ATTEMPTS} times — failed`);
        await deliverResult(ref, now).catch((e) => console.error(`[SafetyCheck] ${checkId}: failed notice failed:`, e));
      }
      return { received: false, triesLeft: 0, locked: true };
  }
}

/**
 * POST /v1/safety-check/proactive { outcome: codeword|device|duress, … }
 * "I'm safe" without being asked: every active guardian is told.
 */
export async function sendProactiveSafe(personId: string, body: Record<string, unknown>, now = Date.now()) {
  const outcome = parseOutcome(body.outcome);
  if (outcome === "wrong") throw new SafetyCheckError(400, "outcome must be codeword, device, unverified or duress", "INVALID");
  const audience = await guardiansToTell(personId, "safety check");
  const status = statusFor(outcome, outcome === "codeword" && await safeWordRecentlyChanged(personId, now));
  const at = coordinate(body.latitude, body.longitude);
  const ref = col().doc();
  await ref.set({
    personId,
    guardianId: null,
    guardianName: null,
    audience,
    proactive: true,
    status,
    windowMinutes: null,
    createdAt: tsOf(now),
    dueAt: null,
    respondedAt: tsOf(now),
    wrongAttempts: 0,
    sosEventId: null,
    escalatedAt: null,
    escalatedBy: null,
    ...(at && { answerLocation: { ...at, at: tsOf(now) } }),
    ...openOutbox("notify", status, now),
    escalation: null,
    escalationUntil: null,
    expireAt: tsOf(now + SAFETY_CHECK_RETENTION_MS),
  });
  if (status === "duress") await raiseDuressSOS(ref, personId, body);
  await deliverResult(ref, now).catch((e) => console.error(`[SafetyCheck] ${ref.id}: proactive notice failed:`, e));
  return RECEIVED;
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

/** GET /v1/safety-check/pending — checks the person can still answer, newest first. */
export async function pendingForPerson(personId: string, now = Date.now()) {
  const snap = await col()
    .where("personId", "==", personId)
    .where("status", "in", ["pending", "no_response"])
    .get();
  return snap.docs
    .filter((d) => answerable(d.data(), now))
    .sort((a, b) => (millisOf(b.data().createdAt) ?? 0) - (millisOf(a.data().createdAt) ?? 0))
    .slice(0, 10)
    .map((d) => personView(d.id, d.data(), now));
}

/** GET /v1/safety-check/:id — the person (masked) or a guardian it was addressed to. */
export async function getSafetyCheck(uid: string, checkId: string, now = Date.now()) {
  if (!validId(checkId)) throw new SafetyCheckError(404, "Safety check not found", "NOT_FOUND");
  const doc = await col().doc(checkId).get();
  const data = doc.data();
  if (!data) throw new SafetyCheckError(404, "Safety check not found", "NOT_FOUND");
  if (data.personId === uid) return { role: "person", check: personView(doc.id, data, now) };
  const access = await guardianAccess(uid, data.personId);
  const audience: unknown[] = Array.isArray(data.audience) ? data.audience : [];
  if (!access.active || !audience.includes(uid)) throw new SafetyCheckError(404, "Safety check not found", "NOT_FOUND");
  return { role: "guardian", check: await guardianView(doc.id, data, uid, access.can("location")) };
}

/** GET /v1/safety-check/latest?personId= — the guardian's newest check of this person (24 h). */
export async function latestForGuardian(guardianId: string, personId: unknown, now = Date.now()) {
  if (!validId(personId)) throw new SafetyCheckError(400, "personId is required", "INVALID");
  const access = await guardianAccess(guardianId, personId);
  if (!access.active) throw new SafetyCheckError(403, "No active guardian link for this person", "NOT_LINKED");
  const snap = await col()
    .where("personId", "==", personId)
    .where("audience", "array-contains", guardianId)
    .orderBy("createdAt", "desc")
    .limit(1)
    .get();
  const doc = snap.docs[0];
  // The person turned this guardian's "Are you safe?" requests off
  const requestsOff = access.link?.safetyChecksOff === true;
  if (!doc || now - (millisOf(doc.data().createdAt) ?? 0) > LATEST_MAX_AGE_MS) return { check: null, requestsOff };
  return { check: await guardianView(doc.id, doc.data(), guardianId, access.can("location")), requestsOff };
}

// ---------------------------------------------------------------------------
// Guardian: escalate
// ---------------------------------------------------------------------------

/**
 * POST /v1/safety-check/:id/escalate — no answer (or failed): tell every other
 * guardian of the person. Guardians can't raise an SOS for someone else (only the
 * person can: POST /v1/sos/trigger), so this is the guardian's one-tap escalation.
 * Once per check.
 */
export async function escalateSafetyCheck(guardianId: string, checkId: string, now = Date.now()) {
  if (!validId(checkId)) throw new SafetyCheckError(404, "Safety check not found", "NOT_FOUND");
  const ref = col().doc(checkId);
  const pre = (await ref.get()).data();
  if (!pre) throw new SafetyCheckError(404, "Safety check not found", "NOT_FOUND");
  const access = await guardianAccess(guardianId, pre.personId);
  const audience: unknown[] = Array.isArray(pre.audience) ? pre.audience : [];
  if (!access.active || !audience.includes(guardianId)) throw new SafetyCheckError(404, "Safety check not found", "NOT_FOUND");

  const fresh = await db().runTransaction(async (tx) => {
    const data = (await tx.get(ref)).data()!;
    if (data.escalatedAt) return false;
    const overdue = data.status === "no_response" || data.status === "failed" ||
      (data.status === "pending" && (millisOf(data.dueAt) ?? Infinity) <= now);
    if (!overdue) throw new SafetyCheckError(409, "Only an unanswered or failed check can be escalated", "NOT_OVERDUE");
    // Each escalation wakes the whole family: at most MAX_ESCALATIONS_PER_DAY a day
    const mine = await tx.get(col()
      .where("personId", "==", pre.personId)
      .where("escalatedBy", "==", guardianId)
      .where("escalatedAt", ">=", tsOf(now - DAY)));
    if (mine.size >= MAX_ESCALATIONS_PER_DAY) {
      const oldest = Math.min(...mine.docs.map((d) => millisOf(d.data().escalatedAt) ?? now));
      throw new SafetyCheckError(429, "Too many escalations for this person today", "ESCALATION_LIMIT",
        { retryAfterSeconds: Math.max(1, Math.ceil((oldest + DAY - now) / 1000)) });
    }
    tx.update(ref, { escalatedAt: tsOf(now), escalatedBy: guardianId, ...openOutbox("escalation", "escalated", now) });
    return true;
  });
  const others = (await guardiansToTell(String(pre.personId), "safety check escalation")).filter((g) => g !== guardianId).length;
  if (fresh) {
    console.warn(`[SafetyCheck] ${checkId}: escalated by ${guardianId} to ${others} other guardian(s)`);
    await deliverEscalation(ref, now).catch((e) => console.error(`[SafetyCheck] ${checkId}: escalation failed:`, e));
  }
  return { escalated: true, alreadyEscalated: !fresh, otherGuardians: others };
}

// ---------------------------------------------------------------------------
// Scheduler (checkSafetyDeadlines, every minute)
// ---------------------------------------------------------------------------

/** Claim one overdue check as "no_response" (idempotent: only a pending check past dueAt). */
async function timeOut(ref: DocRef, now: number): Promise<boolean> {
  return db().runTransaction(async (tx) => {
    const data = (await tx.get(ref)).data();
    if (!data || data.status !== "pending" || (millisOf(data.dueAt) ?? Infinity) > now) return false;
    tx.update(ref, { status: "no_response", timedOutAt: tsOf(now), ...openOutbox("notify", "no_response", now) });
    return true;
  });
}

/**
 * Pending checks past their window become "no_response" and the guardian who asked
 * is told; then any result / escalation notice whose delivery died is finished.
 */
export async function expireSafetyChecks(now = Date.now(), budget: Budget = startBudget(50_000)): Promise<number> {
  let timedOut = 0;
  const stats: Stats = {};
  await forEachDue("SafetyCheck", col()
    .where("status", "==", "pending")
    .where("dueAt", "<=", tsOf(now))
    .orderBy("dueAt"),
  async (doc) => {
    if (!(await timeOut(doc.ref, now))) return "skipped";
    timedOut++;
    return `noResponse_${await deliverResult(doc.ref, now)}`;
  }, { budget, stats, pageSize: 50 });
  await forEachDue("SafetyCheck", col().where("notifyUntil", "<=", tsOf(now)).orderBy("notifyUntil"),
    async (doc) => `notify_${await deliverResult(doc.ref, now)}`, { budget, stats, pageSize: 50 });
  await forEachDue("SafetyCheck", col().where("escalationUntil", "<=", tsOf(now)).orderBy("escalationUntil"),
    async (doc) => `escalation_${await deliverEscalation(doc.ref, now)}`, { budget, stats, pageSize: 50 });
  logStats("SafetyCheck", stats);
  return timedOut;
}

// ---------------------------------------------------------------------------
// Person: which guardians may ask, and safe-word changes
// ---------------------------------------------------------------------------

async function personLink(personId: string, guardianId: unknown) {
  if (!validId(guardianId) || guardianId === personId) throw new SafetyCheckError(400, "guardianId is required", "INVALID");
  const ref = db().collection("guardian_links").doc(`${guardianId}_${personId}`);
  const link = (await ref.get()).data();
  if (!link || link.protectedPersonId !== personId) throw new SafetyCheckError(404, "No such guardian", "NOT_FOUND");
  return ref;
}

/** GET /v1/safety-check/requests — the guardians whose "Are you safe?" I turned off. */
export async function requestSettings(personId: string) {
  const links = await db().collection("guardian_links").where("protectedPersonId", "==", personId).get();
  return {
    off: links.docs.filter((d) => d.data().safetyChecksOff === true).map((d) => String(d.data().guardianId)),
  };
}

/**
 * PUT /v1/safety-check/requests { guardianId, allowed } — the person turns one
 * guardian's "Are you safe?" requests off (or back on). That guardian then gets 403
 * TURNED_OFF when asking, and sees it on their card. Their SOS alerts are untouched.
 */
export async function setRequestsAllowed(personId: string, body: Record<string, unknown>, now = Date.now()) {
  if (typeof body.allowed !== "boolean") throw new SafetyCheckError(400, "allowed must be true or false", "INVALID");
  const ref = await personLink(personId, body.guardianId);
  await ref.update({ safetyChecksOff: !body.allowed, safetyChecksOffAt: body.allowed ? null : tsOf(now) });
  return { guardianId: String(body.guardianId), allowed: body.allowed };
}

const SAFE_WORD_CHANGES = new Set<SafeWordChange>(["set", "changed", "removed"]);

/**
 * POST /v1/safety-check/safe-word { change: set|changed|removed } — the person's
 * phone reports that their safe word changed (the word itself never leaves it). Every
 * active guardian is told ("X changed their safe word"), and for 24 h a safe-word
 * answer counts only as "confirmed_recent_word". Whoever got hold of the phone (and
 * its passcode) can't quietly make the family trust a word they chose.
 */
export async function reportSafeWordChange(personId: string, body: Record<string, unknown>, now = Date.now()) {
  const change = body.change as SafeWordChange;
  if (!SAFE_WORD_CHANGES.has(change)) throw new SafetyCheckError(400, "change must be set, changed or removed", "INVALID");
  await db().collection("users").doc(personId).set({ safeWordChangedAt: tsOf(now), safeWordChange: change }, { merge: true });
  const [guardians, personName] = await Promise.all([guardiansToTell(personId, "safe word change"), displayNameOf(personId)]);
  let told = 0;
  await Promise.all(guardians.map(async (g) => {
    try {
      const c = await copyFor(g);
      const title = c.safeWordTitle(pushSafeName(personName) || c.someone, change);
      const r = await sendPushToUser(g, {
        notification: { title, body: c.safeWordBody },
        pushType: "alert",
        priority: 10,
        aps: { sound: "default", alert: { title, body: c.safeWordBody } },
        data: { action: "safe_word_changed", person_id: personId, change },
      }, "safe word change");
      if (!r.allFailed) told++;
    } catch (e) {
      console.warn(`[SafetyCheck] safe word notice to ${g} failed:`, e);
    }
  }));
  console.log(`[SafetyCheck] ${personId} ${change} their safe word; ${told}/${guardians.length} guardian(s) told`);
  return { received: true, guardiansTold: told };
}
