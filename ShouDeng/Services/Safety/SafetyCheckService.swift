import Foundation
import CommonCrypto
import CoreLocation
import LocalAuthentication

// MARK: - Safety Check (确认平安)
//
// Against "virtual kidnapping": scammers call parents in China saying their child
// abroad has been kidnapped (often after talking the child into going silent). A
// guardian taps "Are you safe?"; the person answers on their own phone with their
// SAFE CODEWORD ("safe word"), set up in advance in Settings (next to the duress code).
// It is the person's only safe secret: the same word also ends a sent SOS
// (SOSEndPolicy, "Enter safe word instead").
//
// Like the duress code, the codeword is checked on this phone and never sent: the
// server only gets the outcome (codeword / device / duress / wrong) — backend
// services/safetyCheck.ts. The duress code typed into the same field looks exactly
// like a real answer here ("Sent"), while the silent duress SOS starts
// (AppCoordinator.triggerSOS(.duressPassword), the same path the disguise
// calculator uses) and every guardian is told.

// MARK: - Codeword store

/// The safe codeword, kept on this phone only as a salted PBKDF2-SHA256 hash in the
/// Keychain (com.shoudeng.prefs, this-device-only, no backup; wiped with the account).
enum SafeCodewordStore {
    static let account = "safe_codeword_v1"
    static let minLength = 3
    static let rounds: UInt32 = 100_000

    enum SetupError: Error, Equatable { case tooShort, mismatch, sameAsDuressCode }

    /// Case, width and surrounding / repeated spaces don't matter ("Blue  Tulip " = "blue tulip").
    static func normalize(_ s: String) -> String {
        s.precomposedStringWithCompatibilityMapping
            .lowercased()
            .split(whereSeparator: { $0.isWhitespace })
            .joined(separator: " ")
    }

    static func hash(_ word: String, salt: Data, rounds: UInt32 = rounds) -> Data {
        let password = Array(normalize(word).utf8).map { Int8(bitPattern: $0) }
        var out = [UInt8](repeating: 0, count: 32)
        let saltBytes = [UInt8](salt)
        _ = CCKeyDerivationPBKDF(CCPBKDFAlgorithm(kCCPBKDF2), password, password.count,
                                 saltBytes, saltBytes.count, CCPseudoRandomAlgorithm(kCCPRFHmacAlgSHA256),
                                 rounds, &out, out.count)
        return Data(out)
    }

    /// "v1:<salt>:<hash>" (base64)
    static func encode(_ word: String, salt: Data = randomSalt()) -> String {
        "v1:\(salt.base64EncodedString()):\(hash(word, salt: salt).base64EncodedString())"
    }

    static func matches(_ input: String, stored: String) -> Bool {
        let parts = stored.split(separator: ":")
        guard parts.count == 3, parts[0] == "v1",
              let salt = Data(base64Encoded: String(parts[1])),
              let expected = Data(base64Encoded: String(parts[2])) else { return false }
        let actual = hash(input, salt: salt)
        // Constant time
        guard actual.count == expected.count else { return false }
        return zip(actual, expected).reduce(UInt8(0)) { $0 | ($1.0 ^ $1.1) } == 0
    }

    static func randomSalt() -> Data {
        var bytes = [UInt8](repeating: 0, count: 16)
        _ = SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes)
        return Data(bytes)
    }

    /// What was typed is the duress code: exactly, or the way codewords are compared
    /// (case / width / spacing). Shared by the safety check and ending an SOS.
    static func isDuressCode(_ input: String, duressCode: String?) -> Bool {
        let typed = input.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !typed.isEmpty,
              let duress = duressCode?.trimmingCharacters(in: .whitespacesAndNewlines), !duress.isEmpty
        else { return false }
        return SOSEndPolicy.same(typed, duress) || SOSEndPolicy.same(normalize(typed), normalize(duress))
    }

    /// Checks a new codeword; nil = fine.
    static func validate(_ word: String, confirm: String, duressCode: String?) -> SetupError? {
        let n = normalize(word)
        guard n.count >= minLength else { return .tooShort }
        guard n == normalize(confirm) else { return .mismatch }
        if let duress = duressCode?.trimmingCharacters(in: .whitespacesAndNewlines), !duress.isEmpty,
           n == normalize(duress) { return .sameAsDuressCode }
        return nil
    }

    /// An empty value also counts as removed
    static var stored: String? { KeychainHelper.shared.read(account).flatMap { $0.isEmpty ? nil : $0 } }
    static var isSet: Bool { stored != nil }
    static func save(_ word: String) { KeychainHelper.shared.save(account, value: encode(word)) }
    static func remove() { KeychainHelper.shared.delete(account) }

    /// Matches the codeword saved on this phone (false when none is set).
    static func matches(_ input: String) -> Bool {
        stored.map { matches(input, stored: $0) } ?? false
    }

    /// Setting, changing or removing the codeword is refused while an SOS is on or a
    /// safety check waits for an answer: whoever holds the phone could otherwise set
    /// one and then end the SOS / "confirm safe" with it.
    @MainActor
    static func isLocked(activeSOS: Bool, safetyCheck: SafetyCheckService? = nil) -> Bool {
        activeSOS || !(safetyCheck ?? .shared).pending.isEmpty
    }
}

