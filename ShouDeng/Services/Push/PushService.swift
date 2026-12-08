import Foundation
import UserNotifications

// MARK: - Push Service
//
// Handles three tiers of push notifications:
//   1. Normal: reminders, status updates (respects DND)
//   2. High: anomaly warnings (time-sensitive interruption)
//   3. Critical: SOS alerts (bypasses DND, plays sound at system volume)
//
// iOS Critical Alerts require an Apple entitlement — apply early.

final class PushService: NSObject {

    // MARK: - Notification Categories

    static let categorySOSAlert = "SOS_ALERT"
    static let categorySafetyWarning = "SAFETY_WARNING"
    static let categoryCheckInReminder = "CHECKIN_REMINDER"
    static let categoryHandoff = "DUTY_HANDOFF"
    static let categorySOSPending = "SOS_PENDING"
    /// "Are you safe?" from a guardian (确认平安): opening it shows the answer sheet
    static let categorySafetyCheck = "SAFETY_CHECK"
    static let actionSafetyCheckAnswer = "ACTION_SAFETY_CHECK_ANSWER"
    static let pendingSOSNoticeId = "sos_pending_notice"
    /// "No sign of activity": the person is asked first ("I'm OK"), then the family
    /// ("I'll contact them" / "They're safe"); docs/design/inactivity-next-stop-api.md §6
    static let categoryInactivityCheck = "INACTIVITY_CHECK"
    static let categoryInactivityAlert = "INACTIVITY_ALERT"
    static let actionImOK = "IM_OK"
    static let actionContacting = "CONTACTING"
    static let actionSafe = "SAFE"
    static let autoSOSNoticeId = "auto_sos_check_notice"

    // Actions
    static let actionTakenOver = "ACTION_TAKEN_OVER"
    static let actionCall = "ACTION_CALL"
    static let actionCheckIn = "ACTION_CHECKIN"
    static let actionDismiss = "ACTION_DISMISS"
    static let actionCancelSOS = "ACTION_CANCEL_SOS"

    // MARK: - Properties

    private(set) var isRegistered = false
    private(set) var deviceToken: String?
    private(set) var hasCriticalAlertPermission = false

    var onDeviceTokenReceived: ((String) -> Void)?
    var onSOSTakenOver: ((String) -> Void)?       // SOS event ID
    var onCheckInFromNotification: (() -> Void)?
    /// Guardian opened an SOS push (tap or "call"): (protectedPersonId, sosEventId)
    var onOpenSOSAlert: ((String, String?) -> Void)?
    /// A crew mate's SOS (rider crews) — opens the crew alert screen
    var onOpenCrewAlert: ((String) -> Void)?
    /// Rider: "Still OK?" answered by opening it; a shift template reminder opened
    var onShiftStillOk: (() -> Void)?
    var onShiftTemplate: ((String) -> Void)?
    /// A guardian asked me to turn on automatic trips (their name)
    var onAutoTripRequest: ((String) -> Void)?
    /// Guardian opened a "got home" push: that person's page (protectedPersonId)
    var onOpenPerson: ((String) -> Void)?
    /// A family member's status changed (an arrival came in): reload the people I look after
    var onPersonStatusPush: (() -> Void)?
    var onSilentPushReceived: (([AnyHashable: Any]) -> Void)?
    var onCancelPendingSOS: (() -> Void)?
    /// A guardian closed my SOS (push "sos_resolved")
    var onOwnSOSResolved: (() -> Void)?
    /// Who watches me may have changed (watch back asked / started / stopped, the
    /// server's heartbeat wake): read it again so heartbeats aren't silenced on old news.
    var onWatchStateMayHaveChanged: (() -> Void)?
    /// Offline / no activity / trip pushes for a guardian: (userInfo, opened or in front)
    var onWatchPush: (([AnyHashable: Any], Bool) -> Void)?
    /// "I'm OK" / "I'll contact them" / "They're safe" pressed on a notification:
    /// (action id, userInfo, call when done — the app may only be awake in the background)
    var onWatchAction: ((String, [AnyHashable: Any], @escaping () -> Void) -> Void)?
    /// "Are you OK?" opened or shown while the app is in front
    var onInactivityCheck: (() -> Void)?

    static func isWatchAction(_ id: String) -> Bool {
        id == actionImOK || id == actionContacting || id == actionSafe
    }

    /// Pushes after which `onWatchStateMayHaveChanged` runs.
    static let watchStateActions: Set<String> = ["watch_back", "watch_back_request", "watch_back_started", "heartbeat_wake"]

