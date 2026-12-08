import XCTest
@testable import ShouDeng

/// Guardian lock-screen alert (GuardianAlertAttributes): the push contract, the
/// "since" text, the card's links, tokens and one card per person.
final class GuardianAlertActivityTests: XCTestCase {

    // MARK: - Push contract

    /// What services/watchPush.ts `startGuardianAlertActivity` sends as content-state
    func testContentStateDecodesTheServersPush() throws {
        let json = #"{"kind":"inactivity","level":3,"title":"妈妈仍然没有动静","body":"手机在线，已 14 小时没有活动。","since":"2026-12-08T01:15:00.000Z"}"#
        let state = try JSONDecoder().decode(GuardianAlertAttributes.ContentState.self, from: Data(json.utf8))
        XCTAssertEqual(state.kind, "inactivity")
        XCTAssertEqual(state.level, 3)
        XCTAssertEqual(state.title, "妈妈仍然没有动静")
        XCTAssertEqual(state.since, "2026-12-08T01:15:00.000Z")
        XCTAssertTrue(state.isStrong)
        XCTAssertEqual(state.alertKind, .inactivity)
        XCTAssertEqual(state.sinceDate, GuardianAlertSince.parse("2026-12-08T01:15:00Z"))
    }

    /// The `end` push: level 0, empty title / body
    func testEndPushStateDecodes() throws {
        let json = #"{"kind":"offline","level":0,"title":"","body":"","since":"2026-12-08T09:00:00.123Z"}"#
        let state = try JSONDecoder().decode(GuardianAlertAttributes.ContentState.self, from: Data(json.utf8))
        XCTAssertEqual(state.level, 0)
        XCTAssertFalse(state.isStrong)
        XCTAssertEqual(state.alertKind, .offline)
    }

    func testContentStateIsLenient() throws {
        let json = #"{"level":"2","title":"T"}"#
        let state = try JSONDecoder().decode(GuardianAlertAttributes.ContentState.self, from: Data(json.utf8))
        XCTAssertEqual(state.level, 2)
        XCTAssertEqual(state.kind, "inactivity")
        XCTAssertEqual(state.body, "")
        XCTAssertNil(state.sinceDate)
    }

    func testContentStateRoundTrips() throws {
        let state = GuardianAlertAttributes.ContentState(kind: "offline", level: 2, title: "a", body: "b",
                                                         since: "2026-12-08T09:00:00Z")
        let back = try JSONDecoder().decode(GuardianAlertAttributes.ContentState.self,
                                            from: JSONEncoder().encode(state))
        XCTAssertEqual(back, state)
    }

    func testAttributesDecodeTheServersPush() throws {
        let json = #"{"protectedId":"uid123","protectedName":"妈妈"}"#
        let attributes = try JSONDecoder().decode(GuardianAlertAttributes.self, from: Data(json.utf8))
        XCTAssertEqual(attributes.protectedId, "uid123")
        XCTAssertEqual(attributes.protectedName, "妈妈")
    }

    // MARK: - Since

    func testSinceParsesWhatTheServerWrites() {
        let expected = Date(timeIntervalSince1970: 1_796_000_000)
        let iso = ISO8601DateFormatter()
        iso.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        XCTAssertEqual(GuardianAlertSince.parse(iso.string(from: expected)), expected)
        XCTAssertEqual(GuardianAlertSince.parse("2026-12-08T01:15:00Z"),
                       GuardianAlertSince.parse("2026-12-08T09:15:00+08:00"))
        XCTAssertNotNil(GuardianAlertSince.parse(" 2026-12-08T01:15:00.5Z "))
    }

    func testUnparsableSinceIsHidden() {
        XCTAssertNil(GuardianAlertSince.parse(""))
        XCTAssertNil(GuardianAlertSince.parse("yesterday"))
        XCTAssertNil(GuardianAlertSince.parse("1765156500"))
        XCTAssertNil(GuardianAlertSince.hours(since: "nope"))
    }

