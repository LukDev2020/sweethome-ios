import Foundation
import SwiftUI
import UserNotifications

// MARK: - Travel safety advisories (使馆安全提醒)
//
// Chinese embassy / MFA safety notices for the country the phone is in. The server
// knows the country from the location reports (user_telemetry.currentCountry), pushes
// each advisory once (action "travel_advisory") and serves them at
// GET /v1/advisories/current. Here: the model, the "show a banner" rule and a small
// store. Views: Views/Shared/TravelAdvisoryViews.swift. Ops: docs/ops/ADVISORIES.md.

struct TravelAdvisory: Codable, Identifiable, Equatable {
    enum Severity: String, Codable, CaseIterable {
        case info, warning, critical

        /// Banner order: most severe first
        var rank: Int {
            switch self {
            case .critical: return 0
            case .warning: return 1
            case .info: return 2
            }
        }
    }

    let id: String
    let countries: [String]
    let severity: String
    /// In the language the request asked for (server-side fallback)
    let title: String
    let body: String
    /// Every translation, keyed by app language ("zh-Hans", "en", …)
    let titles: [String: String]?
    let bodies: [String: String]?
    let sourceUrl: String
    let sourceName: String?
    let issuedAt: String?
    let expiresAt: String?
    let active: Bool?

    var level: Severity { Severity(rawValue: severity) ?? .info }
    var issuedDate: Date? { issuedAt.flatMap(ISODates.parse) }
    var expiresDate: Date? { expiresAt.flatMap(ISODates.parse) }

    /// The official notice, https only (opened in Safari)
    var sourceURL: URL? {
        guard let url = URL(string: sourceUrl), url.scheme?.lowercased() == "https", url.host != nil else { return nil }
        return url
    }

    func isActive(at now: Date = Date()) -> Bool {
        if active == false { return false }
        if let expires = expiresDate, expires <= now { return false }
        return true
    }

    /// Same fallbacks as the server: zh-Hant → zh-Hans → en; others → en → zh-Hans;
    /// then the text the server already picked.
    static func pick(_ texts: [String: String]?, language: String, fallback: String) -> String {
        let order = language == "zh-Hant" ? [language, "zh-Hans", "en"] : [language, "en", "zh-Hans"]
        for key in order {
            if let t = texts?[key]?.trimmingCharacters(in: .whitespacesAndNewlines), !t.isEmpty { return t }
        }
        return fallback
    }

    func localizedTitle(_ language: String) -> String { Self.pick(titles, language: language, fallback: title) }
    func localizedBody(_ language: String) -> String { Self.pick(bodies, language: language, fallback: body) }
}

struct TravelAdvisoryList: Codable {
    /// ISO alpha-2 of the phone's current country (nil: not known yet)
    let country: String?
    let advisories: [TravelAdvisory]
}

struct TravelAdvisoryResponse: Codable {
    let advisory: TravelAdvisory
}

enum TravelAdvisoryRules {
    /// The advisory the home banner shows: active, not closed by the person, most
    /// severe first, then the newest. nil = no banner.
    static func bannerAdvisory(from advisories: [TravelAdvisory], dismissed: Set<String>, now: Date = Date()) -> TravelAdvisory? {
        advisories
            .filter { $0.isActive(at: now) && !dismissed.contains($0.id) }
            .sorted { a, b in
                if a.level.rank != b.level.rank { return a.level.rank < b.level.rank }
                return (a.issuedDate ?? .distantPast) > (b.issuedDate ?? .distantPast)
            }
            .first
    }

    /// How many other active, not-closed advisories there are besides the banner's
    static func otherCount(_ advisories: [TravelAdvisory], dismissed: Set<String>, now: Date = Date()) -> Int {
        max(0, advisories.filter { $0.isActive(at: now) && !dismissed.contains($0.id) }.count - 1)
    }

    /// A travel-advisory push arriving while the app is open: how to show it. Passive
    /// (info) advisories only go to the list, without a banner or sound; others banner
    /// and sound. nil = not an advisory push.
    static func foregroundPresentation(
        userInfo: [AnyHashable: Any], interruptionLevel: UNNotificationInterruptionLevel
    ) -> UNNotificationPresentationOptions? {
        guard (userInfo["action"] as? String) == "travel_advisory" else { return nil }
        return interruptionLevel == .passive ? [.list] : [.banner, .sound, .list]
    }

