import XCTest
import UserNotifications
@testable import ShouDeng

/// Safety check (确认平安): the person's answer state machine, the codeword hash and
/// the push routing. Backend side: shoudeng-backend/functions/src/__tests__/safetyCheck.test.ts.
final class SafetyCheckTests: XCTestCase {

    private let duress = "2580"
    private lazy var stored = SafeCodewordStore.encode("Blue Tulip")

    private func verdict(_ input: String, codeword: String?? = nil, duress: String?? = nil) -> SafetyCheckVerdict {
        SafetyCheckAnswerMachine.verdict(for: input,
                                         storedCodeword: codeword ?? stored,
                                         duressCode: duress ?? self.duress)
    }

    // MARK: - Codeword store

    func testCodewordIsHashedNotStoredAndMatchesLoosely() {
        XCTAssertFalse(stored.contains("Tulip"))
        XCTAssertFalse(stored.lowercased().contains("tulip"))
        XCTAssertTrue(stored.hasPrefix("v1:"))
        XCTAssertTrue(SafeCodewordStore.matches("blue tulip", stored: stored))
        XCTAssertTrue(SafeCodewordStore.matches("  BLUE   tulip ", stored: stored))
        XCTAssertFalse(SafeCodewordStore.matches("blue tulips", stored: stored))
        XCTAssertFalse(SafeCodewordStore.matches("", stored: stored))
        XCTAssertFalse(SafeCodewordStore.matches("blue tulip", stored: "garbage"))
    }

    func testSameWordGetsADifferentSaltEachTime() {
        XCTAssertNotEqual(SafeCodewordStore.encode("lantern"), SafeCodewordStore.encode("lantern"))
    }

    func testSetupValidation() {
        XCTAssertEqual(SafeCodewordStore.validate("ab", confirm: "ab", duressCode: nil), .tooShort)
        XCTAssertEqual(SafeCodewordStore.validate("lantern", confirm: "lanterns", duressCode: nil), .mismatch)
        XCTAssertEqual(SafeCodewordStore.validate("2580", confirm: "2580", duressCode: "2580"), .sameAsDuressCode)
        XCTAssertNil(SafeCodewordStore.validate("Lantern", confirm: "lantern ", duressCode: "2580"))
    }

    func testDuressCodeIsMatchedTheSameWayEverywhere() {
        XCTAssertTrue(SafeCodewordStore.isDuressCode("2580", duressCode: "2580"))
        XCTAssertTrue(SafeCodewordStore.isDuressCode(" 2580\n", duressCode: "2580"))
        XCTAssertTrue(SafeCodewordStore.isDuressCode("RED  rose", duressCode: "Red Rose"))
        XCTAssertFalse(SafeCodewordStore.isDuressCode("2581", duressCode: "2580"))
        XCTAssertFalse(SafeCodewordStore.isDuressCode("", duressCode: "2580"))
        XCTAssertFalse(SafeCodewordStore.isDuressCode("2580", duressCode: nil))
        XCTAssertFalse(SafeCodewordStore.isDuressCode("", duressCode: " "))
    }

    func testSavedWordMatchesAndRemoveForgetsIt() {
        // In-memory keychain: the real one is never touched
        KeychainHelper.shared.beginOverlay()
        defer { KeychainHelper.shared.endOverlay() }
        XCTAssertFalse(SafeCodewordStore.isSet)
        XCTAssertFalse(SafeCodewordStore.matches("lantern"), "no word set: nothing matches")
        SafeCodewordStore.save("Lantern")
        XCTAssertTrue(SafeCodewordStore.isSet)
        XCTAssertTrue(SafeCodewordStore.matches(" lantern "))
        XCTAssertFalse(SafeCodewordStore.stored?.lowercased().contains("lantern") ?? true, "kept hashed")
        SafeCodewordStore.remove()
        XCTAssertFalse(SafeCodewordStore.isSet)
        XCTAssertFalse(SafeCodewordStore.matches("lantern"))
    }