    static func changesWatchState(_ userInfo: [AnyHashable: Any]) -> Bool {
        guard let action = userInfo["action"] as? String ?? userInfo["type"] as? String else { return false }
        return watchStateActions.contains(action)
    }

    /// Any push, in front, tapped or silent: refresh who watches me if it says so.
    func noteWatchStatePush(_ userInfo: [AnyHashable: Any]) {
        guard Self.changesWatchState(userInfo) else { return }
        DispatchQueue.main.async { [weak self] in self?.onWatchStateMayHaveChanged?() }
    }

    // MARK: - Registration

    func registerForPushNotifications() {
        guard !ExploreMode.isActive else { return }
        let center = UNUserNotificationCenter.current()
        center.delegate = self

        // Normal permissions only. Critical Alerts are requested separately,
        // after a guardian opts in (requestCriticalAlertPermission).
        let options: UNAuthorizationOptions = [.alert, .sound, .badge, .providesAppNotificationSettings]

        center.requestAuthorization(options: options) { [weak self] granted, error in
            if let error {
                #if DEBUG
                print("[PushService] Authorization error: \(error)")
                #endif
            }

            if granted {
                DispatchQueue.main.async {
                    Self.registerAllCategories()
                }
            }
            Self.logNotificationPermission()
            self?.refreshCriticalAlertPermission()
        }
    }

    /// Whether this build carries Apple's Critical Alerts entitlement
    /// (com.apple.developer.usernotifications.critical-alerts in
    /// ShouDeng.entitlements). Until Apple grants it, iOS never shows the prompt
    /// and SOS arrives as Time Sensitive, so the app doesn't offer the choice.
    /// Flip together with adding the entitlement and CRITICAL_ALERTS_ENABLED.
    static let criticalAlertsEntitled = false

    /// Asks iOS for Critical Alerts permission (separate system prompt). Only
    /// call after the guardian has opted in to SOS critical alerts in the app.
    /// Requires the com.apple.developer.usernotifications.critical-alerts entitlement.
    func requestCriticalAlertPermission(completion: ((Bool) -> Void)? = nil) {
        let options: UNAuthorizationOptions = [.alert, .sound, .badge, .criticalAlert, .providesAppNotificationSettings]
        UNUserNotificationCenter.current().requestAuthorization(options: options) { [weak self] _, _ in
            self?.refreshCriticalAlertPermission(completion: completion)
        }
    }

    /// What iOS allows now (the person can change it in Settings at any time)
    static func logNotificationPermission() {
        UNUserNotificationCenter.current().getNotificationSettings { settings in
            let status: String
            switch settings.authorizationStatus {
            case .authorized: status = "allowed"
            case .denied: status = "denied"
            case .notDetermined: status = "notAsked"
            case .provisional: status = "provisional"
            case .ephemeral: status = "ephemeral"
            @unknown default: status = "unknown"
            }
            let key = "\(status)/\(settings.timeSensitiveSetting.rawValue)/\(settings.criticalAlertSetting.rawValue)"
            guard key != lastLoggedNotificationPermission else { return }
            lastLoggedNotificationPermission = key
            Diag.log(.permission, "notifications", [
                "status": status,
                "timeSensitive": settings.timeSensitiveSetting == .enabled ? "on" : "off",
                "critical": settings.criticalAlertSetting == .enabled ? "on" : "off",
            ])
        }
    }
    nonisolated(unsafe) private static var lastLoggedNotificationPermission: String?

    private func refreshCriticalAlertPermission(completion: ((Bool) -> Void)? = nil) {
        UNUserNotificationCenter.current().getNotificationSettings { [weak self] settings in
            let enabled = settings.criticalAlertSetting == .enabled
            self?.hasCriticalAlertPermission = enabled
            DispatchQueue.main.async { completion?(enabled) }
        }
    }

    // MARK: - Notification Categories & Actions

