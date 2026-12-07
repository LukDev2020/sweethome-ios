import ActivityKit
import Foundation
import os

/// Manages Live Activities for both roles.
/// - Protected Person: shows guardians watching you + SOS/check-in
/// - Guardian: shows protected persons' status + call button
final class GuardianActivityManager {

    /// Unified log (was NSLog in every build): nothing personal, ids and errors private
    private static let log = Logger(subsystem: "com.shoudeng.app", category: "liveActivity")

    private var startedProtected: Activity<ProtectedActivityAttributes>?
    private var startedGuardian: Activity<GuardianActivityAttributes>?

    /// The card this launch started, or — after iOS relaunched the app (SOS, lock-screen
    /// button) — the one still on the lock screen, so updates keep reaching it.
    private var protectedActivity: Activity<ProtectedActivityAttributes>? {
        get { startedProtected ?? Activity<ProtectedActivityAttributes>.activities.first { $0.activityState == .active } }
        set { startedProtected = newValue }
    }
    private var guardianActivity: Activity<GuardianActivityAttributes>? {
        get { startedGuardian ?? Activity<GuardianActivityAttributes>.activities.first { $0.activityState == .active } }
        set { startedGuardian = newValue }
    }

    private static var stale: Date { Date().addingTimeInterval(600) }

    /// Each card's changes, one after the other (see `CardUpdates`)
    private let protectedUpdates = CardUpdates<ProtectedActivityAttributes>()
    private let guardianUpdates = CardUpdates<GuardianActivityAttributes>()

    /// Changes the protected card's state (nothing if no card is up).
    private func updateProtected(alert: AlertConfiguration? = nil,
                                 _ change: @escaping (inout ProtectedActivityAttributes.ContentState) -> Void) {
        guard let activity = protectedActivity else { return }
        protectedUpdates.enqueue(activity, alert: alert, change)
    }

    private func updateGuardian(_ change: @escaping (inout GuardianActivityAttributes.ContentState) -> Void) {
        guard let activity = guardianActivity else { return }
        guardianUpdates.enqueue(activity, change)
    }

    // MARK: - Start (Protected Person role)

    func startProtectedActivity(
        userName: String,
        guardians: [ProtectedActivityAttributes.GuardianInfo],
        lastCheckIn: Date?,
        latestUpdate: String? = nil,
        latestUpdateAt: Date? = nil,
        emergencyPhone: String,
        emergencyLabel: String,
        bloodType: String? = nil,
        allergies: [String] = [],
        conditions: [String] = [],
        emergencyNote: String? = nil,
        emergencyMedications: [ProtectedActivityAttributes.MedInfo] = [],
        familyContactName: String? = nil,
        familyContactPhone: String? = nil,
        demo: Bool = false
    ) {
        // During the demo only the demo's own (sample) card may start — never the real one
        guard !ExploreMode.isActive || demo else { return }
        let authInfo = ActivityAuthorizationInfo()
        Self.log.debug("Protected — areActivitiesEnabled: \(authInfo.areActivitiesEnabled, privacy: .public)")

        guard authInfo.areActivitiesEnabled else {
            Self.log.info("Protected — not authorized, aborting")
            return
        }

        // The card that is up stays until its replacement is: iOS starts a card only
        // while the app is in front, and ending first left the lock screen with none
        // when the restart came a moment after the app went to the background.
        let attributes = ProtectedActivityAttributes(userName: userName)
        var state = ProtectedActivityAttributes.ContentState(
            status: .normal,
            statusText: WidgetDataStore.localized("la.normal"),
            guardians: guardians,
            lastCheckIn: lastCheckIn,
            homeTimerDeadline: nil,
            homeTimerLabel: nil,
            emergencyPhone: emergencyPhone,
            emergencyLabel: emergencyLabel,
            bloodType: bloodType,
            allergies: allergies,
            conditions: conditions,
            emergencyNote: emergencyNote,
            emergencyMedications: emergencyMedications,
            latestUpdate: latestUpdate,
            latestUpdateAt: latestUpdateAt,
            cardStyle: .stored
        )
        state.familyContactName = familyContactName
        state.familyContactPhone = familyContactPhone

        do {
            let activity = try Activity.request(
                attributes: attributes,
                content: .init(state: state, staleDate: Date().addingTimeInterval(600)),
                pushType: Self.pushType
            )
            endActivities(except: activity.id)
            guardianActivity = nil
            protectedActivity = activity
            Self.log.info("Protected started: \(activity.id, privacy: .private)")
            observePushToken(activity)
        } catch {
            Self.log.error("Protected start failed: \(String(describing: error), privacy: .private)")
            // Keep the card that is up, with the new content; a guardian card (role
            // switch) is the wrong one and goes
            endActivities(of: GuardianActivityAttributes.self)
            guardianActivity = nil
            if let current = Activity<ProtectedActivityAttributes>.activities.first(where: { $0.activityState == .active }) {
                protectedActivity = current
                protectedUpdates.enqueue(current) { $0 = state }
            }
        }
    }