    @MainActor
    func testSafeWordCantBeChangedDuringAnSOS() {
        XCTAssertTrue(SafeCodewordStore.isLocked(activeSOS: true))
        XCTAssertEqual(SafeCodewordStore.isLocked(activeSOS: false), !SafetyCheckService.shared.pending.isEmpty,
                       "otherwise only while a check waits for an answer")
    }

    // MARK: - Verdict

    func testVerdicts() {
        XCTAssertEqual(verdict("blue tulip"), .codeword)
        XCTAssertEqual(verdict("2580"), .duress)
        XCTAssertEqual(verdict(" 2580 "), .duress)
        XCTAssertEqual(verdict("red rose"), .wrong)
        XCTAssertEqual(verdict("   "), .empty)
        // No codeword set: only the duress code means anything
        XCTAssertEqual(verdict("blue tulip", codeword: .some(nil)), .wrong)
        XCTAssertEqual(verdict("2580", codeword: .some(nil)), .duress)
        // No duress code set
        XCTAssertEqual(verdict("2580", duress: .some(nil)), .wrong)
    }

    // MARK: - State machine

    func testCorrectCodewordIsSent() {
        var m = SafetyCheckAnswerMachine(hasCodeword: true)
        XCTAssertEqual(m.submit(.codeword), .codeword)
        XCTAssertEqual(m.phase, .sent)
        // Sent once: a second tap sends nothing
        XCTAssertNil(m.submit(.codeword))
    }

    func testDuressLooksExactlyLikeASafeAnswerOnThisPhone() {
        var safe = SafetyCheckAnswerMachine(hasCodeword: true)
        var forced = SafetyCheckAnswerMachine(hasCodeword: true)
        XCTAssertEqual(safe.submit(.codeword), .codeword)
        XCTAssertEqual(forced.submit(.duress), .duress)
        // Same screen: phase, tries, no "wrong" hint
        XCTAssertEqual(safe.phase, forced.phase)
        XCTAssertEqual(safe.triesLeft, forced.triesLeft)
        XCTAssertEqual(safe.lastWasWrong, forced.lastWasWrong)
        XCTAssertEqual(safe, forced)
    }

    func testThreeWrongCodewordsLock() {
        var m = SafetyCheckAnswerMachine(hasCodeword: true)
        XCTAssertEqual(m.submit(.wrong), .wrong)
        XCTAssertEqual(m.triesLeft, 2)
        XCTAssertTrue(m.lastWasWrong)
        XCTAssertEqual(m.phase, .answering)
        XCTAssertEqual(m.submit(.wrong), .wrong)
        XCTAssertEqual(m.submit(.wrong), .wrong)
        XCTAssertEqual(m.triesLeft, 0)
        XCTAssertEqual(m.phase, .locked)
        // Locked: the right codeword no longer counts…
        XCTAssertNil(m.submit(.codeword))
        XCTAssertNil(m.submit(.wrong))
        // …but the duress code always goes through, and looks like "sent"
        XCTAssertEqual(m.submit(.duress), .duress)
        XCTAssertEqual(m.phase, .sent)
    }

    func testWrongThenRightClearsTheHint() {
        var m = SafetyCheckAnswerMachine(hasCodeword: true)
        _ = m.submit(.wrong)
        XCTAssertEqual(m.submit(.codeword), .codeword)
        XCTAssertFalse(m.lastWasWrong)
        XCTAssertEqual(m.triesLeft, 2)
    }

    func testEmptyInputDoesNothing() {
        var m = SafetyCheckAnswerMachine(hasCodeword: true)
        XCTAssertNil(m.submit(.empty))
        XCTAssertEqual(m.triesLeft, 3)
        XCTAssertEqual(m.phase, .answering)
    }

    func testFaceIDOnlyWithoutACodeword() {
        var withCodeword = SafetyCheckAnswerMachine(hasCodeword: true)
        XCTAssertNil(withCodeword.confirmedWithDevice())
        XCTAssertEqual(withCodeword.phase, .answering)

        var without = SafetyCheckAnswerMachine(hasCodeword: false)
        XCTAssertEqual(without.confirmedWithDevice(), .device)
        XCTAssertEqual(without.phase, .sent)
    }