    /// Push payload → advisory id to open
    static func advisoryId(fromPush userInfo: [AnyHashable: Any]) -> String? {
        guard (userInfo["action"] as? String) == "travel_advisory",
              let id = userInfo["advisoryId"] as? String, !id.isEmpty else { return nil }
        return id
    }
}

@MainActor
final class TravelAdvisoryStore: ObservableObject {
    static let shared = TravelAdvisoryStore()
    static let dismissedKey = "advisory.dismissedIds"
    /// Settings → "Embassy safety alerts" (synced as notificationPrefs.advisoryAlerts)
    nonisolated static let alertsPrefKey = "notif_advisory_alerts"
    static var alertsEnabled: Bool { UserDefaults.standard.object(forKey: alertsPrefKey) as? Bool ?? true }

    @Published private(set) var country: String?
    @Published private(set) var advisories: [TravelAdvisory] = []
    @Published private(set) var dismissed: Set<String>
    /// A tapped push: RootView fetches and presents it
    @Published var pendingOpenId: String?
    /// The advisory shown in the detail sheet from a push
    @Published var presented: TravelAdvisory?
    /// A tapped push whose advisory could not be loaded (RootView shows an alert)
    @Published var openFailure: OpenFailure?

    enum OpenFailure: Equatable {
        /// Withdrawn or gone (404)
        case unavailable
        /// Offline / server trouble: try again later
        case offline
    }

    /// Closed banners, oldest first (the newest `maxDismissed` are kept)
    private var dismissedOrder: [String]
    static let maxDismissed = 50
    private var lastAt: Date?
    private var account: String?
    /// The client of the last load (a reload from a push uses it)
    private var api: APIClient?
    private let defaults: UserDefaults

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        let stored = defaults.stringArray(forKey: Self.dismissedKey) ?? []
        dismissedOrder = Array(stored.suffix(Self.maxDismissed))
        dismissed = Set(dismissedOrder)
    }

    var banner: TravelAdvisory? {
        TravelAdvisoryRules.bannerAdvisory(from: advisories, dismissed: dismissed)
    }

    var othersCount: Int { TravelAdvisoryRules.otherCount(advisories, dismissed: dismissed) }

    /// At most every 10 minutes (the server caches a minute); another account starts empty
    func load(api: APIClient, account: String?, force: Bool = false) async {
        if ExploreMode.isActive { return }
        self.api = api
        if account != self.account {
            self.account = account
            advisories = []
            country = nil
            lastAt = nil
        }
        guard account != nil else { return }
        if !force, let lastAt, Date().timeIntervalSince(lastAt) < 600 { return }
        do {
            let lang = LanguageManager.shared.current.rawValue
            let list: TravelAdvisoryList = try await api.get("/v1/advisories/current?lang=\(lang)")
            country = list.country
            advisories = list.advisories
            lastAt = Date()
        } catch {
            // Keep what was shown; try again next time
        }
    }

    /// An advisory push arrived while the app is open: refresh the banners now
    func reload() async {
        guard let api else { return }
        await load(api: api, account: account, force: true)
    }

    /// Push tapped: load that advisory (also an expired one) and present it
    func open(id: String, api: APIClient) async {
        openFailure = nil
        if let known = advisories.first(where: { $0.id == id }) {
            presented = known
            return
        }
        let safe = id.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? id
        do {
            let response: TravelAdvisoryResponse = try await api.get("/v1/advisories/\(safe)?lang=\(LanguageManager.shared.current.rawValue)")
            presented = response.advisory
        } catch {
            openFailure = Self.openFailure(for: error)
        }
    }

    /// 404 / bad id = the notice is gone; anything transient = offline
    nonisolated static func openFailure(for error: Error) -> OpenFailure {
        if let api = error as? APIError, !api.isTransient { return .unavailable }
        return .offline
    }

    /// Closes the banner for this advisory (a newer one shows again). The newest
    /// `maxDismissed` closures are remembered, in the order they were made.
    func dismiss(_ id: String) {
        dismissedOrder.removeAll { $0 == id }
        dismissedOrder.append(id)
        if dismissedOrder.count > Self.maxDismissed {
            dismissedOrder.removeFirst(dismissedOrder.count - Self.maxDismissed)
        }
        dismissed = Set(dismissedOrder)
        defaults.set(dismissedOrder, forKey: Self.dismissedKey)
    }
}
