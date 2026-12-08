import ActivityKit
import Foundation
import os

/// The guardian's lock-screen alert (GuardianAlertAttributes): the server starts it
/// with an APNs push-to-start when someone they look after has shown no activity / been
/// offline for long, and ends it with an `end` push when someone acknowledges.
///
/// This phone's part:
/// - sends the push-to-start token (`kind: "guardianAlert"`) while a guardian is signed in,
/// - sends each running alert's own push token (`kind: "guardianAlertActivity"` +
///   `protectedId`) so the server's `end` reaches that card,
/// - ends a person's card locally (this guardian answered, or another one did),
/// - keeps one card per person (the L3 reminder starts a second one),
/// - ends everything and unregisters the tokens at sign-out.
///
/// Never in Explore Mode, except `startDemoAlert` (a local card, no push).
/// Contract: docs/design/inactivity-next-stop-api.md §7, routes/device.ts.
final class GuardianAlertActivityManager {

    private static let log = Logger(subsystem: "com.shoudeng.app", category: "guardianAlert")

    static let tokenPath = "/v1/device/live-activity-token"
    /// The push-to-start token is sent again at most this often when nothing changed
    static let resendAge: TimeInterval = 24 * 3600
    private static let registrationKey = "guardian_alert_start_token_registration"

    private let apiClient: APIClient
    private let defaults: UserDefaults
    private let lock = NSLock()

    // All under `lock`
    private var account: String?
    private var startTokenTask: Task<Void, Never>?
    private var activityUpdatesTask: Task<Void, Never>?
    /// Running cards we watch (token + end), by activity id
    private var watchers: [String: Task<Void, Never>] = [:]
    /// Tokens sent to the server this session (sign-out removes them)
    private var startToken: String?
    private var activityTokens: [String: String] = [:]
    /// Cards started by `startDemoAlert`
    private var demoIds: Set<String> = []

    init(apiClient: APIClient, defaults: UserDefaults = .standard) {
        self.apiClient = apiClient
        self.defaults = defaults
    }

    var isActive: Bool { lock.withLock { account != nil } }

    // MARK: - Guardian signed in

    /// Call when a signed-in account looks after someone (guardian side), on each
    /// foreground burst (cheap: a token already sent today is not sent again).
    func activate(account: String) {
        guard !ExploreMode.isActive, !account.isEmpty else { return }
        let alreadyRunning: Bool = lock.withLock {
            if self.account == account, startTokenTask != nil { return true }
            self.account = account
            return false
        }
        guard !alreadyRunning else { return }

        let startTask = Task { [weak self] in
            // Push-to-start: iOS 17.2+ (the app target runs on 17.0+)
            guard #available(iOS 17.2, *) else { return }
            if let token = Activity<GuardianAlertAttributes>.pushToStartToken {
                await self?.registerStartToken(token)
            }
            for await token in Activity<GuardianAlertAttributes>.pushToStartTokenUpdates {
                guard !Task.isCancelled else { break }
                await self?.registerStartToken(token)
            }
        }
        let updatesTask = Task { [weak self] in
            // Cards the system starts from a push while the app runs (or wakes it for)
            for await activity in Activity<GuardianAlertAttributes>.activityUpdates {
                guard !Task.isCancelled else { break }
                self?.watch(activity)
            }
        }
        let previous: [Task<Void, Never>?] = lock.withLock {
            let old = [startTokenTask, activityUpdatesTask]
            startTokenTask = startTask
            activityUpdatesTask = updatesTask
            return old
        }
        previous.forEach { $0?.cancel() }

        // Cards started while the app was not running
        for activity in Activity<GuardianAlertAttributes>.activities { watch(activity) }
        endDuplicates()
    }

    // MARK: - Ending

    /// Ends this person's alert card (this guardian answered, an `attention_ack` push
    /// says another did, or the watch status shows it acknowledged).
    func endAlert(protectedId: String) {
        guard !protectedId.isEmpty else { return }
        for activity in Activity<GuardianAlertAttributes>.activities where activity.attributes.protectedId == protectedId {
            Task { await activity.end(nil, dismissalPolicy: .immediate) }
        }
    }

