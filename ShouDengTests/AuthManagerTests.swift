import XCTest
import Security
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
        case .unknown:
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
        wait(for: [exp], timeout: 2)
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
        wait(for: [exp], timeout: 2)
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
        wait(for: [exp], timeout: 2)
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

    func testOtherKeychainErrorsRetryThenShowSignIn() {
        let delays = AuthManager.restoreRetryDelays
        XCTAssertFalse(delays.isEmpty)
        for (attempt, delay) in delays.enumerated() {
            XCTAssertEqual(AuthManager.restoreStep(token: entitlement, userId: entitlement,
                                                   protectedDataAvailable: true, attempt: attempt),
                           .retry(after: delay))
        }
        XCTAssertEqual(AuthManager.restoreStep(token: entitlement, userId: entitlement,
                                               protectedDataAvailable: true, attempt: delays.count),
                       .signedOut, "no splash forever")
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