    func testHoursSince() {
        let now = GuardianAlertSince.parse("2026-12-08T15:20:00Z")!
        XCTAssertEqual(GuardianAlertSince.hours(since: "2026-12-08T01:15:00.000Z", now: now), 14)
        XCTAssertEqual(GuardianAlertSince.hours(since: "2026-12-08T15:00:00Z", now: now), 0)
        // A few seconds ahead (clocks): 0; far in the future: hidden
        XCTAssertEqual(GuardianAlertSince.hours(since: "2026-12-08T15:20:30Z", now: now), 0)
        XCTAssertNil(GuardianAlertSince.hours(since: "2026-12-08T18:00:00Z", now: now))
    }

    // MARK: - Links

    func testLinkFormat() {
        XCTAssertEqual(GuardianAlertLink.url(protectedId: "uid123", action: .contacting, kind: "inactivity")?.absoluteString,
                       "shoudeng://watch/uid123?ack=contacting&kind=inactivity")
        XCTAssertEqual(GuardianAlertLink.url(protectedId: "uid123", action: .safe, kind: "offline")?.absoluteString,
                       "shoudeng://watch/uid123?ack=safe&kind=offline")
        // No kind: inactivity
        XCTAssertEqual(GuardianAlertLink.url(protectedId: "u", action: .safe, kind: "")?.absoluteString,
                       "shoudeng://watch/u?ack=safe&kind=inactivity")
        XCTAssertNil(GuardianAlertLink.url(protectedId: "", action: .safe, kind: "inactivity"))
    }

    func testLinkRoundTripsAndMatchesTheAppsReading() throws {
        let url = try XCTUnwrap(GuardianAlertLink.url(protectedId: "a b/c", action: .contacting, kind: "offline"))
        let parsed = try XCTUnwrap(GuardianAlertLink.parse(url))
        XCTAssertEqual(parsed.protectedId, "a b/c")
        XCTAssertEqual(parsed.action, .contacting)
        XCTAssertEqual(parsed.kind, "offline")
        // AppCoordinator.handleWatchLink reads host "watch" and the first path component
        XCTAssertEqual(url.host, "watch")
        XCTAssertEqual(url.pathComponents.dropFirst().first, "a b/c")
        XCTAssertNil(GuardianAlertLink.parse(URL(string: "shoudeng://sos")!))
        XCTAssertNil(GuardianAlertLink.parse(URL(string: "https://watch/uid")!))
    }

    // MARK: - Tokens

    func testTokenHex() {
        XCTAssertEqual(GuardianAlertPush.hex(Data([0x00, 0x0f, 0xa0, 0xff])), "000fa0ff")
        XCTAssertEqual(GuardianAlertPush.hex(Data()), "")
    }

    func testEnvironment() {
        XCTAssertEqual(GuardianAlertPush.environment(isDebugBuild: true), "development")
        XCTAssertEqual(GuardianAlertPush.environment(isDebugBuild: false), "production")
        #if DEBUG
        XCTAssertEqual(GuardianAlertPush.currentEnvironment, "development")
        #else
        XCTAssertEqual(GuardianAlertPush.currentEnvironment, "production")
        #endif
    }