    /// Sign-out (or no longer a guardian): ends every alert card, stops watching and
    /// asks the server to forget this phone's tokens. Call it BEFORE the session is
    /// cleared when you can (the DELETE is built with the current access token);
    /// calling it again afterwards is harmless.
    func endAll() {
        let (tasks, tokens): ([Task<Void, Never>], [String]) = lock.withLock {
            let tasks = [startTokenTask, activityUpdatesTask].compactMap { $0 } + Array(watchers.values)
            let tokens = ([startToken] + activityTokens.values.map { Optional($0) }).compactMap { $0 }
            startTokenTask = nil
            activityUpdatesTask = nil
            watchers = [:]
            startToken = nil
            activityTokens = [:]
            account = nil
            demoIds = []
            return (tasks, tokens)
        }
        tasks.forEach { $0.cancel() }
        for activity in Activity<GuardianAlertAttributes>.activities {
            Task { await activity.end(nil, dismissalPolicy: .immediate) }
        }
        defaults.removeObject(forKey: Self.registrationKey)
        guard !ExploreMode.isActive else { return }
        for token in tokens {
            let sent = apiClient.delete(Self.tokenPath, body: GuardianAlertTokenRemoval(token: token))
            Task {
                let ok = await sent.value
                Diag.log(.push, "guardianAlertTokenRemoved", ["ok": "\(ok)"])
            }
        }
    }

    // MARK: - Demo

    /// Explore demo ("模拟：妈妈 12 小时没有动静") and Debug: puts the card on the lock
    /// screen locally (no push token, nothing sent). `since` defaults to 12 h ago.
    @discardableResult
    func startDemoAlert(protectedId: String, name: String, title: String, body: String,
                        level: Int = 2, kind: GuardianAlertKind = .inactivity,
                        since: Date = Date().addingTimeInterval(-12 * 3600)) -> Bool {
        guard ActivityAuthorizationInfo().areActivitiesEnabled else { return false }
        // One demo card at a time
        endDemoAlerts()
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        let state = GuardianAlertAttributes.ContentState(
            kind: kind.rawValue, level: level, title: title, body: body, since: formatter.string(from: since))
        do {
            let activity = try Activity.request(
                attributes: GuardianAlertAttributes(protectedId: protectedId, protectedName: name),
                content: .init(state: state, staleDate: nil),
                pushType: nil
            )
            lock.withLock { _ = demoIds.insert(activity.id) }
            return true
        } catch {
            Self.log.error("Demo alert failed: \(String(describing: error), privacy: .private)")
            return false
        }
    }

    /// Ends the demo's card(s) (the demo ended)
    func endDemoAlerts() {
        let ids: Set<String> = lock.withLock {
            let ids = demoIds
            demoIds = []
            return ids
        }
        for activity in Activity<GuardianAlertAttributes>.activities where ids.contains(activity.id) {
            Task { await activity.end(nil, dismissalPolicy: .immediate) }
        }
    }

    // MARK: - Tokens

    private func registerStartToken(_ data: Data) async {
        let token = GuardianAlertPush.hex(data)
        let environment = GuardianAlertPush.currentEnvironment
        guard !ExploreMode.isActive, let account = lock.withLock({ () -> String? in
            guard let account else { return nil }
            startToken = token
            return account
        }) else { return }

        let fingerprint = Self.fingerprint(account: account, environment: environment, token: token)
        let stored = defaults.dictionary(forKey: Self.registrationKey)
        guard Self.shouldRegister(storedFingerprint: stored?["fingerprint"] as? String,
                                  storedAt: stored?["at"] as? Date,
                                  fingerprint: fingerprint) else { return }
        do {
            let _: SuccessResponse = try await apiClient.post(Self.tokenPath, body: GuardianAlertTokenRequest(
                kind: "guardianAlert", token: token, environment: environment, protectedId: nil))
            // Still the same account (no sign-out while the request ran)
            guard lock.withLock({ self.account == account }) else { return }
            defaults.set(["fingerprint": fingerprint, "at": Date()], forKey: Self.registrationKey)
            Diag.log(.push, "guardianAlertStartToken", ["env": environment])
        } catch {
            Self.log.error("Start token registration failed: \(String(describing: error), privacy: .private)")
        }
    }

    private func registerActivityToken(_ data: Data, activityId: String, protectedId: String) async {
        let token = GuardianAlertPush.hex(data)
        let isNew: Bool = lock.withLock {
            guard account != nil, activityTokens[activityId] != token else { return false }
            activityTokens[activityId] = token
            return true
        }
        guard isNew, !ExploreMode.isActive else { return }
        do {
            let _: SuccessResponse = try await apiClient.post(Self.tokenPath, body: GuardianAlertTokenRequest(
                kind: "guardianAlertActivity", token: token, environment: GuardianAlertPush.currentEnvironment,
                protectedId: protectedId))
        } catch {
            // Next token update (or the next launch) tries again; the server falls back
            // to the push-to-start token for the end
            lock.withLock { if activityTokens[activityId] == token { activityTokens[activityId] = nil } }
            Self.log.error("Activity token registration failed: \(String(describing: error), privacy: .private)")
        }
    }

