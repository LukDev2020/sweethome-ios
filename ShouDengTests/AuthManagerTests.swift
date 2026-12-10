import XCTest
import Security
import Combine
@testable import ShouDeng

final class AuthManagerTests: XCTestCase {

    // MARK: - Auth State

    func testInitialStateResolvesFromKeychain() {
        let queue = OfflineQueue()
        let client = APIClient(
            config: .init(baseURL: "https://api.shoudeng.app"),
            offlineQueue: queue
        )
        let manager = AuthManager(api: client, phoneAuth: MockPhoneAuthProvider())

        switch manager.state {
        case .loggedIn, .loggedOut:
            break // Both are valid
        case .unknown, .restoreFailed:
            XCTFail("State should resolve immediately from keychain")
        }
    }

    func testIsLoggedInProperty() {
        let queue = OfflineQueue()
        let client = APIClient(
            config: .init(baseURL: "https://api.shoudeng.app"),
            offlineQueue: queue
        )
        let manager = AuthManager(api: client, phoneAuth: MockPhoneAuthProvider())

        if case .loggedIn = manager.state {
            XCTAssertTrue(manager.isLoggedIn)
        } else {
            XCTAssertFalse(manager.isLoggedIn)
        }
    }

    // MARK: - Request Types (Firebase token-based)

    func testLoginWithTokenRequestEncoding() throws {
        let request = LoginWithTokenRequest(idToken: "firebase-id-token-abc")
        let data = try JSONEncoder().encode(request)
        let json = try JSONSerialization.jsonObject(with: data) as? [String: Any]

        XCTAssertEqual(json?["idToken"] as? String, "firebase-id-token-abc")
    }

    func testSignupWithTokenRequestEncoding() throws {
        let request = SignupWithTokenRequest(
            idToken: "firebase-id-token-abc",
            displayName: "小明",
            role: "protected",
            countryCode: "CN"
        )
        let data = try JSONEncoder().encode(request)
        let json = try JSONSerialization.jsonObject(with: data) as? [String: Any]

        XCTAssertEqual(json?["idToken"] as? String, "firebase-id-token-abc")
        XCTAssertEqual(json?["displayName"] as? String, "小明")
        XCTAssertEqual(json?["role"] as? String, "protected")
        XCTAssertEqual(json?["countryCode"] as? String, "CN")
    }

    func testAuthResponseDecoding() throws {
        let json = """
        {
            "accessToken": "eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9",
            "refreshToken": "refresh-token-abc",
            "userId": "user-123"
        }
        """.data(using: .utf8)!

        let response = try JSONDecoder().decode(AuthResponse.self, from: json)
        XCTAssertEqual(response.accessToken, "eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9")
        XCTAssertEqual(response.refreshToken, "refresh-token-abc")
        XCTAssertEqual(response.userId, "user-123")
    }

    // MARK: - Logout

    func testLogoutClearsState() {
        let queue = OfflineQueue()
        let client = APIClient(
            config: .init(baseURL: "https://api.shoudeng.app"),
            offlineQueue: queue
        )
        let manager = AuthManager(api: client, phoneAuth: MockPhoneAuthProvider())

        manager.logout()

        XCTAssertEqual(manager.state, .loggedOut)
        XCTAssertFalse(manager.isLoggedIn)
        XCTAssertNil(manager.currentUserId)
    }

    // MARK: - Mock Phone Auth Provider

    func testMockPhoneAuthVerifyReturnsVerificationID() async throws {
        let mock = MockPhoneAuthProvider()
        let vid = try await mock.verifyPhoneNumber("+8613800138000")
        XCTAssertFalse(vid.isEmpty)
    }

    func testMockPhoneAuthSignInReturnsToken() async throws {
        let mock = MockPhoneAuthProvider()
        let token = try await mock.signIn(verificationID: "test-vid", verificationCode: "123456")
        XCTAssertFalse(token.isEmpty)
        XCTAssertTrue(token.contains("mock-idtoken"))
    }

    func testMockPhoneAuthSignInRejectsShortCode() async {
        let mock = MockPhoneAuthProvider()
        do {
            _ = try await mock.signIn(verificationID: "test-vid", verificationCode: "12")
            XCTFail("Should reject code shorter than 4 digits")
        } catch {
            XCTAssertTrue(error is AuthError)
        }
    }

