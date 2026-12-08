import ActivityKit
import Foundation

/// Live Activity for a **guardian**: someone they look after has shown no activity (or
/// their phone has been offline) for long. Started by the server with an APNs
/// push-to-start (shoudeng-backend services/watchPush.ts `startGuardianAlertActivity`),
/// ended by an `end` push when someone acknowledges, or locally by the app.
///
/// The type name and every property name / type are the push contract: the payload's
/// `"attributes-type": "GuardianAlertAttributes"`, `attributes` and `content-state` are
/// decoded into these. Rename nothing.
struct GuardianAlertAttributes: ActivityAttributes {

    public struct ContentState: Codable, Hashable {
        /// "inactivity" | "offline"
        var kind: String
        /// 2 = tell the family, 3 = stronger reminder; 0 in the `end` push
        var level: Int
        var title: String
        var body: String
        /// ISO-8601 string (a String on purpose: ActivityKit decodes the push with a
        /// default JSONDecoder, which would fail on an ISO date for a `Date`)
        var since: String
    }

    var protectedId: String
    var protectedName: String
}

// Lenient: a push missing a field (or sending the level as a string) still starts the
// card instead of being dropped by the system without a trace.
extension GuardianAlertAttributes.ContentState {
    private enum Keys: String, CodingKey { case kind, level, title, body, since }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        kind = (try? c.decodeIfPresent(String.self, forKey: .kind)) ?? GuardianAlertKind.inactivity.rawValue
        if let n = try? c.decodeIfPresent(Int.self, forKey: .level) {
            level = n
        } else if let s = try? c.decodeIfPresent(String.self, forKey: .level), let n = Int(s) {
            level = n
        } else {
            level = 2
        }
        title = (try? c.decodeIfPresent(String.self, forKey: .title)) ?? ""
        body = (try? c.decodeIfPresent(String.self, forKey: .body)) ?? ""
        since = (try? c.decodeIfPresent(String.self, forKey: .since)) ?? ""
    }

    /// `since` as a date (nil: missing or unparsable — the card then hides it)
    var sinceDate: Date? { GuardianAlertSince.parse(since) }

    /// Level 3 and up: "still no sign" header
    var isStrong: Bool { level >= 3 }

    var alertKind: GuardianAlertKind { GuardianAlertKind(rawValue: kind) ?? .inactivity }
}

enum GuardianAlertKind: String {
    case inactivity, offline
}

// MARK: - Since

/// The ISO-8601 `since` of the push → a date, and the whole hours since then.
enum GuardianAlertSince {

    /// Accepts what JavaScript's `toISOString()` writes ("2026-12-08T09:15:00.000Z"),
    /// without fractional seconds, and with a numeric offset. nil when unparsable.
    static func parse(_ iso: String) -> Date? {
        let text = iso.trimmingCharacters(in: .whitespaces)
        guard !text.isEmpty else { return nil }
        let fractional = ISO8601DateFormatter()
        fractional.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let date = fractional.date(from: text) { return date }
        let plain = ISO8601DateFormatter()
        plain.formatOptions = [.withInternetDateTime]
        return plain.date(from: text)
    }

    /// Whole hours from `since` to `now` (nil: unparsable, or more than a minute in the
    /// future — a phone clock far off; a few seconds ahead counts as 0)
    static func hours(since iso: String, now: Date = Date()) -> Int? {
        guard let date = parse(iso) else { return nil }
        let seconds = now.timeIntervalSince(date)
        guard seconds > -60 else { return nil }
        return max(0, Int(seconds / 3600))
    }
}

// MARK: - Lock-screen links

/// The two buttons on the card open the app (a Live Activity can't make an authenticated
/// call itself): `shoudeng://watch/<protectedId>?ack=contacting|safe&kind=<kind>`.
/// The app (AppCoordinator.handleWatchLink) opens the person and the amber sheet.
enum GuardianAlertLink {
    enum Action: String { case contacting, safe }

    static func url(protectedId: String, action: Action, kind: String) -> URL? {
        guard !protectedId.isEmpty else { return nil }
        var c = URLComponents()
        c.scheme = "shoudeng"
        c.host = "watch"
        // A path segment: no "/" inside it (Firebase uids never have one)
        let segment = protectedId.addingPercentEncoding(withAllowedCharacters: segmentAllowed) ?? protectedId
        c.percentEncodedPath = "/" + segment
        c.queryItems = [
            URLQueryItem(name: "ack", value: action.rawValue),
            URLQueryItem(name: "kind", value: kind.isEmpty ? GuardianAlertKind.inactivity.rawValue : kind),
        ]
        return c.url
    }

    /// The reverse, for the app's link handling and the tests
    static func parse(_ url: URL) -> (protectedId: String, action: Action?, kind: String?)? {
        guard url.scheme == "shoudeng", url.host == "watch",
              let id = url.pathComponents.dropFirst().first, !id.isEmpty else { return nil }
        let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
        let action = items.first { $0.name == "ack" }?.value.flatMap(Action.init(rawValue:))
        let kind = items.first { $0.name == "kind" }?.value
        return (id, action, kind)
    }