    func testANoPasscodePhoneSendsUnverifiedNeverDevice() async {
        var m = SafetyCheckAnswerMachine(hasCodeword: false)
        XCTAssertEqual(m.confirmedWithDevice(verified: false), .unverified)
        XCTAssertEqual(m.phase, .sent, "looks the same as any answer")
        XCTAssertEqual(SafetyCheckOutcome.unverified.rawValue, "unverified")

        struct NoPasscode: SOSOwnerAuthenticating {
            var canAuthenticate: Bool { false }
            func authenticate(reason: String, passcodeTitle: String) async -> SOSOwnerAuthResult { .unavailable }
        }
        struct Fails: SOSOwnerAuthenticating {
            var canAuthenticate: Bool { true }
            func authenticate(reason: String, passcodeTitle: String) async -> SOSOwnerAuthResult { .failed }
        }
        struct Passes: SOSOwnerAuthenticating {
            var canAuthenticate: Bool { true }
            func authenticate(reason: String, passcodeTitle: String) async -> SOSOwnerAuthResult { .deviceAuth }
        }
        let none = await SafetyCheckService.confirmWithDevice(reason: "r", authenticator: NoPasscode())
        XCTAssertEqual(none, .noPasscode, "one tap on a phone with no passcode proves nothing")
        let failed = await SafetyCheckService.confirmWithDevice(reason: "r", authenticator: Fails())
        XCTAssertEqual(failed, .failed)
        let passed = await SafetyCheckService.confirmWithDevice(reason: "r", authenticator: Passes())
        XCTAssertEqual(passed, .verified)
    }

    @MainActor
    func testAskErrorsByServerCode() {
        let err = { (status: Int, code: String) in APIServerError(status: status, code: code) }
        XCTAssertEqual(SafetyCheckService.askError(for: err(403, "TURNED_OFF")), .turnedOff)
        XCTAssertEqual(SafetyCheckService.askError(for: err(403, "NOT_LINKED")), .notLinked)
        XCTAssertEqual(SafetyCheckService.askError(for: err(429, "RATE_LIMITED")), .rateLimited)
        XCTAssertEqual(SafetyCheckService.askError(for: err(429, "DAILY_LIMIT")), .dailyLimit)
        XCTAssertEqual(SafetyCheckService.askError(for: err(429, "SOMETHING_NEW")), .rateLimited)
        XCTAssertEqual(SafetyCheckService.askError(for: APIError.forbidden), .notLinked)
        XCTAssertEqual(SafetyCheckService.askError(for: APIError.networkError(URLError(.notConnectedToInternet))), .failed)
    }

