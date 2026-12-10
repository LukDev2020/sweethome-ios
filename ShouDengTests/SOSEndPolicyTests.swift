import XCTest
import CoreLocation
@testable import ShouDeng

/// Ending a sent SOS needs the phone's owner (SOSEndPolicy): Face ID / passcode, the
/// safe word (the same one that answers "Are you safe?"), or — with neither — a typed word; the duress code only makes it look
/// ended; failures are counted per SOS and reported at the limit.
final class SOSEndPolicyTests: XCTestCase {

    private final class FakeAuth: SOSOwnerAuthenticating {
        var canAuthenticate: Bool
        var results: [SOSOwnerAuthResult]
        private(set) var calls = 0
        init(canAuthenticate: Bool = true, results: [SOSOwnerAuthResult] = []) {
            self.canAuthenticate = canAuthenticate
            self.results = results
        }
        func authenticate(reason: String, passcodeTitle: String) async -> SOSOwnerAuthResult {
            calls += 1
            return results.isEmpty ? .failed : results.removeFirst()
        }
    }

    private var defaults: UserDefaults!
    private var suite: String!
    private var clock = Date(timeIntervalSince1970: 1_800_000_000)
    /// Seconds since boot, as the lockout counts (the wall clock above can be changed)
    private var up: TimeInterval = 5_000

    override func setUp() {
        super.setUp()
        suite = "sos-end-\(UUID().uuidString)"
        defaults = UserDefaults(suiteName: suite)
    }

    override func tearDown() {
        defaults.removePersistentDomain(forName: suite)
        super.tearDown()
    }

    /// `safe`: the safe word, stored the way Settings stores it (hashed)
    private func policy(_ auth: SOSOwnerAuthenticating = FakeAuth(), safe: String? = nil, duress: String? = nil,
                        sos: String = "sos-1") -> SOSEndPolicy {
        let stored = safe.flatMap { $0.isEmpty ? nil : SafeCodewordStore.encode($0) }
        return SOSEndPolicy(sosKey: sos, authenticator: auth,
                            safeCodewordIsSet: stored != nil,
                            matchesSafeCodeword: { input in stored.map { SafeCodewordStore.matches(input, stored: $0) } ?? false },
                            duressCode: duress,
                            defaults: defaults, uptime: { [unowned self] in self.up },
                            now: { [unowned self] in self.clock })
    }

    // MARK: What is offered

    func testFaceIDOrPasscodeComesFirstWhenThePhoneHasAPasscode() {
        XCTAssertEqual(policy(FakeAuth(canAuthenticate: true), safe: "1234").primaryCheck, .deviceAuth)
    }

    func testNoPasscodeUsesTheSafeCode() {
        XCTAssertEqual(policy(FakeAuth(canAuthenticate: false), safe: "1234").primaryCheck, .code)
    }

    func testNoPasscodeAndNoSafeCodeNeedsATypedWordNeverOneTap() {
        XCTAssertEqual(policy(FakeAuth(canAuthenticate: false)).primaryCheck, .typedConfirmation)
        // A duress code alone can't end an SOS, so the real owner still needs the word
        let onlyDuress = policy(FakeAuth(canAuthenticate: false), duress: "9999")
        XCTAssertEqual(onlyDuress.primaryCheck, .typedConfirmation)
        XCTAssertTrue(onlyDuress.offersCode, "the duress code can still be entered")
    }

    func testEnterCodeIsOfferedOnlyWithACode() {
        XCTAssertFalse(policy().offersCode)
        XCTAssertTrue(policy(safe: "1234").offersCode)
        XCTAssertTrue(policy(duress: "9999").offersCode)
        XCTAssertFalse(policy(safe: "", duress: "").offersCode, "empty stored codes count as none")
    }

    // MARK: Face ID / passcode

    func testBiometricAndPasscodeEndWithTheirMethod() async {
        let auth = FakeAuth(results: [.biometric, .passcode])
        let p = policy(auth)
        let first = await p.authenticate(reason: "r", passcodeTitle: "p")
        XCTAssertEqual(first, .end(.biometric))
        let second = await p.authenticate(reason: "r", passcodeTitle: "p")
        XCTAssertEqual(second, .end(.passcode))
    }

    func testBackingOutIsNotAFailure() async {
        let p = policy(FakeAuth(results: [.cancelled]))
        let outcome = await p.authenticate(reason: "r", passcodeTitle: "p")
        XCTAssertEqual(outcome, .cancelled)
        XCTAssertEqual(p.failures, 0)
    }

    func testFailedFaceIDCountsAndKeepsTheSOS() async {
        let p = policy(FakeAuth(results: [.failed]))
        let outcome = await p.authenticate(reason: "r", passcodeTitle: "p")
        XCTAssertEqual(outcome, .rejected(reportFailures: false))
        XCTAssertEqual(p.failures, 1)
    }

    func testPasscodeRemovedMeanwhileIsUnavailableNotAnEnd() async {
        let outcome = await policy(FakeAuth(results: [.unavailable])).authenticate(reason: "r", passcodeTitle: "p")
        XCTAssertEqual(outcome, .unavailable)
    }

    // MARK: Codes

