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
// past that each wrong code locks code entry, longer each time (30 s, 60 s, 120 s…
// up to 15 min). The lockout runs on the phone's uptime clock, not the date and
// time in Settings (which whoever holds the phone can change); the duress code still
// "works" during it.
// A safe word set or changed in the last 24 h never ends an SOS (Face ID / passcode
// or the typed word instead): whoever holds the phone may have just set it.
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
/// `.deviceAuth` = Face ID or the passcode after the person tapped "Use passcode" in
/// the Face ID sheet: the system may offer either there, and doesn't say which.
enum SOSEndMethod: String, Codable, CaseIterable {
    case biometric, passcode, deviceAuth, safeCode, duress, precancel, confirmation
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
    /// Face ID / Touch ID (the biometrics-only policy passed)
    case biometric
    /// The passcode (biometry unavailable or locked out: the system only asked for it)
    case passcode
    /// Face ID or passcode, can't tell which (after "Use passcode")
    case deviceAuth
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

/// LocalAuthentication. Biometrics are asked first (.deviceOwnerAuthenticationWithBiometrics)
/// so a pass there is known to be Face ID / Touch ID. "Use passcode" goes on to
/// .deviceOwnerAuthentication in the SAME context (biometry was already tried in it, so
/// it doesn't start over with a fresh Face ID scan); what passes there is recorded as
/// `deviceAuth`, because the system may still offer either. Only when biometry can't
/// be used at all (none enrolled, locked out) is the result known to be the passcode.
struct DeviceOwnerAuthenticator: SOSOwnerAuthenticating {
    var canAuthenticate: Bool {
        LAContext().canEvaluatePolicy(.deviceOwnerAuthentication, error: nil)
    }

