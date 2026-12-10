import Foundation

// MARK: - Base URL failover: primary (Google) ↔ Hong Kong relay
//
// Mainland-China networks block cloudfunctions.net. The relay (docs/ops/CHINA-RELAY.md)
// forwards https://api.<domain>/… to the same backend. Info.plist API_RELAY_URL
// turns it on (empty = off, everything as before).
//
// - A request whose primary attempt fails in transit (DNS, connect, TLS, timeout —
//   never an HTTP error) is tried on the other base. If that one answers, it becomes
//   the preferred base: the relay for 24 h, re-armed while the primary stays blocked.
// - While on the relay the primary is re-checked in the background (at most hourly)
//   and used again as soon as it answers.
// - Being offline is not a reason to switch: the preference only changes when the
//   other base actually answered.
// - Every route decision goes to the diagnostic log (category `network`): the routes
//   at launch, the first answer from each, transport failures, failovers, route
//   checks and switches. Only route names, error codes and API paths: never a host
//   the person typed, a position or a body. That is what a field test in mainland
//   China reads afterwards (Settings → About → Diagnostics → Send to support).

final class BaseURLFailover {

    /// What a transport failure says about whether the request reached the server.
    enum Failure: Equatable {
        /// No network at all: the other base won't work either.
        case offline
        /// The request never left (DNS, connect, TLS handshake): safe to resend anywhere.
        case neverSent
        /// It may have reached the server (timeout, connection dropped mid-way):
        /// resend only what is idempotent or deduped by the server.
        case ambiguous
        /// Cancelled, or not a transport problem.
        case other
    }

    static func classify(_ error: Error) -> Failure {
        guard let e = error as? URLError else { return .other }
        switch e.code {
        case .notConnectedToInternet, .internationalRoamingOff, .dataNotAllowed, .callIsActive:
            return .offline
        case .cannotFindHost, .cannotConnectToHost, .dnsLookupFailed, .secureConnectionFailed,
             .serverCertificateUntrusted, .serverCertificateHasBadDate, .serverCertificateHasUnknownRoot,
             .serverCertificateNotYetValid, .clientCertificateRejected, .clientCertificateRequired:
            return .neverSent
        case .timedOut, .networkConnectionLost, .badServerResponse, .cannotParseResponse:
            return .ambiguous
        default:
            return .other
        }
    }

    static let relayStickyInterval: TimeInterval = 24 * 3600
    static let primaryRecheckInterval: TimeInterval = 3600
    /// Minimum gap between route checks triggered by a failure (not the hourly one).
    static let eventCheckInterval: TimeInterval = 60
    static let defaultsKey = "api.relayPreferredUntil"
    /// When the primary last answered (any HTTP status), kept across launches.
    static let primaryAnsweredKey = "api.primaryAnsweredAt"
    /// The primary answered this recently: a slow answer now is a slow server, not a
    /// blocked route — launch GETs are not hedged onto the relay.
    static let primaryRecentInterval: TimeInterval = 6 * 3600

    /// Where route events go: the diagnostic log, or a test's recorder.
    typealias Log = (_ event: String, _ fields: [String: String]) -> Void
    static let diagnosticLog: Log = { event, fields in Diag.log(.network, event, fields) }

    let primary: String
    /// nil = no relay configured.
    let relay: String?
    private let defaults: UserDefaults
    private let now: () -> Date
    private let log: Log
    private let lock = NSLock()
    private var lastCheck: Date?
    /// Routes that have answered since launch (logged once each)
    private var reached: Set<String> = []
    private let started: Date
    /// Last answer from the primary (memory; written to defaults at most once a minute)
    private var primaryAnsweredAt: Date?
    private var primaryAnsweredSaved: Date?

    init(primary: String, relay: String?, defaults: UserDefaults = .standard, now: @escaping () -> Date = Date.init,
         log: @escaping Log = BaseURLFailover.diagnosticLog) {
        self.primary = Self.trimmed(primary)
        let r = relay.map(Self.trimmed)
        self.relay = (r?.isEmpty ?? true) || r == self.primary ? nil : r
        self.defaults = defaults
        self.now = now
        self.log = log
        self.started = now()
        self.primaryAnsweredAt = defaults.object(forKey: Self.primaryAnsweredKey) as? Date
        self.primaryAnsweredSaved = primaryAnsweredAt
    }

    private static func trimmed(_ s: String) -> String {
        var v = s.trimmingCharacters(in: .whitespacesAndNewlines)
        while v.hasSuffix("/") { v.removeLast() }
        return v
    }

    // MARK: - Which base

    var relayPreferredUntil: Date? {
        lock.withLock { defaults.object(forKey: Self.defaultsKey) as? Date }
    }

    /// True while requests go to the relay first.
    var isUsingRelay: Bool {
        guard relay != nil, let until = relayPreferredUntil else { return false }
        return until > now()
    }

    /// Where new requests go.
    var current: String { isUsingRelay ? relay! : primary }

    /// The other base, if there is one.
    func alternate(to base: String) -> String? {
        guard let relay else { return nil }
        if base == primary { return relay }
        if base == relay { return primary }
        return nil
    }

    /// Which of our bases `url` belongs to.
    func base(of url: URL?) -> String? {
        guard let s = url?.absoluteString else { return nil }
        // Longest first: one base could be a prefix of the other
        return [primary, relay].compactMap { $0 }
            .sorted { $0.count > $1.count }
            .first { s.hasPrefix($0) }
    }

