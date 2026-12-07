/**
 * Push notification content (per-locale strings, payloads) for every alert the
 * backend sends. Delivery goes straight to Apple (services/push.ts → services/apns.ts);
 * the name is historical — FCM can't deliver to the raw APNs tokens the app registers.
 */
import { normalizeLocale } from "./locale";
import * as admin from "firebase-admin";
import { sendPushToUser, PushResult, throwIfPushFailed } from "./push";

const db = admin.firestore();

// Per-locale notification strings
const fcmStrings: Record<string, {
  sosTitle: string;
  sosBody: (name: string, loc?: string) => string;
  sosBattery: (pct: number) => string;
  checkinTitle: string;
  checkinBody: (name: string) => string;
  heartbeatTitle: string;
  heartbeatBody: (name: string, mins: number) => string;
  resolvedTitle: string;
  resolvedBody: (name: string) => string;
  homeSafeTitle: (name: string) => string;
  homeSafeBody: (city: string, time: string, note?: string) => string;
  ackOthersTitle: string;
  ackOthersBody: (guardian: string, person: string) => string;
  ackProtectedTitle: string;
  ackProtectedBody: (guardian: string) => string;
  sosSafeTitle: (name: string) => string;
  sosSafeBody: string;
  /** Ended on the phone with only a typed word (no Face ID / passcode on it) */
  sosEndedUnverifiedTitle: (name: string) => string;
  sosEndedUnverifiedBody: string;
  routeTitle: (name: string) => string;
  routeBody: (place: string, mode: string) => string;
  crewSosTitle: (name: string) => string;
  crewSosBody: (distance: string | null) => string;
  crewGoingTitle: (name: string) => string;
  crewCantTitle: (name: string) => string;
  crewResponseBody: (distance: string | null) => string;
  /** Night-shift check, to the rider */
  stillOkTitle: string;
  stillOkBody: string;
  /** No answer to "Still OK?", to the shift's watchers */
  stillOkMissedTitle: (name: string) => string;
  stillOkMissedBody: string;
  /** A rider reported a crash and isn't hurt */
  crashReportedTitle: (name: string) => string;
  crashReportedBody: string;
  shiftOverdueTitle: (name: string) => string;
  shiftOverdueBody: (minutes: number) => string;
  watchRequestTitle: (name: string) => string;
  watchRequestBody: string;
  watchBackTitle: (name: string) => string;
  watchBackBody: string;
  familyWatchRequestTitle: (name: string) => string;
  familyWatchRequestBody: string;
  familyWatchStartedTitle: (name: string) => string;
  familyWatchStartedBody: string;
  /** A guardian made a police report about this person (transparency) */
  incidentReportTitle: (name: string) => string;
  incidentReportBody: string;
  /** A fall was detected and they tapped "I'm OK" (to guardians) */
  fallDismissedTitle: (name: string) => string;
  fallDismissedBody: string;
  /** A guardian asks the person to turn on automatic trips (only they can) */
  autoTripRequestTitle: string;
  autoTripRequestBody: (name: string) => string;
  /** The SOS was "ended" with the duress code, or someone keeps failing to end it (to guardians) */
  coercionTitle: (name: string) => string;
  coercionDuressBody: string;
  endFailedTitle: (name: string) => string;
  endFailedBody: (attempts: number) => string;
}> = {
  zh: {
    sosTitle: "紧急求助",
    sosBody: (name, loc) => `${name}正在求助${loc ? "，位于" + loc : ""}`,
    sosBattery: (pct) => `电量 ${pct}%`,
    checkinTitle: "报平安提醒",
    checkinBody: (name) => `${name}今天还没有报平安`,
    heartbeatTitle: "设备离线提醒",
    heartbeatBody: (name, mins) => `${name}的手机已 ${mins} 分钟未上报信号`,
    resolvedTitle: "求助已结束",
    resolvedBody: (name) => `${name}确认你已安全，结束了这次求助`,
    homeSafeTitle: (name) => `${name}已平安到家`,
    homeSafeBody: (city, time, note) => [city, time].filter(Boolean).join(" · ") + (note ? `\n${note}` : ""),
    ackOthersTitle: "已有人接手",
    ackOthersBody: (g, p) => `${g}正在处理${p}的求助，自动呼叫已停止`,
    ackProtectedTitle: "家人已收到",
    ackProtectedBody: (g) => `${g}已收到你的求助，正在处理`,
    sosSafeTitle: (name) => `${name}已安全`,
    sosSafeBody: "她自己结束了求助。",
    sosEndedUnverifiedTitle: (name) => `${name}的求助已在手机上结束`,
    sosEndedUnverifiedBody: "在手机上结束，未经面容 ID / 锁屏密码验证（该手机未设密码）。请联系对方确认平安。",
    routeTitle: (name) => `${name}正在前往`,
    routeBody: (place, mode) => `${place}（${mode === "driving" ? "开车" : mode === "transit" ? "公共交通" : "步行"}）· 打开守灯查看路线和实时位置`,
    crewSosTitle: (name) => `${name}需要帮助`,
    crewSosBody: (d) => `${d ? "距你 " + d + "，" : ""}先拨打急救电话，安全的话再过去帮忙`,
    crewGoingTitle: (name) => `${name}正在赶来`,
    crewCantTitle: (name) => `${name}无法过来`,
    crewResponseBody: (d) => d ? `距你 ${d}` : "车队成员已回应",
    stillOkTitle: "还好吗？",
    stillOkBody: "点开回复“我没事”。10 分钟内没有回应会通知关注你的人。",
    stillOkMissedTitle: (name) => `${name}没有回应“还好吗？”`,
    stillOkMissedBody: "请尝试联系对方。",
    crashReportedTitle: (name) => `${name}报告了一次车祸`,
    crashReportedBody: "对方说没有受伤。点开查看位置。",
    shiftOverdueTitle: (name) => `${name}还没结束班次`,
    shiftOverdueBody: (m) => `计划下班已过 ${m} 分钟，还没有报平安。打个电话确认一下。`,
    watchRequestTitle: (name) => `${name}请你照看这次班次`,
    watchRequestBody: "如果班次超时未结束或发出求助，你会收到提醒。",
    watchBackTitle: (name) => `${name}也开始照看你的班次`,
    watchBackBody: "你们现在互相照看。",
    familyWatchRequestTitle: (name) => `${name}也想照看你`,
    familyWatchRequestBody: "同意后，你求助时 TA 也会收到提醒，并能看到你的位置。不额外收费。",
    familyWatchStartedTitle: (name) => `你现在也能照看${name}了`,
    familyWatchStartedBody: "TA 求助时你会收到提醒。",
    incidentReportTitle: (name) => `${name}生成了一份报警材料`,
    incidentReportBody: "其中包含你在所选时段的位置记录。可在「记录」中查看。",
    fallDismissedTitle: (name) => `${name}的手机检测到一次跌倒`,
    fallDismissedBody: "TA 已确认自己没事。",
    autoTripRequestTitle: "自动行程",
    autoTripRequestBody: (name) => `${name}请你开启自动行程。只有你自己能开启。`,
    coercionTitle: (name) => `${name}可能被胁迫`,
    coercionDuressBody: "求助是用胁迫码结束的。对方手机上显示已结束，但求助仍在进行，位置仍在共享。给对方打电话可能会惊动身边的人。",
    endFailedTitle: (name) => `有人试图结束${name}的求助`,
    endFailedBody: (n) => `对方手机上结束求助的验证已失败 ${n} 次。求助仍在进行。`,
  },
  "zh-Hant": {
    sosTitle: "緊急求助",
    sosBody: (name, loc) => `${name}正在求助${loc ? "，位於" + loc : ""}`,
    sosBattery: (pct) => `電量 ${pct}%`,
    checkinTitle: "報平安提醒",
    checkinBody: (name) => `${name}今天還沒有報平安`,
    heartbeatTitle: "裝置離線提醒",
    heartbeatBody: (name, mins) => `${name}的手機已 ${mins} 分鐘未上報訊號`,
    resolvedTitle: "求助已結束",
    resolvedBody: (name) => `${name}確認你已安全，結束了這次求助`,
    homeSafeTitle: (name) => `${name}已平安到家`,
    homeSafeBody: (city, time, note) => [city, time].filter(Boolean).join(" · ") + (note ? `\n${note}` : ""),
    ackOthersTitle: "已有人接手",
    ackOthersBody: (g, p) => `${g}正在處理${p}的求助，自動呼叫已停止`,
    ackProtectedTitle: "家人已收到",
    ackProtectedBody: (g) => `${g}已收到你的求助，正在處理`,
    sosSafeTitle: (name) => `${name}已安全`,
    sosSafeBody: "她自己結束了求助。",
    sosEndedUnverifiedTitle: (name) => `${name}的求助已在手機上結束`,
    sosEndedUnverifiedBody: "在手機上結束，未經 Face ID / 鎖定畫面密碼驗證（該手機未設密碼）。請聯絡對方確認平安。",
    routeTitle: (name) => `${name}正在前往`,
    routeBody: (place, mode) => `${place}（${mode === "driving" ? "開車" : mode === "transit" ? "大眾運輸" : "步行"}）· 打開守燈查看路線和即時位置`,
    crewSosTitle: (name) => `${name}需要幫助`,
    crewSosBody: (d) => `${d ? "距你 " + d + "，" : ""}先撥打緊急電話，安全的話再過去幫忙`,
    crewGoingTitle: (name) => `${name}正在趕來`,
    crewCantTitle: (name) => `${name}無法過來`,
    crewResponseBody: (d) => d ? `距你 ${d}` : "車隊成員已回應",
    stillOkTitle: "還好嗎？",
    stillOkBody: "點開回覆「我沒事」。10 分鐘內沒有回應會通知關注你的人。",
    stillOkMissedTitle: (name) => `${name}沒有回應「還好嗎？」`,
    stillOkMissedBody: "請嘗試聯絡對方。",
    crashReportedTitle: (name) => `${name}報告了一次車禍`,
    crashReportedBody: "對方說沒有受傷。點開查看位置。",
    shiftOverdueTitle: (name) => `${name}還沒結束班次`,
    shiftOverdueBody: (m) => `計畫下班已過 ${m} 分鐘，還沒有報平安。打個電話確認一下。`,
    watchRequestTitle: (name) => `${name}請你照看這次班次`,
    watchRequestBody: "如果班次超時未結束或發出求助，你會收到提醒。",
    watchBackTitle: (name) => `${name}也開始照看你的班次`,
    watchBackBody: "你們現在互相照看。",
    familyWatchRequestTitle: (name) => `${name}也想照看你`,
    familyWatchRequestBody: "同意後，你求助時對方也會收到提醒，並能看到你的位置。不額外收費。",
    familyWatchStartedTitle: (name) => `你現在也能照看${name}了`,
    familyWatchStartedBody: "對方求助時你會收到提醒。",
    incidentReportTitle: (name) => `${name}產生了一份報警資料`,
    incidentReportBody: "其中包含你在所選時段的位置紀錄。可在「紀錄」中查看。",
    fallDismissedTitle: (name) => `${name}的手機偵測到一次跌倒`,
    fallDismissedBody: "對方已確認自己沒事。",
    autoTripRequestTitle: "自動行程",
    autoTripRequestBody: (name) => `${name}請你開啟自動行程。只有你自己能開啟。`,
    coercionTitle: (name) => `${name}可能被脅迫`,
    coercionDuressBody: "求助是用脅迫碼結束的。對方手機上顯示已結束，但求助仍在進行，位置仍在共享。給對方打電話可能會驚動身邊的人。",
    endFailedTitle: (name) => `有人試圖結束${name}的求助`,
    endFailedBody: (n) => `對方手機上結束求助的驗證已失敗 ${n} 次。求助仍在進行。`,
  },
  en: {
    sosTitle: "Emergency SOS",
    sosBody: (name, loc) => `${name} is calling for help${loc ? " near " + loc : ""}`,
    sosBattery: (pct) => `battery ${pct}%`,
    checkinTitle: "Check-in Reminder",
    checkinBody: (name) => `${name} hasn't checked in today`,
    heartbeatTitle: "Device Offline",
    heartbeatBody: (name, mins) => `${name}'s phone has been offline for ${mins} minutes`,
    resolvedTitle: "SOS closed",
    resolvedBody: (name) => `${name} confirmed you're safe and closed your SOS`,
    homeSafeTitle: (name) => `${name} is home safe`,
    homeSafeBody: (city, time, note) => [city, time].filter(Boolean).join(" · ") + (note ? `\n${note}` : ""),
    ackOthersTitle: "Someone is on it",
    ackOthersBody: (g, p) => `${g} is handling ${p}'s SOS — automatic calls stopped`,
    ackProtectedTitle: "Your family has it",
    ackProtectedBody: (g) => `${g} got your SOS and is responding`,
    sosSafeTitle: (name) => `${name} is safe`,
    sosSafeBody: "They ended the SOS themselves.",
    sosEndedUnverifiedTitle: (name) => `${name}'s SOS was ended on their phone`,
    sosEndedUnverifiedBody: "Ended on their phone without Face ID / passcode (none is set on it). Check on them.",
    routeTitle: (name) => `${name} is heading to`,
    routeBody: (place, mode) => `${place} (${mode === "driving" ? "driving" : mode === "transit" ? "public transport" : "on foot"}) · open Beaconify for the route and live location`,
    crewSosTitle: (name) => `${name} needs help`,
    crewSosBody: (d) => `${d ? d + " away · " : ""}Call emergency services first, then go only if it's safe`,
    crewGoingTitle: (name) => `${name} is on the way`,
    crewCantTitle: (name) => `${name} can't come`,
    crewResponseBody: (d) => d ? `${d} away` : "Your crew answered",
    stillOkTitle: "Still OK?",
    stillOkBody: "Tap to answer \"I'm OK\". No answer in 10 minutes and your watchers are told.",
    stillOkMissedTitle: (name) => `${name} didn't answer "Still OK?"`,
    stillOkMissedBody: "Try to reach them.",
    crashReportedTitle: (name) => `${name} reported a crash`,
    crashReportedBody: "They say they're not hurt. Tap to see where.",
    shiftOverdueTitle: (name) => `${name} hasn't ended their shift`,
    shiftOverdueBody: (m) => `${m} min past the planned end with no check-in. Give them a call.`,
    watchRequestTitle: (name) => `${name} asked you to watch their shift`,
    watchRequestBody: "You'll be alerted if they call SOS or the shift runs late.",
    watchBackTitle: (name) => `${name} is watching your shifts too`,
    watchBackBody: "You now look out for each other.",
    familyWatchRequestTitle: (name) => `${name} would like to watch over you too`,
    familyWatchRequestBody: "If you agree, they're alerted when you call SOS and can see your location. No extra charge.",
    familyWatchStartedTitle: (name) => `You can now watch over ${name} too`,
    familyWatchStartedBody: "You'll be alerted if they call SOS.",
    incidentReportTitle: (name) => `${name} created a police report about you`,
    incidentReportBody: "It includes your location history for the chosen period. See Records.",
    fallDismissedTitle: (name) => `${name}'s phone detected a fall`,
    fallDismissedBody: "They confirmed they're OK.",
    autoTripRequestTitle: "Automatic trips",
    autoTripRequestBody: (name) => `${name} asked you to turn on automatic trips. Only you can turn it on.`,
    coercionTitle: (name) => `Possible coercion: ${name}`,
    coercionDuressBody: "The SOS was ended with the duress code. Their phone shows it as ended, but the SOS is still on and their location is still shared. Calling their phone may alert whoever is with them.",
    endFailedTitle: (name) => `Someone is trying to end ${name}'s SOS`,
    endFailedBody: (n) => `${n} failed attempts to end the SOS on their phone. The SOS is still on.`,
  },
  fr: {
    sosTitle: "SOS Urgence",
    sosBody: (name, loc) => `${name} demande de l'aide${loc ? " près de " + loc : ""}`,
    sosBattery: (pct) => `batterie ${pct} %`,
    checkinTitle: "Rappel de signal",
    checkinBody: (name) => `${name} n'a pas donné signe de vie aujourd'hui`,
    heartbeatTitle: "Appareil hors ligne",
    heartbeatBody: (name, mins) => `Le téléphone de ${name} est hors ligne depuis ${mins} minutes`,
    resolvedTitle: "SOS terminé",
    resolvedBody: (name) => `${name} a confirmé que vous êtes en sécurité et a clos votre SOS`,
    homeSafeTitle: (name) => `${name} est bien rentré(e)`,
    homeSafeBody: (city, time, note) => [city, time].filter(Boolean).join(" · ") + (note ? `\n${note}` : ""),
    ackOthersTitle: "Quelqu'un s'en occupe",
    ackOthersBody: (g, p) => `${g} gère le SOS de ${p} — appels automatiques arrêtés`,
    ackProtectedTitle: "Votre famille est là",
    ackProtectedBody: (g) => `${g} a reçu votre SOS et intervient`,
    sosSafeTitle: (name) => `${name} est en sécurité`,
    sosSafeBody: "La personne a mis fin au SOS elle-même.",
    sosEndedUnverifiedTitle: (name) => `Le SOS de ${name} a été arrêté sur son téléphone`,
    sosEndedUnverifiedBody: "Arrêté sur son téléphone sans Face ID / code (aucun code n'y est défini). Prenez de ses nouvelles.",
    routeTitle: (name) => `${name} se rend à`,
    routeBody: (place, mode) => `${place} (${mode === "driving" ? "en voiture" : mode === "transit" ? "en transports" : "à pied"}) · ouvrez Beaconify pour l'itinéraire et la position en direct`,
    crewSosTitle: (name) => `${name} a besoin d'aide`,
    crewSosBody: (d) => `${d ? "À " + d + " · " : ""}Appelez d'abord les secours, puis allez-y seulement si c'est sûr`,
    crewGoingTitle: (name) => `${name} arrive`,
    crewCantTitle: (name) => `${name} ne peut pas venir`,
    crewResponseBody: (d) => d ? `À ${d}` : "Votre équipe a répondu",
    stillOkTitle: "Toujours OK ?",
    stillOkBody: "Touchez pour répondre « Ça va ». Sans réponse en 10 minutes, vos proches sont prévenus.",
    stillOkMissedTitle: (name) => `${name} n'a pas répondu à « Toujours OK ? »`,
    stillOkMissedBody: "Essayez de le joindre.",
    crashReportedTitle: (name) => `${name} a signalé un accident`,
    crashReportedBody: "Pas de blessure selon lui. Touchez pour voir où.",
    shiftOverdueTitle: (name) => `${name} n'a pas terminé son service`,
    shiftOverdueBody: (m) => `${m} min après la fin prévue, sans signe de vie. Appelez pour vérifier.`,
    watchRequestTitle: (name) => `${name} vous demande de veiller sur son service`,
    watchRequestBody: "Vous serez prévenu en cas de SOS ou si le service se prolonge.",
    watchBackTitle: (name) => `${name} veille aussi sur vos services`,
    watchBackBody: "Vous veillez désormais l'un sur l'autre.",
    familyWatchRequestTitle: (name) => `${name} aimerait aussi veiller sur vous`,
    familyWatchRequestBody: "Si vous acceptez, cette personne est prévenue en cas de SOS et voit votre position. Sans frais en plus.",
    familyWatchStartedTitle: (name) => `Vous pouvez aussi veiller sur ${name}`,
    familyWatchStartedBody: "Vous serez prévenu en cas de SOS.",
    incidentReportTitle: (name) => `${name} a créé un rapport pour la police vous concernant`,
    incidentReportBody: "Il contient votre historique de position pour la période choisie. Voir Historique.",
    fallDismissedTitle: (name) => `Le téléphone de ${name} a détecté une chute`,
    fallDismissedBody: "Cette personne a confirmé qu'elle va bien.",
    autoTripRequestTitle: "Trajets automatiques",
    autoTripRequestBody: (name) => `${name} vous demande d'activer les trajets automatiques. Vous êtes la seule personne à pouvoir les activer.`,
    coercionTitle: (name) => `Contrainte possible : ${name}`,
    coercionDuressBody: "Le SOS a été arrêté avec le code de contrainte. Son téléphone l'affiche comme terminé, mais le SOS continue et sa position est toujours partagée. L'appeler pourrait alerter la personne qui est avec elle.",
    endFailedTitle: (name) => `Quelqu'un tente d'arrêter le SOS de ${name}`,
    endFailedBody: (n) => `${n} tentatives échouées pour arrêter le SOS sur son téléphone. Le SOS continue.`,
  },
  ja: {
    sosTitle: "緊急SOS",
    sosBody: (name, loc) => `${name}さんが助けを求めています${loc ? "（" + loc + "付近）" : ""}`,
    sosBattery: (pct) => `バッテリー残量 ${pct}%`,
    checkinTitle: "無事報告のお知らせ",
    checkinBody: (name) => `${name}さんから今日の無事報告がまだありません`,
    heartbeatTitle: "端末がオフラインです",
    heartbeatBody: (name, mins) => `${name}さんのスマートフォンが${mins}分間オフラインです`,
    resolvedTitle: "SOSを終了しました",
    resolvedBody: (name) => `${name}さんがあなたの安全を確認し、SOSを終了しました`,
    homeSafeTitle: (name) => `${name}さんが無事に帰宅しました`,
    homeSafeBody: (city, time, note) => [city, time].filter(Boolean).join(" · ") + (note ? `\n${note}` : ""),
    ackOthersTitle: "対応中の人がいます",
    ackOthersBody: (g, p) => `${g}さんが${p}さんのSOSに対応しています。自動発信は停止しました`,
    ackProtectedTitle: "家族に届きました",
    ackProtectedBody: (g) => `${g}さんがあなたのSOSを受け取り、対応しています`,
    sosSafeTitle: (name) => `${name}さんは無事です`,
    sosSafeBody: "本人がSOSを終了しました。",
    sosEndedUnverifiedTitle: (name) => `${name}さんのSOSが本人の電話で終了されました`,
    sosEndedUnverifiedBody: "Face ID / パスコードなしで終了されました（パスコード未設定の電話）。本人の無事を確認してください。",
    routeTitle: (name) => `${name}さんが向かっています`,
    routeBody: (place, mode) => `${place}（${mode === "driving" ? "車" : mode === "transit" ? "公共交通" : "徒歩"}）· Beaconify でルートと現在地を確認できます`,
    crewSosTitle: (name) => `${name}さんが助けを求めています`,
    crewSosBody: (d) => `${d ? d + "先 · " : ""}まず緊急番号に電話し、安全な場合のみ向かってください`,
    crewGoingTitle: (name) => `${name}さんが向かっています`,
    crewCantTitle: (name) => `${name}さんは行けません`,
    crewResponseBody: (d) => d ? `${d}先` : "クルーが応答しました",
    stillOkTitle: "大丈夫ですか？",
    stillOkBody: "タップして「無事」と答えてください。10 分以内に応答がないと見守る人に通知します。",
    stillOkMissedTitle: (name) => `${name}さんが「大丈夫？」に応答しません`,
    stillOkMissedBody: "連絡を取ってみてください。",
    crashReportedTitle: (name) => `${name}さんが事故を報告しました`,
    crashReportedBody: "けがはないそうです。タップして場所を確認。",
    shiftOverdueTitle: (name) => `${name}さんのシフトが終わっていません`,
    shiftOverdueBody: (m) => `予定の終了から${m}分過ぎても安否報告がありません。電話で確認してください。`,
    watchRequestTitle: (name) => `${name}さんがシフトの見守りを頼んでいます`,
    watchRequestBody: "SOS やシフトの延長があれば通知します。",
    watchBackTitle: (name) => `${name}さんもあなたのシフトを見守ります`,
    watchBackBody: "お互いに見守る関係になりました。",
    familyWatchRequestTitle: (name) => `${name}さんもあなたを見守りたいそうです`,
    familyWatchRequestBody: "同意すると、SOS のときに通知が届き、位置も見えるようになります。追加料金はありません。",
    familyWatchStartedTitle: (name) => `${name}さんのことも見守れるようになりました`,
    familyWatchStartedBody: "SOS があれば通知が届きます。",
    incidentReportTitle: (name) => `${name}さんが警察向けの報告書を作成しました`,
    incidentReportBody: "選んだ期間のあなたの位置記録が含まれます。「記録」で確認できます。",
    fallDismissedTitle: (name) => `${name}さんのスマホが転倒を検知しました`,
    fallDismissedBody: "ご本人が大丈夫だと確認しました。",
    autoTripRequestTitle: "自動の移動記録",
    autoTripRequestBody: (name) => `${name}さんが自動の移動記録をオンにするよう頼んでいます。オンにできるのはあなただけです。`,
    coercionTitle: (name) => `${name}さんが脅されている可能性があります`,
    coercionDuressBody: "SOSは脅迫コードで終了されました。本人の画面では終了と表示されていますが、SOSは続いており、位置情報も共有中です。本人に電話すると、そばにいる人に気づかれるおそれがあります。",
    endFailedTitle: (name) => `${name}さんのSOSを誰かが終了しようとしています`,
    endFailedBody: (n) => `本人の電話でSOS終了の認証に${n}回失敗しました。SOSは続いています。`,
  },
};

