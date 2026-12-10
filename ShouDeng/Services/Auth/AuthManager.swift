import Foundation
import UIKit
import Combine
import FirebaseCore
import FirebaseAuth

// MARK: - Auth Manager
//
// Manages authentication state: phone OTP login, Sign in with Apple, Sign in with
// Alipay, signup, token refresh, logout. Phone numbers are verified by Firebase
// Phone Auth; Apple and Alipay by our server (IdentitySignIn.swift). Every method
// ends with our backend's own session tokens.
//
// Phone flow:
//   1. requestCode(phone:) → Firebase sends SMS, stores verificationID
//   2. verifyCode(code:) → Firebase verifies OTP, returns idToken
//   3. login/signup → sends idToken to backend, gets app tokens

final class AuthManager: ObservableObject {

    enum AuthState: Equatable {
        case unknown       // App just launched, checking keychain
        case loggedOut
        case loggedIn(userId: String)
        /// The saved session could not be read (a keychain error that retries did
        /// not clear). Sign-in is shown, but this is NOT a sign-out: local data, queued
        /// requests and agreed terms stay, and the next foreground reads again.
        case restoreFailed
    }

    @Published var state: AuthState = .unknown
    @Published var lastLoginRole: String?

    var isLoggedIn: Bool {
        if case .loggedIn = state { return true }
        return false
    }

    var currentUserId: String? {
        if case .loggedIn(let userId) = state { return userId }
        return nil
    }

    private let keychain = KeychainHelper.shared
    private let api: APIClient
    private let phoneAuth: PhoneAuthProviding

    /// Stored verification ID from Firebase after SMS is sent.
    private var verificationID: String?

    /// Stored idToken from verified OTP, used by signup flow.
    private var verifiedIdToken: String?

    /// The phone number was verified (by signup, or by a login that found no
    /// account) and signup can go straight to the profile step.
    var hasVerifiedPhone: Bool { verifiedIdToken != nil }

    /// Apple / Alipay sign-in the server verified with no account yet: signup uses
    /// it, or a phone sign-in connects it to the existing account.
    @Published var pendingIdentity: PendingIdentity?

    /// The Alipay round trip in progress (state + the secret only this phone knows).
    /// Kept in the keychain for its 10 minutes: iOS may close the app while the
    /// person is in the Alipay app, and Alipay's "back" link then relaunches it.
    private(set) var pendingAlipay: AlipayStartResponse? {
        didSet { if persistsSession { Self.storePendingAlipay(pendingAlipay) } }
    }
    private let persistsSession: Bool

    /// This phone's APNs token (hex), set when iOS hands it over (AppCoordinator).
    /// Sign-out unregisters it so the next account on the phone doesn't get this
    /// account's SOS and family alerts.
    var pushDeviceToken: String?
    private static let pendingAlipayAccount = "alipay_pending_signin"
    private static let pendingAlipayLifetime: TimeInterval = 10 * 60

    private struct StoredAlipay: Codable {
        let start: AlipayStartResponse
        let savedAt: Date
    }

    private static func storePendingAlipay(_ start: AlipayStartResponse?) {
        let value = start.flatMap { try? JSONEncoder().encode(StoredAlipay(start: $0, savedAt: Date())) }
            .flatMap { String(data: $0, encoding: .utf8) } ?? ""
        KeychainHelper.shared.save(pendingAlipayAccount, value: value)
    }

    private static func loadPendingAlipay() -> AlipayStartResponse? {
        guard let raw = KeychainHelper.shared.read(pendingAlipayAccount), !raw.isEmpty,
              let stored = try? JSONDecoder().decode(StoredAlipay.self, from: Data(raw.utf8)),
              Date().timeIntervalSince(stored.savedAt) < pendingAlipayLifetime else { return nil }
        return stored.start
    }

    /// Sign-out, sign-in and applying a refreshed token take turns: a refresh that
    /// started before a sign-out / account switch must not write its tokens after it
    /// (the session generation lives in APIClient, which the 401 path checks too).
    private let sessionLock = NSLock()

    /// A refresh answered after a sign-out or account switch: its tokens were dropped.
    struct SessionChangedError: Error {}

    /// M5 fix: prevent concurrent token refresh calls
    private var isRefreshing = false
    private var refreshContinuations: [CheckedContinuation<Void, Error>] = []