    // MARK: - Start (Guardian role)

    func startGuardianActivity(
        guardianName: String,
        persons: [GuardianActivityAttributes.PersonInfo],
        priorityPersonName: String,
        priorityPersonPhone: String,
        demo: Bool = false
    ) {
        guard !ExploreMode.isActive || demo else { return }
        let authInfo = ActivityAuthorizationInfo()
        Self.log.debug("Guardian — areActivitiesEnabled: \(authInfo.areActivitiesEnabled, privacy: .public)")

        guard authInfo.areActivitiesEnabled else {
            Self.log.info("Guardian — not authorized, aborting")
            return
        }

        // Replace, don't end first (see startProtectedActivity)

        let overallStatus = Self.computeOverallStatus(persons)
        let attributes = GuardianActivityAttributes(guardianName: guardianName)
        let state = GuardianActivityAttributes.ContentState(
            overallStatus: overallStatus,
            overallStatusText: Self.overallStatusText(overallStatus, count: persons.count),
            persons: Array(persons.prefix(3)),
            priorityPersonName: priorityPersonName,
            priorityPersonPhone: priorityPersonPhone,
            updatedAt: Date(),
            cardStyle: .stored
        )

        do {
            let activity = try Activity.request(
                attributes: attributes,
                content: .init(state: state, staleDate: Date().addingTimeInterval(600)),
                pushType: Self.pushType
            )
            endActivities(except: activity.id)
            protectedActivity = nil
            guardianActivity = activity
            Self.log.info("Guardian started: \(activity.id, privacy: .private)")
            observePushToken(activity)
        } catch {
            Self.log.error("Guardian start failed: \(String(describing: error), privacy: .private)")
            endActivities(of: ProtectedActivityAttributes.self)
            protectedActivity = nil
            if let current = Activity<GuardianActivityAttributes>.activities.first(where: { $0.activityState == .active }) {
                guardianActivity = current
                guardianUpdates.enqueue(current) { $0 = state }
            }
        }
    }

    // MARK: - Update (Protected)

    func updateProtectedStatus(_ status: ProtectedActivityAttributes.OverallStatus, text: String) {
        updateProtected { state in
            state.status = status
            state.statusText = text
        }
    }

    func updateProtectedGuardians(_ guardians: [ProtectedActivityAttributes.GuardianInfo]) {
        updateProtected { $0.guardians = guardians }
    }

    func updateProtectedCheckIn() {
        let now = Date()
        updateProtected { state in
            state.lastCheckIn = now
            state.status = .normal
            state.statusText = WidgetDataStore.localized("la.normal")
        }
    }

    /// Guardians, last check-in and latest family post, refreshed on each trip to the background.
    func updateProtectedOverview(
        guardians: [ProtectedActivityAttributes.GuardianInfo],
        lastCheckIn: Date?,
        latestUpdate: String?,
        latestUpdateAt: Date?
    ) {
        updateProtected { state in
            state.guardians = guardians
            if let lastCheckIn, lastCheckIn > (state.lastCheckIn ?? .distantPast) { state.lastCheckIn = lastCheckIn }
            state.latestUpdate = latestUpdate
            state.latestUpdateAt = latestUpdateAt
        }
    }

    /// "Location" on the card: a fresh location went to the family.
    func updateProtectedLocationShared() {
        let now = Date()
        updateProtected { $0.lastLocationShare = now }
    }

    /// The running countdown (safety timer or home timer) on the card; nil ends it.
    /// An SOS on the card stays — the countdown shows again once it's over.
    func updateProtectedTimer(deadline: Date?, startedAt: Date? = nil, kind: String? = nil, label: String?) {
        updateProtected { state in
            state.homeTimerDeadline = deadline
            state.homeTimerLabel = label
            state.timerStartedAt = deadline == nil ? nil : startedAt
            state.timerKind = deadline == nil ? nil : kind
            guard state.status != .sosActive else { return }
            state.status = deadline != nil ? .timerRunning : .normal
            state.statusText = WidgetDataStore.localized(deadline != nil ? "la.home.timer" : "la.normal")
        }
    }

