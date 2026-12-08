import XCTest
import UserNotifications
import CoreLocation
@testable import ShouDeng

/// Travel safety advisories: decoding the API, the "show a banner" rule, push routing.
final class TravelAdvisoryTests: XCTestCase {

    private let listJSON = """
    {"country":"TH","advisories":[
      {"id":"adv_warn","countries":["TH"],"severity":"warning","title":"Beware of job scams","body":"Do not trust offers.",
       "titles":{"zh-Hans":"谨防招聘骗局","en":"Beware of job scams"},"bodies":{"zh-Hans":"不要轻信。","en":"Do not trust offers."},
       "sourceUrl":"https://th.china-embassy.gov.cn/sgxw/202610/t20261016_12042063.html","sourceName":"Embassy",
       "issuedAt":"2026-10-16T13:59:00.000Z","expiresAt":"2099-04-16T16:59:00.000Z","active":true},
      {"id":"adv_crit","countries":["TH","MM"],"severity":"critical","title":"Border closed","body":"Stay away.",
       "titles":{"zh-Hans":"边境关闭","en":"Border closed"},"bodies":{"en":"Stay away."},
       "sourceUrl":"http://not-https.example.com","sourceName":null,
       "issuedAt":"2026-09-01T00:00:00Z","expiresAt":"2099-01-01T00:00:00Z","active":true}
    ]}
    """

    private func decodeList() throws -> TravelAdvisoryList {
        try JSONDecoder().decode(TravelAdvisoryList.self, from: Data(listJSON.utf8))
    }

    private func advisory(_ id: String, _ severity: String, issued: String = "2026-10-01T00:00:00Z",
                          expires: String? = "2099-01-01T00:00:00Z", active: Bool? = true) -> TravelAdvisory {
        TravelAdvisory(id: id, countries: ["TH"], severity: severity, title: id, body: "", titles: nil, bodies: nil,
                       sourceUrl: "https://example.gov.cn", sourceName: nil, issuedAt: issued, expiresAt: expires, active: active)
    }

    // MARK: Decoding

    func testDecodesTheListAndTheSingleResponse() throws {
        let list = try decodeList()
        XCTAssertEqual(list.country, "TH")
        XCTAssertEqual(list.advisories.map(\.id), ["adv_warn", "adv_crit"])
        let warn = list.advisories[0]
        XCTAssertEqual(warn.level, .warning)
        XCTAssertEqual(warn.issuedDate, ISODates.parse("2026-10-16T13:59:00.000Z"))
        XCTAssertNotNil(warn.issuedDate)
        XCTAssertEqual(warn.sourceURL?.host, "th.china-embassy.gov.cn")
        XCTAssertNil(list.advisories[1].sourceURL, "only https sources open in Safari")

        let single = try JSONDecoder().decode(TravelAdvisoryResponse.self, from: Data("""
        {"advisory":{"id":"a","countries":["JP"],"severity":"unknown-level","title":"T","body":"B",
         "sourceUrl":"https://jp.china-embassy.gov.cn/x.htm","issuedAt":null,"expiresAt":null}}
        """.utf8))
        XCTAssertEqual(single.advisory.level, .info, "unknown severities read as info")
        XCTAssertNil(single.advisory.titles)
        XCTAssertTrue(single.advisory.isActive(), "no expiry and no flag = active")
    }