function getStrings(locale: string) {
  // normalizeLocale keeps "zh-Hant" (Hong Kong, Macao, Taiwan) apart from "zh".
  const lang = normalizeLocale(locale) ?? "zh";
  return fcmStrings[lang] || fcmStrings.zh;
}

/**
 * Critical alerts need Apple's com.apple.developer.usernotifications.critical-alerts
 * entitlement. Until Apple grants it, SOS pushes use the time-sensitive
 * interruption level (entitlement shipped in the app). Flip with the
 * CRITICAL_ALERTS_ENABLED env var once the entitlement is approved.
 */
export function criticalAlertsEnabled(): boolean {
  return process.env.CRITICAL_ALERTS_ENABLED === "true";
}

/**
 * SOS APNs payload. Critical only when Apple has granted the entitlement
 * (CRITICAL_ALERTS_ENABLED) AND the guardian opted in to SOS critical alerts;
 * otherwise Time Sensitive.
 */
export function sosApsPayload(title: string, body: string, guardianOptedIn = true): Record<string, unknown> {
  const critical = criticalAlertsEnabled() && guardianOptedIn;
  return {
    // A critical alert needs the sound dictionary (critical: 1 in the APNs payload;
    // services/push.ts converts `true` to 1).
    sound: critical ? { critical: true, name: "sos_alert.caf", volume: 1.0 } : "sos_alert.caf",
    "interruption-level": critical ? "critical" : "time-sensitive",
    "relevance-score": 1.0,
    category: "SOS_ALERT",
    alert: { title, body },
    // Also wakes the guardian's app, which puts the SOS on its lock-screen card
    "content-available": 1,
  };
}