    /// Registers every app notification category in ONE call. Separate
    /// get-then-set registrations from different services raced and overwrote each
    /// other, so some action buttons silently disappeared.
    static func registerAllCategories() {
        let lm = LanguageManager.shared
        // SOS Alert — shown when a protected person triggers SOS
        let takenOverAction = UNNotificationAction(
            identifier: Self.actionTakenOver,
            title: lm.localized("push.action.takenOver"),
            options: []
        )
        let callAction = UNNotificationAction(
            identifier: Self.actionCall,
            title: lm.localized("push.action.call"),
            options: [.foreground]
        )

        let sosCategory = UNNotificationCategory(
            identifier: Self.categorySOSAlert,
            actions: [takenOverAction, callAction],
            intentIdentifiers: [],
            options: [.customDismissAction]
        )

        // Safety Warning — anomaly detected
        let dismissAction = UNNotificationAction(
            identifier: Self.actionDismiss,
            title: lm.localized("push.action.dismiss"),
            options: []
        )

        let warningCategory = UNNotificationCategory(
            identifier: Self.categorySafetyWarning,
            actions: [callAction, dismissAction],
            intentIdentifiers: [],
            options: []
        )

        // Check-in Reminder
        let checkInAction = UNNotificationAction(
            identifier: Self.actionCheckIn,
            title: lm.localized("push.action.checkIn"),
            options: []
        )

        let checkInCategory = UNNotificationCategory(
            identifier: Self.categoryCheckInReminder,
            actions: [checkInAction],
            intentIdentifiers: [],
            options: []
        )

        // Pending SOS — countdown running while the app is in the background
        let cancelSOSAction = UNNotificationAction(
            identifier: Self.actionCancelSOS,
            title: LanguageManager.shared.localized("sos.pending.cancel"),
            options: [.destructive]
        )
        let sosPendingCategory = UNNotificationCategory(
            identifier: Self.categorySOSPending,
            actions: [cancelSOSAction],
            intentIdentifiers: [],
            options: []
        )

        // Handoff Reminder
        let handoffCategory = UNNotificationCategory(
            identifier: Self.categoryHandoff,
            actions: [dismissAction],
            intentIdentifiers: [],
            options: []
        )

        // Safety check: the answer needs the codeword, typed in the app
        let safetyCheckCategory = UNNotificationCategory(
            identifier: Self.categorySafetyCheck,
            actions: [UNNotificationAction(identifier: Self.actionSafetyCheckAnswer,
                                           title: lm.localized("safecheck.push.answer"), options: [.foreground])],
            intentIdentifiers: [],
            options: []
        )

        // "Are you OK?" to the person; the family's alert with who takes it
        let inactivityCheckCategory = UNNotificationCategory(
            identifier: Self.categoryInactivityCheck,
            actions: [UNNotificationAction(identifier: Self.actionImOK, title: lm.localized("watch.push.imOK"), options: [])],
            intentIdentifiers: [],
            options: []
        )
        let inactivityAlertCategory = UNNotificationCategory(
            identifier: Self.categoryInactivityAlert,
            actions: [
                UNNotificationAction(identifier: Self.actionContacting, title: lm.localized("watch.ack.contacting"), options: []),
                UNNotificationAction(identifier: Self.actionSafe, title: lm.localized("watch.ack.safe"), options: [.authenticationRequired]),
            ],
            intentIdentifiers: [],
            options: []
        )

        var all: Set<UNNotificationCategory> = [sosCategory, warningCategory, checkInCategory, handoffCategory, sosPendingCategory,
                                               safetyCheckCategory, inactivityCheckCategory, inactivityAlertCategory]
        all.formUnion(DeadManSwitchService.notificationCategories())
        all.formUnion(SilentAlarmService.notificationCategories())
        all.formUnion(FakeCallService.notificationCategories())
        UNUserNotificationCenter.current().setNotificationCategories(all)
    }

    // MARK: - Schedule Local Notifications

    /// Schedule a check-in reminder at a specific time
    func scheduleCheckInReminder(at hour: Int, minute: Int = 0) {
        let content = UNMutableNotificationContent()
        content.title = LanguageManager.shared.localized("notif.checkinReminder.title")
        content.body = LanguageManager.shared.localized("notif.checkinReminder.body")
        content.categoryIdentifier = Self.categoryCheckInReminder
        content.sound = .default

        var dateComponents = DateComponents()
        dateComponents.hour = hour
        dateComponents.minute = minute

        let trigger = UNCalendarNotificationTrigger(
            dateMatching: dateComponents,
            repeats: true
        )

        let request = UNNotificationRequest(
            identifier: "checkin_reminder_\(hour)",
            content: content,
            trigger: trigger
        )

        UNUserNotificationCenter.current().add(request)
    }