    /// When the access token is refreshed ahead of its expiry (~80% of its lifetime,
    /// jittered per token so a fleet signed in together doesn't refresh together).
    private let proactiveLock = NSLock()
    private var _proactiveRefreshAt: Date?
    /// `exp` of the current access token (nil: none, or not one of our JWTs)
    private var _accessExpiresAt: Date?
    private var proactiveRefreshRunning = false
    var proactiveRefreshAt: Date? { proactiveLock.withLock { _proactiveRefreshAt } }
    /// Test hook: what a proactive refresh runs (default: `refreshToken()`).
    var proactiveRefresh: (() async throws -> Void)?

    private let defaults: UserDefaults

    /// - Parameters:
    ///   - defaults: where `currentUserId` is mirrored (Explore Mode passes a throw-away suite)
    ///   - restore: read the saved session from the keychain (false for Explore Mode)
    ///   - keychainRead / appIsActive / protectedDataAvailable / retryDelays: the
    ///     restore's inputs (tests replace them; the defaults read the real ones)
    init(api: APIClient, phoneAuth: PhoneAuthProviding = FirebasePhoneAuthProvider(),
         defaults: UserDefaults = .standard, restore: Bool = true,
         keychainRead: ((KeychainHelper.Key) -> KeychainHelper.ReadResult)? = nil,
         appIsActive: (() -> Bool)? = nil,
         protectedDataAvailable: (() -> Bool)? = nil,
         retryDelays: [TimeInterval] = AuthManager.restoreRetryDelays) {
        self.api = api
        self.phoneAuth = phoneAuth
        self.defaults = defaults
        self.persistsSession = restore
        self.readKeychain = keychainRead ?? { KeychainHelper.shared.readResult($0) }
        // Not `== .active`: a foreground launch is `.inactive` until it settles, and
        // sceneDidBecomeActive (the re-read) may already have passed by then
        self.appIsActive = appIsActive ?? {
            Thread.isMainThread ? UIApplication.shared.applicationState != .background : false
        }
        if let protectedDataAvailable { self.protectedDataAvailable = protectedDataAvailable }
        self.retryDelays = retryDelays
        if restore {
            restoreSession()
            pendingAlipay = Self.loadPendingAlipay()
        } else {
            state = .loggedOut
        }
    }

    /// Explore Mode: become a sample family member. No token, no keychain write.
    func startDemoSession(userId: String, role: String) {
        lastLoginRole = role
        state = .loggedIn(userId: userId)
    }

    // MARK: - Session Restore

    /// What to do with the saved session at launch (pure, for tests).
    enum RestoreStep: Equatable {
        case signIn(token: String, userId: String)
        /// A dev token left over from a debug build
        case rejectDevToken
        /// Locked until the first unlock: stay `.unknown` until protected data is available
        case waitForUnlock
        /// Another keychain error: stay `.unknown` and read again shortly
        case retry(after: TimeInterval)
        /// Still unreadable after the retries. Not `.signedOut`: the session may well be
        /// there, so nothing is cleaned up (`.restoreFailed`, read again in the foreground)
        case unreadable
        /// Nothing saved: really signed out
        case signedOut
    }

    /// Re-reads after a keychain error that isn't "locked until unlock" (then `.unreadable`)
    static let restoreRetryDelays: [TimeInterval] = [0.5, 2]

    static func restoreStep(token: KeychainHelper.ReadResult, userId: KeychainHelper.ReadResult,
                            protectedDataAvailable: Bool, attempt: Int,
                            retryDelays: [TimeInterval] = restoreRetryDelays) -> RestoreStep {
        if case .value(let t) = token, case .value(let u) = userId, !t.isEmpty {
            return t.hasPrefix("dev_token_") ? .rejectDevToken : .signIn(token: t, userId: u)
        }
        guard token.isUnavailable || userId.isUnavailable else { return .signedOut }
        // Background launch before the first unlock after a reboot. NOT .loggedOut,
        // which would wipe local data: the session is there, just not readable yet.
        if (token.isLockedUntilUnlock || userId.isLockedUntilUnlock) && !protectedDataAvailable {
            return .waitForUnlock
        }
        // Protected data is available yet the read failed (missing entitlement, a
        // damaged item, a lock that already ended): no unlock notification will come,
        // so waiting for one left the app on the splash screen for good. Try again a
        // couple of times, then show sign-in — without the sign-out cleanup.
        if attempt < retryDelays.count { return .retry(after: retryDelays[attempt]) }
        return .unreadable
    }

    /// `UIApplication.isProtectedDataAvailable` (tests replace it)
    var protectedDataAvailable: () -> Bool = {
        Thread.isMainThread ? UIApplication.shared.isProtectedDataAvailable : false
    }