    /// What the server has done for my SOS (guardians reached, who is handling it, next step).
    func updateOwnSOS(_ info: ProtectedActivityAttributes.SOSCardInfo) {
        updateProtected { state in
            guard state.status == .sosActive else { return }
            state.sos = info
        }
    }

    /// Silent SOS: waiting for the second tap until `until` (nil: not any more)
    func setSilentSOSArmed(until: Date?) {
        updateProtected { $0.silentSOSArmedUntil = until }
    }

    /// Silent SOS sent from the card (nil: that SOS is over)
    func markSilentSOSSent(_ at: Date?) {
        updateProtected { state in
            state.silentSOSArmedUntil = nil
            state.silentSOSSentAt = at
        }
    }

    /// Emergency recording on the card: elapsed time + Stop (nil: none running)
    func updateRecording(_ info: ProtectedActivityAttributes.RecordingCardInfo?) {
        updateProtected { state in
            state.recording = info
            if info != nil { state.recordingSetupNeededAt = nil }
        }
    }

    /// The lock screen asked to record and the app couldn't (no consent / microphone
    /// yet): the card says "finish setup in Beaconify" (nil: clear)
    func updateRecordingSetupNeeded(_ at: Date?) {
        updateProtected { $0.recordingSetupNeededAt = at }
    }

    /// The SOS card offers Record (auto-record couldn't start in the background)
    func updateRecordOffer(_ offered: Bool) {
        updateProtected { $0.recordOffered = offered ? true : nil }
    }

    /// A card that only shows an emergency recording (iOS requires one on screen while
    /// a recording started from the lock screen runs) for someone without the protected
    /// card — a guardian, say. Other cards stay up.
    func startRecordingActivity(userName: String, emergencyPhone: String,
                                recording: ProtectedActivityAttributes.RecordingCardInfo) {
        guard !ExploreMode.isActive, protectedActivity == nil,
              ActivityAuthorizationInfo().areActivitiesEnabled else { return }
        var state = ProtectedActivityAttributes.ContentState(
            status: .normal,
            statusText: WidgetDataStore.localized("la.normal"),
            guardians: [],
            lastCheckIn: nil,
            homeTimerDeadline: nil,
            homeTimerLabel: nil,
            emergencyPhone: emergencyPhone,
            emergencyLabel: emergencyPhone,
            bloodType: nil,
            allergies: [],
            conditions: [],
            emergencyNote: nil,
            emergencyMedications: [],
            latestUpdate: nil,
            latestUpdateAt: nil,
            cardStyle: .stored
        )
        state.recording = recording
        do {
            protectedActivity = try Activity.request(
                attributes: ProtectedActivityAttributes(userName: userName),
                content: .init(state: state, staleDate: Self.stale),
                pushType: nil
            )
        } catch {
            Self.log.error("Recording card start failed: \(String(describing: error), privacy: .private)")
        }
    }

    /// Ends only the protected card (a guardian card stays).
    func endProtectedActivity() {
        if let activity = protectedActivity {
            Task { await activity.end(nil, dismissalPolicy: .immediate) }
            protectedActivity = nil
        }
    }

    /// Who a bystander can call for the family
    func updateFamilyContact(name: String?, phone: String?) {
        updateProtected { state in
            state.familyContactName = name
            state.familyContactPhone = phone
        }
    }

    // MARK: - Update (Guardian SOS)

    /// Someone I look after raised an SOS (nil: no SOS any more).
    func updateGuardianSOS(_ info: GuardianActivityAttributes.SOSCardInfo?) {
        updateGuardian { $0.sos = info }
    }

    // MARK: - Update (Guardian)

    func updateGuardianPersons(
        _ persons: [GuardianActivityAttributes.PersonInfo],
        priorityName: String,
        priorityPhone: String
    ) {
        let status = Self.computeOverallStatus(persons)
        let newState = GuardianActivityAttributes.ContentState(
            overallStatus: status,
            overallStatusText: Self.overallStatusText(status, count: persons.count),
            persons: Array(persons.prefix(3)),
            priorityPersonName: priorityName,
            priorityPersonPhone: priorityPhone,
            updatedAt: Date(),
            cardStyle: .stored
        )
        updateGuardian { state in
            let sos = state.sos
            state = newState
            state.sos = sos
        }
    }