    // MARK: - Running cards

    /// Follows one card: sends its push token, and forgets it once it ends.
    private func watch(_ activity: Activity<GuardianAlertAttributes>) {
        guard !ExploreMode.isActive,
              activity.activityState == .active || activity.activityState == .stale else { return }
        let id = activity.id
        let protectedId = activity.attributes.protectedId
        let isNew: Bool = lock.withLock {
            guard account != nil, watchers[id] == nil, !demoIds.contains(id) else { return false }
            watchers[id] = Task {}   // placeholder, replaced below
            return true
        }
        guard isNew else { return }
        endDuplicates()

        let task = Task { [weak self] in
            await withTaskGroup(of: Void.self) { group in
                group.addTask {
                    for await data in activity.pushTokenUpdates {
                        guard !Task.isCancelled else { break }
                        await self?.registerActivityToken(data, activityId: id, protectedId: protectedId)
                    }
                }
                group.addTask {
                    for await state in activity.activityStateUpdates {
                        if state == .ended || state == .dismissed { break }
                    }
                }
                // Either loop finishing means the card is gone
                await group.next()
                group.cancelAll()
            }
            self?.cardEnded(id)
        }
        lock.withLock { watchers[id] = task }
    }

    /// A card ended: the server can forget its token.
    private func cardEnded(_ id: String) {
        let token: String? = lock.withLock {
            watchers[id] = nil
            return activityTokens.removeValue(forKey: id)
        }
        guard let token, !ExploreMode.isActive else { return }
        apiClient.delete(Self.tokenPath, body: GuardianAlertTokenRemoval(token: token))
    }

    /// One card per person: the L3 reminder is a second push-to-start; the older goes.
    private func endDuplicates() {
        let running = Activity<GuardianAlertAttributes>.activities.filter {
            $0.activityState == .active || $0.activityState == .stale
        }
        let cards = running.map { GuardianAlertCard(id: $0.id, protectedId: $0.attributes.protectedId,
                                                   level: $0.content.state.level) }
        let surplus = Set(Self.surplusCards(cards))
        for activity in running where surplus.contains(activity.id) {
            Task { await activity.end(nil, dismissalPolicy: .immediate) }
        }
    }

    // MARK: - Pure helpers (tested)

    struct GuardianAlertCard: Equatable {
        var id: String
        var protectedId: String
        var level: Int
    }

    /// The cards to end so each person keeps one: the highest level, and among equal
    /// levels the later one in the list (ActivityKit lists them oldest first).
    static func surplusCards(_ cards: [GuardianAlertCard]) -> [String] {
        var keep: [String: (index: Int, level: Int)] = [:]
        for (i, card) in cards.enumerated() {
            if let kept = keep[card.protectedId], kept.level > card.level { continue }
            keep[card.protectedId] = (i, card.level)
        }
        let kept = Set(keep.values.map { cards[$0.index].id })
        return cards.map(\.id).filter { !kept.contains($0) }
    }

    static func fingerprint(account: String, environment: String, token: String) -> String {
        "\(account)|\(environment)|\(token)"
    }

    /// Send the push-to-start token unless the same one (same account, same gateway)
    /// went out less than `resendAge` ago.
    static func shouldRegister(storedFingerprint: String?, storedAt: Date?, fingerprint: String,
                               now: Date = Date(), maxAge: TimeInterval = resendAge) -> Bool {
        guard let storedFingerprint, let storedAt, storedFingerprint == fingerprint else { return true }
        let age = now.timeIntervalSince(storedAt)
        return age < 0 || age >= maxAge
    }
}

// MARK: - Requests (POST / DELETE /v1/device/live-activity-token)

struct GuardianAlertTokenRequest: Encodable, Equatable {
    /// "guardianAlert" (push-to-start) | "guardianAlertActivity" (one running card)
    let kind: String
    /// Hex
    let token: String
    /// "development" | "production"
    let environment: String
    /// Whose card (guardianAlertActivity only; left out when nil)
    let protectedId: String?
}

struct GuardianAlertTokenRemoval: Encodable, Equatable {
    let token: String
}