    func testSafeWordEnds() {
        XCTAssertEqual(policy(safe: "2468", duress: "1357").submitCode("2468"), .end(.safeCode))
        XCTAssertEqual(policy(safe: "2468").submitCode(" 2468\n"), .end(.safeCode), "stray whitespace is ignored")
        // A word, compared like the safety check compares it (case, width, spacing)
        XCTAssertEqual(policy(safe: "Blue Tulip").submitCode("  blue   TULIP "), .end(.safeCode))
        XCTAssertEqual(policy(safe: "Blue Tulip").submitCode("blue tulips"), .rejected(reportFailures: false))
    }

    func testDuressCodeOnlyConceals() {
        XCTAssertEqual(policy(safe: "2468", duress: "1357").submitCode("1357"), .conceal)
        XCTAssertEqual(policy(safe: "blue tulip", duress: "1357").submitCode(" 1357 "), .conceal)
        // A text duress code (older setups) is matched the same loose way
        XCTAssertEqual(policy(safe: "blue tulip", duress: "Red Rose").submitCode("red  rose"), .conceal)
    }

    func testDuressWinsIfBothCodesAreTheSame() {
        // Settings refuses this; if it ever happens, never really end under duress
        XCTAssertEqual(policy(safe: "1111", duress: "1111").submitCode("1111"), .conceal)
        XCTAssertEqual(policy(safe: "Lantern", duress: "lantern").submitCode("LANTERN"), .conceal)
    }

    func testOneSecretForEndingAnSOSAndAnsweringAreYouSafe() {
        // The same stored safe word answers "Are you safe?" and ends an SOS; the same
        // duress code is caught by both
        let stored = SafeCodewordStore.encode("Blue Tulip")
        let p = SOSEndPolicy(sosKey: "sos-same", authenticator: FakeAuth(canAuthenticate: false),
                             safeCodewordIsSet: true,
                             matchesSafeCodeword: { SafeCodewordStore.matches($0, stored: stored) },
                             duressCode: "1357", defaults: defaults, uptime: { [unowned self] in self.up },
                             now: { [unowned self] in self.clock })
        for typed in ["blue tulip", " BLUE  Tulip "] {
            XCTAssertEqual(SafetyCheckAnswerMachine.verdict(for: typed, storedCodeword: stored, duressCode: "1357"), .codeword)
            XCTAssertEqual(p.submitCode(typed), .end(.safeCode))
        }
        XCTAssertEqual(SafetyCheckAnswerMachine.verdict(for: "1357", storedCodeword: stored, duressCode: "1357"), .duress)
        XCTAssertEqual(p.submitCode("1357"), .conceal)
        XCTAssertEqual(SafetyCheckAnswerMachine.verdict(for: "red rose", storedCodeword: stored, duressCode: "1357"), .wrong)
        XCTAssertEqual(p.submitCode("red rose"), .rejected(reportFailures: false))
    }

    func testWrongCodeIsRejectedAndCounted() {
        let p = policy(safe: "2468", duress: "1357")
        XCTAssertEqual(p.submitCode("0000"), .rejected(reportFailures: false))
        XCTAssertEqual(p.submitCode(""), .rejected(reportFailures: false))
        XCTAssertEqual(p.failures, 2)
    }

    func testWithoutASafeWordNoCodeEnds() {
        let p = policy(duress: "1357")
        XCTAssertEqual(p.submitCode("2468"), .rejected(reportFailures: false))
    }

    // MARK: Five failures

    func testFifthFailureIsReportedAndTheSOSStaysOn() {
        let p = policy(safe: "2468", duress: "1357")
        for _ in 1..<SOSEndPolicy.maxFailures {
            XCTAssertEqual(p.submitCode("0000"), .rejected(reportFailures: false))
        }
        XCTAssertEqual(p.submitCode("0000"), .rejected(reportFailures: true), "guardians are told at the 5th")
        XCTAssertEqual(p.failures, SOSEndPolicy.maxFailures)
    }

    func testAfterTheLimitCodesAreLockedOutForAWhile() {
        let p = policy(safe: "2468", duress: "1357")
        for _ in 0..<SOSEndPolicy.maxFailures { _ = p.submitCode("0000") }
        let until = clock.addingTimeInterval(SOSEndPolicy.lockoutSeconds)
        XCTAssertEqual(p.submitCode("2468"), .lockedOut(until: until), "not even the right code while locked")
        XCTAssertEqual(p.submitConfirmation("SAFE", expected: "SAFE"), .lockedOut(until: until))
        // The duress code still "works": whoever is forcing them sees it end
        XCTAssertEqual(p.submitCode("1357"), .conceal)

        up += SOSEndPolicy.lockoutSeconds + 1
        XCTAssertEqual(p.submitCode("0000"), .rejected(reportFailures: true), "each later failure is reported")
        up += SOSEndPolicy.lockoutSeconds * 2 + 1
        XCTAssertEqual(p.submitCode("2468"), .end(.safeCode))
    }