    /// Schedule a duty handoff reminder
    func scheduleHandoffReminder(at date: Date, outgoing: String?, incoming: String) {
        let content = UNMutableNotificationContent()

        if let outgoing {
            content.title = LanguageManager.shared.localized("notif.handoff.title")
            content.body = String(format: LanguageManager.shared.localized("notif.handoff.body"), outgoing, incoming)
        } else {
            content.title = LanguageManager.shared.localized("notif.dutyStart.title")
            content.body = LanguageManager.shared.localized("notif.dutyStart.body")
        }

        content.categoryIdentifier = Self.categoryHandoff
        content.sound = .default
        content.interruptionLevel = .timeSensitive

        let trigger = UNTimeIntervalNotificationTrigger(
            timeInterval: max(1, date.timeIntervalSinceNow),
            repeats: false
        )

        let request = UNNotificationRequest(
            identifier: "handoff_\(date.timeIntervalSince1970)",
            content: content,
            trigger: trigger
        )

        UNUserNotificationCenter.current().add(request)
    }

    // MARK: - Pending SOS notice

    /// Shown when an SOS countdown starts while the app isn't in the foreground,
    /// so the user can still cancel an accidental trigger.
    func firePendingSOSNotice(seconds: Int) {
        let lang = LanguageManager.shared
        let content = UNMutableNotificationContent()
        content.title = lang.localized("sos.pending.notice.title")
        content.body = String(format: lang.localized("sos.pending.notice.body"), seconds)
        content.categoryIdentifier = Self.categorySOSPending
        content.sound = .default
        content.interruptionLevel = .timeSensitive

        let request = UNNotificationRequest(
            identifier: Self.pendingSOSNoticeId,
            content: content,
            trigger: nil
        )
        UNUserNotificationCenter.current().add(request)
    }

    /// "Fall detected — are you OK?" while the app isn't in front: opening the app
    /// shows the check with its countdown.
    func fireAutoSOSNotice(reason: AutoSOSReason, seconds: Int) {
        let lang = LanguageManager.shared
        let content = UNMutableNotificationContent()
        content.title = lang.localized(reason.titleKey)
        content.body = String(format: lang.localized("autosos.notice.body"), seconds)
        content.sound = .default
        content.interruptionLevel = .timeSensitive
        UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: Self.autoSOSNoticeId, content: content, trigger: nil))
    }

    func removeAutoSOSNotice() {
        let center = UNUserNotificationCenter.current()
        center.removePendingNotificationRequests(withIdentifiers: [Self.autoSOSNoticeId])
        center.removeDeliveredNotifications(withIdentifiers: [Self.autoSOSNoticeId])
    }

    func removePendingSOSNotice() {
        let center = UNUserNotificationCenter.current()
        center.removePendingNotificationRequests(withIdentifiers: [Self.pendingSOSNoticeId])
        center.removeDeliveredNotifications(withIdentifiers: [Self.pendingSOSNoticeId])
    }

    // MARK: - Build Critical Alert Payload (for SOS)

    /// Creates a local critical alert notification (for testing / offline fallback)
    func fireCriticalSOSAlert(
        protectedPersonName: String,
        locationDescription: String,
        sosEventId: String
    ) {
        let content = UNMutableNotificationContent()
        content.title = String(format: LanguageManager.shared.localized("notif.sos.localTitle"), protectedPersonName)
        content.body = locationDescription
        content.categoryIdentifier = Self.categorySOSAlert
        content.userInfo = [
            "sos_id": sosEventId,
            "type": "sos_alert"
        ]

        #if CRITICAL_ALERTS
        // Critical alert — bypasses DND, plays at system volume
        content.sound = UNNotificationSound.criticalSoundNamed(
            UNNotificationSoundName("sos_alert.caf"),
            withAudioVolume: 1.0
        )
        content.interruptionLevel = .critical
        #else
        content.sound = UNNotificationSound(named: UNNotificationSoundName("sos_alert.caf"))
        content.interruptionLevel = .timeSensitive
        #endif
        content.relevanceScore = 1.0

        let trigger = UNTimeIntervalNotificationTrigger(timeInterval: 0.5, repeats: false)

        let request = UNNotificationRequest(
            identifier: "sos_\(sosEventId)",
            content: content,
            trigger: trigger
        )

        UNUserNotificationCenter.current().add(request) { error in
            if let error {
                #if DEBUG
                print("[PushService] Failed to fire critical alert: \(error)")
                #endif
            }
        }
    }

    // MARK: - Handle Device Token

    func didRegisterForRemoteNotifications(withDeviceToken token: Data) {
        let tokenString = token.map { String(format: "%02.2hhx", $0) }.joined()
        deviceToken = tokenString
        isRegistered = true
        onDeviceTokenReceived?(tokenString)
    }
}