/**
 * Get user's preferred locale (defaults to "zh").
 */
async function getUserLocale(userId: string): Promise<string> {
  const userDoc = await db.collection("users").doc(userId).get();
  return userDoc.exists ? userDoc.data()?.locale || "zh" : "zh";
}

/**
 * Check if a user has a specific notification type enabled.
 * Returns true by default if no preference is stored.
 */
async function isNotifEnabled(
  userId: string,
  prefKey: string
): Promise<boolean> {
  const userDoc = await db.collection("users").doc(userId).get();
  return prefEnabled(userDoc.exists ? userDoc.data() : undefined, prefKey);
}

/** A notification preference from an already-read user document (default on). */
function prefEnabled(user: admin.firestore.DocumentData | undefined, prefKey: string): boolean {
  const prefs = user?.notificationPrefs;
  if (!prefs || prefs[prefKey] === undefined) return true;
  return prefs[prefKey] === true;
}

export type { PushResult };

export interface SOSAlertDetails {
  protectedPersonId?: string;
  locationDescription?: string | null;
  batteryLevel?: number | null;
  latitude?: number | null;
  longitude?: number | null;
}

/**
 * Send SOS critical alert to a guardian.
 */
export async function sendSOSAlert(
  guardianId: string,
  protectedPersonName: string,
  sosEventId: string,
  detailsOrLocation?: SOSAlertDetails | string,
  /** The guardian's user document when the caller already read it (SOS fan-out reads each once) */
  recipient?: admin.firestore.DocumentData | null
): Promise<PushResult> {
  const details: SOSAlertDetails =
    typeof detailsOrLocation === "string"
      ? { locationDescription: detailsOrLocation }
      : detailsOrLocation ?? {};
  // One read of the guardian (language + Critical Alerts consent), or none when passed in
  const user = recipient !== undefined && recipient !== null
    ? recipient
    : (await db.collection("users").doc(guardianId).get()).data();
  // SOS alerts ignore the sosAlerts preference on purpose: a guardian cannot
  // opt out of being told that someone they protect is calling for help.
  const s = getStrings(user?.locale || "zh");
  const battery = typeof details.batteryLevel === "number" && details.batteryLevel >= 0
    ? s.sosBattery(Math.round(details.batteryLevel * 100))
    : null;
  const body = [s.sosBody(protectedPersonName, details.locationDescription ?? undefined), battery]
    .filter(Boolean).join(" · ");
  // Guardians opt in to Critical Alerts when they join a circle and can turn
  // them off in the app; without consent the SOS is sent as Time Sensitive.
  const critical = prefEnabled(user, "sosCriticalAlerts");

  const result = await sendPushToUser(guardianId, {
    notification: { title: s.sosTitle, body },
    pushType: "alert",
    priority: 10,
    aps: sosApsPayload(s.sosTitle, body, critical),
    data: {
      action: "sos_alert",
      sos_id: sosEventId,
      person_id: details.protectedPersonId ?? "",
      protected_person_name: protectedPersonName,
      ...(typeof details.batteryLevel === "number" && { battery: String(details.batteryLevel) }),
      ...(typeof details.latitude === "number" && typeof details.longitude === "number" && {
        lat: String(details.latitude),
        lng: String(details.longitude),
      }),
    },
  }, "SOS alert");
  if (result.successCount + result.failureCount === 0) {
    console.warn(`[Push] No device registered for guardian ${guardianId}`);
  } else {
    console.log(
      `[Push] SOS alert sent to ${guardianId}: ${result.successCount} success, ${result.failureCount} failure`
    );
  }
  return result;
}