    func testLockoutDoublesUpToFifteenMinutes() {
        XCTAssertEqual(SOSEndPolicy.lockout(afterFailures: SOSEndPolicy.maxFailures - 1), 0)
        XCTAssertEqual(SOSEndPolicy.lockout(afterFailures: 5), 30)
        XCTAssertEqual(SOSEndPolicy.lockout(afterFailures: 6), 60)
        XCTAssertEqual(SOSEndPolicy.lockout(afterFailures: 7), 120)
        XCTAssertEqual(SOSEndPolicy.lockout(afterFailures: 9), 480)
        XCTAssertEqual(SOSEndPolicy.lockout(afterFailures: 10), 900)
        XCTAssertEqual(SOSEndPolicy.lockout(afterFailures: 50), 900, "capped at 15 min")

        let p = policy(safe: "2468", duress: "1357")
        for _ in 0..<7 {
            if p.lockRemaining > 0 { up += p.lockRemaining + 0.5 }
            _ = p.submitCode("0000")
        }
        XCTAssertEqual(p.failures, 7)
        XCTAssertEqual(p.lockRemaining, 120, accuracy: 0.01)
        up += 119
        if case .lockedOut = p.submitCode("2468") {} else { XCTFail("still locked after 119 of 120 s") }
        XCTAssertEqual(p.submitCode("1357"), .conceal, "the duress code works during any lockout")
        up += 2
        XCTAssertEqual(p.submitCode("2468"), .end(.safeCode))
    }

    func testChangingTheDateDoesNotEndTheLockout() {
        let p = policy(safe: "2468")
        for _ in 0..<SOSEndPolicy.maxFailures { _ = p.submitCode("0000") }
        // Whoever holds the phone sets the date a day ahead: still locked
        clock = clock.addingTimeInterval(86_400)
        if case .lockedOut = p.submitCode("2468") {} else { XCTFail("a date change ended the lockout") }
        // …and a day back doesn't make it longer either
        clock = clock.addingTimeInterval(-2 * 86_400)
        up += SOSEndPolicy.lockoutSeconds + 1
        XCTAssertEqual(p.submitCode("2468"), .end(.safeCode))
    }

    func testARestartDoesNotEndTheLockoutEarly() {
        let p = policy(safe: "2468")
        up = 10_000
        for _ in 0..<SOSEndPolicy.maxFailures { _ = p.submitCode("0000") }
        // Rebooted: uptime starts again at 0 — the lockout counts from the boot
        up = 5
        XCTAssertEqual(p.lockRemaining, SOSEndPolicy.lockoutSeconds - 5, accuracy: 0.01)
        up = SOSEndPolicy.lockoutSeconds + 1
        XCTAssertEqual(p.lockRemaining, 0)
    }

    func testTheFailureCountSurvivesAndAnOldWallClockRecordIsIgnored() throws {
        // A record written by the previous version (wall-clock lockedUntil)
        let old = #"{"sos":"sos-1","failures":5,"lockedUntil":9999999999}"#
        defaults.set(Data(old.utf8), forKey: SOSEndPolicy.storeKey)
        let p = policy(safe: "2468")
        XCTAssertEqual(p.failures, 5)
        XCTAssertEqual(p.lockRemaining, 0)
        XCTAssertEqual(p.submitCode("0000"), .rejected(reportFailures: true))
        XCTAssertEqual(p.lockRemaining, 60, accuracy: 0.01, "the 6th failure locks for 60 s")
    }

    func testDeviceAuthAfterUsePasscodeIsRecordedHonestly() async {
        let p = policy(FakeAuth(results: [.deviceAuth]))
        let outcome = await p.authenticate(reason: "r", passcodeTitle: "p")
        XCTAssertEqual(outcome, .end(.deviceAuth))
    }

    func testFailuresSurviveReopeningTheSheetButNotANewSOS() {
        let first = policy(safe: "2468", sos: "sos-1")
        _ = first.submitCode("0000")
        _ = first.submitCode("0000")
        XCTAssertEqual(policy(safe: "2468", sos: "sos-1").failures, 2, "closing and reopening doesn't reset")
        XCTAssertEqual(policy(safe: "2468", sos: "sos-2").failures, 0, "a new SOS starts at zero")
    }

    func testSuccessClearsTheCount() {
        let p = policy(safe: "2468")
        _ = p.submitCode("0000")
        XCTAssertEqual(p.submitCode("2468"), .end(.safeCode))
        XCTAssertEqual(policy(safe: "2468").failures, 0)
    }

    // MARK: Typed word (no passcode, no safe word)

    func testTypedWordEndsIgnoringCaseAndAccents() {
        XCTAssertEqual(policy().submitConfirmation(" safe ", expected: "SAFE"), .end(.confirmation))
        XCTAssertEqual(policy().submitConfirmation("fin", expected: "FIN"), .end(.confirmation))
        XCTAssertEqual(policy().submitConfirmation("安全", expected: "安全"), .end(.confirmation))
    }

    func testWrongOrEmptyWordCounts() {
        let p = policy()
        XCTAssertEqual(p.submitConfirmation("SAF", expected: "SAFE"), .rejected(reportFailures: false))
        XCTAssertEqual(p.submitConfirmation("", expected: "SAFE"), .rejected(reportFailures: false))
        XCTAssertEqual(p.submitConfirmation("", expected: ""), .rejected(reportFailures: false), "no word = never ends")
        XCTAssertEqual(p.failures, 3)
    }

    func testCompare() {
        XCTAssertTrue(SOSEndPolicy.same("1234", "1234"))
        XCTAssertFalse(SOSEndPolicy.same("1234", "1235"))
        XCTAssertFalse(SOSEndPolicy.same("1234", "12345"))
        XCTAssertFalse(SOSEndPolicy.same("", "1"))
    }