    func testAuthManagerWithMockProvider() {
        let queue = OfflineQueue()
        let client = APIClient(
            config: .init(baseURL: "https://api.shoudeng.app"),
            offlineQueue: queue
        )
        let mock = MockPhoneAuthProvider()
        let manager = AuthManager(api: client, phoneAuth: mock)

        XCTAssertNotNil(manager)
        if case .loggedOut = manager.state {
            // expected
        } else if case .loggedIn = manager.state {
            // also acceptable if previous session exists
        } else {
            XCTFail("Unexpected state")
        }
    }

    func testMockPhoneAuthFailureMode() async {
        let mock = MockPhoneAuthProvider()
        mock.shouldFail = true

        do {
            _ = try await mock.verifyPhoneNumber("+14155551234")
            XCTFail("Should throw when shouldFail is true")
        } catch let error as AuthError {
            if case .smsSendFailed = error {
                // expected
            } else {
                XCTFail("Wrong error type: \(error)")
            }
        } catch {
            XCTFail("Wrong error type: \(error)")
        }
    }

    func testMockPhoneAuthTracksLastPhoneNumber() async throws {
        let mock = MockPhoneAuthProvider()
        _ = try await mock.verifyPhoneNumber("+14155551234")
        XCTAssertEqual(mock.lastPhoneNumber, "+14155551234")
    }

    func testMockPhoneAuthCanadaNumber() async throws {
        let mock = MockPhoneAuthProvider()
        let vid = try await mock.verifyPhoneNumber("+16135551234")
        XCTAssertFalse(vid.isEmpty)
        XCTAssertEqual(mock.lastPhoneNumber, "+16135551234")
    }

    // MARK: - Dev Login Bypass

    func testDevLoginSetsLoggedInState() {
        let queue = OfflineQueue()
        let client = APIClient(
            config: .init(baseURL: "https://api.shoudeng.app"),
            offlineQueue: queue
        )
        let manager = AuthManager(api: client, phoneAuth: MockPhoneAuthProvider())

        manager.devLogin(role: "guardian")

        // devLogin dispatches to main queue, so give it a moment
        let exp = expectation(description: "state updates")
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.1) {
            XCTAssertEqual(manager.isLoggedIn, true)
            XCTAssertNotNil(manager.currentUserId)
            XCTAssertTrue(manager.currentUserId?.hasPrefix("dev_user_") ?? false)
            XCTAssertEqual(manager.lastLoginRole, "guardian")
            exp.fulfill()
        }
        wait(for: [exp], timeout: 20)
    }

    func testDevLoginProtectedRole() {
        let queue = OfflineQueue()
        let client = APIClient(
            config: .init(baseURL: "https://api.shoudeng.app"),
            offlineQueue: queue
        )
        let manager = AuthManager(api: client, phoneAuth: MockPhoneAuthProvider())

        manager.devLogin(role: "protected")

        let exp = expectation(description: "state updates")
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.1) {
            XCTAssertEqual(manager.isLoggedIn, true)
            XCTAssertEqual(manager.lastLoginRole, "protected")
            exp.fulfill()
        }
        wait(for: [exp], timeout: 20)
    }

    func testDevLoginThenLogout() {
        let queue = OfflineQueue()
        let client = APIClient(
            config: .init(baseURL: "https://api.shoudeng.app"),
            offlineQueue: queue
        )
        let manager = AuthManager(api: client, phoneAuth: MockPhoneAuthProvider())

        manager.devLogin(role: "guardian")

        let exp = expectation(description: "login then logout")
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.1) {
            XCTAssertTrue(manager.isLoggedIn)
            manager.logout()
            XCTAssertFalse(manager.isLoggedIn)
            XCTAssertEqual(manager.state, .loggedOut)
            exp.fulfill()
        }
        wait(for: [exp], timeout: 20)
    }
}

// MARK: - Session restore after a keychain error

/// A keychain read that fails for any reason other than "locked until first unlock"
/// used to leave the app on the splash screen for good (waiting for an unlock
/// notification that never comes).
final class AuthRestoreStepTests: XCTestCase {
    private typealias R = KeychainHelper.ReadResult
    private let locked = R.unavailable(errSecInteractionNotAllowed)
    private let entitlement = R.unavailable(-34018)   // errSecMissingEntitlement

    func testSavedSessionSignsIn() {
        XCTAssertEqual(AuthManager.restoreStep(token: .value("t"), userId: .value("u"),
                                               protectedDataAvailable: true, attempt: 0),
                       .signIn(token: "t", userId: "u"))
        XCTAssertEqual(AuthManager.restoreStep(token: .value("dev_token_x"), userId: .value("u"),
                                               protectedDataAvailable: true, attempt: 0), .rejectDevToken)
    }

