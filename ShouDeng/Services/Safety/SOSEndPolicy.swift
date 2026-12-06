import Foundation
import LocalAuthentication
import UIKit

// MARK: - Ending an SOS that has been sent
//
// Someone who grabs the phone must not be able to quietly end an SOS. Ending one that
// has already gone out needs the phone's owner:
//  - Face ID / Touch ID, falling back to the device passcode (LocalAuthentication
//    .deviceOwnerAuthentication), or
//  - "Enter safe word instead": the person's SAFE WORD ends it — the same secret that
//    answers a guardian's "Are you safe?" (SafeCodewordStore, kept hashed); the DURESS
//    code typed in the same field makes the phone show exactly what a real end shows
//    while the SOS goes on and the family is told it may be coercion
//    (AppCoordinator.concealSOS → POST /v1/sos/resolve endedVia=duress), or
//  - on a phone with no passcode and no safe word: typing a confirmation word. Never
//    a single tap.
// After `maxFailures` failed attempts (wrong code, failed Face ID / passcode, wrong
// word) the SOS stays on and the guardians are alerted (POST /v1/sos/end-failed);
// past that each wrong code locks code entry for `lockoutSeconds`.
//
// NOT covered here on purpose: the 5-second countdown before an SOS is sent
// (AppCoordinator.cancelPendingSOS). Nothing has reached anyone yet, it exists for
// pocket presses and slips, and it has to stay a single fast tap.
//
// Every other way an SOS could end on this phone was checked: lock-screen / Live
// Activity buttons, widgets, Siri / Shortcuts / Action button intents, voice commands,
// notification actions and shoudeng:// links can only START an SOS (or cancel the
// countdown); none ends one. A guardian ends it from their own phone.

/// How the person ended their SOS: `endedVia` on POST /v1/sos/resolve.
/// `.safeCode` = the safe word (the wire name stays "safeCode").
enum SOSEndMethod: String, Codable, CaseIterable {
    case biometric, passcode, safeCode, duress, precancel, confirmation
}

/// What the end sheet asks for first.
enum SOSOwnerCheck: Equatable {
    /// Face ID / Touch ID / device passcode
    case deviceAuth
    /// The safe word (no passcode on this phone)
    case code
    /// No passcode and no safe word: type a confirmation word
    case typedConfirmation
}

enum SOSOwnerAuthResult: Equatable {
    case biometric
    case passcode
    /// Wrong face / finger / passcode: a failed attempt
    case failed
    /// The person backed out of the system sheet (not a failed attempt)
    case cancelled
    /// No passcode set on this phone
    case unavailable
}

/// The phone-owner check, injectable for tests.
protocol SOSOwnerAuthenticating {
    /// A passcode is set (so Face ID / Touch ID / passcode can be asked for)
    var canAuthenticate: Bool { get }
    func authenticate(reason: String, passcodeTitle: String) async -> SOSOwnerAuthResult
}

/// LocalAuthentication. Biometrics are asked first so we know which one it was; the
/// system's "Use passcode", a biometric lockout or no enrolled biometrics go on to the
/// device passcode (.deviceOwnerAuthentication).
struct DeviceOwnerAuthenticator: SOSOwnerAuthenticating {
    var canAuthenticate: Bool {
        LAContext().canEvaluatePolicy(.deviceOwnerAuthentication, error: nil)
    }

    func authenticate(reason: String, passcodeTitle: String) async -> SOSOwnerAuthResult {
        let context = LAContext()
        guard context.canEvaluatePolicy(.deviceOwnerAuthentication, error: nil) else { return .unavailable }
        if context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: nil) {
            context.localizedFallbackTitle = passcodeTitle
            do {
                try await context.evaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, localizedReason: reason)
                return .biometric
            } catch let error as LAError {
                switch error.code {
                case .userFallback, .biometryLockout, .biometryNotAvailable, .biometryNotEnrolled:
                    break   // on to the passcode
                case .userCancel, .systemCancel, .appCancel:
                    return .cancelled
                default:
                    return .failed
                }
            } catch {
                return .failed
            }
        }
        do {
            try await LAContext().evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason)
            return .passcode
        } catch let error as LAError {
            switch error.code {
            case .userCancel, .systemCancel, .appCancel: return .cancelled
            case .passcodeNotSet: return .unavailable
            default: return .failed
            }
        } catch {
            return .failed
        }
    }
}

/// The decision logic for ending a sent SOS: which check to ask for, what a code means,
/// and counting failures. One per SOS; the counters live in UserDefaults keyed by the
/// SOS, so closing and reopening the sheet (or the app) doesn't reset them.
final class SOSEndPolicy {
    static let maxFailures = 5
    static let lockoutSeconds: TimeInterval = 30

    enum Outcome: Equatable {
        /// Really end the SOS
        case end(SOSEndMethod)
        /// The duress code: look ended, keep the SOS going
        case conceal
        /// Wrong. `reportFailures`: tell the server (guardians are alerted at `maxFailures`)
        case rejected(reportFailures: Bool)
        /// The person backed out of Face ID / passcode
        case cancelled
        /// Too many wrong codes: wait until then
        case lockedOut(until: Date)
        /// Face ID / passcode can't be used here (no passcode): use the code or word
        case unavailable
    }

    let sosKey: String
    private let authenticator: SOSOwnerAuthenticating
    private let safeCodewordIsSet: Bool
    private let matchesSafeCodeword: (String) -> Bool
    private let duressCode: String?
    private let defaults: UserDefaults
    private let now: () -> Date
    static let storeKey = "sos_end_attempts"