/**
 * Send check-in reminder push to a guardian.
 */
export async function sendCheckinReminder(
  guardianId: string,
  protectedPersonName: string
): Promise<void> {
  if (!(await isNotifEnabled(guardianId, "checkinOverdue"))) return;

  const locale = await getUserLocale(guardianId);
  const s = getStrings(locale);

  const r = await sendPushToUser(guardianId, {
    notification: {
      title: s.checkinTitle,
      body: s.checkinBody(protectedPersonName),
    },
    aps: {
      sound: "default",
      category: "CHECKIN_REMINDER",
    },
    data: {
      action: "checkin_reminder",
    },
  }, "check-in reminder");
  // Sent from an outbox: a throw is what makes it retry this guardian
  throwIfPushFailed(r, "check-in reminder");
}

/**
 * Send heartbeat missing warning to a guardian.
 */
export async function sendHeartbeatMissingAlert(
  guardianId: string,
  protectedPersonName: string,
  lastSeenMinutes: number
): Promise<void> {
  if (!(await isNotifEnabled(guardianId, "checkinOverdue"))) return;

  const locale = await getUserLocale(guardianId);
  const s = getStrings(locale);

  const r = await sendPushToUser(guardianId, {
    notification: {
      title: s.heartbeatTitle,
      body: s.heartbeatBody(protectedPersonName, lastSeenMinutes),
    },
    aps: {
      sound: "default",
    },
    data: {
      action: "heartbeat_missing",
    },
  }, "heartbeat alert");
  // Sent from an outbox: a throw is what makes it retry this guardian
  throwIfPushFailed(r, "heartbeat alert");
}