    func testNothingSavedIsSignedOut() {
        XCTAssertEqual(AuthManager.restoreStep(token: .notFound, userId: .notFound,
                                               protectedDataAvailable: true, attempt: 0), .signedOut)
        XCTAssertEqual(AuthManager.restoreStep(token: .value(""), userId: .value("u"),
                                               protectedDataAvailable: true, attempt: 0), .signedOut)
    }

    func testLockedBeforeFirstUnlockWaitsWithoutLimit() {
        for attempt in 0..<5 {
            XCTAssertEqual(AuthManager.restoreStep(token: locked, userId: .notFound,
                                                   protectedDataAvailable: false, attempt: attempt),
                           .waitForUnlock, "never signs out (that would wipe local data)")
        }
    }

    func testOtherKeychainErrorsRetryThenGiveUpWithoutSigningOut() {
        let delays = AuthManager.restoreRetryDelays
        XCTAssertFalse(delays.isEmpty)
        for (attempt, delay) in delays.enumerated() {
            XCTAssertEqual(AuthManager.restoreStep(token: entitlement, userId: entitlement,
                                                   protectedDataAvailable: true, attempt: attempt),
                           .retry(after: delay))
        }
        XCTAssertEqual(AuthManager.restoreStep(token: entitlement, userId: entitlement,
                                               protectedDataAvailable: true, attempt: delays.count),
                       .unreadable, "no splash forever — and not .signedOut (that wipes local data)")
        // Not a lock: waiting for an unlock would never end, even with protected data off
        XCTAssertEqual(AuthManager.restoreStep(token: entitlement, userId: .notFound,
                                               protectedDataAvailable: false, attempt: 0),
                       .retry(after: delays[0]))
    }

    func testLockedButProtectedDataAvailableRetries() {
        // The notification may already have fired: read again instead of waiting
        XCTAssertEqual(AuthManager.restoreStep(token: .value("t"), userId: locked,
                                               protectedDataAvailable: true, attempt: 0),
                       .retry(after: AuthManager.restoreRetryDelays[0]))
    }

    func testReadResultFlags() {
        XCTAssertTrue(locked.isLockedUntilUnlock)
        XCTAssertTrue(locked.isUnavailable)
        XCTAssertFalse(entitlement.isLockedUntilUnlock)
        XCTAssertTrue(entitlement.isUnavailable)
        XCTAssertFalse(R.notFound.isUnavailable)
        XCTAssertFalse(R.value("x").isLockedUntilUnlock)
    }
}

// MARK: - Restore failure is not a sign-out (review of P7)

/// A keychain error that retries don't clear used to publish `.loggedOut`, and the
/// coordinator then ran the sign-out cleanup: local data, queued check-ins and
/// locations, agreed terms, background tracking — while the session was still in the
/// keychain (signed in again on the next launch, data gone). Also on background
/// launches, where nobody saw a sign-in screen.
final class AuthRestoreFailureTests: XCTestCase {
    private typealias R = KeychainHelper.ReadResult
    private let entitlement = R.unavailable(-34018)
    private var cancellables = Set<AnyCancellable>()

    private final class Reader {
        var token: R
        var userId: R
        init(_ token: R, _ userId: R) { self.token = token; self.userId = userId }
        func read(_ key: KeychainHelper.Key) -> R { key == .accessToken ? token : (key == .userId ? userId : .notFound) }
    }

    private func makeManager(_ reader: Reader, active: Bool) -> AuthManager {
        let client = APIClient(config: .init(baseURL: "https://api.test"), offlineQueue: OfflineQueue(fileURL: nil))
        return AuthManager(api: client, phoneAuth: MockPhoneAuthProvider(),
                           defaults: UserDefaults(suiteName: "restore-\(UUID().uuidString)")!,
                           keychainRead: reader.read, appIsActive: { active },
                           protectedDataAvailable: { true }, retryDelays: [0.01, 0.01])
    }

    private func states(of manager: AuthManager) -> () -> [AuthManager.AuthState] {
        var seen: [AuthManager.AuthState] = []
        manager.$state.sink { seen.append($0) }.store(in: &cancellables)
        return { seen }
    }

    private func settle(_ seconds: TimeInterval = 0.3) {
        let done = expectation(description: "settled")
        DispatchQueue.main.asyncAfter(deadline: .now() + seconds) { done.fulfill() }
        wait(for: [done], timeout: seconds + 20)
    }