    func testDecodesWithNoCountryYet() throws {
        let list = try JSONDecoder().decode(TravelAdvisoryList.self, from: Data(#"{"country":null,"advisories":[]}"#.utf8))
        XCTAssertNil(list.country)
        XCTAssertTrue(list.advisories.isEmpty)
    }

    func testLocalisedTextFallsBackLikeTheServer() throws {
        let crit = try decodeList().advisories[1]
        XCTAssertEqual(crit.localizedTitle("zh-Hans"), "边境关闭")
        XCTAssertEqual(crit.localizedTitle("zh-Hant"), "边境关闭", "Traditional → Simplified first")
        XCTAssertEqual(crit.localizedTitle("ja"), "Border closed", "others → English")
        XCTAssertEqual(crit.localizedBody("zh-Hans"), "Stay away.", "no Chinese body → English")
        XCTAssertEqual(TravelAdvisory.pick(nil, language: "fr", fallback: "server"), "server")
    }

    // MARK: Banner rule

    func testBannerShowsTheMostSevereActiveAdvisory() throws {
        let list = try decodeList().advisories
        XCTAssertEqual(TravelAdvisoryRules.bannerAdvisory(from: list, dismissed: [])?.id, "adv_crit")
        XCTAssertEqual(TravelAdvisoryRules.otherCount(list, dismissed: []), 1)
    }

    func testBannerSkipsClosedExpiredAndInactiveAdvisories() {
        let now = ISODates.parse("2026-12-06T00:00:00Z")!
        let items = [
            advisory("closed", "critical"),
            advisory("expired", "critical", expires: "2026-12-01T00:00:00Z"),
            advisory("inactive", "warning", active: false),
            advisory("info-old", "info", issued: "2026-01-01T00:00:00Z"),
            advisory("info-new", "info", issued: "2026-11-01T00:00:00Z"),
        ]
        XCTAssertEqual(TravelAdvisoryRules.bannerAdvisory(from: items, dismissed: ["closed"], now: now)?.id, "info-new",
                       "same severity: newest first")
        XCTAssertEqual(TravelAdvisoryRules.otherCount(items, dismissed: ["closed"], now: now), 1)
        XCTAssertNil(TravelAdvisoryRules.bannerAdvisory(from: [], dismissed: [], now: now))
        XCTAssertNil(TravelAdvisoryRules.bannerAdvisory(from: [items[1], items[2]], dismissed: [], now: now))
    }

    @MainActor
    func testClosingTheBannerIsRemembered() {
        let suite = "TravelAdvisoryTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        let store = TravelAdvisoryStore(defaults: defaults)
        store.dismiss("adv_1")
        XCTAssertEqual(TravelAdvisoryStore(defaults: defaults).dismissed, ["adv_1"])
    }

    /// Only the newest 50 closures are kept — by when they were closed, not set order
    @MainActor
    func testClosedBannersKeepTheNewest50() {
        let suite = "TravelAdvisoryTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        let store = TravelAdvisoryStore(defaults: defaults)
        for i in 0..<60 { store.dismiss("adv_\(i)") }
        store.dismiss("adv_15")   // closed again: now the newest
        let stored = defaults.stringArray(forKey: TravelAdvisoryStore.dismissedKey) ?? []
        XCTAssertEqual(stored.count, TravelAdvisoryStore.maxDismissed)
        XCTAssertEqual(stored.last, "adv_15")
        XCTAssertEqual(stored.first, "adv_10")
        let reloaded = TravelAdvisoryStore(defaults: defaults).dismissed
        XCTAssertTrue(reloaded.contains("adv_59"))
        XCTAssertTrue(reloaded.contains("adv_15"))
        XCTAssertFalse(reloaded.contains("adv_9"))
    }

    func testOpenFailureTellsGoneFromOffline() {
        XCTAssertEqual(TravelAdvisoryStore.openFailure(for: APIError.notFound), .unavailable)
        XCTAssertEqual(TravelAdvisoryStore.openFailure(for: APIError.networkError(URLError(.notConnectedToInternet))), .offline)
        XCTAssertEqual(TravelAdvisoryStore.openFailure(for: APIError.serverError(503)), .offline)
        XCTAssertEqual(TravelAdvisoryStore.openFailure(for: URLError(.timedOut)), .offline)
    }

    func testForegroundAdvisoryPushIsQuietWhenPassive() {
        let info: [AnyHashable: Any] = ["action": "travel_advisory", "advisoryId": "adv_1"]
        XCTAssertEqual(TravelAdvisoryRules.foregroundPresentation(userInfo: info, interruptionLevel: .passive), [.list])
        XCTAssertEqual(TravelAdvisoryRules.foregroundPresentation(userInfo: info, interruptionLevel: .active), [.banner, .sound, .list])
        XCTAssertEqual(TravelAdvisoryRules.foregroundPresentation(userInfo: info, interruptionLevel: .timeSensitive), [.banner, .sound, .list])
        XCTAssertNil(TravelAdvisoryRules.foregroundPresentation(userInfo: ["action": "sos"], interruptionLevel: .passive))
    }

    // MARK: Push

    func testPushPayloadGivesTheAdvisoryId() {
        XCTAssertEqual(TravelAdvisoryRules.advisoryId(fromPush: ["action": "travel_advisory", "advisoryId": "adv_1"]), "adv_1")
        XCTAssertNil(TravelAdvisoryRules.advisoryId(fromPush: ["action": "org_alert", "advisoryId": "adv_1"]))
        XCTAssertNil(TravelAdvisoryRules.advisoryId(fromPush: ["action": "travel_advisory", "advisoryId": ""]))
    }

    func testTappingTheAdvisoryPushOpensIt() {
        var opened: String?
        var sosOpened = false
        let handlers = PushService.ResponseHandlers(
            sosTakenOver: { _ in }, checkIn: {}, openSOSAlert: { _, _ in sosOpened = true },
            deadManDismiss: {}, deadManExtend: {}, silentAlarmConfirm: {},
            openAdvisory: { opened = $0 })
        PushService.route(actionIdentifier: UNNotificationDefaultActionIdentifier, categoryIdentifier: "TRAVEL_ADVISORY",
                          userInfo: ["action": "travel_advisory", "advisoryId": "adv_9", "country": "TH"], handlers: handlers)
        XCTAssertEqual(opened, "adv_9")
        XCTAssertFalse(sosOpened)
    }

    func testNotificationPreferencesCarryAdvisoryAlerts() throws {
        let prefs = NotificationPrefsRequest(sosAlerts: true, sosCriticalAlerts: true, checkinReminder: true,
                                             checkinOverdue: true, familyFeed: true, advisoryAlerts: false)
        let json = try JSONSerialization.jsonObject(with: JSONEncoder().encode(prefs)) as? [String: Any]
        XCTAssertEqual(json?["advisoryAlerts"] as? Bool, false)
    }

    // MARK: - The phone's own country (DeviceCountryResolver)

    func testCountryCodeIsNormalisedOrRejected() {
        XCTAssertEqual(DeviceCountryResolver.normalized(" th "), "TH")
        XCTAssertEqual(DeviceCountryResolver.normalized("MM"), "MM")
        for bad in [nil, "", "THA", "+6", "1A", "Ü1"] as [String?] {
            XCTAssertNil(DeviceCountryResolver.normalized(bad), "\(String(describing: bad))")
        }
    }

    func testAnAnswerServesFixesWithinTwoKilometres() {
        let answer = DeviceCountryResolver.Answer(latitude: 13.75, longitude: 100.5, countryCode: "TH", at: Date())
        XCTAssertTrue(DeviceCountryResolver.answerNear(answer, latitude: 13.76, longitude: 100.5))   // ~1.1 km
        XCTAssertFalse(DeviceCountryResolver.answerNear(answer, latitude: 13.78, longitude: 100.5))  // ~3.3 km
        XCTAssertFalse(DeviceCountryResolver.answerNear(nil, latitude: 13.75, longitude: 100.5))
    }

    func testLookupsAreDueOnlyWhenNeededAndNeverTwiceAMinute() {
        let now = Date()
        let fresh = DeviceCountryResolver.Answer(latitude: 0, longitude: 0, countryCode: "TH", at: now.addingTimeInterval(-60))
        let old = DeviceCountryResolver.Answer(latitude: 0, longitude: 0, countryCode: "TH", at: now.addingTimeInterval(-7 * 3600))
        XCTAssertTrue(DeviceCountryResolver.lookupDue(answer: nil, lastAttemptAt: nil, now: now))
        XCTAssertFalse(DeviceCountryResolver.lookupDue(answer: fresh, lastAttemptAt: nil, now: now))
        XCTAssertTrue(DeviceCountryResolver.lookupDue(answer: old, lastAttemptAt: nil, now: now))
        XCTAssertFalse(DeviceCountryResolver.lookupDue(answer: nil, lastAttemptAt: now.addingTimeInterval(-30), now: now))
        XCTAssertTrue(DeviceCountryResolver.lookupDue(answer: nil, lastAttemptAt: now.addingTimeInterval(-61), now: now))
    }

    @MainActor
    func testResolverSendsTheCountryOnlyNearWhereItWasFoundAndReportsChanges() async {
        let calls = LockedBox<[String]>([])
        let answers = LockedBox<[String?]>(["th", "MM"])
        let resolver = DeviceCountryResolver(geocode: { location in
            calls.mutate { $0.append(String(format: "%.2f", location.coordinate.latitude)) }
            return answers.mutate { $0.isEmpty ? nil : $0.removeFirst() }
        })
        var changes: [String] = []
        resolver.onCountryChanged = { changes.append($0) }
        let t0 = Date()

        // First fix: nothing known yet, a lookup starts
        XCTAssertNil(resolver.countryCode(latitude: 13.75, longitude: 100.5, now: t0))
        await waitUntil { resolver.answer != nil }
        XCTAssertEqual(changes, ["TH"])
        // Near it: sent, no new lookup
        XCTAssertEqual(resolver.countryCode(latitude: 13.751, longitude: 100.5, now: t0.addingTimeInterval(5)), "TH")
        XCTAssertEqual(calls.value.count, 1)
        // 300 km away within a minute: not sent (unknown there), no lookup yet (throttled)
        XCTAssertNil(resolver.countryCode(latitude: 16.7, longitude: 98.5, now: t0.addingTimeInterval(30)))
        XCTAssertEqual(calls.value.count, 1)
        // After the minute: looked up, a different country is reported once
        XCTAssertNil(resolver.countryCode(latitude: 16.7, longitude: 98.5, now: t0.addingTimeInterval(90)))
        await waitUntil { resolver.answer?.countryCode == "MM" }
        XCTAssertEqual(changes, ["TH", "MM"])
        XCTAssertEqual(resolver.countryCode(latitude: 16.7, longitude: 98.5, now: t0.addingTimeInterval(95)), "MM")
        // A failed lookup keeps the last answer and reports nothing
        XCTAssertNil(resolver.countryCode(latitude: 20, longitude: 100, now: t0.addingTimeInterval(200)))
        await waitUntil { calls.value.count == 3 }
        try? await Task.sleep(nanoseconds: 50_000_000)
        XCTAssertEqual(resolver.answer?.countryCode, "MM")
        XCTAssertEqual(changes, ["TH", "MM"])
    }

    func testLocationReportCarriesTheCountryOnlyWhenKnown() throws {
        var report = LocationReportRequest(userId: "u", latitude: 1, longitude: 2, accuracy: 5, altitude: nil, speed: nil,
                                           timestamp: Date(), isInSafeZone: nil, safeZoneName: nil)
        var json = try JSONSerialization.jsonObject(with: JSONEncoder().encode(report)) as? [String: Any]
        XCTAssertNil(json?["countryCode"])
        report.countryCode = "TH"
        json = try JSONSerialization.jsonObject(with: JSONEncoder().encode(report)) as? [String: Any]
        XCTAssertEqual(json?["countryCode"] as? String, "TH")
    }

    @MainActor
    private func waitUntil(timeout: TimeInterval = 30, _ condition: () -> Bool) async {
        let end = Date().addingTimeInterval(timeout)
        while !condition() && Date() < end { try? await Task.sleep(nanoseconds: 10_000_000) }
        XCTAssertTrue(condition(), "timed out")
    }
}

/// A value shared with a @Sendable test closure
/// Thread-safe box for values written from concurrent test work (shared by the test target)
final class LockedBox<T>: @unchecked Sendable {
    private var stored: T
    private let lock = NSLock()
    init(_ value: T) { stored = value }
    var value: T { lock.lock(); defer { lock.unlock() }; return stored }
    @discardableResult func mutate<R>(_ body: (inout T) -> R) -> R { lock.lock(); defer { lock.unlock() }; return body(&stored) }
}