/**
 * Send silent push to wake the iOS app for heartbeat.
 */
export async function sendSilentPush(userId: string): Promise<void> {
  await sendPushToUser(userId, {
    pushType: "background",
    priority: 5,
    aps: {
      "content-available": 1,
    },
    data: {
      action: "heartbeat_wake",
    },
  }, "silent push");
}

/**
 * Send SOS resolution notification to the protected person.
 */
export async function sendSOSResolvedNotification(
  protectedPersonId: string,
  resolvedByName: string,
  sosId = "",
  /**
   * The person "ended" this SOS with the duress code, so their phone already shows it
   * as over: wake the app to drop its copy without a banner that would tell whoever
   * holds the phone the SOS had still been running.
   */
  silent = false
): Promise<void> {
  if (silent) {
    await sendPushToUser(protectedPersonId, {
      data: { action: "sos_resolved", sos_id: sosId },
      aps: { "content-available": 1 },
    }, "SOS resolved (silent)");
    return;
  }
  const locale = await getUserLocale(protectedPersonId);
  const s = getStrings(locale);

  await sendPushToUser(protectedPersonId, {
    notification: {
      title: s.resolvedTitle,
      body: s.resolvedBody(resolvedByName),
    },
    data: {
      // The app drops its local copy of the SOS on this
      action: "sos_resolved",
      sos_id: sosId,
    },
  }, "SOS resolved");
}