    /// Rider mode: shift, crew nearby, who is coming during an SOS (nil: standard card).
    func updateRider(_ info: RiderCardInfo?) {
        updateProtected { $0.rider = info }
    }

    /// Settings → Lock screen card changed: redraw both cards with the stored style.
    func restyle() {
        let style = LockScreenCardStyle.stored
        updateProtected { $0.cardStyle = style }
        updateGuardian { $0.cardStyle = style }
    }

    // MARK: - SOS (both roles)

    func triggerSOS(localEmergencyNumber: String, startedAt: Date = Date(), bystander: Bool = false, demo: Bool = false) {
        guard !ExploreMode.isActive || demo else { return }
        updateProtected(alert: AlertConfiguration(title: "SOS", body: "SOS", sound: .default)) { state in
            state.status = .sosActive
            state.statusText = WidgetDataStore.localized("la.sos.active")
            state.emergencyPhone = localEmergencyNumber
            state.emergencyLabel = localEmergencyNumber
            state.sos = .init(startedAt: startedAt, bystander: bystander)
        }
        // Guardian activity SOS is handled via updateGuardianPersons with alert status
    }

    func cancelSOS() {
        updateProtected { state in
            state.sos = nil
            state.silentSOSSentAt = nil
            // A countdown still running comes back
            state.status = state.homeTimerDeadline != nil ? .timerRunning : .normal
            state.statusText = WidgetDataStore.localized(state.homeTimerDeadline != nil ? "la.home.timer" : "la.normal")
        }
    }

    // MARK: - End

    func endActivity() {
        if let activity = protectedActivity {
            Task { await activity.end(nil, dismissalPolicy: .immediate) }
            protectedActivity = nil
        }
        if let activity = guardianActivity {
            Task { await activity.end(nil, dismissalPolicy: .immediate) }
            guardianActivity = nil
        }
    }

    /// Ends every card except the one with `id` (the replacement that is up)
    private func endActivities(except id: String) {
        for activity in Activity<ProtectedActivityAttributes>.activities where activity.id != id {
            Task { await activity.end(nil, dismissalPolicy: .immediate) }
        }
        for activity in Activity<GuardianActivityAttributes>.activities where activity.id != id {
            Task { await activity.end(nil, dismissalPolicy: .immediate) }
        }
    }

    private func endActivities<A: ActivityAttributes>(of _: A.Type) {
        for activity in Activity<A>.activities {
            Task { await activity.end(nil, dismissalPolicy: .immediate) }
        }
    }

    func endAllActivities() {
        // End synchronously to avoid race with subsequent start
        for activity in Activity<ProtectedActivityAttributes>.activities {
            Task { await activity.end(nil, dismissalPolicy: .immediate) }
        }
        for activity in Activity<GuardianActivityAttributes>.activities {
            Task { await activity.end(nil, dismissalPolicy: .immediate) }
        }
        protectedActivity = nil
        guardianActivity = nil
    }

    // MARK: - State

    var isRunning: Bool {
        protectedActivity != nil || guardianActivity != nil
    }

    var hasProtectedActivity: Bool { protectedActivity != nil }

    // MARK: - Helpers

    private static var pushType: PushType? {
        #if DEBUG
        return nil
        #else
        return .token
        #endif
    }

    private func observePushToken<T: ActivityAttributes>(_ activity: Activity<T>) {
        guard Self.pushType != nil else { return }
        Task {
            for await pushToken in activity.pushTokenUpdates {
                let tokenString = pushToken.map { String(format: "%02x", $0) }.joined()
                await sendPushTokenToServer(tokenString)
            }
        }
    }

    private func sendPushTokenToServer(_ token: String) async {
        #if DEBUG
        NSLog("[LiveActivity] Push token: \(token.prefix(16))...")
        #endif
    }

    private static func computeOverallStatus(_ persons: [GuardianActivityAttributes.PersonInfo]) -> GuardianActivityAttributes.OverallStatus {
        if persons.contains(where: { $0.status == .alert }) { return .sosAlert }
        if persons.contains(where: { $0.status == .overdue || $0.status == .unreachable }) { return .needsAttention }
        return .allSafe
    }

    private static func overallStatusText(_ status: GuardianActivityAttributes.OverallStatus, count: Int) -> String {
        switch status {
        case .allSafe: return WidgetDataStore.localized("la.all.safe")
        case .needsAttention: return WidgetDataStore.localized("la.needs.attention")
        case .sosAlert: return WidgetDataStore.localized("la.emergency")
        }
    }
}