    private let readKeychain: (KeychainHelper.Key) -> KeychainHelper.ReadResult
    /// The app is on screen (someone could see a sign-in screen)
    private let appIsActive: () -> Bool
    private let retryDelays: [TimeInterval]
    private var restoreAttempt = 0
    private var restoreRetryWork: DispatchWorkItem?
    /// The restore gave up on a keychain error: read again on the next foreground
    private var restoreNeedsRetry = false

    /// Still restoring (splash) or the restore gave up (sign-in shown, nothing cleared)
    private var isRestoring: Bool { state == .unknown || state == .restoreFailed }

    private func cancelRestoreRetry() {
        restoreRetryWork?.cancel()
        restoreRetryWork = nil
        restoreNeedsRetry = false
        restoreAttempt = 0
    }

    /// The app came to the front (AppCoordinator.sceneDidBecomeActive): if the saved
    /// session couldn't be read, read it again — a keychain error is often gone by now.
    func retryRestoreIfNeeded() {
        guard persistsSession, restoreNeedsRetry, restoreRetryWork == nil, isRestoring else { return }
        restoreNeedsRetry = false
        restoreAttempt = 0
        restoreSession()
    }

    private func restoreSession() {
        restoreRetryWork?.cancel()
        restoreRetryWork = nil
        let step = Self.restoreStep(token: readKeychain(.accessToken),
                                    userId: readKeychain(.userId),
                                    protectedDataAvailable: protectedDataAvailable(),
                                    attempt: restoreAttempt,
                                    retryDelays: retryDelays)
        switch step {
        case .signIn(let token, let userId):
            restoreAttempt = 0
            api.setAccessToken(token)
            scheduleProactiveRefresh(for: token)
            state = .loggedIn(userId: userId)
            defaults.set(userId, forKey: "currentUserId")
        case .rejectDevToken:
            restoreAttempt = 0
            logout()
        case .waitForUnlock:
            state = .unknown
            waitForProtectedData()
        case .retry(let delay):
            // Re-reading behind the sign-in screen: keep it (and what's typed in it)
            if state != .restoreFailed { state = .unknown }
            restoreAttempt += 1
            let work = DispatchWorkItem { [weak self] in
                guard let self, self.isRestoring else { return }
                self.restoreSession()
            }
            restoreRetryWork = work
            DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: work)
        case .unreadable:
            // NOT .loggedOut: that runs the sign-out cleanup (local data, queued
            // check-ins and locations, agreed terms, background tracking) while the
            // session is most likely still in the keychain. In the background nobody
            // would see a sign-in screen: stay on .unknown. Either way, read again on
            // the next foreground.
            restoreAttempt = 0
            restoreNeedsRetry = true
            if state != .restoreFailed { state = appIsActive() ? .restoreFailed : .unknown }
        case .signedOut:
            restoreAttempt = 0
            state = .loggedOut
        }
    }

    private var protectedDataObserver: NSObjectProtocol?

    private func waitForProtectedData() {
        guard protectedDataObserver == nil else { return }
        protectedDataObserver = NotificationCenter.default.addObserver(
            forName: UIApplication.protectedDataDidBecomeAvailableNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            self?.protectedDataBecameAvailable()
        }
        // Unlocked between the read and now: the notification has already gone
        if protectedDataAvailable() {
            DispatchQueue.main.async { [weak self] in self?.protectedDataBecameAvailable() }
        }
    }

    private func protectedDataBecameAvailable() {
        guard let observer = protectedDataObserver else { return }
        NotificationCenter.default.removeObserver(observer)
        protectedDataObserver = nil
        restoreSession()
    }

    // MARK: - Step 1: Request OTP Code

    /// Send verification code to the E.164 formatted phone number.
    /// Example: "+8613800138000", "+14155551234"
    func requestCode(phone: String) async throws {
        let vid = try await phoneAuth.verifyPhoneNumber(phone)
        verificationID = vid
    }

    // MARK: - Step 2: Verify OTP Code

    /// Verify OTP code with Firebase and store the idToken for subsequent signup.
    func verifyCode(code: String) async throws {
        guard let vid = verificationID else {
            throw AuthError.noVerificationID
        }
        verifiedIdToken = try await phoneAuth.signIn(verificationID: vid, verificationCode: code)
    }

    // MARK: - Step 2 + 3: Login (verify code + exchange with backend)

    func login(phone: String, code: String) async throws {
        guard let vid = verificationID else {
            throw AuthError.noVerificationID
        }

        // Verify OTP with Firebase -> get idToken
        let idToken = try await phoneAuth.signIn(verificationID: vid, verificationCode: code)

        // Exchange idToken with our backend (connecting a pending Apple / Alipay sign-in)
        do {
            let response: AuthResponse
            if let pending = pendingIdentity {
                do {
                    response = try await api.postReportingCode(
                        "/v1/auth/login",
                        body: LoginLinkingRequest(idToken: idToken, linkToken: pending.signupToken)
                    )
                } catch let error as APIServerError {
                    throw IdentitySignInError.from(error)
                }
                await MainActor.run { self.pendingIdentity = nil }
            } else {
                response = try await api.post(
                    "/v1/auth/login",
                    body: LoginWithTokenRequest(idToken: idToken)
                )
            }
            handleAuthResponse(response)
        } catch {
            #if DEBUG
            print("[AuthManager] login backend error: \(type(of: error)) — \(error)")
            #endif
            // 404 from backend means user not registered. The phone number is
            // verified already: keep the idToken so signup needs no second SMS.
            if let apiError = error as? APIError, case .notFound = apiError {
                #if DEBUG
                print("[AuthManager] → user not found, redirecting to signup")
                #endif
                verifiedIdToken = idToken
                throw AuthError.userNotFound
            }
            throw error
        }
    }

    // MARK: - Signup (verify code + create account on backend)

    func signup(displayName: String, role: String, countryCode: String,
                dataTransferConsent: String? = nil) async throws {
        // Apple / Alipay: the server's signup token stands in for a verified phone
        if verifiedIdToken == nil, let pending = pendingIdentity {
            let response: AuthResponse
            do {
                response = try await api.postReportingCode(
                    "/v1/auth/signup",
                    body: SignupWithIdentityRequest(signupToken: pending.signupToken, displayName: displayName,
                                                    role: role, countryCode: countryCode,
                                                    dataTransferConsent: dataTransferConsent)
                )
            } catch {
                throw IdentitySignInError.from(error)
            }
            handleAuthResponse(response)
            await MainActor.run { self.pendingIdentity = nil }
            return
        }
        guard let idToken = verifiedIdToken else {
            throw AuthError.noVerificationID
        }

        // Create account on backend with previously verified idToken
        let response: AuthResponse = try await api.post(
            "/v1/auth/signup",
            body: SignupWithTokenRequest(
                idToken: idToken,
                displayName: displayName,
                role: role,
                countryCode: countryCode,
                dataTransferConsent: dataTransferConsent
            )
        )
        handleAuthResponse(response)
        verifiedIdToken = nil
        // Came from Apple / Alipay, then signed up with a phone number: connect it too
        if let pending = pendingIdentity {
            let _: EmptyResponse? = try? await api.postReportingCode("/v1/auth/link",
                                                                     body: SignupTokenRequest(signupToken: pending.signupToken))
            await MainActor.run { self.pendingIdentity = nil }
        }
    }

    // MARK: - Sign in with Apple / Alipay

    /// Which buttons to show (Alipay only once the server has its keys)
    func providers() async -> AuthProvidersResponse? {
        try? await api.get("/v1/auth/providers")
    }

    @MainActor
    func signInWithApple(identityToken: String, rawNonce: String, authorizationCode: String?,
                         fullName: String?) async throws -> IdentityOutcome {
        do {
            let response: IdentitySignInResponse = try await api.postReportingCode(
                "/v1/auth/apple",
                body: AppleSignInRequest(identityToken: identityToken, rawNonce: rawNonce,
                                         authorizationCode: authorizationCode, fullName: fullName)
            )
            return try accept(response, provider: .apple)
        } catch APIError.unauthorized {
            throw IdentitySignInError.appleFailed
        } catch {
            throw IdentitySignInError.from(error)
        }
    }

    @MainActor
    func startAlipaySignIn() async throws -> AlipayStartResponse {
        do {
            let start: AlipayStartResponse = try await api.postReportingCode("/v1/auth/alipay/start", body: EmptyBody())
            pendingAlipay = start
            return start
        } catch APIError.serverError(503) {
            throw IdentitySignInError.alipayUnavailable
        } catch {
            throw IdentitySignInError.from(error)
        }
    }

    /// Back from Alipay: signed in, a profile to fill in, or still waiting for Alipay.
    /// `connecting`: Settings → connect Alipay to the signed-in account instead.
    @MainActor
    func completeAlipaySignIn(connecting: Bool = false) async throws -> IdentityOutcome {
        guard let pending = pendingAlipay else { throw IdentitySignInError.alipayNotConfirmed }
        do {
            let response: IdentitySignInResponse = try await api.postReportingCode(
                "/v1/auth/alipay/complete",
                body: AlipayCompleteRequest(state: pending.state, secret: pending.secret)
            )
            if response.status == "pending" { return .waiting }
            pendingAlipay = nil
            guard connecting else { return try accept(response, provider: .alipay) }
            try await link(response)
            return .signedIn
        } catch let error as APIServerError {
            // Declined, expired or unknown: this round trip is over
            pendingAlipay = nil
            throw IdentitySignInError.from(error)
        }
    }

    @MainActor
    func cancelAlipaySignIn() {
        pendingAlipay = nil
    }

    @MainActor
    func cancelPendingIdentity() {
        pendingIdentity = nil
    }

    @MainActor
    private func accept(_ response: IdentitySignInResponse, provider: PendingIdentity.Provider) throws -> IdentityOutcome {
        if let auth = response.authResponse {
            pendingIdentity = nil
            handleAuthResponse(auth)
            return .signedIn
        }
        guard response.status == "signupRequired", let token = response.signupToken else {
            throw provider == .apple ? IdentitySignInError.appleFailed : IdentitySignInError.alipayNotConfirmed
        }
        let pending = PendingIdentity(provider: provider, signupToken: token,
                                      suggestedName: response.displayName, email: response.email)
        pendingIdentity = pending
        return .signupRequired(pending)
    }

    // MARK: - Sign-in methods (Settings)

    func signInMethods() async throws -> SignInMethodsResponse {
        try await api.get("/v1/auth/methods")
    }

    /// Settings → connect Apple to the signed-in account
    @MainActor
    func connectApple(identityToken: String, rawNonce: String, authorizationCode: String?) async throws {
        let response: IdentitySignInResponse
        do {
            response = try await api.postReportingCode(
                "/v1/auth/apple",
                body: AppleSignInRequest(identityToken: identityToken, rawNonce: rawNonce,
                                         authorizationCode: authorizationCode, fullName: nil)
            )
        } catch {
            throw IdentitySignInError.from(error)
        }
        try await link(response)
    }

    /// Connect a verified Apple / Alipay sign-in to the signed-in account
    @MainActor
    private func link(_ response: IdentitySignInResponse) async throws {
        if response.status == "signedIn" {
            // It already opens an account: this one, or another
            if response.userId == currentUserId { return }
            throw IdentitySignInError.linkedElsewhere
        }
        guard let token = response.signupToken else { throw IdentitySignInError.expired }
        do {
            let _: EmptyResponse = try await api.postReportingCode("/v1/auth/link", body: SignupTokenRequest(signupToken: token))
        } catch {
            throw IdentitySignInError.from(error)
        }
    }

    /// Add a phone number to an Apple / Alipay account: Firebase checks the code,
    /// the server attaches the number (texts and calls reach this person; they
    /// can sign in with it too).
    func linkPhone(code: String) async throws -> String? {
        guard let vid = verificationID else { throw AuthError.noVerificationID }
        let idToken = try await phoneAuth.signIn(verificationID: vid, verificationCode: code)
        do {
            let response: LinkPhoneResponse = try await api.postReportingCode("/v1/auth/link-phone",
                                                                             body: LinkPhoneRequest(idToken: idToken))
            return response.phone
        } catch {
            throw IdentitySignInError.from(error)
        }
    }

    // MARK: - Token Refresh

    @MainActor
    func refreshToken() async throws {
        // M5 fix: serialize concurrent refresh calls
        if isRefreshing {
            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
                refreshContinuations.append(continuation)
            }
            return
        }
        isRefreshing = true
        // The session this refresh is for: its answer is dropped if that changes
        let generation = api.sessionGeneration
        let userId = currentUserId ?? keychain.read(.userId)

        do {
            let refreshToken: String
            switch keychain.readResult(.refreshToken) {
            case .value(let token):
                refreshToken = token
            case .unavailable:
                // Locked before the first unlock (background relaunch): not "no
                // session" — a transient failure that must not sign the person out
                throw KeychainLockedError()
            case .notFound:
                throw APIError.unauthorized
            }
            // No 401→refresh on the refresh call itself (it would await itself)
            let response: AuthResponse = try await api.postWithoutRefresh(
                "/v1/auth/refresh",
                body: RefreshRequest(refreshToken: refreshToken)
            )
            guard applyRefreshed(response, generation: generation, userId: userId) else {
                Diag.log(.auth, "refreshDropped", ["reason": "sessionChanged"])
                throw SessionChangedError()
            }
            isRefreshing = false
            let waiters = refreshContinuations
            refreshContinuations = []
            waiters.forEach { $0.resume() }
        } catch {
            isRefreshing = false
            let waiters = refreshContinuations
            refreshContinuations = []
            waiters.forEach { $0.resume(throwing: error) }
            throw error
        }
    }

    /// The keychain can't be read yet (device not unlocked since reboot)
    struct KeychainLockedError: Error {}

    // MARK: - Proactive refresh

    /// Share of the token's lifetime after which it is refreshed ahead (jittered).
    static let proactiveRefreshShare: ClosedRange<Double> = 0.75...0.85
    /// A failed proactive refresh is tried again this much later (the 401 path still works).
    static let proactiveRetryDelay: ClosedRange<Double> = 45...90

    /// `iat`/`exp` of our own JWT access token (nil for anything else, e.g. a dev token).
    static func tokenTimes(_ token: String) -> (issuedAt: Date, expiresAt: Date)? {
        let parts = token.split(separator: ".")
        guard parts.count == 3 else { return nil }
        var b64 = String(parts[1]).replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        while b64.count % 4 != 0 { b64 += "=" }
        guard let data = Data(base64Encoded: b64),
              let claims = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let iat = (claims["iat"] as? NSNumber)?.doubleValue,
              let exp = (claims["exp"] as? NSNumber)?.doubleValue, exp > iat else { return nil }
        return (Date(timeIntervalSince1970: iat), Date(timeIntervalSince1970: exp))
    }

    /// When to refresh `token` ahead: iat + lifetime · share, share in 75–85%.
    static func proactiveRefreshDate(for token: String,
                                     random: (ClosedRange<Double>) -> Double = { Double.random(in: $0) }) -> Date? {
        guard let t = tokenTimes(token) else { return nil }
        let lifetime = t.expiresAt.timeIntervalSince(t.issuedAt)
        return t.issuedAt.addingTimeInterval(lifetime * random(proactiveRefreshShare))
    }

    func scheduleProactiveRefresh(for token: String?) {
        let at = token.flatMap { Self.proactiveRefreshDate(for: $0) }
        let expires = token.flatMap { Self.tokenTimes($0)?.expiresAt }
        proactiveLock.withLock {
            _proactiveRefreshAt = at
            _accessExpiresAt = expires
        }
    }

    /// A token this close to its `exp` counts as spent (clock skew, time in flight).
    static let expiredTokenMargin: TimeInterval = 30

    /// The access token has expired (or is about to): a request sent with it now comes
    /// back 401, waits for the refresh and is sent again.
    func accessTokenExpired(now: Date = Date()) -> Bool {
        proactiveLock.withLock {
            guard let exp = _accessExpiresAt else { return false }
            return now >= exp.addingTimeInterval(-Self.expiredTokenMargin)
        }
    }

    /// Launch after hours away: renew a spent access token *before* the screen's
    /// requests go out, instead of each of them getting a 401 first. Joins a refresh
    /// already running (refreshes stay serialized). Errors are not thrown: the requests
    /// then go as before and the 401 path decides (it alone may end the session).
    @MainActor
    func refreshIfExpired(now: Date = Date()) async {
        guard isLoggedIn, accessTokenExpired(now: now) else { return }
        do {
            if let custom = proactiveRefresh { try await custom() } else { try await refreshToken() }
        } catch {
            Diag.log(.auth, "launchRefreshFailed", ["error": DiagnosticLog.describe(error)])
        }
    }

    /// Called before requests (APIClient.beforeRequest) and on foreground: if the token
    /// is due, refresh it in the background — the request goes on with the current
    /// token, which is still valid. Returns at once.
    func refreshAheadIfDue(now: Date = Date()) {
        let start: Bool = proactiveLock.withLock {
            guard !proactiveRefreshRunning, let at = _proactiveRefreshAt, now >= at else { return false }
            proactiveRefreshRunning = true
            return true
        }
        guard start else { return }
        Task { @MainActor [weak self] in
            guard let self else { return }
            var ok = false
            if self.isLoggedIn {
                do {
                    if let custom = self.proactiveRefresh { try await custom() } else { try await self.refreshToken() }
                    ok = true
                } catch is SessionChangedError {
                    // Another session now: it has its own schedule
                    ok = true
                } catch {
                    Diag.log(.auth, "refreshAheadFailed", ["error": DiagnosticLog.describe(error)])
                }
            }
            self.proactiveLock.withLock {
                self.proactiveRefreshRunning = false
                // Success set a new date (handleAuthResponse); failure tries again later
                if !ok, self.isLoggedIn {
                    self._proactiveRefreshAt = Date().addingTimeInterval(Double.random(in: Self.proactiveRetryDelay))
                } else if !self.isLoggedIn {
                    self._proactiveRefreshAt = nil
                }
            }
        }
    }

    /// Only a definitive answer from /refresh ends the session. Timeouts, 5xx and
    /// 429 must not log the user out (and discard queued SOS) in the middle of an
    /// emergency.
    static func refreshFailureIsDefinitive(_ error: Error) -> Bool {
        guard let api = error as? APIError else { return false }
        switch api {
        case .unauthorized, .forbidden: return true
        default: return false
        }
    }

    // MARK: - Dev Login (DEBUG only)

    /// Dev/test login bypass. Creates a fake session so the app is fully navigable.
    func devLogin(role: String = "guardian") {
        let response = AuthResponse(
            accessToken: "dev_token_\(UUID().uuidString)",
            refreshToken: "dev_refresh_\(UUID().uuidString)",
            userId: "dev_user_\(UUID().uuidString.prefix(8))",
            role: role,
            displayName: "开发测试"
        )
        handleAuthResponse(response)
    }

    // MARK: - Logout

    /// Runs first in `logout()`, while the session can still sign requests (unregistering
    /// this phone's lock-screen alert tokens)
    var willSignOut: (() -> Void)?

    func logout() {
        willSignOut?()
        // Captured first: the server keeps any registration made after this moment
        let signedOutAt = Date()
        cancelRestoreRetry()
        unregisterPushToken(signedOutAt: signedOutAt)
        sessionLock.withLock {
            // A refresh or 401 retry still on its way belongs to the session that ends here
            api.beginNewSession()
            keychain.deleteAll()
            api.setAccessToken(nil)
            scheduleProactiveRefresh(for: nil)
        }
        verificationID = nil
        verifiedIdToken = nil
        pendingAlipay = nil
        DispatchQueue.main.async { self.pendingIdentity = nil }
        defaults.removeObject(forKey: "currentUserId")
        state = .loggedOut

        // Reset biometric unlock state so gate re-appears on next login
        BiometricAuthManager.shared.resetUnlockState()

        // Sign out from Firebase too
        phoneAuth.signOut()
    }

    /// Best effort, never blocks sign-out: the request is built with the current access
    /// token before the session is cleared and sent in the background. If it fails, the
    /// server still moves the token when the next account registers it on this phone.
    /// `signedOutAt` lets the server ignore it if it arrives after a new sign-in has
    /// registered the phone again.
    private func unregisterPushToken(signedOutAt: Date) {
        guard persistsSession, isLoggedIn, let token = pushDeviceToken else { return }
        let sent = api.delete("/v1/device/token", body: DeviceTokenUnregisterRequest(token: token, signedOutAt: signedOutAt))
        Task {
            let ok = await sent.value
            // Never the token itself
            Diag.log(.push, "unregistered", ["ok": "\(ok)"])
        }
    }

    // MARK: - Private

    /// A sign-in (any method): a new session — a refresh of the previous one that
    /// answers later is dropped.
    private func handleAuthResponse(_ response: AuthResponse) {
        sessionLock.withLock {
            api.beginNewSession()
            storeSession(response)
        }
    }

    /// A refreshed token, applied only if no sign-out / sign-in happened since the
    /// refresh started and it is for the same account.
    /// - Returns: false when dropped.
    func applyRefreshed(_ response: AuthResponse, generation: Int, userId: String?) -> Bool {
        sessionLock.withLock {
            guard api.sessionGeneration == generation, userId == nil || response.userId == userId else { return false }
            storeSession(response)
            return true
        }
    }

    private func storeSession(_ response: AuthResponse) {
        keychain.save(response.accessToken, for: .accessToken)
        keychain.save(response.refreshToken, for: .refreshToken)
        keychain.save(response.userId, for: .userId)
        api.setAccessToken(response.accessToken)
        scheduleProactiveRefresh(for: response.accessToken)
        defaults.set(response.userId, forKey: "currentUserId")
        DispatchQueue.main.async {
            // Signed in from the screen a failed restore showed: stop re-reading
            self.cancelRestoreRetry()
            // A token refresh for the signed-in user is not a new login: publishing
            // `.loggedIn` again would re-run the whole login flow (onLoginComplete).
            if self.state == .loggedIn(userId: response.userId) { return }
            self.lastLoginRole = response.role
            self.state = .loggedIn(userId: response.userId)
        }
    }
}