    /// The restore retries are chained main-queue timers: on a loaded machine they can
    /// end after a fixed wait. Runs the main loop until `condition` holds (or 20 s).
    private func settle(until condition: () -> Bool) {
        let end = Date().addingTimeInterval(20)
        while !condition() && Date() < end { RunLoop.current.run(until: Date().addingTimeInterval(0.02)) }
    }

    @MainActor
    func testKeychainErrorInForegroundShowsSignInWithoutSigningOut() {
        let manager = makeManager(Reader(entitlement, entitlement), active: true)
        let seen = states(of: manager)
        XCTAssertEqual(manager.state, .unknown, "first read failed: retry, splash meanwhile")
        settle { manager.state == .restoreFailed }
        XCTAssertEqual(manager.state, .restoreFailed)
        XCTAssertFalse(seen().contains(.loggedOut), "never .loggedOut: that runs the sign-out cleanup")
        XCTAssertFalse(manager.isLoggedIn)
    }

    @MainActor
    func testKeychainErrorInBackgroundStaysOnSplashThenRestoresInForeground() {
        let reader = Reader(entitlement, entitlement)
        let manager = makeManager(reader, active: false)
        let seen = states(of: manager)
        settle()
        XCTAssertEqual(manager.state, .unknown, "background launch: nobody would see a sign-in screen")
        XCTAssertFalse(seen().contains(.loggedOut))

        // The app comes to the front and the keychain reads again
        reader.token = .value("tok"); reader.userId = .value("u1")
        manager.retryRestoreIfNeeded()
        XCTAssertEqual(manager.state, .loggedIn(userId: "u1"))
    }

    @MainActor
    func testRetryBehindTheSignInScreenKeepsIt() {
        let reader = Reader(entitlement, entitlement)
        let manager = makeManager(reader, active: true)
        settle { manager.state == .restoreFailed }
        XCTAssertEqual(manager.state, .restoreFailed)
        let seen = states(of: manager)
        manager.retryRestoreIfNeeded()
        settle()
        XCTAssertEqual(manager.state, .restoreFailed)
        XCTAssertFalse(seen().contains(.unknown), "the sign-in screen (and what's typed in it) stays")
        XCTAssertFalse(seen().contains(.loggedOut))

        // Readable now: the session is back without signing in
        reader.token = .value("tok"); reader.userId = .value("u1")
        manager.retryRestoreIfNeeded()
        XCTAssertEqual(manager.state, .loggedIn(userId: "u1"))
        // Restored: nothing more to retry
        manager.retryRestoreIfNeeded()
        XCTAssertEqual(manager.state, .loggedIn(userId: "u1"))
    }

    @MainActor
    func testReadableAndEmptyAfterFailureIsARealSignOut() {
        let reader = Reader(entitlement, entitlement)
        let manager = makeManager(reader, active: true)
        settle { manager.state == .restoreFailed }
        reader.token = .notFound; reader.userId = .notFound
        manager.retryRestoreIfNeeded()
        XCTAssertEqual(manager.state, .loggedOut)
    }

    @MainActor
    func testNoRetryWithoutAFailure() {
        let manager = makeManager(Reader(.value("tok"), .value("u1")), active: true)
        XCTAssertEqual(manager.state, .loggedIn(userId: "u1"))
        manager.retryRestoreIfNeeded()
        XCTAssertEqual(manager.state, .loggedIn(userId: "u1"))
    }
}

/// The coordinator side: `.restoreFailed` must not run onLogout (which clears the
/// local store, the offline queue except SOS, terms_accepted_version, widgets and
/// background location).
final class RestoreFailedCoordinatorTests: XCTestCase {

    @MainActor
    private func makeCoordinator(queue: OfflineQueue) -> AppCoordinator {
        AppCoordinator(environment: .init(
            isDemo: true,
            baseURL: "https://api.test",
            sessionConfiguration: StubURLProtocol.session(),
            offlineQueue: queue,
            defaults: UserDefaults(suiteName: "restore-failed-\(UUID().uuidString)")!
        ))
    }

    private func user(_ id: String) -> User {
        User(id: id, displayName: "Test", role: .protected_, avatarInitial: "T",
             timeZone: .current, countryCode: "CA", cityName: "Toronto", createdAt: Date())
    }