    func authenticate(reason: String, passcodeTitle: String) async -> SOSOwnerAuthResult {
        let context = LAContext()
        guard context.canEvaluatePolicy(.deviceOwnerAuthentication, error: nil) else { return .unavailable }
        var passcodeOnly = true
        if context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: nil) {
            context.localizedFallbackTitle = passcodeTitle
            do {
                try await context.evaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, localizedReason: reason)
                return .biometric
            } catch let error as LAError {
                switch error.code {
                case .userFallback:
                    passcodeOnly = false   // the person chose the passcode; the sheet may offer both
                case .biometryLockout, .biometryNotAvailable, .biometryNotEnrolled:
                    break                  // biometry is out: only the passcode is asked for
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
            try await context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason)
            return passcodeOnly ? .passcode : .deviceAuth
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
    /// The first lockout; each later failure doubles it, up to `maxLockoutSeconds`
    static let lockoutSeconds: TimeInterval = 30
    static let maxLockoutSeconds: TimeInterval = 15 * 60
    /// A safe word set or changed this recently doesn't end an SOS
    static let recentSafeWordSeconds: TimeInterval = 24 * 3600

    /// How long code entry is locked after `failures` failed attempts (0 below the limit)
    static func lockout(afterFailures failures: Int) -> TimeInterval {
        guard failures >= maxFailures else { return 0 }
        let doublings = min(failures - maxFailures, 10)
        return min(lockoutSeconds * pow(2, Double(doublings)), maxLockoutSeconds)
    }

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
    private let storeKey: String
    /// Seconds since the phone booted (monotonic: changing the date doesn't move it)
    private let uptime: () -> TimeInterval
    /// Wall clock, only to show when a lockout ends
    private let now: () -> Date
    static let storeKey = "sos_end_attempts"

    init(sosKey: String,
         authenticator: SOSOwnerAuthenticating,
         safeCodewordIsSet: Bool,
         matchesSafeCodeword: @escaping (String) -> Bool,
         duressCode: String?,
         defaults: UserDefaults = .standard,
         storeKey: String = SOSEndPolicy.storeKey,
         uptime: @escaping () -> TimeInterval = { ProcessInfo.processInfo.systemUptime },
         now: @escaping () -> Date = Date.init) {
        self.sosKey = sosKey
        self.authenticator = authenticator
        self.safeCodewordIsSet = safeCodewordIsSet
        self.matchesSafeCodeword = matchesSafeCodeword
        self.duressCode = duressCode.flatMap { $0.isEmpty ? nil : $0 }
        self.defaults = defaults
        self.storeKey = storeKey
        self.uptime = uptime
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
        case .deviceAuth: return succeeded(.deviceAuth)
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
        if let until = lockedUntil { return .lockedOut(until: until) }
        if safeCodewordIsSet, !code.isEmpty, matchesSafeCodeword(code) { return succeeded(.safeCode) }
        return failed()
    }

    /// No passcode and no safe word: the person types `expected` (any case / accents).
    func submitConfirmation(_ typed: String, expected: String) -> Outcome {
        if let until = lockedUntil { return .lockedOut(until: until) }
        let fold: (String) -> String = {
            $0.trimmingCharacters(in: .whitespacesAndNewlines)
                .folding(options: [.caseInsensitive, .diacriticInsensitive, .widthInsensitive], locale: nil)
        }
        guard !expected.isEmpty, fold(typed) == fold(expected) else { return failed() }
        return succeeded(.confirmation)
    }

    // MARK: Failures

    /// `lockStart` is in uptime seconds. An older record's wall-clock `lockedUntil` is
    /// ignored on purpose.
    private struct Record: Codable {
        var sos: String
        var failures: Int
        var lockStart: TimeInterval?
        var lockFor: TimeInterval?
    }

    private var record: Record {
        get {
            guard let data = defaults.data(forKey: storeKey),
                  let r = try? JSONDecoder().decode(Record.self, from: data), r.sos == sosKey
            else { return Record(sos: sosKey, failures: 0) }
            return r
        }
        set { defaults.set(try? JSONEncoder().encode(newValue), forKey: storeKey) }
    }

    var failures: Int { record.failures }

    /// Seconds of lockout left. Uptime restarts at a reboot: then the lockout counts
    /// from the boot (a restart never shortens it by more than the restart took).
    var lockRemaining: TimeInterval {
        let r = record
        guard let start = r.lockStart, let length = r.lockFor else { return 0 }
        let t = uptime()
        let elapsed = t >= start ? t - start : t
        return max(0, length - elapsed)
    }

    /// When code entry opens again (nil = not locked)
    var lockedUntil: Date? {
        let left = lockRemaining
        return left > 0 ? now().addingTimeInterval(left) : nil
    }

    private func failed() -> Outcome {
        var r = record
        r.failures += 1
        if r.failures >= Self.maxFailures {
            r.lockStart = uptime()
            r.lockFor = Self.lockout(afterFailures: r.failures)
        }
        record = r
        return .rejected(reportFailures: r.failures >= Self.maxFailures)
    }

    private func succeeded(_ method: SOSEndMethod) -> Outcome {
        defaults.removeObject(forKey: storeKey)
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
    /// Explore Mode never reads the person's real safe word or duress code: the sample
    /// family has none (its end sheet passes on Face ID / passcode, EndSOSSheet).
    func makeSOSEndPolicy(authenticator: SOSOwnerAuthenticating = DeviceOwnerAuthenticator(),
                          now: Date = Date()) -> SOSEndPolicy? {
        guard let sos = activeSOSEvent else { return nil }
        #if DEBUG
        // UI tests (`-uitest`): the demo with a safe word and duress code given at launch
        if isDemo, let policy = UITestHooks.endPolicy(sos: sos, defaults: defaults) { return policy }
        #endif
        if isDemo {
            return SOSEndPolicy(sosKey: "demo-" + (sos.clientSOSId ?? sos.id), authenticator: authenticator,
                                safeCodewordIsSet: false, matchesSafeCodeword: { _ in false },
                                duressCode: nil, defaults: defaults)
        }
        // Read once: a safe word set after the SOS started never ends it (Settings
        // refuses that too). One set or changed in the last 24 h doesn't either: whoever
        // holds the phone may have set it — Face ID / passcode (or the typed word) then.
        let storedCodeword = SafeCodewordStore.stored
        let usable = storedCodeword != nil && !SafeCodewordStore.changedRecently(now: now)
        return SOSEndPolicy(
            sosKey: sos.clientSOSId ?? sos.id,
            authenticator: authenticator,
            safeCodewordIsSet: usable,
            matchesSafeCodeword: { input in
                guard usable else { return false }
                return storedCodeword.map { SafeCodewordStore.matches(input, stored: $0) } ?? false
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

    /// An SOS is running AND looks like one on this phone. Not: one "ended" with the
    /// duress code (`sosConcealed`), a silent one from the lock screen (`sosCardSilent`)
    /// or a duress SOS (disguise calculator, the duress code in "Are you safe?").
    /// EVERY surface that shows the SOS (status bar, widgets, lock-screen card, SOS
    /// screen, rider panel, recording rows, refusals' wording) goes by this.
    var isSOSVisiblyActive: Bool {
        guard let sos = activeSOSEvent else { return false }
        return !sosConcealed && !sosCardSilent && !sos.triggerMethod.isSilent
    }

    /// An SOS is running that this phone must not show (see `isSOSVisiblyActive`)
    var isSOSHidden: Bool { activeSOSEvent != nil && !isSOSVisiblyActive }
}

struct SOSEndFailedRequest: Codable {
    let sosEventId: String
    let attempts: Int
}

// MARK: - Owner check before touching the safe word or the duress code

/// Setting, changing or removing the safe word, and opening the duress-code settings,
/// need the phone's owner — whoever holds an unlocked phone must not be able to pick a
/// safe word (then "end" the SOS / "confirm safe" with it) or read the duress setup:
///  - Face ID / Touch ID / passcode, or
///  - on a phone with no passcode: the CURRENT safe word, or, before one is set, typing
///    the confirmation word.
/// The same decision logic as ending an SOS (SOSEndPolicy) with its own failure
/// counter and lockout; the duress code means nothing here (it is just wrong).
enum OwnerCheck {
    static let storeKey = "owner_check_attempts"

    static func makePolicy(authenticator: SOSOwnerAuthenticating = DeviceOwnerAuthenticator(),
                           storedSafeWord: String? = SafeCodewordStore.stored,
                           defaults: UserDefaults = .standard,
                           uptime: @escaping () -> TimeInterval = { ProcessInfo.processInfo.systemUptime }) -> SOSEndPolicy {
        SOSEndPolicy(sosKey: "settings", authenticator: authenticator,
                     safeCodewordIsSet: storedSafeWord != nil,
                     matchesSafeCodeword: { input in storedSafeWord.map { SafeCodewordStore.matches(input, stored: $0) } ?? false },
                     duressCode: nil, defaults: defaults, storeKey: storeKey, uptime: uptime)
    }

    /// The outcome proves the owner is here
    static func passed(_ outcome: SOSEndPolicy.Outcome) -> Bool {
        if case .end = outcome { return true }
        return false
    }
}

// MARK: - A hidden SOS revealed by a visible press

extension AppCoordinator {
    private static let shownSinceKey = "sos_shown_since"

    /// When a hidden SOS was brought on screen by a visible press (nil: never — the
    /// SOS shows from its real start). Kept across launches like `sosConcealed`.
    var sosShownSince: Date? {
        get { UserDefaults.standard.object(forKey: Self.shownSinceKey) as? Date }
        set { UserDefaults.standard.set(newValue, forKey: Self.shownSinceKey) }
    }

    /// When the SOS on screen started, as this phone shows it
    var sosDisplayStart: Date? {
        guard let sos = activeSOSEvent else { return nil }
        return sosShownSince ?? sos.triggeredAt
    }

    /// What the server reports for my SOS, as this phone may show it: nothing while it
    /// is hidden; after a reveal, nothing from before the visible press (who took it
    /// over, crew answers, a route shared earlier) and times counted from the press.
    var visibleOwnSOSStatus: SOSStatus? {
        guard isSOSVisiblyActive, let status = ownSOSStatus else { return nil }
        guard let since = sosShownSince else { return status }
        return status.shownAsNew(since: since)
    }

    /// Key for "once per SOS" things on screen (the follow-up call / text): a revealed
    /// SOS counts as a new one there too
    var sosOnScreenKey: String? {
        guard let sos = activeSOSEvent else { return nil }
        return sosShownSince.map { "\(sos.id)@\(Int($0.timeIntervalSince1970))" } ?? sos.id
    }

    /// A visible SOS press while an SOS runs hidden (duress "end", silent or duress
    /// SOS). The press already had its countdown (requestSOS); from here it must look
    /// like a brand-new SOS — the SOS screen and lock-screen card from now, an empty
    /// path, no earlier status or names — while it stays the SAME SOS on the server,
    /// whose escalation never stopped (nothing new is sent; guardians already have it).
    func revealHiddenSOSAsNew(method: SOSTriggerMethod, at now: Date = Date()) {
        guard let sos = activeSOSEvent, isSOSHidden else { return }
        Diag.log(.sos, "revealed", ["sos": Self.shortId(sos.id), "method": method.rawValue])
        sosShownSince = now
        sosConcealed = false
        sosCardSilent = false
        sosLocalTrail = locationManager.bestAvailableLocation.map { [$0.coordinate] } ?? []
        isSOSScreenPresented = true
        if !isDemo || isRiderMode { showSOSOnCard(method: method, startedAt: now) }
        if !isDemo { locationManager.setSOSIndicatorHidden(false) }
        syncWidgetState()
        addTimelineEntry(type: .sosTriggered, description: String(format: LanguageManager.shared.localized("timeline.sosTriggered"),
                                                                         LanguageManager.shared.localized("sos.method.\(method.rawValue)")))
    }

    /// A visible press while an SOS runs: show it — a hidden one as a new one
    func presentRunningSOS(method: SOSTriggerMethod) {
        if isSOSHidden { revealHiddenSOSAsNew(method: method) } else { isSOSScreenPresented = true }
    }

    /// Resolve for an SOS that was ended while its trigger was still on its way: says
    /// how it was ended, like the first resolve did
    static func lateResolveRequest(serverId: String, userId: String, endedVia: SOSEndMethod?) -> SOSResolveRequest {
        SOSResolveRequest(sosEventId: serverId, resolvedBy: userId, resolution: .protectedCancelled, endedVia: endedVia?.rawValue)
    }
}

extension SOSStatus {
    /// This status as a brand-new SOS started at `since` would show it: nothing that
    /// happened before (an acknowledgement, crew answers, a shared route, trail points)
    /// and the elapsed time counted from `since`.
    func shownAsNew(since: Date, now: Date = Date()) -> SOSStatus {
        let iso = ISO8601DateFormatter()
        let isoFrac = ISO8601DateFormatter()
        isoFrac.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        func after(_ s: String?) -> Bool {
            guard let s, let d = isoFrac.date(from: s) ?? iso.date(from: s) else { return false }
            return d >= since
        }
        let ackAfter = acknowledgedAt.map { $0 >= since } ?? false
        var out = SOSStatus(
            sosEventId: sosEventId, protectedPersonId: protectedPersonId, personName: personName,
            triggeredAt: since, triggerMethod: triggerMethod, latitude: latitude, longitude: longitude,
            batteryLevel: batteryLevel,
            escalationState: ackAfter || escalationState != .frozen ? escalationState : .hop1_notified,
            nextStep: nextStep, nextStepAt: nextStepAt, guardiansNotified: guardiansNotified,
            callsPlaced: callsPlaced, shareLinkSent: shareLinkSent, noGuardians: noGuardians,
            emergencyContactsNotified: emergencyContactsNotified,
            acknowledgedBy: ackAfter ? acknowledgedBy : nil,
            acknowledgedByName: ackAfter ? acknowledgedByName : nil,
            acknowledgedAt: ackAfter ? acknowledgedAt : nil,
            elapsedSeconds: max(0, Int(now.timeIntervalSince(since))))
        out.notifiedGuardianIds = notifiedGuardianIds
        out.locationUpdatedAt = locationUpdatedAt
        out.trail = trail?.filter { after($0.at) }
        out.route = route.flatMap { after($0.sharedAt) ? $0 : nil }
        out.lastVehicleExit = lastVehicleExit
        out.crewNotified = crewNotified
        out.crewResponses = crewResponses?.filter { r in r.at.map { $0 >= since } ?? false }
        return out
    }
}
