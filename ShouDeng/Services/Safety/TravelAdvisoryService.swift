import Foundation
import SwiftUI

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
    @Published private(set) var openFailed = false

    private var lastAt: Date?
    private var account: String?
    private let defaults: UserDefaults

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        dismissed = Set(defaults.stringArray(forKey: Self.dismissedKey) ?? [])
    }

    var banner: TravelAdvisory? {
        TravelAdvisoryRules.bannerAdvisory(from: advisories, dismissed: dismissed)
    }

    var othersCount: Int { TravelAdvisoryRules.otherCount(advisories, dismissed: dismissed) }

    /// At most every 10 minutes (the server caches a minute); another account starts empty
    func load(api: APIClient, account: String?, force: Bool = false) async {
        if ExploreMode.isActive { return }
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

    /// Push tapped: load that advisory (also an expired one) and present it
    func open(id: String, api: APIClient) async {
        openFailed = false
        if let known = advisories.first(where: { $0.id == id }) {
            presented = known
            return
        }
        let safe = id.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? id
        do {
            let response: TravelAdvisoryResponse = try await api.get("/v1/advisories/\(safe)?lang=\(LanguageManager.shared.current.rawValue)")
            presented = response.advisory
        } catch {
            openFailed = true
        }
    }

    /// Closes the banner for this advisory (a newer one shows again)
    func dismiss(_ id: String) {
        dismissed.insert(id)
        defaults.set(Array(dismissed.suffix(50)), forKey: Self.dismissedKey)
    }
}
