import Foundation
import CryptoKit

// MARK: - Network resilience: backoff, Retry-After, circuit breaker, request classes
//
// What keeps a few hundred thousand phones from hammering a struggling backend in
// step (audit 2026-12-05, section F):
//   - every retry waits an exponentially growing, randomised time (full jitter);
//   - a server's Retry-After is honoured;
//   - after repeated server-wide failures (5xx other than 503, upload timeouts),
//     non-critical traffic pauses for 30–120 s, and a flush is due when it ends;
//   - SOS, safety answers (check-in, timers, crew) and sign-in never wait on any of
//     this, nor do location reports made during an SOS.

/// Which requests may be held back. SOS (and what belongs to an SOS), other safety
/// answers (check-in, timers, crew answers, arrival) and auth always go.
enum RequestPolicy {

    /// Never delayed, coalesced, dropped or paused by the breaker.
    static let criticalPrefixes = [
        "/v1/sos/", "/v1/auth/", "/v1/guardian/sos/", "/v1/crew/alerts",
        "/v1/silent-alarm/", "/v1/safety-events/", "/v1/voice-call",
        "/v1/safety-timer", "/v1/home-timer",
        // "I'm OK" answers and arrival: a held one is a false "missing" / overdue alert
        "/v1/checkin", "/v1/arrival-report",
        "/v1/crew/shift/ok", "/v1/crew/respond", "/v1/crew/caution",
        // Agreeing to be watched (back): until it lands nobody watches
        "/v1/watch-back/respond", "/v1/watch-back/offer",
        // "Are you safe?" answers: a held one is a false "no response"
        "/v1/safety-check/",
        // Emergency recordings: evidence that must leave the phone while it can
        "/v1/recordings",
    ]

    static func isCritical(path: String) -> Bool {
        let p = DiagnosticLog.pathOnly(path)
        return criticalPrefixes.contains { p.hasPrefix($0) } || p.contains("/ble-separation")
    }

    /// Periodic background reports: only the latest one matters.
    static func isTelemetry(path: String) -> Bool {
        isHeartbeat(path: path) || isLocationReport(path: path)
    }

    static func isHeartbeat(path: String) -> Bool { path == "/v1/heartbeat" }
    static func isLocationReport(path: String) -> Bool { path == "/v1/location/report" }

    /// Heartbeats and location uploads (single or batch): a failure there is that
    /// endpoint's own trouble (e.g. its BigQuery write), not the whole server's.
    static func isTelemetryFamily(path: String) -> Bool {
        let p = DiagnosticLog.pathOnly(path)
        return p == "/v1/heartbeat" || p.hasPrefix("/v1/location/")
    }
}

// MARK: - Backoff

enum Backoff {
    /// Uniform random in [0, min(cap, base · 2^attempt)] ("full jitter").
    static func fullJitter(attempt: Int, base: TimeInterval, cap: TimeInterval,
                           random: (ClosedRange<Double>) -> Double = { Double.random(in: $0) }) -> TimeInterval {
        random(0...ceiling(attempt: attempt, base: base, cap: cap))
    }

    /// Uniform random in [d/2, d], d = min(cap, base · 2^attempt): never "at once" (a
    /// request the person waits for, retried while they wait).
    static func equalJitter(attempt: Int, base: TimeInterval, cap: TimeInterval,
                            random: (ClosedRange<Double>) -> Double = { Double.random(in: $0) }) -> TimeInterval {
        let d = ceiling(attempt: attempt, base: base, cap: cap)
        return d / 2 + random(0...(d / 2))
    }

    static func ceiling(attempt: Int, base: TimeInterval, cap: TimeInterval) -> TimeInterval {
        min(cap, base * pow(2, Double(max(0, min(attempt, 30)))))
    }

    /// Seconds to wait from a Retry-After header: delta-seconds or an HTTP date.
    /// nil when absent or unreadable; never negative.
    static func retryAfter(_ response: URLResponse?, now: Date = Date()) -> TimeInterval? {
        guard let http = response as? HTTPURLResponse,
              let value = http.value(forHTTPHeaderField: "Retry-After") else { return nil }
        return retryAfter(header: value, now: now)
    }

    static func retryAfter(header: String, now: Date = Date()) -> TimeInterval? {
        let v = header.trimmingCharacters(in: .whitespaces)
        if let seconds = Double(v), seconds.isFinite { return max(0, seconds) }
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.timeZone = TimeZone(identifier: "GMT")
        f.dateFormat = "EEE, dd MMM yyyy HH:mm:ss zzz"
        guard let date = f.date(from: v) else { return nil }
        return max(0, date.timeIntervalSince(now))
    }

    /// A server-given wait plus up to 20% (at most 30 s) so phones told the same
    /// Retry-After don't come back in the same second.
    static func spread(retryAfter: TimeInterval,
                       random: (ClosedRange<Double>) -> Double = { Double.random(in: $0) }) -> TimeInterval {
        retryAfter + random(0...min(30, retryAfter * 0.2))
    }
}