// MARK: - Auth Errors

enum AuthError: LocalizedError {
    /// Only a wrong code counts toward the login lockout — never a network
    /// error, a busy server or an expired sign-in
    static func isWrongCode(_ error: Error) -> Bool {
        if case AuthError.invalidVerificationCode = error { return true }
        return false
    }

    case noVerificationID
    case firebaseNotConfigured
    case invalidVerificationCode
    case smsSendFailed(String)
    case tooManyRequests
    case regionNotEnabled
    case userNotFound

    var errorDescription: String? {
        let lang = LanguageManager.shared
        switch self {
        case .noVerificationID:
            return lang.localized("error.no.code")
        case .firebaseNotConfigured:
            return lang.localized("error.not.configured")
        case .invalidVerificationCode:
            return lang.localized("error.invalid.code")
        case .smsSendFailed(let detail):
            return "\(lang.localized("error.sms.failed"))\(detail)"
        case .tooManyRequests:
            return lang.localized("error.too.many")
        case .regionNotEnabled:
            return lang.localized("error.region")
        case .userNotFound:
            return lang.localized("error.user.not.found")
        }
    }
}

// MARK: - Phone Auth Provider Protocol

/// Abstraction over Firebase Phone Auth for testability.
protocol PhoneAuthProviding {
    /// Send OTP to phone number. Returns a verification ID.
    @MainActor func verifyPhoneNumber(_ phoneNumber: String) async throws -> String