// MARK: - Answer state machine (pure, unit-tested)

enum SafetyCheckOutcome: String, Codable { case codeword, device, duress, wrong }

/// What the person typed, decided on the phone. The duress code wins over the codeword.
enum SafetyCheckVerdict: Equatable { case codeword, duress, wrong, empty }

struct SafetyCheckAnswerMachine: Equatable {
    enum Phase: Equatable {
        /// Waiting for the codeword (or Face ID when none is set)
        case answering
        /// "Sent" — the SAME for a real answer and the duress code
        case sent
        /// Three wrong codewords: the guardian is told it failed
        case locked
        /// The check closed (too late, or gone)
        case closed
    }

    static let maxTries = 3
    private(set) var phase: Phase = .answering
    private(set) var triesLeft: Int
    /// The last attempt was a wrong codeword (show "not your safe word")
    private(set) var lastWasWrong = false
    /// A codeword is set on this phone: Face ID alone doesn't count then
    let hasCodeword: Bool

    init(hasCodeword: Bool, triesLeft: Int = SafetyCheckAnswerMachine.maxTries) {
        self.hasCodeword = hasCodeword
        self.triesLeft = max(0, min(triesLeft, Self.maxTries))
        if self.triesLeft == 0 { phase = .locked }
    }

    static func verdict(for input: String, storedCodeword: String?, duressCode: String?) -> SafetyCheckVerdict {
        let typed = input.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !typed.isEmpty else { return .empty }
        if SafeCodewordStore.isDuressCode(typed, duressCode: duressCode) { return .duress }
        if let storedCodeword, SafeCodewordStore.matches(typed, stored: storedCodeword) { return .codeword }
        return .wrong
    }

    /// The outcome to send for what was typed (nil: nothing to send).
    mutating func submit(_ verdict: SafetyCheckVerdict) -> SafetyCheckOutcome? {
        // The duress code always goes through, even after the check locked or closed
        if verdict == .duress {
            phase = .sent
            lastWasWrong = false
            return .duress
        }
        guard phase == .answering else { return nil }
        switch verdict {
        case .empty, .duress:
            return nil
        case .codeword:
            phase = .sent
            lastWasWrong = false
            return .codeword
        case .wrong:
            triesLeft = max(0, triesLeft - 1)
            lastWasWrong = true
            if triesLeft == 0 { phase = .locked }
            return .wrong
        }
    }

    /// Face ID / passcode passed: only when no codeword is set on this phone.
    mutating func confirmedWithDevice() -> SafetyCheckOutcome? {
        guard phase == .answering, !hasCodeword else { return nil }
        phase = .sent
        return .device
    }

    /// The server's count of wrong answers wins (another phone, a retry).
    mutating func serverCounted(triesLeft: Int, locked: Bool) {
        guard phase == .answering || phase == .locked else { return }
        self.triesLeft = max(0, min(self.triesLeft, triesLeft))
        if locked || self.triesLeft == 0 { phase = .locked }
    }

    mutating func checkClosed() {
        if phase == .answering { phase = .closed }
    }
}

// MARK: - API models

/// A check as the person sees it (never the guardian's status).
struct SafetyCheckIncoming: Codable, Identifiable, Equatable {
    let id: String
    let state: String
    let guardianName: String?
    let createdAt: Date?
    let dueAt: Date?
    let triesLeft: Int
}

/// A check as a guardian sees it.
struct SafetyCheckStatus: Codable, Identifiable, Equatable {
    struct Place: Codable, Equatable {
        let latitude: Double
        let longitude: Double
        let at: Date?
        let source: String
    }
    let id: String
    let personId: String
    let status: String
    let proactive: Bool
    let requestedByMe: Bool
    let windowMinutes: Int?
    let createdAt: Date?
    let dueAt: Date?
    let respondedAt: Date?
    let wrongAttempts: Int
    let escalatedAt: Date?
    let sosEventId: String?
    let location: Place?

    var isPending: Bool { status == "pending" }
    var isOverdue: Bool { status == "no_response" || status == "failed" }
}

struct SafetyCheckAnswerBody: Encodable {
    let outcome: SafetyCheckOutcome
    var clientSOSId: String?
    var latitude: Double?
    var longitude: Double?
}

struct SafetyCheckAnswerResponse: Decodable {
    let received: Bool
    let triesLeft: Int?
    let locked: Bool?
}

// MARK: - Service

@MainActor
final class SafetyCheckService: ObservableObject {
    static let shared = SafetyCheckService()

    /// Checks waiting for my answer (the banner)
    @Published private(set) var pending: [SafetyCheckIncoming] = []
    /// The answer sheet: a check, or the unprompted "I'm safe"
    @Published var sheet: SafetyCheckSheetRequest?

    private weak var coordinator: AppCoordinator?
    private var lastRefresh: Date?
    /// Answered here: never shown again even if a refresh races the answer
    private var answered = Set<String>()

