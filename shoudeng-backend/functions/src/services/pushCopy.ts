/**
 * Push text for the alerts sent from routes and scheduled jobs (arrival, home
 * timer, silent alarm, Bluetooth tag), in the recipient's language. The larger
 * table for SOS and check-ins lives in services/fcm.ts.
 */
import * as admin from "firebase-admin";
import { Lang, userLang } from "./locale";

export interface AlertCopy {
  /** Stands in for a missing display name */
  someone: string;
  arrivalTitle: string;
  arrivalBody: (name: string, place?: string) => string;
  /** Sent by the phone itself on arriving home (the "tell my family" switch) */
  arrivedHomeTitle: string;
  arrivedHomeBody: (name: string) => string;
  homeTimerOverdueTitle: string;
  homeTimerOverdueBody: (name: string, label?: string) => string;
  destinationLine: (place: string) => string;
  routeLine: (route: string) => string;
  homeTimerDismissedTitle: string;
  homeTimerDismissedBody: (name: string) => string;
  silentAlarmTitle: string;
  silentAlarmBody: (name: string) => string;
  silentAlarmTimeline: string;
  bleSeparationTitle: string;
  bleSeparationBody: (tag: string) => string;
  /** "4 hours" / "30 minutes" / "2 days" (watch alerts, services/watchPush.ts) */
  duration: (minutes: number) => string;
  /** Phone silent (no heartbeat): may be off, out of battery or without network. No place. */
  deviceOfflineTitle: (name: string) => string;
  deviceOfflineBody: (name: string, duration: string) => string;
  /** L1, to the person: "are you OK?" */
  inactivityCheckTitle: string;
  inactivityCheckBody: string;
  /** L2 / L3, to guardians */
  inactivityAlertTitle: (name: string) => string;
  inactivityStrongTitle: (name: string) => string;
  inactivityOnlineBody: (name: string, duration: string) => string;
  inactivityOfflineBody: (name: string, duration: string, offline: string) => string;
  inactivityNobodyYet: string;
  /** A guardian acknowledged an alert (to the other guardians) */
  ackTitle: (person: string) => string;
  ackContactingBody: (guardian: string, person: string) => string;
  ackSafeBody: (guardian: string, person: string) => string;
  /** Next stop shared with guardians */
  tripStartedTitle: (name: string) => string;
  tripStartedBody: (name: string, place: string, eta?: string) => string;
  tripArrivedTitle: (name: string) => string;
  tripArrivedBody: (name: string, place: string) => string;
  tripLateTitle: (name: string) => string;
  tripLateBody: (name: string, place: string, eta: string) => string;
}

const plural = (n: number, unit: string) => `${n} ${unit}${n === 1 ? "" : "s"}`;