    /// Verify OTP code with the verification ID. Returns Firebase idToken.
    func signIn(verificationID: String, verificationCode: String) async throws -> String

    /// Sign out from the auth provider.
    func signOut()
}

// MARK: - Firebase Phone Auth Provider

final class FirebasePhoneAuthProvider: PhoneAuthProviding {

    private var isFirebaseConfigured: Bool {
        FirebaseApp.app() != nil
    }

    @MainActor
    func verifyPhoneNumber(_ phoneNumber: String) async throws -> String {
        guard isFirebaseConfigured else {
            throw AuthError.firebaseNotConfigured
        }
        #if DEBUG
        print("[FirebaseAuth] verifyPhoneNumber called")
        #endif
        do {
            let verificationID = try await PhoneAuthProvider.provider().verifyPhoneNumber(
                phoneNumber,
                uiDelegate: nil
            )
            #if DEBUG
            print("[FirebaseAuth] verificationID received: \(verificationID.prefix(8))...")
            #endif
            return verificationID
        } catch {
            let nsError = error as NSError
            #if DEBUG
            print("[FirebaseAuth] verifyPhoneNumber FAILED: \(nsError.domain) \(nsError.code)")
            print("[FirebaseAuth]   \(nsError.userInfo)")
            #endif
            // Map Firebase error codes to friendly errors
            switch nsError.code {
            case 17010: // TOO_MANY_REQUESTS
                throw AuthError.tooManyRequests
            case 17006: // SMS region not enabled
                throw AuthError.regionNotEnabled
            default:
                let detail: String
                if let underlyingError = nsError.userInfo[NSUnderlyingErrorKey] as? NSError,
                   let body = underlyingError.userInfo["FIRAuthErrorUserInfoDeserializedResponseKey"] as? [String: Any],
                   let serverMsg = body["message"] as? String {
                    detail = serverMsg
                } else if let body = nsError.userInfo["FIRAuthErrorUserInfoDeserializedResponseKey"] as? [String: Any],
                          let serverMsg = body["message"] as? String {
                    detail = serverMsg
                } else {
                    detail = "\(nsError.domain) \(nsError.code): \(nsError.localizedDescription)"
                }
                throw AuthError.smsSendFailed(detail)
            }
        }
    }