/// One card's changes, applied one after the other, each on top of the last.
///
/// Every change used to read the card's state, change it and write it back in a task
/// of its own. Several at once (back in front: guardians, location, the end of an SOS
/// a guardian closed…) raced: one that had read the older state wrote it back after
/// the newer one, and the card said "Sent" for a silent SOS that was over. Here a
/// change waits for the one before it and starts from what that one wrote — the
/// card's own `content` may not show it yet. If the card's content is none of the
/// states we went through (changed from outside, e.g. a push), that wins.
final class CardUpdates<A: ActivityAttributes> where A.ContentState: Equatable {
    private let lock = NSLock()
    private var tail: Task<Void, Never>?
    /// The card the history is for, and the states it went through by our writes, the
    /// newest last (only read and written by the queued changes, one at a time)
    private var cardId: String?
    private var written: [A.ContentState] = []
    private static var historyLimit: Int { 16 }

    func enqueue(_ activity: Activity<A>, alert: AlertConfiguration? = nil,
                 _ change: @escaping (inout A.ContentState) -> Void) {
        lock.lock(); defer { lock.unlock() }
        let previous = tail
        tail = Task { [weak self] in
            await previous?.value
            guard let self else { return }
            await self.apply(change, to: activity, alert: alert)
        }
    }

    private func apply(_ change: (inout A.ContentState) -> Void, to activity: Activity<A>,
                       alert: AlertConfiguration?) async {
        guard activity.activityState == .active || activity.activityState == .stale else { return }
        if cardId != activity.id { cardId = activity.id; written = [] }
        let current = Self.base(shown: activity.content.state, written: written)
        var state = current
        change(&state)
        guard state != current else { return }
        if written.last != current { written = [current] }
        written.append(state)
        if written.count > Self.historyLimit { written.removeFirst(written.count - Self.historyLimit) }
        await activity.update(.init(state: state, staleDate: Date().addingTimeInterval(600)),
                              alertConfiguration: alert)
    }

    /// The state the next change starts from: the newest one we wrote while the card
    /// shows one we went through (it may lag behind), else what the card shows.
    static func base(shown: A.ContentState, written: [A.ContentState]) -> A.ContentState {
        guard let newest = written.last, written.contains(shown) else { return shown }
        return newest
    }
}

#if DEBUG
// MARK: - Simulator preview
//
// Launch with `-la-preview protected|protected-empty|guardian|guardian-empty` to put a
// sample card on the lock screen (Debug builds only), e.g. to check the fixed layout.
extension GuardianActivityManager {
    func startPreview(_ kind: String) {
        let now = Date()
        switch kind {
        case "protected", "protected-empty":
            let full = kind == "protected"
            startProtectedActivity(
                userName: "妈妈",
                guardians: full ? [
                    .init(name: "Sarah", initial: "S", isOnDuty: true, isOnline: true),
                    .init(name: "Kevin", initial: "K", isOnDuty: false, isOnline: false),
                ] : [],
                lastCheckIn: full ? now.addingTimeInterval(-25 * 60) : nil,
                latestUpdate: full ? "Sarah：妈，到家了吗？" : nil,
                latestUpdateAt: full ? now.addingTimeInterval(-6 * 60) : nil,
                emergencyPhone: "120",
                emergencyLabel: "120",
                bloodType: full ? "A+" : nil,
                allergies: full ? ["青霉素"] : [],
                emergencyMedications: full ? [.init(name: "硝酸甘油", location: "包里", dosage: "")] : []
            )
            if full {
                updateProtectedTimer(deadline: now.addingTimeInterval(18 * 60), startedAt: now.addingTimeInterval(-12 * 60),
                                     kind: "safety", label: nil)
            }
        case "guardian", "guardian-empty":
            let full = kind == "guardian"
            startGuardianActivity(
                guardianName: "Sarah",
                persons: full ? [
                    .init(id: "1", displayName: "妈妈", initial: "妈", status: .normal, cityName: "成都",
                          lastCheckIn: now.addingTimeInterval(-25 * 60), batteryLevel: 0.82),
                    .init(id: "2", displayName: "爸爸", initial: "爸", status: .overdue, cityName: "成都",
                          lastCheckIn: now.addingTimeInterval(-9 * 3600), batteryLevel: 0.15),
                ] : [],
                priorityPersonName: full ? "爸爸" : "",
                priorityPersonPhone: full ? "+8613800138000" : ""
            )
        default:
            break
        }
    }
}
#endif