    /// "/v1/user/me": the part after our base, without the query (which can hold ids).
    func apiPath(of url: URL?) -> String {
        guard let url else { return "" }
        let s = url.absoluteString
        let rest = base(of: url).map { String(s.dropFirst($0.count)) } ?? url.path
        return DiagnosticLog.pathOnly(rest)
    }

    /// The same request sent to `target` instead of the base it was built for.
    func rebased(_ request: URLRequest, to target: String) -> URLRequest? {
        guard let from = base(of: request.url), from != target,
              let s = request.url?.absoluteString,
              let url = URL(string: target + s.dropFirst(from.count)) else { return nil }
        var copy = request
        copy.url = url
        return copy
    }

    /// "primary" / "relay" for the log; never the host itself.
    func routeName(_ base: String?) -> String {
        if base == primary { return "primary" }
        if let relay, base == relay { return "relay" }
        return "unknown"
    }

    // MARK: - Learning

    /// A request failed in transit on `base` and `other` answered (any HTTP status).
    func failedInTransit(on base: String, thenAnswered other: String) {
        if other == relay, base == primary {
            preferRelay(reason: "primaryFailed")
        } else if other == primary {
            preferPrimary(reason: "relayFailed")
        }
    }

    /// Result of a route check (GET /health on each base). `trigger`: why it ran.
    func recordCheck(primaryAnswered: Bool, relayAnswered: Bool, trigger: String = "check") {
        log("routeCheck", ["trigger": trigger,
                           "primary": primaryAnswered ? "ok" : "failed",
                           "relay": relayAnswered ? "ok" : "failed"])
        if primaryAnswered {
            preferPrimary(reason: "routeCheck")
        } else if relayAnswered {
            preferRelay(reason: "routeCheck")
        }
    }

    private func preferRelay(reason: String) {
        guard relay != nil else { return }
        let was = isUsingRelay
        lock.withLock { defaults.set(now().addingTimeInterval(Self.relayStickyInterval), forKey: Self.defaultsKey) }
        if !was {
            log("switchedRoute", ["to": "relay", "reason": reason,
                                  "stickyHours": String(Int(Self.relayStickyInterval / 3600))])
        }
    }

    private func preferPrimary(reason: String) {
        let was = isUsingRelay
        lock.withLock { defaults.removeObject(forKey: Self.defaultsKey) }
        if was { log("switchedRoute", ["to": "primary", "reason": reason]) }
    }

    // MARK: - Diagnostics

    /// At launch: is a relay configured, and which route goes first.
    func logConfiguration() {
        log("routes", ["relay": relay == nil ? "off" : "on", "current": routeName(current)])
    }

    /// The first answer (any HTTP status) from a route since launch, with the time
    /// since launch: how long it took to reach the server on this network.
    func noteAnswered(_ base: String?, status: Int?) {
        guard let base else { return }
        if base == primary { notePrimaryAnswered() }
        let first = lock.withLock { reached.insert(base).inserted }
        guard first else { return }
        let ms = Int(max(0, now().timeIntervalSince(started)) * 1000)
        log("reached", ["route": routeName(base), "status": status.map(String.init) ?? "-",
                        "sinceLaunchMs": String(ms)])
    }

    private func notePrimaryAnswered() {
        let t = now()
        lock.withLock {
            primaryAnsweredAt = t
            let stale = primaryAnsweredSaved.map { t.timeIntervalSince($0) >= 60 || t < $0 } ?? true
            if stale {
                primaryAnsweredSaved = t
                defaults.set(t, forKey: Self.primaryAnsweredKey)
            }
        }
    }

    /// The primary answered within `primaryRecentInterval` (this launch or an earlier one).
    var primaryAnsweredRecently: Bool {
        let t = now()
        return lock.withLock {
            guard let at = primaryAnsweredAt else { return false }
            return t >= at && t.timeIntervalSince(at) < Self.primaryRecentInterval
        }
    }

    /// A request did not get through on `base`.
    func noteTransportFailure(_ base: String?, error: Error, path: String) {
        let failure = Self.classify(error)
        guard failure != .other else { return } // cancelled, or not the network
        log("transportFailed", ["route": routeName(base), "failure": "\(failure)",
                                "error": DiagnosticLog.describe(error), "path": DiagnosticLog.pathOnly(path)])
    }

    /// The same request was sent again on the other route.
    func noteFailover(from: String, to: String, path: String, status: Int?, error: Error?) {
        var fields = ["from": routeName(from), "to": routeName(to), "path": DiagnosticLog.pathOnly(path)]
        if let status { fields["status"] = String(status) }
        if let error { fields["error"] = DiagnosticLog.describe(error) }
        log(error == nil ? "failover" : "failoverFailed", fields)
    }

    /// Any other route event (SOS on both routes).
    func note(_ event: String, _ fields: [String: String]) { log(event, fields) }

    /// Claims the next route check. `afterFailure`: a request just failed in transit
    /// (checked at most once a minute); otherwise the hourly re-check of the primary
    /// while on the relay.
    func claimCheck(afterFailure: Bool) -> Bool {
        guard relay != nil else { return false }
        if !afterFailure && !isUsingRelay { return false }
        let interval = afterFailure ? Self.eventCheckInterval : Self.primaryRecheckInterval
        return lock.withLock {
            let t = now()
            if let last = lastCheck, t.timeIntervalSince(last) < interval { return false }
            lastCheck = t
            return true
        }
    }
}