async function sendSimple(
  userId: string,
  title: string,
  body: string,
  data: Record<string, string>,
  aps: Record<string, unknown> = { sound: "default" }
): Promise<PushResult> {
  return sendPushToUser(userId, {
    notification: { title, body },
    aps: { ...aps, alert: { title, body } },
    data,
  }, data.action ?? "push");
}

/**
 * "Mom is home safe · Chengdu 18:58" to a guardian (Home Safe / check-in).
 * Respects the guardian's checkinReminder (check-in notifications) preference.
 */
export async function sendHomeSafeNotification(
  guardianId: string,
  protectedPersonId: string,
  personName: string,
  city: string,
  localTime: string,
  note?: string
): Promise<boolean> {
  if (!(await isNotifEnabled(guardianId, "checkinReminder"))) return false;
  const s = getStrings(await getUserLocale(guardianId));
  const r = await sendSimple(guardianId, s.homeSafeTitle(personName), s.homeSafeBody(city, localTime, note), {
    action: "checkin_safe",
    person_id: protectedPersonId,
  });
  return !r.allFailed;
}

/** "Sarah is handling Mom's SOS — automatic calls stopped" to the other guardians. */
export async function sendSOSAcknowledgedToGuardian(
  guardianId: string,
  ackGuardianName: string,
  personName: string,
  sosEventId: string,
  protectedPersonId: string
): Promise<void> {
  const s = getStrings(await getUserLocale(guardianId));
  await sendSimple(guardianId, s.ackOthersTitle, s.ackOthersBody(ackGuardianName, personName), {
    action: "sos_acknowledged",
    sos_id: sosEventId,
    person_id: protectedPersonId,
  }, { sound: "default", "interruption-level": "time-sensitive", "content-available": 1 });
}