// MARK: - Offline-queue flush backoff (persisted)

/// When the offline queue may next send non-critical items after the server
/// struggled (5xx, 408, 429, timeout). Survives relaunch, so a phone woken in the
/// background doesn't retry the moment it starts.
final class FlushBackoff {
    static let base: TimeInterval = 2
    static let cap: TimeInterval = 5 * 60
    /// A Retry-After longer than this is not believed (a wrong header must not stop
    /// reporting for a day).
    static let maxRetryAfter: TimeInterval = 3600

    private let defaults: UserDefaults
    private let now: () -> Date
    private let random: (ClosedRange<Double>) -> Double
    private let lock = NSLock()
    private let nextKey = "api.flushBackoff.next"
    private let streakKey = "api.flushBackoff.streak"

    init(defaults: UserDefaults, now: @escaping () -> Date = Date.init,
         random: @escaping (ClosedRange<Double>) -> Double = { Double.random(in: $0) }) {
        self.defaults = defaults
        self.now = now
        self.random = random
    }

    var nextAttemptAt: Date? {
        lock.withLock {
            let t = defaults.double(forKey: nextKey)
            return t > 0 ? Date(timeIntervalSince1970: t) : nil
        }
    }

    var streak: Int { lock.withLock { defaults.integer(forKey: streakKey) } }

    /// Non-critical items wait until `nextAttemptAt`.
    var isWaiting: Bool {
        guard let next = nextAttemptAt else { return false }
        return now() < next
    }

    /// - Returns: the wait chosen.
    @discardableResult
    func recordFailure(retryAfter: TimeInterval?) -> TimeInterval {
        lock.withLock {
            let streak = defaults.integer(forKey: streakKey)
            let delay: TimeInterval
            if let retryAfter {
                delay = Backoff.spread(retryAfter: min(retryAfter, Self.maxRetryAfter), random: random)
            } else {
                delay = Backoff.fullJitter(attempt: streak, base: Self.base, cap: Self.cap, random: random)
            }
            defaults.set(streak + 1, forKey: streakKey)
            defaults.set(now().addingTimeInterval(delay).timeIntervalSince1970, forKey: nextKey)
            return delay
        }
    }

    func recordSuccess() {
        lock.withLock {
            defaults.removeObject(forKey: streakKey)
            defaults.removeObject(forKey: nextKey)
        }
    }
}

// MARK: - Circuit breaker

/// After `threshold` server-wide failures (see `verdict`) within `window`, non-critical
/// requests are refused locally for a random 30–120 s. Then one more failure opens it
/// again at once; a success closes it.
final class CircuitBreaker {
    let threshold: Int
    let window: TimeInterval
    let openDuration: ClosedRange<TimeInterval>
    private let now: () -> Date
    private let random: (ClosedRange<Double>) -> Double
    private let lock = NSLock()
    private var failures: [Date] = []
    private var openUntil: Date?
    /// Opened before and not closed by a success since: the next failure re-opens.
    private var probing = false

    init(threshold: Int = 5, window: TimeInterval = 60, openDuration: ClosedRange<TimeInterval> = 30...120,
         now: @escaping () -> Date = Date.init,
         random: @escaping (ClosedRange<Double>) -> Double = { Double.random(in: $0) }) {
        self.threshold = threshold
        self.window = window
        self.openDuration = openDuration
        self.now = now
        self.random = random
    }

    var isOpen: Bool {
        lock.withLock {
            guard let until = openUntil else { return false }
            return now() < until
        }
    }

    /// When an open breaker lets ordinary requests go again (nil: closed).
    var reopensAt: Date? {
        lock.withLock {
            guard let until = openUntil, now() < until else { return nil }
            return until
        }
    }

    /// Critical paths always pass.
    func allows(path: String) -> Bool {
        RequestPolicy.isCritical(path: path) || !isOpen
    }

    func recordSuccess() {
        lock.withLock {
            failures.removeAll()
            probing = false
            openUntil = nil
        }
    }

    func recordFailure() {
        let openedFor: TimeInterval? = lock.withLock {
            let t = now()
            if let until = openUntil, t < until { return nil }   // already open
            failures = failures.filter { t.timeIntervalSince($0) < window } + [t]
            guard probing || failures.count >= threshold else { return nil }
            let duration = random(openDuration)
            openUntil = t.addingTimeInterval(duration)
            failures.removeAll()
            probing = true
            return duration
        }
        if let openedFor { Diag.log(.network, "breakerOpen", ["for": "\(Int(openedFor))s"]) }
    }

    /// A server failure for the queue's backoff: 5xx, or a timeout. Offline is not one.
    static func isServerFailure(status: Int?) -> Bool {
        guard let status else { return false }
        return (500...599).contains(status)
    }

    static func isServerFailure(_ error: Error) -> Bool {
        (error as? URLError)?.code == .timedOut
    }

    /// What an answer says about the server as a whole.
    enum Verdict: Equatable { case success, failure, neutral }