    /// Lets the auth observer (receive(on: main)) deliver
    private func drainMain() {
        let done = expectation(description: "main drained")
        DispatchQueue.main.async { DispatchQueue.main.async { done.fulfill() } }
        wait(for: [done], timeout: 20)
    }

    @MainActor
    func testRestoreFailedKeepsLocalDataAndQueuedRequests() {
        let queue = OfflineQueue(fileURL: nil)
        let coordinator = makeCoordinator(queue: queue)
        drainMain()
        coordinator.authManager.state = .unknown
        drainMain()
        coordinator.localStore.saveCurrentUser(user("u1"))
        coordinator.currentUser = user("u1")
        _ = queue.enqueue(.init(method: "POST", path: "/v1/checkin", body: nil, ownerId: "u1"))
        coordinator.defaults.set("Me", forKey: "selected_hotline")

        coordinator.authManager.state = .restoreFailed
        drainMain()

        XCTAssertEqual(coordinator.authState, .restoreFailed)
        XCTAssertEqual(coordinator.localStore.loadCurrentUser()?.id, "u1", "local data kept")
        XCTAssertEqual(coordinator.currentUser?.id, "u1")
        XCTAssertEqual(queue.pendingCount, 1, "queued check-in kept")
        XCTAssertEqual(coordinator.defaults.string(forKey: "selected_hotline"), "Me", "settings kept (no onLogout)")

        // Control: a real sign-out from here does clean up
        coordinator.authManager.state = .loggedOut
        drainMain()
        XCTAssertNil(coordinator.localStore.loadCurrentUser())
        XCTAssertEqual(queue.pendingCount, 0)
        XCTAssertNil(coordinator.defaults.string(forKey: "selected_hotline"))
    }

    func testOnlyAnotherAccountSigningInAfterFailureCleansUp() {
        typealias C = AppCoordinator
        XCTAssertFalse(C.signInReplacesUnreadableSession(previous: .restoreFailed, newUserId: "u1", storedUserId: "u1"),
                       "same person signed in again: keep their data")
        XCTAssertTrue(C.signInReplacesUnreadableSession(previous: .restoreFailed, newUserId: "u2", storedUserId: "u1"),
                      "someone else: the earlier account's data must not carry over")
        XCTAssertFalse(C.signInReplacesUnreadableSession(previous: .restoreFailed, newUserId: "u2", storedUserId: nil))
        XCTAssertFalse(C.signInReplacesUnreadableSession(previous: .loggedOut, newUserId: "u2", storedUserId: "u1"))
        XCTAssertFalse(C.signInReplacesUnreadableSession(previous: .unknown, newUserId: "u2", storedUserId: "u1"))
    }

    @MainActor
    func testAnotherAccountAfterFailureDropsTheEarlierAccountsData() {
        let coordinator = makeCoordinator(queue: OfflineQueue(fileURL: nil))
        drainMain()
        coordinator.authManager.state = .unknown
        drainMain()
        coordinator.localStore.saveCurrentUser(user("u1"))
        coordinator.authManager.state = .restoreFailed
        drainMain()
        XCTAssertEqual(coordinator.localStore.loadCurrentUser()?.id, "u1")

        coordinator.authManager.state = .loggedIn(userId: "u2")
        drainMain()
        XCTAssertNotEqual(coordinator.localStore.loadCurrentUser()?.id, "u1")
    }

    func testSignInScreenAndInviteGateTreatRestoreFailedAsSignedOut() {
        XCTAssertFalse(InviteSheetGate.isPresented(requested: true, authState: .restoreFailed, biometricLocked: false))
    }
}

// MARK: - Mock Phone Auth Provider for Tests

final class MockPhoneAuthProvider: PhoneAuthProviding {
    var lastPhoneNumber: String?
    var shouldFail = false
    /// SMS codes "sent"
    private(set) var verifyCount = 0
    private(set) var signInCount = 0

    func verifyPhoneNumber(_ phoneNumber: String) async throws -> String {
        verifyCount += 1
        lastPhoneNumber = phoneNumber
        if shouldFail { throw AuthError.smsSendFailed("Mock failure") }
        return "mock-verification-id-\(phoneNumber.hash)"
    }

    func signIn(verificationID: String, verificationCode: String) async throws -> String {
        signInCount += 1
        if shouldFail { throw AuthError.invalidVerificationCode }
        guard verificationCode.count >= 4 else {
            throw AuthError.invalidVerificationCode
        }
        return "mock-idtoken-\(verificationID)"
    }

    func signOut() {}
}