/** "Sarah got your SOS and is responding" to the person who raised it. */
export async function sendSOSAcknowledgedToProtected(
  protectedPersonId: string,
  ackGuardianName: string,
  sosEventId: string
): Promise<void> {
  const s = getStrings(await getUserLocale(protectedPersonId));
  await sendSimple(protectedPersonId, s.ackProtectedTitle, s.ackProtectedBody(ackGuardianName), {
    action: "sos_acknowledged",
    sos_id: sosEventId,
  }, { sound: "default", "interruption-level": "time-sensitive", "content-available": 1 });
}

/**
 * "Mom is safe — she ended the SOS herself" to each guardian. `unverified`: it was
 * ended with only a typed word (the phone has no passcode), so never "safe": "ended on
 * their phone without Face ID / passcode — check on them".
 */
export async function sendSOSEndedByPersonNotification(
  guardianId: string, personName: string, sosEventId: string, protectedPersonId: string, unverified = false
): Promise<void> {
  const s = getStrings(await getUserLocale(guardianId));
  const title = unverified ? s.sosEndedUnverifiedTitle(personName) : s.sosSafeTitle(personName);
  const body = unverified ? s.sosEndedUnverifiedBody : s.sosSafeBody;
  await sendSimple(guardianId, title, body, {
    action: "sos_resolved_by_person", sos_id: sosEventId, person_id: protectedPersonId,
  }, { sound: "default", "interruption-level": "time-sensitive", "content-available": 1 });
}

/**
 * "Possible coercion" to a guardian: the person "ended" the SOS with the duress code
 * (`duress`: the SOS goes on, their phone shows it ended) or the phone saw too many
 * failed attempts to end it (`endFailed`). Sent like an SOS alert (Critical when the
 * guardian opted in) because it is one.
 */
export async function sendSOSCoercionAlert(
  guardianId: string,
  personName: string,
  sosEventId: string,
  protectedPersonId: string,
  kind: "duress" | "endFailed",
  attempts = 0
): Promise<PushResult> {
  const user = (await db.collection("users").doc(guardianId).get()).data();
  const s = getStrings(user?.locale || "zh");
  const title = kind === "duress" ? s.coercionTitle(personName) : s.endFailedTitle(personName);
  const body = kind === "duress" ? s.coercionDuressBody : s.endFailedBody(attempts);
  return sendPushToUser(guardianId, {
    notification: { title, body },
    pushType: "alert",
    priority: 10,
    aps: sosApsPayload(title, body, prefEnabled(user, "sosCriticalAlerts")),
    data: {
      // Opens the SOS screen for this person (category SOS_ALERT, like an SOS alert)
      action: "sos_alert",
      kind: kind === "duress" ? "sos_coercion" : "sos_end_failed",
      sos_id: sosEventId,
      person_id: protectedPersonId,
    },
  }, kind === "duress" ? "SOS coercion" : "SOS end failed");
}

/** "Mom is heading to the hospital (on foot)" to each guardian during an SOS. */
export async function sendSOSRouteNotification(
  guardianId: string, personName: string, place: string, mode: string, sosEventId: string, protectedPersonId: string
): Promise<void> {
  const s = getStrings(await getUserLocale(guardianId));
  await sendSimple(guardianId, s.routeTitle(personName), s.routeBody(place, mode), {
    action: "sos_route", sos_id: sosEventId, person_id: protectedPersonId,
  }, { sound: "default", "interruption-level": "time-sensitive" });
}

/** "1.2 km" / "350 m" */
export function formatDistance(meters: number | null): string | null {
  if (meters === null || !Number.isFinite(meters)) return null;
  return meters >= 1000 ? `${(meters / 1000).toFixed(1)} km` : `${Math.max(10, Math.round(meters / 10) * 10)} m`;
}

