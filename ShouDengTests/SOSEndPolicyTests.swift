import XCTest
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
                            defaults: defaults, now: { [unowned self] in self.clock })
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
                             duressCode: "1357", defaults: defaults, now: { [unowned self] in self.clock })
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

        clock = until.addingTimeInterval(1)
        XCTAssertEqual(p.submitCode("0000"), .rejected(reportFailures: true), "each later failure is reported")
        clock = clock.addingTimeInterval(SOSEndPolicy.lockoutSeconds + 1)
        XCTAssertEqual(p.submitCode("2468"), .end(.safeCode))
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
                       ["biometric", "passcode", "safeCode", "duress", "precancel", "confirmation"])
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
        let deadline = Date().addingTimeInterval(3)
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
        SafeCodewordStore.save("Blue Tulip")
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
        let deadline = Date().addingTimeInterval(3)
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

    func testPreSendCountdownStaysOneTap() async {
        let (coordinator, _) = await makeCoordinator()
        coordinator.requestSOS(method: .longPress)
        XCTAssertNotNil(coordinator.pendingSOS)
        coordinator.cancelPendingSOS()
        XCTAssertNil(coordinator.pendingSOS, "no Face ID / code before anything was sent")
        XCTAssertNil(coordinator.activeSOSEvent)
    }
}