    private static let segmentAllowed: CharacterSet = {
        var set = CharacterSet.urlPathAllowed
        set.remove(charactersIn: "/?#")
        return set
    }()
}

// MARK: - Tokens

enum GuardianAlertPush {
    /// APNs token bytes → the lowercase hex the server stores
    static func hex(_ token: Data) -> String {
        token.map { String(format: "%02x", $0) }.joined()
    }

    /// Which APNs gateway the server must use: Debug builds are signed for the
    /// development (sandbox) gateway, TestFlight / App Store for production — the same
    /// rule as the device token (AppCoordinator.registerDeviceToken).
    static func environment(isDebugBuild: Bool) -> String {
        isDebugBuild ? "development" : "production"
    }

    static var currentEnvironment: String {
        #if DEBUG
        return environment(isDebugBuild: true)
        #else
        return environment(isDebugBuild: false)
        #endif
    }

    /// The person whose alert an `attention_ack` push is about (another guardian
    /// answered): nil for any other push
    static func acknowledgedPersonId(fromPush userInfo: [AnyHashable: Any]) -> String? {
        let type = userInfo["type"] as? String ?? userInfo["action"] as? String
        guard type == "attention_ack" else { return nil }
        let id = userInfo["protectedId"] as? String ?? userInfo["person_id"] as? String
        return (id?.isEmpty ?? true) ? nil : id
    }
}

// MARK: - Copy (app + widget: the widget has no .lproj, so the text lives here)

enum GuardianAlertCopy {
    enum Key: String, CaseIterable {
        /// Header, level 2, no activity
        case headerInactivity
        /// Header, level 2, phone offline
        case headerOffline
        /// Header, level 3 and up
        case headerStrong
        /// Around the live relative time: "<prefix>14 hr, 3 min<suffix>"
        case sincePrefix, sinceSuffix
        /// Compact Dynamic Island: "%d h"
        case hours
        case contacting, safe
    }

    /// Language code as the app stores it (WidgetDataStore.currentLanguage) → one of
    /// en, zh-Hans, zh-Hant, fr, ja
    static func normalized(_ language: String) -> String {
        if language.hasPrefix("zh") {
            let hant = language.contains("Hant") || ["zh-TW", "zh-HK", "zh-MO"].contains { language.hasPrefix($0) }
            return hant ? "zh-Hant" : "zh-Hans"
        }
        if language.hasPrefix("fr") { return "fr" }
        if language.hasPrefix("ja") { return "ja" }
        return "en"
    }

    static func text(_ key: Key, language: String = WidgetDataStore.currentLanguage) -> String {
        let lang = normalized(language)
        return table[lang]?[key] ?? table["en"]![key]!
    }

    static func hours(_ n: Int, language: String = WidgetDataStore.currentLanguage) -> String {
        String(format: text(.hours, language: language), n)
    }

    static func header(for state: GuardianAlertAttributes.ContentState,
                       language: String = WidgetDataStore.currentLanguage) -> String {
        if state.isStrong { return text(.headerStrong, language: language) }
        return text(state.alertKind == .offline ? .headerOffline : .headerInactivity, language: language)
    }

    static let table: [String: [Key: String]] = [
        "en": [
            .headerInactivity: "Needs attention", .headerOffline: "Phone offline",
            .headerStrong: "Still no sign of activity",
            .sincePrefix: "Started ", .sinceSuffix: " ago", .hours: "%d h",
            .contacting: "I'll contact them", .safe: "They're safe",
        ],
        "zh-Hans": [
            .headerInactivity: "需要关注", .headerOffline: "手机一直离线",
            .headerStrong: "仍然没有动静",
            .sincePrefix: "", .sinceSuffix: "前开始", .hours: "%d 小时",
            .contacting: "我来联系", .safe: "已确认平安",
        ],
        "zh-Hant": [
            .headerInactivity: "需要關注", .headerOffline: "手機一直離線",
            .headerStrong: "仍然沒有動靜",
            .sincePrefix: "", .sinceSuffix: "前開始", .hours: "%d 小時",
            .contacting: "我來聯絡", .safe: "已確認平安",
        ],
        "fr": [
            .headerInactivity: "À surveiller", .headerOffline: "Téléphone hors ligne",
            .headerStrong: "Toujours aucun signe",
            .sincePrefix: "Depuis ", .sinceSuffix: "", .hours: "%d h",
            .contacting: "Je m'en occupe", .safe: "Tout va bien",
        ],
        "ja": [
            .headerInactivity: "要確認", .headerOffline: "オフラインのまま",
            .headerStrong: "まだ動きがありません",
            .sincePrefix: "", .sinceSuffix: "前から", .hours: "%d時間",
            .contacting: "私が連絡します", .safe: "無事を確認",
        ],
    ]
}