    func testTokenRequestBodies() throws {
        let start = GuardianAlertTokenRequest(kind: "guardianAlert", token: "ab", environment: "production", protectedId: nil)
        let startJSON = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(start)) as? [String: Any])
        XCTAssertEqual(startJSON["kind"] as? String, "guardianAlert")
        XCTAssertEqual(startJSON["token"] as? String, "ab")
        XCTAssertEqual(startJSON["environment"] as? String, "production")
        XCTAssertNil(startJSON["protectedId"], "left out, not null")

        let card = GuardianAlertTokenRequest(kind: "guardianAlertActivity", token: "cd", environment: "development", protectedId: "uid1")
        let cardJSON = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(card)) as? [String: Any])
        XCTAssertEqual(cardJSON["protectedId"] as? String, "uid1")
    }

    func testStartTokenIsSentAgainOnlyWhenChangedOrADayOld() {
        let now = Date()
        let fp = GuardianAlertActivityManager.fingerprint(account: "u1", environment: "production", token: "ab")
        XCTAssertTrue(GuardianAlertActivityManager.shouldRegister(storedFingerprint: nil, storedAt: nil, fingerprint: fp, now: now))
        XCTAssertFalse(GuardianAlertActivityManager.shouldRegister(storedFingerprint: fp, storedAt: now.addingTimeInterval(-3600),
                                                                   fingerprint: fp, now: now))
        XCTAssertTrue(GuardianAlertActivityManager.shouldRegister(storedFingerprint: fp, storedAt: now.addingTimeInterval(-25 * 3600),
                                                                  fingerprint: fp, now: now))
        // Another account on this phone, or a new token
        let other = GuardianAlertActivityManager.fingerprint(account: "u2", environment: "production", token: "ab")
        XCTAssertTrue(GuardianAlertActivityManager.shouldRegister(storedFingerprint: fp, storedAt: now, fingerprint: other, now: now))
        // Clock moved back
        XCTAssertTrue(GuardianAlertActivityManager.shouldRegister(storedFingerprint: fp, storedAt: now.addingTimeInterval(60),
                                                                  fingerprint: fp, now: now))
    }

    func testAttentionAckPushNamesThePerson() {
        XCTAssertEqual(GuardianAlertPush.acknowledgedPersonId(fromPush: ["action": "attention_ack", "type": "attention_ack",
                                                                         "protectedId": "uid9"]), "uid9")
        XCTAssertEqual(GuardianAlertPush.acknowledgedPersonId(fromPush: ["action": "attention_ack", "protectedId": "uid9"]), "uid9")
        XCTAssertNil(GuardianAlertPush.acknowledgedPersonId(fromPush: ["action": "inactivity_alert", "protectedId": "uid9"]))
        XCTAssertNil(GuardianAlertPush.acknowledgedPersonId(fromPush: ["type": "attention_ack", "protectedId": ""]))
    }

    // MARK: - One card per person

    func testTheL3ReminderReplacesTheL2Card() {
        typealias Card = GuardianAlertActivityManager.GuardianAlertCard
        let cards = [
            Card(id: "a", protectedId: "mom", level: 2),
            Card(id: "b", protectedId: "dad", level: 2),
            Card(id: "c", protectedId: "mom", level: 3),
        ]
        XCTAssertEqual(GuardianAlertActivityManager.surplusCards(cards), ["a"])
        // An older L3 is kept over a later L2 of the same person
        XCTAssertEqual(GuardianAlertActivityManager.surplusCards([
            Card(id: "x", protectedId: "mom", level: 3), Card(id: "y", protectedId: "mom", level: 2),
        ]), ["y"])
        // Same level: the later one
        XCTAssertEqual(GuardianAlertActivityManager.surplusCards([
            Card(id: "x", protectedId: "mom", level: 2), Card(id: "y", protectedId: "mom", level: 2),
        ]), ["x"])
        XCTAssertEqual(GuardianAlertActivityManager.surplusCards([]), [])
    }

    // MARK: - Copy

    func testEveryLanguageHasEveryString() {
        for lang in ["en", "zh-Hans", "zh-Hant", "fr", "ja"] {
            for key in GuardianAlertCopy.Key.allCases {
                XCTAssertNotNil(GuardianAlertCopy.table[lang]?[key], "\(lang) lacks \(key)")
            }
            XCTAssertTrue(GuardianAlertCopy.hours(14, language: lang).contains("14"), lang)
        }
        XCTAssertEqual(GuardianAlertCopy.normalized("zh-HK"), "zh-Hant")
        XCTAssertEqual(GuardianAlertCopy.normalized("zh-Hans-CN"), "zh-Hans")
        XCTAssertEqual(GuardianAlertCopy.normalized("fr-CA"), "fr")
        XCTAssertEqual(GuardianAlertCopy.normalized("de"), "en")
        XCTAssertEqual(GuardianAlertCopy.hours(14, language: "zh-Hans"), "14 小时")
    }

    func testHeader() {
        func state(_ kind: String, _ level: Int) -> GuardianAlertAttributes.ContentState {
            .init(kind: kind, level: level, title: "", body: "", since: "")
        }
        XCTAssertEqual(GuardianAlertCopy.header(for: state("inactivity", 2), language: "zh-Hans"), "需要关注")
        XCTAssertEqual(GuardianAlertCopy.header(for: state("offline", 2), language: "zh-Hans"), "手机一直离线")
        XCTAssertEqual(GuardianAlertCopy.header(for: state("inactivity", 3), language: "zh-Hans"), "仍然没有动静")
        XCTAssertEqual(GuardianAlertCopy.header(for: state("offline", 3), language: "en"), "Still no sign of activity")
    }
}