    func testLatestDecodesRequestsOff() throws {
        let decoded = try JSONDecoder().decode(SafetyCheckService.Latest.self, from: Data(#"{"check":null,"requestsOff":true}"#.utf8))
        XCTAssertEqual(decoded.requestsOff, true)
        let older = try JSONDecoder().decode(SafetyCheckService.Latest.self, from: Data(#"{"check":null}"#.utf8))
        XCTAssertNil(older.requestsOff)
    }

    func testSafeWordChangesAreRecordedWhenSaved() {
        KeychainHelper.shared.beginOverlay()
        defer { KeychainHelper.shared.endOverlay() }
        let now = Date()
        SafeCodewordStore.save("blue tulip", now: now)
        XCTAssertEqual(SafeCodewordStore.changedAt?.timeIntervalSince1970 ?? 0, now.timeIntervalSince1970, accuracy: 1)
        XCTAssertTrue(SafeCodewordStore.changedRecently(now: now.addingTimeInterval(60)))
        SafeCodewordStore.remove()
        XCTAssertNil(SafeCodewordStore.changedAt)
        XCTAssertFalse(SafeCodewordStore.isSet)
    }

    func testServerCountWins() {
        // Two wrong answers were already counted (another try from the push, a retry)
        var m = SafetyCheckAnswerMachine(hasCodeword: true, triesLeft: 1)
        XCTAssertEqual(m.triesLeft, 1)
        _ = m.submit(.wrong)
        XCTAssertEqual(m.phase, .locked)

        var n = SafetyCheckAnswerMachine(hasCodeword: true)
        _ = n.submit(.wrong)
        n.serverCounted(triesLeft: 0, locked: true)
        XCTAssertEqual(n.phase, .locked)

        var o = SafetyCheckAnswerMachine(hasCodeword: true)
        _ = o.submit(.codeword)
        o.serverCounted(triesLeft: 0, locked: true)
        XCTAssertEqual(o.phase, .sent, "an answer already sent is never re-labelled")

        XCTAssertEqual(SafetyCheckAnswerMachine(hasCodeword: true, triesLeft: 0).phase, .locked)
    }

    func testClosedCheck() {
        var m = SafetyCheckAnswerMachine(hasCodeword: true)
        m.checkClosed()
        XCTAssertEqual(m.phase, .closed)
        XCTAssertNil(m.submit(.codeword))
        XCTAssertEqual(m.submit(.duress), .duress)
    }

    // MARK: - API models

    func testGuardianStatusDecodes() throws {
        let json = """
        {"id":"c1","personId":"lily","status":"no_response","proactive":false,"requestedByMe":true,
         "windowMinutes":10,"createdAt":"2026-12-06T10:00:00.000Z","dueAt":"2026-12-06T10:10:00.000Z",
         "respondedAt":null,"wrongAttempts":0,"escalatedAt":null,"sosEventId":null,
         "location":{"latitude":48.85,"longitude":2.35,"at":"2026-12-06T09:55:00.000Z","source":"lastKnown"}}
        """
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .custom { d in
            let s = try d.singleValueContainer().decode(String.self)
            guard let date = ISODates.parse(s) else { throw DecodingError.dataCorruptedError(in: try d.singleValueContainer(), debugDescription: s) }
            return date
        }
        let status = try decoder.decode(SafetyCheckStatus.self, from: Data(json.utf8))
        XCTAssertTrue(status.isOverdue)
        XCTAssertFalse(status.isPending)
        XCTAssertEqual(status.location?.source, "lastKnown")
        XCTAssertNotNil(status.dueAt)
    }

    func testAnswerBodyNeverCarriesTheCodeword() throws {
        let body = SafetyCheckAnswerBody(outcome: .codeword, clientSOSId: nil, latitude: 1, longitude: 2)
        let json = String(decoding: try JSONEncoder().encode(body), as: UTF8.self)
        XCTAssertTrue(json.contains("\"outcome\":\"codeword\""))
        XCTAssertFalse(json.lowercased().contains("tulip"))
    }

    // MARK: - Push routing

    private func route(_ action: String, _ userInfo: [AnyHashable: Any]) -> [String] {
        var opened: [String] = []
        PushService.route(actionIdentifier: action, categoryIdentifier: PushService.categorySafetyCheck, userInfo: userInfo,
                          handlers: .init(sosTakenOver: { _ in }, checkIn: {}, openSOSAlert: { _, _ in },
                                          deadManDismiss: {}, deadManExtend: {}, silentAlarmConfirm: {},
                                          safetyCheck: { opened.append($0) }))
        return opened
    }

    func testOpeningTheSafetyCheckPushOpensTheAnswerSheet() {
        let info: [AnyHashable: Any] = ["action": "safety_check_request", "check_id": "c42"]
        XCTAssertEqual(route(UNNotificationDefaultActionIdentifier, info), ["c42"])
        XCTAssertEqual(route(PushService.actionSafetyCheckAnswer, info), ["c42"])
        XCTAssertEqual(route(UNNotificationDismissActionIdentifier, info), [])
        XCTAssertEqual(route(UNNotificationDefaultActionIdentifier, ["action": "safety_check_result", "check_id": "c42"]), [])
    }
}