/** A crew mate called SOS: Critical (when allowed) like a guardian's SOS alert. */
export async function sendCrewSOSAlert(
  memberId: string, riderName: string, distanceM: number | null,
  info: { sosEventId: string; riderId: string; latitude?: number; longitude?: number }
): Promise<PushResult> {
  const s = getStrings(await getUserLocale(memberId));
  const title = s.crewSosTitle(riderName);
  const body = s.crewSosBody(formatDistance(distanceM));
  const critical = await isNotifEnabled(memberId, "sosCriticalAlerts");
  return sendSimple(memberId, title, body, {
    action: "crew_sos", sos_id: info.sosEventId, rider_id: info.riderId, rider_name: riderName,
    ...(typeof info.latitude === "number" && typeof info.longitude === "number" && {
      lat: String(info.latitude), lng: String(info.longitude),
    }),
  }, sosApsPayload(title, body, critical));
}

/** "Wei is on the way · 220 m away" to the rider who called SOS. */
export async function sendCrewResponseNotification(
  riderId: string, memberName: string, response: "going" | "cant_help", distanceM: number | null, sosEventId: string
): Promise<void> {
  const s = getStrings(await getUserLocale(riderId));
  const title = response === "going" ? s.crewGoingTitle(memberName) : s.crewCantTitle(memberName);
  await sendSimple(riderId, title, s.crewResponseBody(formatDistance(distanceM)), {
    action: "crew_response", sos_id: sosEventId,
  }, { sound: "default", "interruption-level": "time-sensitive" });
}

/** A shift ran past its planned end with no check-in. */
export async function sendShiftOverdueNotification(toId: string, riderName: string, minutes: number, riderId: string): Promise<void> {
  const s = getStrings(await getUserLocale(toId));
  const r = await sendSimple(toId, s.shiftOverdueTitle(riderName), s.shiftOverdueBody(minutes), {
    action: "shift_overdue", rider_id: riderId,
  }, { sound: "default", "interruption-level": "time-sensitive" });
  // Sent from an outbox (crew.ts): a throw is what makes it retry this watcher
  throwIfPushFailed(r, "shift overdue");
}

/** "Still OK?" during a night shift (to the rider). */
export async function sendShiftStillOk(toId: string): Promise<void> {
  const s = getStrings(await getUserLocale(toId));
  const r = await sendSimple(toId, s.stillOkTitle, s.stillOkBody, { action: "shift_still_ok" },
    { sound: "default", "interruption-level": "time-sensitive" });
  throwIfPushFailed(r, "still OK");
}

/** The rider didn't answer "Still OK?" (to the shift's watchers). */
export async function sendShiftStillOkMissed(toId: string, riderName: string, riderId: string): Promise<void> {
  const s = getStrings(await getUserLocale(toId));
  const r = await sendSimple(toId, s.stillOkMissedTitle(riderName), s.stillOkMissedBody, { action: "shift_still_ok_missed", rider_id: riderId },
    { sound: "default", "interruption-level": "time-sensitive" });
  throwIfPushFailed(r, "still OK missed");
}

/** A rider reported a crash and isn't hurt (watchers, guardians, crew if they chose). */
export async function sendCrashReported(toId: string, riderName: string, riderId: string): Promise<void> {
  const s = getStrings(await getUserLocale(toId));
  await sendSimple(toId, s.crashReportedTitle(riderName), s.crashReportedBody, { action: "crash_reported", rider_id: riderId },
    { sound: "default", "interruption-level": "time-sensitive" });
}

/** A rider chose you to watch their shift. */
export async function sendShiftWatchRequest(toId: string, riderName: string, riderId: string): Promise<void> {
  const s = getStrings(await getUserLocale(toId));
  await sendSimple(toId, s.watchRequestTitle(riderName), s.watchRequestBody, { action: "shift_watch", rider_id: riderId });
}

/** A crew mate now watches your shifts too. */
export async function sendWatchBackNotification(toId: string, name: string): Promise<void> {
  const s = getStrings(await getUserLocale(toId));
  await sendSimple(toId, s.watchBackTitle(name), s.watchBackBody, { action: "watch_back" });
}

/** The person you look after would like to watch over you too (accept in the app). */
export async function sendFamilyWatchRequest(toId: string, name: string): Promise<void> {
  const s = getStrings(await getUserLocale(toId));
  await sendSimple(toId, s.familyWatchRequestTitle(name), s.familyWatchRequestBody, { action: "watch_back_request" });
}

/** You can now watch over your guardian too. */
export async function sendFamilyWatchStarted(toId: string, name: string): Promise<void> {
  const s = getStrings(await getUserLocale(toId));
  await sendSimple(toId, s.familyWatchStartedTitle(name), s.familyWatchStartedBody, { action: "watch_back_started" });
}

/** Transparency: the person is told whenever someone makes a police report about them. */
export async function sendIncidentReportCreated(toId: string, reporterName: string): Promise<void> {
  const s = getStrings(await getUserLocale(toId));
  await sendSimple(toId, s.incidentReportTitle(reporterName), s.incidentReportBody, { action: "incident_report_created" });
}

/** A detected fall that the person dismissed: guardians still hear about it, quietly. */
export async function sendFallDismissed(toId: string, personName: string): Promise<void> {
  const s = getStrings(await getUserLocale(toId));
  await sendSimple(toId, s.fallDismissedTitle(personName), s.fallDismissedBody, { action: "fall_dismissed" });
}

/** A guardian asks the person to turn on automatic trips; only the person can, on their phone. */
export async function sendAutoTripRequest(toId: string, guardianName: string, guardianId: string): Promise<PushResult> {
  const s = getStrings(await getUserLocale(toId));
  return sendSimple(toId, s.autoTripRequestTitle, s.autoTripRequestBody(guardianName), {
    action: "auto_trip_request", guardian_id: guardianId, guardian_name: guardianName,
  });
}
