# Privacy Policy — Beaconify (守灯)
**DRAFT FOR LEGAL REVIEW**

*Last updated: 2026-12-06*
*Version: 1.2 (emergency audio and video recordings)*

---

## English

### 1. Who We Are
Beaconify is operated by Vela Care Technology (15407168 Canada Inc.), Ontario, Canada. Contact: omniwebb2024@gmail.com

### 2. What We Collect and Why

| Data | Why | Retention | Shared With |
|------|-----|-----------|-------------|
| Phone number | Authentication (OTP login) | Until account deletion | Firebase Auth (Google) |
| Display name | Show your name to family members | Until account deletion | Family members you choose |
| Precise location | Share with chosen family in emergencies; safe-zone alerts | 30 days rolling | Chosen family members; Google Cloud (server processing) |
| Current country (derived from your location) and travel-advisory delivery records | We work out which country your phone is in from the address lookup we already do for your location, so we can send you that country's embassy safety advisories once each. We keep the current country and, per advisory, a record of whether it was pushed to you. You can turn the alerts off in Settings | Current country: until it changes or account deletion. Delivery records: 30 days after the advisory expires | Not shared; Apple push service delivers the notification. Included in your data export; deleted with your account |
| Device push token | Deliver notifications (SOS alerts, check-in reminders) | Until token refresh or account deletion | Apple Push Notification service; Firebase Cloud Messaging (Google) |
| Medical card data | Emergency reference for guardians (blood type, allergies, medications) | Until account deletion | Linked guardians only |
| Motion sensor data | Fall detection (on-device only) | Not stored server-side | Not shared; on-device processing only |
| Photos | Family circle sharing; claims evidence | Until deleted by user | Family members in guardian relationship |
| Emergency contacts | Quick-dial and notification routing | Until account deletion | Not shared externally |
| Crash reports | App stability improvement | 90 days | Firebase Crashlytics (Google) — no PII attached |
| Emergency audio recordings | Evidence you record in an emergency (only when you start it, or turn on auto-record during SOS) | 30 days, or until you delete it | You, and only the guardians you allow to hear emergency audio; Google Cloud (encrypted storage) |