    // MARK: Wire format

    func testResolveCarriesEndedViaOnlyWhenSet() throws {
        let with = try JSONSerialization.jsonObject(with: JSONEncoder().encode(SOSResolveRequest(
            sosEventId: "s", resolvedBy: "u", resolution: .protectedCancelled, endedVia: SOSEndMethod.duress.rawValue))) as? [String: Any]
        XCTAssertEqual(with?["endedVia"] as? String, "duress")
        let without = try JSONSerialization.jsonObject(with: JSONEncoder().encode(SOSResolveRequest(
            sosEventId: "s", resolvedBy: "u", resolution: .guardianConfirmedSafe))) as? [String: Any]
        XCTAssertNil(without?["endedVia"])
    }

    func testEndMethodsMatchTheServer() {
        XCTAssertEqual(Set(SOSEndMethod.allCases.map(\.rawValue)),
                       ["biometric", "passcode", "deviceAuth", "safeCode", "duress", "precancel", "confirmation"])
    }

    // MARK: Owner check (safe word / duress settings)

    func testOwnerCheckAsksFaceIDOrPasscodeFirst() {
        let p = OwnerCheck.makePolicy(authenticator: FakeAuth(canAuthenticate: true), storedSafeWord: SafeCodewordStore.encode("Blue Tulip"),
                                      defaults: defaults, uptime: { [unowned self] in self.up })
        XCTAssertEqual(p.primaryCheck, .deviceAuth)
    }

    func testOwnerCheckWithoutPasscodeNeedsTheCurrentSafeWord() {
        let p = OwnerCheck.makePolicy(authenticator: FakeAuth(canAuthenticate: false), storedSafeWord: SafeCodewordStore.encode("Blue Tulip"),
                                      defaults: defaults, uptime: { [unowned self] in self.up })
        XCTAssertEqual(p.primaryCheck, .code)
        XCTAssertFalse(OwnerCheck.passed(p.submitCode("red rose")))
        XCTAssertTrue(OwnerCheck.passed(p.submitCode("blue  tulip")))
    }

    func testOwnerCheckWithoutPasscodeOrSafeWordNeedsTheTypedWord() {
        let p = OwnerCheck.makePolicy(authenticator: FakeAuth(canAuthenticate: false), storedSafeWord: nil,
                                      defaults: defaults, uptime: { [unowned self] in self.up })
        XCTAssertEqual(p.primaryCheck, .typedConfirmation)
        XCTAssertFalse(OwnerCheck.passed(p.submitConfirmation("", expected: "SAFE")))
        XCTAssertTrue(OwnerCheck.passed(p.submitConfirmation("safe", expected: "SAFE")))
    }

    func testOwnerCheckIgnoresTheDuressCodeAndLocksOutOnItsOwnCounter() {
        KeychainHelper.shared.beginOverlay()
        defer { KeychainHelper.shared.endOverlay() }
        KeychainHelper.shared.save("1357", for: .duressCode)
        let p = OwnerCheck.makePolicy(authenticator: FakeAuth(canAuthenticate: false), storedSafeWord: SafeCodewordStore.encode("Blue Tulip"),
                                      defaults: defaults, uptime: { [unowned self] in self.up })
        XCTAssertEqual(p.submitCode("1357"), .rejected(reportFailures: false), "the duress code is just wrong here")
        for _ in 0..<SOSEndPolicy.maxFailures { _ = p.submitCode("0000") }
        if case .lockedOut = p.submitCode("blue tulip") {} else { XCTFail("guessing the safe word here is locked out too") }
        // Its own counter: an SOS's attempts are untouched
        XCTAssertEqual(policy(safe: "2468").failures, 0)
    }

    func testASafeWordChangedInTheLast24HoursIsRecent() {
        let now = Date()
        XCTAssertTrue(SafeCodewordStore.changedRecently(now: now, changedAt: now.addingTimeInterval(-3600)))
        XCTAssertFalse(SafeCodewordStore.changedRecently(now: now, changedAt: now.addingTimeInterval(-25 * 3600)))
        XCTAssertFalse(SafeCodewordStore.changedRecently(now: now, changedAt: nil), "set before this was recorded")
        XCTAssertTrue(SafeCodewordStore.changedRecently(now: now, changedAt: now.addingTimeInterval(3600)), "a clock turned back")
    }

    // MARK: A hidden SOS shown again by a visible press