const COPY: Record<Lang, AlertCopy> = {
  zh: {
    someone: "你的家人",
    arrivalTitle: "到达报告",
    arrivalBody: (n, p) => `${n}已到达${p ? "「" + p + "」" : ""}`,
    arrivedHomeTitle: "已到家",
    arrivedHomeBody: (n) => `${n}已到家`,
    homeTimerOverdueTitle: "回家计时器超时",
    homeTimerOverdueBody: (n, l) => l ? `${n}设置的「${l}」计时已到期，但还没有关闭` : `${n}的回家计时器已超时`,
    destinationLine: (p) => `目的地：${p}`,
    routeLine: (r) => `路线：${r}`,
    homeTimerDismissedTitle: "回家计时器已关闭",
    homeTimerDismissedBody: (n) => `${n}已关闭回家计时器`,
    silentAlarmTitle: "沉默报警触发",
    silentAlarmBody: (n) => `${n}连续多次未确认安全签到，请立即确认其状况。`,
    silentAlarmTimeline: "沉默报警已升级，已通知所有守护者",
    bleSeparationTitle: "分离提醒",
    bleSeparationBody: (t) => `蓝牙标签「${t}」已超出范围`,
    duration: (m) => m < 120 ? `${m} 分钟` : m < 48 * 60 ? `${Math.floor(m / 60)} 小时` : `${Math.floor(m / 1440)} 天`,
    deviceOfflineTitle: (n) => `${n}的手机没有连线`,
    deviceOfflineBody: (n, d) => `${n}的手机已经 ${d}没有连线（可能关机、没电、没网、开了飞行模式，或应用被强制退出、关闭了后台 App 刷新）`,
    inactivityCheckTitle: "你还好吗？",
    inactivityCheckBody: "有一段时间没有看到活动了。点一下「我很好」，让家人放心。",
    inactivityAlertTitle: (n) => `${n}很久没有活动了`,
    inactivityStrongTitle: (n) => `请尽快联系${n}`,
    inactivityOnlineBody: (n, d) => `${n}已经 ${d}没有活动迹象（手机在线）`,
    inactivityOfflineBody: (n, d, o) => `${n}已经 ${d}没有活动迹象，手机也已经 ${o}没有连线`,
    inactivityNobodyYet: "还没有家人确认在跟进。",
    ackTitle: (p) => `${p}的提醒有人跟进了`,
    ackContactingBody: (g, p) => `${g}正在联系${p}`,
    ackSafeBody: (g, p) => `${g}已确认${p}平安`,
    tripStartedTitle: (n) => `${n}出发了`,
    tripStartedBody: (n, p, e) => e ? `${n}出发去 ${p}，预计 ${e} 到` : `${n}出发去 ${p}`,
    tripArrivedTitle: (n) => `${n}已到达`,
    tripArrivedBody: (n, p) => `${n}已到达 ${p}`,
    tripLateTitle: (n) => `${n}还没到`,
    tripLateBody: (n, p, e) => `${n}预计 ${e} 到 ${p}，现在还没到`,
  },
  "zh-Hant": {
    someone: "你的家人",
    arrivalTitle: "到達報告",
    arrivalBody: (n, p) => `${n}已到達${p ? "「" + p + "」" : ""}`,
    arrivedHomeTitle: "已到家",
    arrivedHomeBody: (n) => `${n}已到家`,
    homeTimerOverdueTitle: "回家計時器逾時",
    homeTimerOverdueBody: (n, l) => l ? `${n}設定的「${l}」計時已到期，但還沒有關閉` : `${n}的回家計時器已逾時`,
    destinationLine: (p) => `目的地：${p}`,
    routeLine: (r) => `路線：${r}`,
    homeTimerDismissedTitle: "回家計時器已關閉",
    homeTimerDismissedBody: (n) => `${n}已關閉回家計時器`,
    silentAlarmTitle: "靜默警報觸發",
    silentAlarmBody: (n) => `${n}連續多次未確認安全簽到，請立即確認其狀況。`,
    silentAlarmTimeline: "靜默警報已升級，已通知所有守護者",
    bleSeparationTitle: "分離提醒",
    bleSeparationBody: (t) => `藍牙標籤「${t}」已超出範圍`,
    duration: (m) => m < 120 ? `${m} 分鐘` : m < 48 * 60 ? `${Math.floor(m / 60)} 小時` : `${Math.floor(m / 1440)} 天`,
    deviceOfflineTitle: (n) => `${n}的手機沒有連線`,
    deviceOfflineBody: (n, d) => `${n}的手機已經 ${d}沒有連線（可能關機、沒電、沒網路、開了飛航模式，或 App 被強制退出、關閉了背景 App 重新整理）`,
    inactivityCheckTitle: "你還好嗎？",
    inactivityCheckBody: "有一段時間沒有看到活動了。點一下「我很好」，讓家人放心。",
    inactivityAlertTitle: (n) => `${n}很久沒有活動了`,
    inactivityStrongTitle: (n) => `請儘快聯絡${n}`,
    inactivityOnlineBody: (n, d) => `${n}已經 ${d}沒有活動跡象（手機在線）`,
    inactivityOfflineBody: (n, d, o) => `${n}已經 ${d}沒有活動跡象，手機也已經 ${o}沒有連線`,
    inactivityNobodyYet: "還沒有家人確認在跟進。",
    ackTitle: (p) => `${p}的提醒有人跟進了`,
    ackContactingBody: (g, p) => `${g}正在聯絡${p}`,
    ackSafeBody: (g, p) => `${g}已確認${p}平安`,
    tripStartedTitle: (n) => `${n}出發了`,
    tripStartedBody: (n, p, e) => e ? `${n}出發去 ${p}，預計 ${e} 到` : `${n}出發去 ${p}`,
    tripArrivedTitle: (n) => `${n}已到達`,
    tripArrivedBody: (n, p) => `${n}已到達 ${p}`,
    tripLateTitle: (n) => `${n}還沒到`,
    tripLateBody: (n, p, e) => `${n}預計 ${e} 到 ${p}，現在還沒到`,
  },
  en: {
    someone: "Your family member",
    arrivalTitle: "Arrived",
    arrivalBody: (n, p) => `${n} arrived${p ? " at " + p : ""}`,
    arrivedHomeTitle: "Got home",
    arrivedHomeBody: (n) => `${n} got home`,
    homeTimerOverdueTitle: "Home timer overdue",
    homeTimerOverdueBody: (n, l) => l ? `${n}'s "${l}" timer ran out and hasn't been turned off` : `${n}'s home timer ran out`,
    destinationLine: (p) => `Destination: ${p}`,
    routeLine: (r) => `Route: ${r}`,
    homeTimerDismissedTitle: "Home timer turned off",
    homeTimerDismissedBody: (n) => `${n} turned off the home timer`,
    silentAlarmTitle: "Silent alarm",
    silentAlarmBody: (n) => `${n} missed several safety check-ins in a row. Please check on them now.`,
    silentAlarmTimeline: "Silent alarm escalated; all guardians notified",
    bleSeparationTitle: "Tag left behind",
    bleSeparationBody: (t) => `Bluetooth tag "${t}" is out of range`,
    duration: (m) => m < 120 ? `${m} minutes` : m < 48 * 60 ? plural(Math.floor(m / 60), "hour") : plural(Math.floor(m / 1440), "day"),
    deviceOfflineTitle: (n) => `${n}'s phone is offline`,
    deviceOfflineBody: (n, d) => `${n}'s phone has not connected for ${d} (it may be off, out of battery, without network or in airplane mode, or the app was force-quit or Background App Refresh is off)`,
    inactivityCheckTitle: "Are you OK?",
    inactivityCheckBody: "We haven't seen any activity for a while. Tap \"I'm OK\" to let your family know.",
    inactivityAlertTitle: (n) => `No activity from ${n} for a long time`,
    inactivityStrongTitle: (n) => `Please contact ${n} soon`,
    inactivityOnlineBody: (n, d) => `No sign of activity from ${n} for ${d} (phone online)`,
    inactivityOfflineBody: (n, d, o) => `No sign of activity from ${n} for ${d}, and the phone has been offline for ${o}`,
    inactivityNobodyYet: "Nobody in the family has said they are on it yet.",
    ackTitle: (p) => `Someone is following up on ${p}`,
    ackContactingBody: (g, p) => `${g} is contacting ${p}`,
    ackSafeBody: (g, p) => `${g} confirmed ${p} is safe`,
    tripStartedTitle: (n) => `${n} is on the way`,
    tripStartedBody: (n, p, e) => e ? `${n} left for ${p}, expected at ${e}` : `${n} left for ${p}`,
    tripArrivedTitle: (n) => `${n} has arrived`,
    tripArrivedBody: (n, p) => `${n} arrived at ${p}`,
    tripLateTitle: (n) => `${n} hasn't arrived yet`,
    tripLateBody: (n, p, e) => `${n} was expected at ${p} at ${e} and hasn't arrived yet`,
  },
  fr: {
    someone: "Votre proche",
    arrivalTitle: "Arrivée",
    arrivalBody: (n, p) => `${n} est arrivé·e${p ? " à " + p : ""}`,
    arrivedHomeTitle: "Rentré·e",
    arrivedHomeBody: (n) => `${n} est rentré·e à la maison`,
    homeTimerOverdueTitle: "Minuteur de retour dépassé",
    homeTimerOverdueBody: (n, l) => l ? `Le minuteur « ${l} » de ${n} est écoulé et n'a pas été arrêté` : `Le minuteur de retour de ${n} est écoulé`,
    destinationLine: (p) => `Destination : ${p}`,
    routeLine: (r) => `Itinéraire : ${r}`,
    homeTimerDismissedTitle: "Minuteur de retour arrêté",
    homeTimerDismissedBody: (n) => `${n} a arrêté le minuteur de retour`,
    silentAlarmTitle: "Alarme silencieuse",
    silentAlarmBody: (n) => `${n} n'a pas confirmé plusieurs pointages de sécurité d'affilée. Vérifiez sans attendre.`,
    silentAlarmTimeline: "Alarme silencieuse déclenchée ; tous les gardiens ont été prévenus",
    bleSeparationTitle: "Balise oubliée",
    bleSeparationBody: (t) => `La balise Bluetooth « ${t} » est hors de portée`,
    duration: (m) => m < 120 ? `${m} minutes` : m < 48 * 60 ? `${Math.floor(m / 60)} heure${Math.floor(m / 60) > 1 ? "s" : ""}` : `${Math.floor(m / 1440)} jours`,
    deviceOfflineTitle: (n) => `Le téléphone de ${n} est hors ligne`,
    deviceOfflineBody: (n, d) => `Le téléphone de ${n} ne s'est pas connecté depuis ${d} (éteint, batterie vide, sans réseau ou en mode Avion ? app fermée de force ou actualisation en arrière-plan désactivée ?)`,
    inactivityCheckTitle: "Tout va bien ?",
    inactivityCheckBody: "Aucune activité depuis un moment. Touchez « Je vais bien » pour rassurer votre famille.",
    inactivityAlertTitle: (n) => `Aucune activité de ${n} depuis longtemps`,
    inactivityStrongTitle: (n) => `Contactez ${n} dès que possible`,
    inactivityOnlineBody: (n, d) => `Aucun signe d'activité de ${n} depuis ${d} (téléphone en ligne)`,
    inactivityOfflineBody: (n, d, o) => `Aucun signe d'activité de ${n} depuis ${d}, et le téléphone est hors ligne depuis ${o}`,
    inactivityNobodyYet: "Personne dans la famille n'a encore dit s'en occuper.",
    ackTitle: (p) => `Quelqu'un s'occupe de ${p}`,
    ackContactingBody: (g, p) => `${g} contacte ${p}`,
    ackSafeBody: (g, p) => `${g} a confirmé que ${p} va bien`,
    tripStartedTitle: (n) => `${n} est en route`,
    tripStartedBody: (n, p, e) => e ? `${n} est parti·e pour ${p}, arrivée prévue à ${e}` : `${n} est parti·e pour ${p}`,
    tripArrivedTitle: (n) => `${n} est arrivé·e`,
    tripArrivedBody: (n, p) => `${n} est arrivé·e à ${p}`,
    tripLateTitle: (n) => `${n} n'est pas encore arrivé·e`,
    tripLateBody: (n, p, e) => `${n} était attendu·e à ${p} à ${e} et n'est pas encore arrivé·e`,
  },
  ja: {
    someone: "ご家族",
    arrivalTitle: "到着報告",
    arrivalBody: (n, p) => `${n}さんが${p ? "「" + p + "」に" : ""}到着しました`,
    arrivedHomeTitle: "帰宅しました",
    arrivedHomeBody: (n) => `${n}さんが帰宅しました`,
    homeTimerOverdueTitle: "帰宅タイマー超過",
    homeTimerOverdueBody: (n, l) => l ? `${n}さんの「${l}」タイマーが終了しましたが、まだ止められていません` : `${n}さんの帰宅タイマーが終了しました`,
    destinationLine: (p) => `目的地：${p}`,
    routeLine: (r) => `ルート：${r}`,
    homeTimerDismissedTitle: "帰宅タイマーを止めました",
    homeTimerDismissedBody: (n) => `${n}さんが帰宅タイマーを止めました`,
    silentAlarmTitle: "サイレントアラーム",
    silentAlarmBody: (n) => `${n}さんが安全確認に続けて応答していません。今すぐ様子を確認してください。`,
    silentAlarmTimeline: "サイレントアラームを発動し、すべての見守り役に通知しました",
    bleSeparationTitle: "置き忘れ通知",
    bleSeparationBody: (t) => `Bluetoothタグ「${t}」が範囲外になりました`,
    duration: (m) => m < 120 ? `${m}分` : m < 48 * 60 ? `${Math.floor(m / 60)}時間` : `${Math.floor(m / 1440)}日`,
    deviceOfflineTitle: (n) => `${n}さんのスマホがオフラインです`,
    deviceOfflineBody: (n, d) => `${n}さんのスマホが${d}つながっていません（電源オフ、電池切れ、圏外、機内モード、アプリの強制終了、App のバックグラウンド更新オフなどの可能性があります）`,
    inactivityCheckTitle: "大丈夫ですか？",
    inactivityCheckBody: "しばらく活動が見られません。「大丈夫」をタップして家族に知らせてください。",
    inactivityAlertTitle: (n) => `${n}さんの活動がしばらくありません`,
    inactivityStrongTitle: (n) => `${n}さんに早めに連絡してください`,
    inactivityOnlineBody: (n, d) => `${n}さんに${d}活動の様子がありません（スマホはオンライン）`,
    inactivityOfflineBody: (n, d, o) => `${n}さんに${d}活動の様子がなく、スマホも${o}つながっていません`,
    inactivityNobodyYet: "まだ家族の誰も対応を伝えていません。",
    ackTitle: (p) => `${p}さんの件、対応中です`,
    ackContactingBody: (g, p) => `${g}さんが${p}さんに連絡しています`,
    ackSafeBody: (g, p) => `${g}さんが${p}さんの無事を確認しました`,
    tripStartedTitle: (n) => `${n}さんが出発しました`,
    tripStartedBody: (n, p, e) => e ? `${n}さんが${p}に向けて出発しました。${e}ごろ到着予定です` : `${n}さんが${p}に向けて出発しました`,
    tripArrivedTitle: (n) => `${n}さんが到着しました`,
    tripArrivedBody: (n, p) => `${n}さんが${p}に到着しました`,
    tripLateTitle: (n) => `${n}さんがまだ到着していません`,
    tripLateBody: (n, p, e) => `${n}さんは${e}に${p}へ到着予定でしたが、まだ到着していません`,
  },
};

export function alertCopy(lang: Lang): AlertCopy {
  return COPY[lang] ?? COPY.zh;
}

/** The copy in this user's language (their stored locale) */
export async function alertCopyFor(userId: string): Promise<AlertCopy> {
  const doc = await admin.firestore().collection("users").doc(userId).get();
  return alertCopy(userLang(doc.data()));
}

/** The person's name, or "your family member" in the recipient's language */
export function nameOr(name: unknown, copy: AlertCopy): string {
  return typeof name === "string" && name.trim() ? name.trim() : copy.someone;
}