    func attach(_ coordinator: AppCoordinator) { self.coordinator = coordinator }

    private var api: APIClient? {
        guard let coordinator, !coordinator.isDemo, case .loggedIn = coordinator.authState else { return nil }
        return coordinator.apiClient
    }

    // MARK: Person

    func refreshPending(force: Bool = false) async {
        guard let api else { return }
        if !force, let last = lastRefresh, Date().timeIntervalSince(last) < 20 { return }
        lastRefresh = Date()
        struct Pending: Decodable { let checks: [SafetyCheckIncoming] }
        guard let r: Pending = try? await api.get("/v1/safety-check/pending") else { return }
        pending = r.checks.filter { !answered.contains($0.id) }
    }

    /// A safety-check push arrived (shown in front, tapped, or a background wake).
    func handlePush(_ userInfo: [AnyHashable: Any], opened: Bool) {
        guard (userInfo["action"] as? String) == "safety_check_request",
              let id = userInfo["check_id"] as? String, !id.isEmpty else { return }
        Task {
            await refreshPending(force: true)
            if opened { open(checkId: id) }
        }
    }

    func open(checkId: String) {
        guard let check = pending.first(where: { $0.id == checkId }) else { return }
        sheet = .check(check)
    }

    func openProactive() { sheet = .proactive }

    /// Sends an answer. Codeword / device / duress go through the offline queue (a
    /// critical item: retried until delivered), so the screen can say "Sent" at once —
    /// the same for a real answer and the duress code.
    func send(_ outcome: SafetyCheckOutcome, checkId: String?) async -> SafetyCheckAnswerResponse? {
        // A wrong word in the unprompted "I'm safe" is only counted on this phone
        if outcome == .wrong && checkId == nil { return nil }
        var body = SafetyCheckAnswerBody(outcome: outcome)
        if let fix = coordinator?.locationManager.bestAvailableLocation?.coordinate {
            body.latitude = fix.latitude
            body.longitude = fix.longitude
        }
        if outcome == .duress {
            let sosId = UUID().uuidString
            body.clientSOSId = sosId
            // The silent duress SOS: nothing on this screen or the lock screen changes
            coordinator?.triggerSOS(method: .duressPassword, clientSOSId: sosId)
        }
        if let checkId, outcome != .wrong {
            answered.insert(checkId)
            pending.removeAll { $0.id == checkId }
        }
        guard let api else { return nil }
        let path = checkId.map { "/v1/safety-check/\($0)/respond" }
        if outcome == .wrong, let checkId {
            return try? await api.post("/v1/safety-check/\(checkId)/respond", body: body)
        }
        if let path {
            api.postQueued(path, body: body)
        } else {
            api.postQueued("/v1/safety-check/proactive", body: body)
        }
        return SafetyCheckAnswerResponse(received: true, triesLeft: nil, locked: nil)
    }

    /// Face ID / passcode (when no codeword is set). A phone without a passcode passes.
    static func confirmWithDevice(reason: String) async -> Bool {
        let context = LAContext()
        var error: NSError?
        guard context.canEvaluatePolicy(.deviceOwnerAuthentication, error: &error) else { return true }
        return (try? await context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason)) ?? false
    }

    // MARK: Guardian

    struct CreateResult: Decodable {
        let created: Bool
        let pushed: Bool
        let check: SafetyCheckStatus
    }

    enum AskError: Error, Equatable { case rateLimited, notLinked, demo, failed }

    func ask(personId: String, windowMinutes: Int) async -> Result<SafetyCheckStatus, AskError> {
        if ExploreMode.blocks("safetyCheck") { return .failure(.demo) }
        guard let api else { return .failure(.failed) }
        struct Body: Encodable { let personId: String; let windowMinutes: Int }
        do {
            let r: CreateResult = try await api.post("/v1/safety-check", body: Body(personId: personId, windowMinutes: windowMinutes))
            return .success(r.check)
        } catch APIError.rateLimited {
            return .failure(.rateLimited)
        } catch APIError.forbidden {
            return .failure(.notLinked)
        } catch {
            return .failure(.failed)
        }
    }

    func latest(personId: String) async -> SafetyCheckStatus?? {
        guard let api, let encoded = personId.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) else { return nil }
        struct Latest: Decodable { let check: SafetyCheckStatus? }
        guard let r: Latest = try? await api.get("/v1/safety-check/latest?personId=\(encoded)") else { return nil }
        return .some(r.check)
    }

    struct EscalateResult: Decodable {
        let escalated: Bool
        let alreadyEscalated: Bool
        let otherGuardians: Int
    }

    func escalate(checkId: String) async -> EscalateResult? {
        guard let api else { return nil }
        struct Empty: Encodable {}
        return try? await api.post("/v1/safety-check/\(checkId)/escalate", body: Empty())
    }
}

enum SafetyCheckSheetRequest: Identifiable, Equatable {
    case check(SafetyCheckIncoming)
    case proactive

    var id: String {
        switch self {
        case .check(let c): return c.id
        case .proactive: return "proactive"
        }
    }
}