    func testRevealedStatusShowsNothingFromBeforeThePress() throws {
        let since = Date()
        let before = since.addingTimeInterval(-300)
        let iso = ISO8601DateFormatter()
        var status = SOSStatus(
            sosEventId: "s1", protectedPersonId: "me", personName: "Me", triggeredAt: before, triggerMethod: "duressPassword",
            latitude: 1, longitude: 2, batteryLevel: nil, escalationState: .frozen, nextStep: nil, nextStepAt: nil,
            guardiansNotified: 2, callsPlaced: 1, shareLinkSent: false, noGuardians: false, emergencyContactsNotified: 0,
            acknowledgedBy: "sarah", acknowledgedByName: "Sarah", acknowledgedAt: before.addingTimeInterval(10), elapsedSeconds: 300)
        status.trail = [SOSTrailPoint(latitude: 1, longitude: 2, at: iso.string(from: before)),
                        SOSTrailPoint(latitude: 1, longitude: 2, at: iso.string(from: since.addingTimeInterval(5)))]
        status.route = SOSSharedRoute(name: "Hospital", latitude: 1, longitude: 2, mode: "walking", sharedAt: iso.string(from: before))
        status.crewResponses = [CrewResponseEntry(memberId: "k", name: "Kai", response: "going", at: before, distanceM: 100)]

        let shown = status.shownAsNew(since: since, now: since.addingTimeInterval(12))
        XCTAssertNil(shown.acknowledgedBy)
        XCTAssertNil(shown.acknowledgedByName)
        XCTAssertNotEqual(shown.escalationState, .frozen, "no 'someone is handling it' from before")
        XCTAssertEqual(shown.elapsedSeconds, 12)
        XCTAssertEqual(shown.triggeredAt, since)
        XCTAssertEqual(shown.trail?.count, 1)
        XCTAssertNil(shown.route)
        XCTAssertEqual(shown.crewResponses?.count, 0)
        XCTAssertEqual(shown.guardiansNotified, 2, "the family was told: true of a new SOS too")

        // An acknowledgement after the press is shown
        var later = status
        later = SOSStatus(sosEventId: "s1", protectedPersonId: "me", personName: "Me", triggeredAt: before, triggerMethod: nil,
                          latitude: nil, longitude: nil, batteryLevel: nil, escalationState: .frozen, nextStep: nil, nextStepAt: nil,
                          guardiansNotified: 2, callsPlaced: 0, shareLinkSent: false, noGuardians: false, emergencyContactsNotified: 0,
                          acknowledgedBy: "sarah", acknowledgedByName: "Sarah", acknowledgedAt: since.addingTimeInterval(3), elapsedSeconds: 0)
        XCTAssertEqual(later.shownAsNew(since: since).acknowledgedByName, "Sarah")
    }

    func testLateResolveSaysHowItWasEnded() throws {
        let body = try JSONSerialization.jsonObject(with: JSONEncoder().encode(
            AppCoordinator.lateResolveRequest(serverId: "srv", userId: "u", endedVia: .safeCode))) as? [String: Any]
        XCTAssertEqual(body?["endedVia"] as? String, "safeCode")
        XCTAssertEqual(body?["sosEventId"] as? String, "srv")
    }