#### Emergency audio recordings
- **Only when you choose.** Recording starts only when you tap Record (app, lock-screen card, Control or Shortcut) or, if you turned on "Auto-record audio during SOS" (off by default), when you send an SOS. You agree to a consent notice before the first recording; that consent is logged and you can withdraw it in Settings.
- **Recording laws.** Laws on recording other people differ between countries and regions (some require everyone's consent). You are responsible for using this feature lawfully where you are.
- **How it is stored.** Audio is split into ~10-second pieces. Each piece is encrypted on your phone (AES-256-GCM, a new key per recording) and uploaded straight away; pieces recorded offline wait on your phone, encrypted, and upload later. The key is stored on our servers so that people you allow can play the recording — this is not end-to-end encryption.
- **Who can listen.** You, and guardians you have linked and allowed to hear emergency audio (switch per guardian, off unless you turn it on). Turning the switch off stops access immediately.
- **Retention and deletion.** Recordings are deleted automatically after 30 days. You can delete any recording earlier in the app; deleting your account deletes all of them.

#### Emergency video recordings
- **Only when you choose.** Video is recorded only when you open the emergency camera: in the app, or from the lock screen (the Emergency video control, the Action button or the lock-screen card's Video button, iOS 18 and later — this works without unlocking). The same consent notice as audio covers video.
- **How it is stored.** Video (with sound, if you allowed the microphone) is recorded in ~10-second segments. In the app, each segment is encrypted on your phone (AES-256-GCM, a new key per recording) and uploaded straight away. Video recorded on the lock screen stays on your phone until you unlock it and Beaconify runs; it is then encrypted and uploaded, and the lock-screen copy is removed. The key is stored on our servers so that people you allow can watch — this is not end-to-end encryption.
- **Who can watch, retention.** The same as audio: you, and the guardians you allow to access your emergency recordings; deleted automatically after 30 days, or earlier by you; deleting your account deletes all of them.

### 3. How We Use Your Data
- To notify your chosen family members in emergencies
- To display your location and safety status to your guardians
- To deliver push notifications and voice calls during SOS escalation
- To improve app stability through anonymous crash reports

We do NOT use your data for advertising, profiling, or sale to third parties.

### 4. Third-Party Services

| Service | Provider | Purpose | Data Sent |
|---------|----------|---------|-----------|
| Firebase Auth | Google LLC | Phone OTP authentication | Phone number |
| Firebase Firestore | Google LLC | Data storage | All app data (encrypted at rest) |
| Firebase Crashlytics | Google LLC | Crash reporting | Device info, crash stack traces |
| Firebase Cloud Messaging | Google LLC | Push notifications | Device token, notification content |
| Twilio | Twilio Inc. | SMS and voice calls | Phone number, notification text |
| Apple APNs | Apple Inc. | Push delivery | Device token |
| Sign in with Apple | Apple Inc. | Optional sign-in | Apple account identifier, e-mail you choose to share |
| Alipay sign-in | Ant Group | Optional sign-in (only if you choose it) | Alipay account identifier |

### 5. Data Security
- All data in transit uses TLS 1.2+
- Data at rest is encrypted by Google Cloud / Firebase
- Authentication tokens stored in iOS Keychain (hardware-backed)
- No raw coordinates or phone numbers in logs or crash reports

### 6. Your Rights
- **Access**: View all your data in-app (Settings > Profile)
- **Deletion**: Settings > Delete Account — removes auth user, all personal data, and family relationships. Audit logs are anonymized.
- **Portability**: Export your timeline and location history from Records tab
- **Withdraw consent**: Disable any sharing feature at any time (6-hour safety delay applies)

### 7. Children
Beaconify is not directed at children under 13. We do not knowingly collect data from children.

### 8. Changes
We will notify you of material changes via in-app notification and update the version number of this policy.

---

## Francais

### 1. Qui sommes-nous
Beaconify est exploite par Vela Care Technology (15407168 Canada Inc.), Ontario, Canada. Contact : omniwebb2024@gmail.com

### 2. Donnees collectees et finalites

| Donnees | Finalite | Conservation | Partagees avec |
|---------|----------|-------------|----------------|
| Numero de telephone | Authentification (OTP) | Jusqu'a suppression du compte | Firebase Auth (Google) |
| Nom d'affichage | Afficher votre nom aux membres de la famille | Jusqu'a suppression du compte | Membres de la famille choisis |
| Position precise | Partager avec la famille en cas d'urgence ; alertes de zone securisee | 30 jours glissants | Membres de la famille choisis ; Google Cloud |
| Pays actuel (deduit de votre position) et registre d'envoi des avis aux voyageurs | Nous deduisons le pays ou se trouve votre telephone de la recherche d'adresse deja faite pour votre position, afin de vous envoyer une seule fois chaque avis de securite de l'ambassade pour ce pays. Nous conservons le pays actuel et, pour chaque avis, s'il vous a ete envoye. Desactivable dans Parametres | Pays actuel : jusqu'a son changement ou la suppression du compte. Registre d'envoi : 30 jours apres l'expiration de l'avis | Non partage ; le service push d'Apple livre la notification. Inclus dans l'export de vos donnees ; supprime avec le compte |
| Jeton push | Livrer les notifications (alertes SOS, rappels) | Jusqu'au renouvellement ou suppression | Apple APNs ; Firebase Cloud Messaging (Google) |
| Carte medicale | Reference d'urgence pour les gardiens | Jusqu'a suppression du compte | Gardiens lies uniquement |
| Capteurs de mouvement | Detection de chutes (sur l'appareil uniquement) | Non stocke cote serveur | Non partage |
| Photos | Partage en cercle familial ; preuves de sinistre | Jusqu'a suppression par l'utilisateur | Famille dans la relation de tutelle |
| Rapports de plantage | Amelioration de la stabilite | 90 jours | Firebase Crashlytics (Google) — aucune donnee personnelle |
| Enregistrements audio d'urgence | Preuve que vous enregistrez en cas d'urgence (seulement si vous le lancez, ou si l'enregistrement auto pendant un SOS est active) | 30 jours, ou jusqu'a suppression par vous | Vous, et seulement les gardiens autorises a ecouter l'audio d'urgence ; Google Cloud (stockage chiffre) |

#### Enregistrements audio d'urgence
- **Seulement si vous le choisissez.** L'enregistrement demarre quand vous touchez Enregistrer, ou lors d'un SOS si l'option « Enregistrer l'audio pendant un SOS » (desactivee par defaut) est activee. Votre consentement est demande avant le premier enregistrement et journalise ; vous pouvez le retirer dans Parametres.
- **Lois sur l'enregistrement.** Elles varient selon les pays et regions (certaines exigent le consentement de toutes les personnes). Vous etes responsable d'utiliser cette fonction legalement.
- **Stockage.** L'audio est decoupe en segments d'environ 10 secondes, chacun chiffre sur votre telephone (AES-256-GCM, une cle par enregistrement) puis envoye ; hors ligne, les segments attendent chiffres sur le telephone. La cle est conservee sur nos serveurs pour permettre l'ecoute aux personnes autorisees (pas de chiffrement de bout en bout).
- **Conservation et suppression.** Suppression automatique apres 30 jours. Vous pouvez supprimer un enregistrement a tout moment ; la suppression du compte les supprime tous.

#### Enregistrements video d'urgence
- **Seulement si vous le choisissez.** La video est enregistree seulement quand vous ouvrez la camera d'urgence : dans l'app, ou depuis l'ecran verrouille (commande « Video d'urgence », bouton Action ou bouton Video de la carte, iOS 18 et plus — sans deverrouiller). Le meme consentement que pour l'audio s'applique.
- **Stockage.** La video (avec le son si le micro est autorise) est decoupee en segments d'environ 10 secondes. Dans l'app, chaque segment est chiffre sur le telephone (AES-256-GCM, une cle par enregistrement) puis envoye aussitot. La video filmee depuis l'ecran verrouille reste sur le telephone jusqu'au deverrouillage et a l'ouverture de Beaconify ; elle est alors chiffree et envoyee, et la copie de l'ecran verrouille est supprimee. La cle est conservee sur nos serveurs (pas de chiffrement de bout en bout).
- **Acces et conservation.** Comme pour l'audio : vous et les gardiens autorises ; suppression automatique apres 30 jours, ou avant par vous ; la suppression du compte les supprime tous.

### 3. Vos droits
- **Acces** : Consultez toutes vos donnees dans l'application
- **Suppression** : Parametres > Supprimer le compte
- **Retrait du consentement** : Desactivez toute fonction de partage a tout moment

---

## 中文

### 1. 我们是谁
守灯由 Vela Care Technology (15407168 Canada Inc.) 运营，位于加拿大安大略省。联系方式：omniwebb2024@gmail.com

### 2. 我们收集什么数据以及为什么

| 数据 | 用途 | 保留期限 | 共享对象 |
|------|------|---------|---------|
| 手机号码 | 验证码登录 | 直到账户删除 | Firebase Auth (Google) |
| 显示名称 | 向家人显示你的名字 | 直到账户删除 | 你选择的家人 |
| 精确位置 | 紧急情况下与选定的家人共享；安全区通知 | 30 天滚动 | 你选择的家人；Google Cloud |
| 当前所在国家（由位置推算）及安全提醒推送记录 | 我们利用为你的位置所做的地址查询推算手机所在国家，以便把该国的使馆安全提醒每条只推送一次。我们保存当前国家，并为每条提醒记录是否已推送给你。可在设置中关闭该提醒 | 当前国家：直到变化或账户删除；推送记录：提醒过期后 30 天 | 不共享；通知经 Apple 推送服务送达。包含在你的数据导出中，随账户删除 |
| 设备推送令牌 | 推送通知（SOS 警报、报平安提醒） | 直到刷新或账户删除 | Apple APNs；Firebase Cloud Messaging (Google) |
| 急救卡数据 | 守护者紧急参考（血型、过敏、用药） | 直到账户删除 | 仅关联的守护者 |
| 运动传感器 | 跌倒检测（仅在设备端处理） | 不存储在服务器 | 不共享 |
| 照片 | 家庭圈分享；理赔材料 | 直到用户删除 | 守护关系内的家人 |
| 崩溃报告 | 改善应用稳定性 | 90 天 | Firebase Crashlytics (Google) — 无个人信息 |
| 紧急录音 | 紧急情况下你录下的证据（仅在你开始录音，或开启“SOS 时自动录音”时） | 30 天，或直到你删除 | 你本人，以及你允许收听紧急录音的守护者；Google Cloud（加密存储） |

#### 紧急录音
- **只在你选择时录音。** 你点“录音”（应用内、锁屏卡片、控制中心或快捷指令）时开始；若你开启了“SOS 时自动录音”（默认关闭），发出 SOS 时也会开始。首次录音前需要你同意说明，同意会被记录，可在设置中撤回。
- **录音法律。** 不同国家和地区对录下他人声音的规定不同（有些要求所有人同意）。你需自行确保在当地合法使用。
- **存储方式。** 录音每约 10 秒切成一段，在手机上加密（AES-256-GCM，每段录音一把新密钥）后立即上传；离线时加密保存在手机上，联网后再上传。密钥保存在我们的服务器上，以便你允许的人播放——这不是端到端加密。
- **谁能听。** 你本人，以及你在守护者详情中逐一允许“收听紧急录音”的守护者（默认关闭）。关闭后立即失去访问权限。
- **保留与删除。** 录音 30 天后自动删除。你可以随时在应用内删除；删除账户会删除全部录音。

#### 紧急录像
- **只在你选择时录像。** 只有在你打开紧急相机时才会录像：在应用内，或在锁屏上（“紧急录像”控件、操作按钮或锁屏卡片上的“录像”按钮，iOS 18 及以上，无需解锁）。录像与录音使用同一份同意说明。
- **存储方式。** 录像（若你允许麦克风，则包含声音）每约 10 秒切成一段。在应用内，每段在手机上加密（AES-256-GCM，每次录像一把新密钥）后立即上传。在锁屏上录下的视频会留在手机上，直到你解锁并运行守灯后再加密上传，随后删除锁屏上的副本。密钥保存在我们的服务器上——这不是端到端加密。
- **谁能看、保留期限。** 与录音相同：你本人以及你允许访问紧急录音录像的守护者；30 天后自动删除，你也可随时删除；删除账户会删除全部内容。

### 3. 你的权利
- **查看**：在应用内查看你的所有数据
- **删除**：设置 > 删除账户 — 删除认证用户、所有个人数据和家庭关系
- **撤销同意**：随时关闭任何共享功能（6 小时安全延迟适用）

### 4. 儿童
守灯不面向 13 岁以下儿童。我们不会有意收集儿童数据。