// MARK: - UNUserNotificationCenterDelegate

extension PushService: UNUserNotificationCenterDelegate {

    // Handle notification while app is in foreground
    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification,
        withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
    ) {
        let categoryId = notification.request.content.categoryIdentifier
        noteWatchStatePush(notification.request.content.userInfo)
        if (notification.request.content.userInfo["action"] as? String) == "sos_resolved" {
            DispatchQueue.main.async { [weak self] in self?.onOwnSOSResolved?() }
        }
        // "Are you safe?" while the app is open: the in-app banner appears too
        let info = notification.request.content.userInfo
        Task { @MainActor in SafetyCheckService.shared.handlePush(info, opened: false) }

        // Travel advisory: refresh the home banner; passive (info) ones arrive quietly
        if let options = TravelAdvisoryRules.foregroundPresentation(
            userInfo: info, interruptionLevel: notification.request.content.interruptionLevel) {
            Task { @MainActor in await TravelAdvisoryStore.shared.reload() }
            completionHandler(options)
            return
        }

        // "Got home" while the app is open: their card, the Records and the widgets
        // show it now, not at the next refresh
        if (info["action"] as? String) == "arrival_report" {
            DispatchQueue.main.async { [weak self] in self?.onPersonStatusPush?() }
        }
        // Offline / no activity / trip news for a guardian; "Are you OK?" for the person
        DispatchQueue.main.async { [weak self] in
            self?.onWatchPush?(info, true)
            if Self.pushType(info) == "inactivity_check" { self?.onInactivityCheck?() }
        }

        // Always show SOS alerts even when app is in foreground
        if categoryId == Self.categorySOSAlert {
            completionHandler([.banner, .sound, .badge, .list])
        } else {
            completionHandler([.banner, .sound])
        }
    }

    // Handle notification action (user tapped a button)
    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void
    ) {
        let userInfo = response.notification.request.content.userInfo
        noteWatchStatePush(userInfo)
        if Self.isWatchAction(response.actionIdentifier), let onWatchAction {
            // Answered from the notification: finish the request before iOS suspends us
            let id = response.actionIdentifier
            DispatchQueue.main.async { onWatchAction(id, userInfo, completionHandler) }
            return
        }
        if response.actionIdentifier == UNNotificationDefaultActionIdentifier {
            DispatchQueue.main.async { [weak self] in
                self?.onWatchPush?(userInfo, true)
                if Self.pushType(userInfo) == "inactivity_check" { self?.onInactivityCheck?() }
            }
        }
        PushService.route(
            actionIdentifier: response.actionIdentifier,
            categoryIdentifier: response.notification.request.content.categoryIdentifier,
            userInfo: userInfo,
            handlers: .init(
                sosTakenOver: { [weak self] in self?.onSOSTakenOver?($0) },
                checkIn: { [weak self] in self?.onCheckInFromNotification?() },
                openSOSAlert: { [weak self] in self?.onOpenSOSAlert?($0, $1) },
                openCrewAlert: { [weak self] id in DispatchQueue.main.async { self?.onOpenCrewAlert?(id) } },
                deadManDismiss: { DeadManSwitchService.shared.cancel() },
                deadManExtend: { DeadManSwitchService.shared.extend(by: .min5) },
                silentAlarmConfirm: { Task { await SilentAlarmService.shared.confirmCheckIn() } },
                cancelPendingSOS: { [weak self] in
                    DispatchQueue.main.async { self?.onCancelPendingSOS?() }
                },
                shiftStillOk: { [weak self] in DispatchQueue.main.async { self?.onShiftStillOk?() } },
                shiftTemplate: { [weak self] id in DispatchQueue.main.async { self?.onShiftTemplate?(id) } },
                autoTripRequest: { [weak self] name in DispatchQueue.main.async { self?.onAutoTripRequest?(name) } },
                openAdvisory: { id in DispatchQueue.main.async { TravelAdvisoryStore.shared.pendingOpenId = id } },
                openPerson: { [weak self] id in DispatchQueue.main.async { self?.onOpenPerson?(id) } },
                safetyCheck: { _ in Task { @MainActor in SafetyCheckService.shared.handlePush(userInfo, opened: true) } }
            )
        )

        completionHandler()
    }
}

// MARK: - Notification response routing (pure, testable)