    func testGuardianStatusDecodesTheCoercionFlags() throws {
        let json = #"""
        {"sosEventId":"s1","protectedPersonId":"mom","personName":"Mom","triggeredAt":null,"triggerMethod":"longPress",
         "latitude":null,"longitude":null,"batteryLevel":null,"escalationState":"hop1_notified","nextStep":null,
         "nextStepAt":null,"guardiansNotified":1,"callsPlaced":0,"shareLinkSent":false,"noGuardians":false,
         "emergencyContactsNotified":0,"acknowledgedBy":null,"acknowledgedByName":null,"acknowledgedAt":null,
         "elapsedSeconds":3,"duressCancelled":true,"endFailedAttempts":5}
        """#
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .iso8601
        let status = try decoder.decode(SOSStatus.self, from: Data(json.utf8))
        XCTAssertEqual(status.duressCancelled, true)
        XCTAssertEqual(status.endFailedAttempts, 5)
    }
}

/// The coordinator side: the duress code leaves the SOS running (and tells the server),
/// a real end tells the server how; the pre-send countdown stays one tap.
@MainActor
final class SOSEndCoordinatorTests: XCTestCase {

    override func setUp() { super.setUp(); StubURLProtocol.reset() }
    override func tearDown() { StubURLProtocol.reset(); super.tearDown() }

    private func makeCoordinator() async -> (AppCoordinator, OfflineQueue) {
        let queue = OfflineQueue(fileURL: nil)
        let coordinator = AppCoordinator(environment: .init(
            isDemo: false,
            baseURL: "https://api.test",
            sessionConfiguration: StubURLProtocol.session(),
            offlineQueue: queue,
            defaults: UserDefaults(suiteName: "sos-end-coord-\(UUID().uuidString)")!
        ))
        try? await Task.sleep(nanoseconds: 100_000_000)
        StubURLProtocol.handler = { _ in (200, Data("{}".utf8)) }
        StubURLProtocol.requests = []
        return (coordinator, queue)
    }

    private func sos(_ id: String = "local-1") -> SOSEvent {
        SOSEvent(id: id, protectedPersonId: "me", triggeredAt: Date().addingTimeInterval(-20),
                 triggerMethod: .longPress, location: nil, batteryLevel: nil,
                 escalationState: .hop1_notified, resolvedAt: nil, resolvedBy: nil, resolution: nil, clientSOSId: id)
    }

    /// Body of the /v1/sos/resolve the coordinator sent (or queued)
    private func resolveBody(_ queue: OfflineQueue) async throws -> [String: Any] {
        let deadline = Date().addingTimeInterval(20)
        while Date() < deadline {
            let sent = StubURLProtocol.recorded.first { $0.path == "/v1/sos/resolve" }?.body
            let queued = queue.peekAll().first { $0.path == "/v1/sos/resolve" }?.body
            if let data = sent ?? queued {
                return try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
            }
            try await Task.sleep(nanoseconds: 50_000_000)
        }
        XCTFail("no /v1/sos/resolve")
        return [:]
    }

    func testDuressCodeLooksEndedButTheSOSKeepsGoing() async throws {
        let (coordinator, queue) = await makeCoordinator()
        coordinator.activeSOSEvent = sos()
        coordinator.isSOSScreenPresented = true
        defer { coordinator.activeSOSEvent = nil }

        coordinator.concealSOS()

        XCTAssertNotNil(coordinator.activeSOSEvent, "the SOS goes on")
        XCTAssertTrue(coordinator.sosConcealed)
        XCTAssertFalse(coordinator.isSOSVisiblyActive, "nothing on screen says SOS")
        XCTAssertTrue(coordinator.isSOSScreenPresented, "the SOS screen shows 'ended' and closes like a real end")
        let body = try await resolveBody(queue)
        XCTAssertEqual(body["endedVia"] as? String, "duress")
        XCTAssertEqual(body["resolution"] as? String, "protectedCancelled", "looks like a real cancel on the wire")
        XCTAssertEqual(body["sosEventId"] as? String, "local-1")
    }

    func testARealEndTellsTheServerHow() async throws {
        let (coordinator, queue) = await makeCoordinator()
        coordinator.activeSOSEvent = sos()

        coordinator.cancelSOS(endedVia: .biometric)

        XCTAssertNil(coordinator.activeSOSEvent)
        let body = try await resolveBody(queue)
        XCTAssertEqual(body["endedVia"] as? String, "biometric")
    }

    func testPolicyIsForTheSOSOnScreen() async {
        let (coordinator, _) = await makeCoordinator()
        XCTAssertNil(coordinator.makeSOSEndPolicy(), "no SOS, nothing to end")
        coordinator.activeSOSEvent = sos("local-9")
        defer { coordinator.activeSOSEvent = nil }
        XCTAssertEqual(coordinator.makeSOSEndPolicy()?.sosKey, "local-9")
    }

    func testTheSafeWordFromSettingsEndsTheSOS() async {
        let (coordinator, _) = await makeCoordinator()
        // In-memory keychain: the real one is never touched
        KeychainHelper.shared.beginOverlay()
        defer { KeychainHelper.shared.endOverlay() }
        // Set two days ago (a word set in the last 24 h doesn't end an SOS)
        SafeCodewordStore.save("Blue Tulip", now: Date().addingTimeInterval(-2 * 86_400))
        KeychainHelper.shared.save("1357", for: .duressCode)
        coordinator.activeSOSEvent = sos("local-word-\(UUID().uuidString)")
        defer { coordinator.activeSOSEvent = nil }

        let policy = coordinator.makeSOSEndPolicy(authenticator: NoPasscode())
        XCTAssertNotNil(policy)
        XCTAssertEqual(policy?.primaryCheck, .code)
        XCTAssertEqual(policy?.submitCode("1357"), .conceal)
        XCTAssertEqual(policy?.submitCode("blue tulip"), .end(.safeCode))

        // Set during the SOS (Settings refuses it): a policy already on screen ignores it
        SafeCodewordStore.save("other word")
        XCTAssertEqual(policy?.submitCode("other word"), .rejected(reportFailures: false))
        XCTAssertTrue(SafeCodewordStore.isLocked(activeSOS: coordinator.activeSOSEvent != nil),
                      "Settings can't set, change or remove the safe word during an SOS")
    }

    private struct NoPasscode: SOSOwnerAuthenticating {
        var canAuthenticate: Bool { false }
        func authenticate(reason: String, passcodeTitle: String) async -> SOSOwnerAuthResult { .unavailable }
    }

    func testFailuresAreReportedToTheServer() async throws {
        let (coordinator, queue) = await makeCoordinator()
        coordinator.activeSOSEvent = sos()
        defer { coordinator.activeSOSEvent = nil }
        coordinator.reportSOSEndFailures(5)
        let deadline = Date().addingTimeInterval(20)
        var body: Data?
        while body == nil && Date() < deadline {
            body = StubURLProtocol.recorded.first { $0.path == "/v1/sos/end-failed" }?.body
                ?? queue.peekAll().first { $0.path == "/v1/sos/end-failed" }?.body
            if body == nil { try await Task.sleep(nanoseconds: 50_000_000) }
        }
        let json = try XCTUnwrap(JSONSerialization.jsonObject(with: XCTUnwrap(body)) as? [String: Any])
        XCTAssertEqual(json["attempts"] as? Int, 5)
        XCTAssertNotNil(coordinator.activeSOSEvent, "the SOS stays on")
    }

    private func silentSOS(_ id: String = "local-silent", method: SOSTriggerMethod = .duressPassword) -> SOSEvent {
        SOSEvent(id: id, protectedPersonId: "me", triggeredAt: Date().addingTimeInterval(-20),
                 triggerMethod: method, location: nil, batteryLevel: nil,
                 escalationState: .hop1_notified, resolvedAt: nil, resolvedBy: nil, resolution: nil, clientSOSId: id)
    }

    func testEveryHiddenSOSIsHiddenEverywhere() async {
        let (coordinator, _) = await makeCoordinator()
        defer { coordinator.activeSOSEvent = nil; coordinator.sosCardSilent = false }
        coordinator.sosCardSilent = false

        // A duress SOS (disguise calculator, the duress code in "Are you safe?")
        coordinator.activeSOSEvent = silentSOS()
        XCTAssertFalse(coordinator.isSOSVisiblyActive)
        XCTAssertTrue(coordinator.isSOSHidden)
        XCTAssertNil(coordinator.visibleOwnSOSStatus)
        XCTAssertEqual(SignOutSOSBlock.current(coordinator), .concealed, "sign-out / delete refusals read like a network failure")

        // The lock-screen silent SOS
        coordinator.activeSOSEvent = sos()
        coordinator.sosCardSilent = true
        XCTAssertTrue(coordinator.isSOSHidden)
        XCTAssertEqual(SignOutSOSBlock.current(coordinator), .concealed)

        // One "ended" with the duress code
        coordinator.sosCardSilent = false
        coordinator.sosConcealed = true
        XCTAssertTrue(coordinator.isSOSHidden)

        // A normal SOS shows, and the refusal says why
        coordinator.sosConcealed = false
        XCTAssertTrue(coordinator.isSOSVisiblyActive)
        XCTAssertEqual(SignOutSOSBlock.current(coordinator), .active)

        coordinator.activeSOSEvent = nil
        XCTAssertEqual(SignOutSOSBlock.current(coordinator), .none)
    }

    func testDuressEndLeavesWhatARealEndLeaves() async throws {
        let (coordinator, _) = await makeCoordinator()
        coordinator.activeSOSEvent = sos()
        defer { coordinator.activeSOSEvent = nil }
        coordinator.sosLocalTrail = [.init(latitude: 1, longitude: 2), .init(latitude: 1.001, longitude: 2)]
        coordinator.concealSOS()
        XCTAssertTrue(coordinator.sosLocalTrail.isEmpty, "a real end clears the path on the map too")
        XCTAssertNil(coordinator.visibleOwnSOSStatus)
        XCTAssertNil(coordinator.sosShownSince)
    }

    func testAVisiblePressDuringAHiddenSOSLooksLikeANewSOS() async throws {
        let (coordinator, _) = await makeCoordinator()
        coordinator.sosCardSilent = false
        defer { coordinator.activeSOSEvent = nil; coordinator.sosCardSilent = false }
        coordinator.activeSOSEvent = sos("srv-1")
        coordinator.concealSOS()
        try await Task.sleep(nanoseconds: 300_000_000)
        StubURLProtocol.requests = []

        // The press gets the normal countdown first — like any new SOS
        coordinator.requestSOS(method: .longPress)
        XCTAssertNotNil(coordinator.pendingSOS, "countdown, not the old SOS screen")
        XCTAssertFalse(coordinator.isSOSScreenPresented)
        XCTAssertTrue(coordinator.isSOSHidden)

        let pressed = Date()
        coordinator.sendPendingSOSNow()
        XCTAssertEqual(coordinator.activeSOSEvent?.id, "srv-1", "the same SOS on the server")
        XCTAssertTrue(coordinator.isSOSVisiblyActive)
        XCTAssertTrue(coordinator.isSOSScreenPresented)
        let start = try XCTUnwrap(coordinator.sosDisplayStart)
        XCTAssertEqual(start.timeIntervalSince(pressed), 0, accuracy: 2, "the timer starts at the press, not the old SOS")
        XCTAssertNotEqual(coordinator.sosOnScreenKey, "srv-1", "its follow-up runs as for a new SOS")
        try await Task.sleep(nanoseconds: 200_000_000)
        XCTAssertFalse(StubURLProtocol.recorded.contains { $0.path == "/v1/sos/trigger" }, "the server SOS is joined, not restarted")

        // Ending it for real afterwards clears the reveal
        coordinator.cancelSOS(endedVia: .biometric)
        XCTAssertNil(coordinator.sosShownSince)
    }

    func testASilentPressDuringAHiddenSOSRevealsNothing() async {
        let (coordinator, _) = await makeCoordinator()
        coordinator.sosCardSilent = false
        defer { coordinator.activeSOSEvent = nil }
        coordinator.activeSOSEvent = silentSOS()
        coordinator.requestSOS(method: .duressPassword)
        XCTAssertNil(coordinator.pendingSOS)
        XCTAssertFalse(coordinator.isSOSScreenPresented)
        XCTAssertTrue(coordinator.isSOSHidden)
    }

    func testASafeWordSetInTheLastDayDoesNotEndTheSOS() async {
        let (coordinator, _) = await makeCoordinator()
        KeychainHelper.shared.beginOverlay()
        defer { KeychainHelper.shared.endOverlay() }
        SafeCodewordStore.save("Blue Tulip", now: Date().addingTimeInterval(-3600))
        KeychainHelper.shared.save("1357", for: .duressCode)
        coordinator.activeSOSEvent = sos("local-recent-\(UUID().uuidString)")
        defer { coordinator.activeSOSEvent = nil }

        let noPasscode = coordinator.makeSOSEndPolicy(authenticator: NoPasscode())
        XCTAssertEqual(noPasscode?.primaryCheck, .typedConfirmation, "not the new word: the typed word instead")
        XCTAssertEqual(noPasscode?.submitCode("blue tulip"), .rejected(reportFailures: false))
        XCTAssertEqual(noPasscode?.submitCode("1357"), .conceal, "the duress code still works")
        let withPasscode = coordinator.makeSOSEndPolicy(authenticator: Passcode())
        XCTAssertEqual(withPasscode?.primaryCheck, .deviceAuth, "Face ID / passcode")
    }

    private struct Passcode: SOSOwnerAuthenticating {
        var canAuthenticate: Bool { true }
        func authenticate(reason: String, passcodeTitle: String) async -> SOSOwnerAuthResult { .passcode }
    }

    func testExploreModeNeverUsesTheRealSafeWordOrDuressCode() async {
        let demo = AppCoordinator(environment: .init(
            isDemo: true, baseURL: "https://api.test", sessionConfiguration: StubURLProtocol.session(),
            offlineQueue: OfflineQueue(fileURL: nil), defaults: UserDefaults(suiteName: "sos-end-demo-\(UUID().uuidString)")!))
        KeychainHelper.shared.beginOverlay()
        defer { KeychainHelper.shared.endOverlay() }
        SafeCodewordStore.save("Blue Tulip", now: Date().addingTimeInterval(-2 * 86_400))
        KeychainHelper.shared.save("1357", for: .duressCode)
        demo.activeSOSEvent = sos("demo-1")
        defer { demo.activeSOSEvent = nil }
        let policy = demo.makeSOSEndPolicy(authenticator: NoPasscode())
        XCTAssertEqual(policy?.offersCode, false)
        XCTAssertEqual(policy?.submitCode("blue tulip"), .rejected(reportFailures: false))
        XCTAssertNotEqual(policy?.submitCode("1357"), .conceal)
    }

    func testPreSendCountdownStaysOneTap() async {
        let (coordinator, _) = await makeCoordinator()
        coordinator.requestSOS(method: .longPress)
        XCTAssertNotNil(coordinator.pendingSOS)
        coordinator.cancelPendingSOS()
        XCTAssertNil(coordinator.pendingSOS, "no Face ID / code before anything was sent")
        XCTAssertNil(coordinator.activeSOSEvent)
    }
}

/// A silent / duress / disguise SOS raised while sharing is paused: sharing runs again
/// (guardians see the person) but the phone shows the pause as before — no "resumed"
/// timeline entry, banner and countdown unchanged — until the pause would have run out.
final class SOSConcealedPauseTests: XCTestCase {

    private func resumedEntries(_ c: AppCoordinator) -> Int {
        c.timeline.filter { $0.type == .trackingResumed }.count
    }

    func testQuietResumeRestartsSharingWithoutATrace() {
        let c = AppCoordinator()
        c.pauseTracking()
        let shownUntil = c.trackingPauseExpiresAt
        let resumedBefore = resumedEntries(c)

        c.resumeTrackingQuietly()

        XCTAssertFalse(c.isTrackingPaused, "sharing runs again")
        XCTAssertFalse(c.locationManager.isTrackingPaused)
        XCTAssertTrue(c.showsTrackingPaused, "the phone still shows the pause")
        XCTAssertEqual(c.concealedPauseExpiresAt, shownUntil)
        XCTAssertGreaterThan(c.trackingPauseRemainingMinutes, 200, "the countdown goes on as before")
        XCTAssertEqual(resumedEntries(c), resumedBefore, "no 'sharing resumed' entry")
        XCTAssertEqual(c.homeArrivalHeldReason, "paused", "home arrival behaves as while paused")

        // When the pause would have run out: the entry its own timer would have written
        c.concealedPauseRanOut()
        XCTAssertFalse(c.showsTrackingPaused)
        XCTAssertEqual(resumedEntries(c), resumedBefore + 1)
        c.concealedPauseRanOut()
        XCTAssertEqual(resumedEntries(c), resumedBefore + 1, "only once")
    }

    func testResumingAnOverriddenPauseLooksLikeAnyResume() {
        let c = AppCoordinator()
        c.pauseTracking()
        c.resumeTrackingQuietly()
        let resumedBefore = resumedEntries(c)

        c.resumeTracking()   // the person taps "resume" on the banner they still see
        XCTAssertFalse(c.showsTrackingPaused)
        XCTAssertNil(c.concealedPauseExpiresAt)
        XCTAssertEqual(resumedEntries(c), resumedBefore + 1)
        c.concealedPauseRanOut()
        XCTAssertEqual(resumedEntries(c), resumedBefore + 1, "the old timer does nothing more")
    }

    func testPausingAgainReplacesTheOverriddenPause() {
        let c = AppCoordinator()
        c.pauseTracking()
        c.resumeTrackingQuietly()
        c.pauseTracking()
        XCTAssertTrue(c.isTrackingPaused)
        XCTAssertNil(c.concealedPauseExpiresAt)
        XCTAssertTrue(c.showsTrackingPaused)
        c.resumeTracking()
    }

    func testAVisibleResumeStillLeavesItsEntry() {
        let c = AppCoordinator()
        c.pauseTracking()
        let resumedBefore = resumedEntries(c)
        c.resumeTracking()
        XCTAssertFalse(c.showsTrackingPaused)
        XCTAssertEqual(resumedEntries(c), resumedBefore + 1)
    }
}