    /// Only trouble of the whole server opens the breaker: a 5xx other than 503 from
    /// anything but heartbeat / location uploads. A 503 is one endpoint saying "not
    /// now" (Retry-After), and telemetry endpoints fail on their own (BigQuery):
    /// neither may pause everyone's check-ins and screens.
    static func verdict(status: Int, path: String) -> Verdict {
        guard (500...599).contains(status) else { return .success }
        if status == 503 || RequestPolicy.isTelemetryFamily(path: path) { return .neutral }
        return .failure
    }

    /// A timeout of an upload (not a GET: one slow screen query is not an outage, and
    /// not telemetry) counts against the server; being offline doesn't.
    static func verdict(error: Error, path: String, method: String?) -> Verdict {
        guard isServerFailure(error) else { return .neutral }
        if (method ?? "GET") == "GET" || RequestPolicy.isTelemetryFamily(path: path) { return .neutral }
        return .failure
    }
}

// MARK: - Single in-flight GET per key, with a freshness window

/// Concurrent identical loads share one request, and a load that finished less than
/// `freshness` ago is not repeated. `notBefore` asks for data fetched no earlier than
/// that moment (a pull to refresh, an SOS push).
@MainActor
final class InFlightDeduper {
    private struct Running { let startedAt: Date; let task: Task<Void, Never> }
    private var running: [String: Running] = [:]
    private var lastStarted: [String: Date] = [:]
    nonisolated private let now: @Sendable () -> Date

    nonisolated init(now: @escaping @Sendable () -> Date = { Date() }) { self.now = now }

    /// - Returns: true if this call started the work (false: joined or skipped).
    @discardableResult
    func run(_ key: String, freshness: TimeInterval, notBefore: Date? = nil,
             _ work: @escaping () async -> Void) async -> Bool {
        let t = now()
        let floor = max(notBefore ?? .distantPast, t.addingTimeInterval(-freshness))
        if let r = running[key], r.startedAt >= floor {
            await r.task.value
            return false
        }
        if running[key] == nil, let last = lastStarted[key], last >= floor {
            return false
        }
        let task = Task { await work() }
        running[key] = Running(startedAt: t, task: task)
        lastStarted[key] = t
        await task.value
        if running[key]?.startedAt == t { running[key] = nil }
        return true
    }

    /// Forget what was loaded (sign-out, account switch).
    func reset() {
        running = [:]
        lastStarted = [:]
    }
}

// MARK: - Send-only-when-changed fingerprints

/// Remembers what was last sent (a hash, per account) so launch doesn't re-send
/// unchanged locale, notification preferences, push token or purchases. Re-sent
/// anyway after `maxAge` in case the server lost it. Cleared on sign-out.
struct SyncFingerprints {
    static let prefix = "syncfp."
    let defaults: UserDefaults
    var now: () -> Date = Date.init

    static func hash(_ parts: [String]) -> String {
        let digest = SHA256.hash(data: Data(parts.joined(separator: "\u{1F}").utf8))
        return digest.map { String(format: "%02x", $0) }.joined()
    }

    /// True when exactly this was sent for this account less than `maxAge` ago.
    func isCurrent(_ kind: String, account: String, payload: [String], maxAge: TimeInterval) -> Bool {
        guard let stored = defaults.string(forKey: Self.prefix + kind) else { return false }
        let parts = stored.split(separator: "|", maxSplits: 1).map(String.init)
        guard parts.count == 2, let at = Double(parts[1]) else { return false }
        let age = now().timeIntervalSince1970 - at
        return parts[0] == Self.hash([account] + payload) && age >= 0 && age < maxAge
    }

    func record(_ kind: String, account: String, payload: [String]) {
        defaults.set("\(Self.hash([account] + payload))|\(now().timeIntervalSince1970)", forKey: Self.prefix + kind)
    }

    func forget(_ kind: String) { defaults.removeObject(forKey: Self.prefix + kind) }

    func clearAll() {
        for key in defaults.dictionaryRepresentation().keys where key.hasPrefix(Self.prefix) {
            defaults.removeObject(forKey: key)
        }
    }
}

// MARK: - Per-install spread

/// A random value drawn once per install and kept (not cleared on sign-out), so
/// everyone's "9:00" doesn't land in the same second.
enum InstallSpread {
    static func value(_ key: String, in range: ClosedRange<Int>, defaults: UserDefaults = .standard) -> Int {
        let storeKey = "installSpread." + key
        if let v = defaults.object(forKey: storeKey) as? Int, range.contains(v) { return v }
        let v = Int.random(in: range)
        defaults.set(v, forKey: storeKey)
        return v
    }
}

/// Poll intervals with jitter: screens opened at the same moment drift apart.
enum PollInterval {
    /// `seconds` ± `spread` (fraction).
    static func jittered(_ seconds: Double, spread: Double = 0.2,
                         random: (ClosedRange<Double>) -> Double = { Double.random(in: $0) }) -> Double {
        seconds * (1 + random(-spread...spread))
    }

    static func nanoseconds(_ seconds: Double) -> UInt64 { UInt64(max(0, seconds) * 1_000_000_000) }
}