    func signIn(verificationID: String, verificationCode: String) async throws -> String {
        guard isFirebaseConfigured else {
            throw AuthError.firebaseNotConfigured
        }
        let credential = PhoneAuthProvider.provider().credential(
            withVerificationID: verificationID,
            verificationCode: verificationCode
        )

        let result: AuthDataResult
        do {
            result = try await Auth.auth().signIn(with: credential)
        } catch let error as NSError where error.domain == AuthErrorDomain {
            // A wrong code is the only failure that counts toward the lockout
            switch AuthErrorCode(rawValue: error.code) {
            case .invalidVerificationCode: throw AuthError.invalidVerificationCode
            case .tooManyRequests: throw AuthError.tooManyRequests
            default: throw error
            }
        }
        let idToken = try await result.user.getIDToken()
        return idToken
    }

    func signOut() {
        guard isFirebaseConfigured else { return }
        try? Auth.auth().signOut()
    }
}

// MARK: - Request/Response Types

struct LoginWithTokenRequest: Codable {
    let idToken: String
}

struct SignupWithTokenRequest: Codable {
    let idToken: String
    let displayName: String
    let role: String
    let countryCode: String
    /// Version of the "your data is stored in the US" consent the user ticked
    var dataTransferConsent: String? = nil
}

struct RefreshRequest: Codable {
    let refreshToken: String
}

struct AuthResponse: Codable {
    let accessToken: String
    let refreshToken: String
    let userId: String
    let role: String?
    let displayName: String?
}

struct EmptyResponse: Codable {}