extension PushService {
    struct ResponseHandlers {
        var sosTakenOver: (String) -> Void
        var checkIn: () -> Void
        var openSOSAlert: (String, String?) -> Void
        var openCrewAlert: (String) -> Void = { _ in }
        var deadManDismiss: () -> Void
        var deadManExtend: () -> Void
        var silentAlarmConfirm: () -> Void
        /// "Cancel" on the notification shown during the SOS cancel window.
        var cancelPendingSOS: () -> Void = {}
        /// Rider: opening "Still OK?" answers it
        var shiftStillOk: () -> Void = {}
        /// Rider: "Start your shift?" (a saved shift's reminder) → the shift sheet
        var shiftTemplate: (String) -> Void = { _ in }
        /// "Please turn on automatic trips" opened → the explanation sheet
        var autoTripRequest: (String) -> Void = { _ in }
        /// A travel safety advisory push opened → its detail sheet
        var openAdvisory: (String) -> Void = { _ in }
        /// "Got home" opened → that person's page (protectedPersonId)
        var openPerson: (String) -> Void = { _ in }
        /// "Are you safe?" opened (tap or "Answer") → the answer sheet (check id)
        var safetyCheck: (String) -> Void = { _ in }
    }

    /// Routes a notification response to the right service. Previously only the
    /// guardian actions were handled — dead-man "I'm safe" / "+5 min" and the
    /// silent-alarm "I'm safe" went nowhere, so the server escalated false alarms.
    /// Watch pushes that open the person's page when tapped
    static let watchPersonTypes: Set<String> = [
        "device_offline", "inactivity_alert", "attention_ack", "trip_started", "trip_arrived", "trip_late",
    ]

    static func pushType(_ userInfo: [AnyHashable: Any]) -> String? {
        userInfo["type"] as? String ?? userInfo["action"] as? String
    }

    static func route(
        actionIdentifier: String,
        categoryIdentifier: String,
        userInfo: [AnyHashable: Any],
        handlers: ResponseHandlers
    ) {
        let sosId = (userInfo["sos_id"] as? String).flatMap { $0.isEmpty ? nil : $0 }
        let personId = (userInfo["person_id"] as? String).flatMap { $0.isEmpty ? nil : $0 }
        let action = userInfo["action"] as? String ?? userInfo["type"] as? String

        switch actionIdentifier {
        case actionTakenOver:
            if let sosId { handlers.sosTakenOver(sosId) }
        case actionCheckIn:
            handlers.checkIn()
        case actionCall:
            // Open the alert screen; it has the call buttons for this person
            if let personId { handlers.openSOSAlert(personId, sosId) }
        case "DMS_DISMISS":
            handlers.deadManDismiss()
        case "DMS_EXTEND_5":
            handlers.deadManExtend()
        case SilentAlarmService.confirmActionId:
            handlers.silentAlarmConfirm()
        case actionCancelSOS:
            handlers.cancelPendingSOS()
        case UNNotificationDefaultActionIdentifier where action == "crew_sos":
            if let sosId { handlers.openCrewAlert(sosId) }
        case UNNotificationDefaultActionIdentifier where action == "shift_still_ok":
            handlers.shiftStillOk()
        case UNNotificationDefaultActionIdentifier where action == "shift_template":
            if let id = userInfo["template_id"] as? String { handlers.shiftTemplate(id) }
        case actionSafetyCheckAnswer,
             UNNotificationDefaultActionIdentifier where action == "safety_check_request":
            if let id = userInfo["check_id"] as? String, !id.isEmpty { handlers.safetyCheck(id) }
        case UNNotificationDefaultActionIdentifier where action == "auto_trip_request":
            handlers.autoTripRequest(userInfo["guardian_name"] as? String ?? "")
        case UNNotificationDefaultActionIdentifier where action == "travel_advisory":
            if let id = TravelAdvisoryRules.advisoryId(fromPush: userInfo) { handlers.openAdvisory(id) }
        case UNNotificationDefaultActionIdentifier where watchPersonTypes.contains(action ?? ""):
            if let id = userInfo["protectedId"] as? String ?? personId, !id.isEmpty { handlers.openPerson(id) }
        case UNNotificationDefaultActionIdentifier where action == "arrival_report":
            // Older servers sent no person_id: then the app just opens
            if let personId { handlers.openPerson(personId) }
        case UNNotificationDefaultActionIdentifier:
            if (action == "sos_alert" || action == "sos_acknowledged" || categoryIdentifier == categorySOSAlert),
               let personId {
                handlers.openSOSAlert(personId, sosId)
            }
        default:
            break
        }
    }
}