    init(sosKey: String,
         authenticator: SOSOwnerAuthenticating,
         safeCodewordIsSet: Bool,
         matchesSafeCodeword: @escaping (String) -> Bool,
         duressCode: String?,
         defaults: UserDefaults = .standard,
         now: @escaping () -> Date = Date.init) {
        self.sosKey = sosKey
        self.authenticator = authenticator
        self.safeCodewordIsSet = safeCodewordIsSet
        self.matchesSafeCodeword = matchesSafeCodeword
        self.duressCode = duressCode.flatMap { $0.isEmpty ? nil : $0 }
        self.defaults = defaults
        self.now = now
    }

    // MARK: What to offer

    var primaryCheck: SOSOwnerCheck {
        if authenticator.canAuthenticate { return .deviceAuth }
        if safeCodewordIsSet { return .code }
        return .typedConfirmation
    }

    /// "Enter safe word instead" is shown (a safe word or a duress code is set)
    var offersCode: Bool { safeCodewordIsSet || duressCode != nil }

    // MARK: Checks

    func authenticate(reason: String, passcodeTitle: String) async -> Outcome {
        switch await authenticator.authenticate(reason: reason, passcodeTitle: passcodeTitle) {
        case .biometric: return succeeded(.biometric)
        case .passcode: return succeeded(.passcode)
        case .cancelled: return .cancelled
        case .unavailable: return .unavailable
        case .failed: return failed()
        }
    }

    func submitCode(_ entered: String) -> Outcome {
        let code = entered.trimmingCharacters(in: .whitespacesAndNewlines)
        // The duress code always "works", locked out or not: whoever forces the
        // person sees the SOS end, and the family is told. Compared the way the safety
        // check compares it (SafeCodewordStore.isDuressCode), so both treat input alike
        if SafeCodewordStore.isDuressCode(code, duressCode: duressCode) { return .conceal }
        if let until = lockedUntil, until > now() { return .lockedOut(until: until) }
        if safeCodewordIsSet, !code.isEmpty, matchesSafeCodeword(code) { return succeeded(.safeCode) }
        return failed()
    }

    /// No passcode and no safe word: the person types `expected` (any case / accents).
    func submitConfirmation(_ typed: String, expected: String) -> Outcome {
        if let until = lockedUntil, until > now() { return .lockedOut(until: until) }
        let fold: (String) -> String = {
            $0.trimmingCharacters(in: .whitespacesAndNewlines)
                .folding(options: [.caseInsensitive, .diacriticInsensitive, .widthInsensitive], locale: nil)
        }
        guard !expected.isEmpty, fold(typed) == fold(expected) else { return failed() }
        return succeeded(.confirmation)
    }

    // MARK: Failures

    private struct Record: Codable {
        var sos: String
        var failures: Int
        var lockedUntil: Date?
    }

    private var record: Record {
        get {
            guard let data = defaults.data(forKey: Self.storeKey),
                  let r = try? JSONDecoder().decode(Record.self, from: data), r.sos == sosKey
            else { return Record(sos: sosKey, failures: 0, lockedUntil: nil) }
            return r
        }
        set { defaults.set(try? JSONEncoder().encode(newValue), forKey: Self.storeKey) }
    }

    var failures: Int { record.failures }
    var lockedUntil: Date? { record.lockedUntil }

    private func failed() -> Outcome {
        var r = record
        r.failures += 1
        if r.failures >= Self.maxFailures {
            r.lockedUntil = now().addingTimeInterval(Self.lockoutSeconds)
        }
        record = r
        return .rejected(reportFailures: r.failures >= Self.maxFailures)
    }

    private func succeeded(_ method: SOSEndMethod) -> Outcome {
        defaults.removeObject(forKey: Self.storeKey)
        return .end(method)
    }

    /// Compares without stopping at the first different character.
    static func same(_ a: String, _ b: String) -> Bool {
        let x = Array(a.utf8), y = Array(b.utf8)
        guard x.count == y.count else { return false }
        var diff: UInt8 = 0
        for i in x.indices { diff |= x[i] ^ y[i] }
        return diff == 0
    }
}

// MARK: - AppCoordinator glue

extension AppCoordinator {
    /// The end-SOS checks for the SOS on screen (nil when there is none).
    func makeSOSEndPolicy(authenticator: SOSOwnerAuthenticating = DeviceOwnerAuthenticator()) -> SOSEndPolicy? {
        guard let sos = activeSOSEvent else { return nil }
        // Read once: a safe word set after the SOS started never ends it (Settings
        // refuses that too)
        let storedCodeword = SafeCodewordStore.stored
        return SOSEndPolicy(
            sosKey: sos.clientSOSId ?? sos.id,
            authenticator: authenticator,
            safeCodewordIsSet: storedCodeword != nil,
            matchesSafeCodeword: { input in
                storedCodeword.map { SafeCodewordStore.matches(input, stored: $0) } ?? false
            },
            duressCode: KeychainHelper.shared.read(.duressCode)
        )
    }

    /// Failed attempts to end the SOS: the server records them and alerts the guardians
    /// once at SOSEndPolicy.maxFailures. Queued, so it goes out after a reconnect too.
    func reportSOSEndFailures(_ attempts: Int) {
        guard !isDemo, let sos = activeSOSEvent else { return }
        Diag.log(.sos, "endFailed", ["sos": Self.shortId(sos.id), "attempts": "\(attempts)"])
        apiClient.postQueued("/v1/sos/end-failed", body: SOSEndFailedRequest(sosEventId: sos.id, attempts: attempts))
    }

    /// An SOS is running AND looks like one (a duress-concealed SOS must look ended)
    var isSOSVisiblyActive: Bool { activeSOSEvent != nil && !sosConcealed }
}

struct SOSEndFailedRequest: Codable {
    let sosEventId: String
    let attempts: Int
}
