import Foundation

// MARK: - What a guardian sees about one person: phone offline, no activity, a trip
//
// `watch` in GET /v1/guardian/protected-persons (docs/design/inactivity-next-stop-api.md §5).
// Every field is optional and decoded leniently: an older server sends no `watch` at all.

struct GuardianWatch: Codable, Equatable {
    var lastHeartbeatAt: Date?
    /// Set once the phone has been silent for more than 30 minutes
    var offlineSince: Date?
    /// Any activity since local midnight (the person's time zone)
    var activeToday: Bool?
    /// An inactivity alert reached this guardian (L2 or higher)
    var longInactive: Bool?
    /// Only when the person lets family see the detail
    var lastActiveAt: Date?
    var activitySource: String?
    var inactivity: Inactivity?
    var attention: Attention?
    var settings: WatchSettings?
    var activeTrip: SharedTrip?

    struct Inactivity: Codable, Equatable {
        enum State: String, Codable { case ok, asking, alerted, escalated, off }
        var state: State
        var since: Date?
        /// The person turned inactivity checks off themself (their name)
        var turnedOffBy: String?

        init(state: State, since: Date? = nil, turnedOffBy: String? = nil) {
            self.state = state
            self.since = since
            self.turnedOffBy = turnedOffBy
        }

        init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            state = c.lossy(State.self, .state) ?? .ok
            since = c.lossy(Date.self, .since)
            turnedOffBy = c.lossy(String.self, .turnedOffBy)
        }
    }

    /// Someone said "I'll contact them" or "They're safe"
    struct Attention: Codable, Equatable {
        var kind: String
        var action: String
        var byName: String
        var at: Date?

        var isContacting: Bool { action == WatchAck.Action.contacting.rawValue }

        init(kind: String, action: String, byName: String, at: Date?) {
            self.kind = kind
            self.action = action
            self.byName = byName
            self.at = at
        }

        init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            kind = c.lossy(String.self, .kind) ?? ""
            action = c.lossy(String.self, .action) ?? ""
            byName = c.lossy(String.self, .byName) ?? ""
            at = c.lossy(Date.self, .at)
        }
    }

    struct SharedTrip: Codable, Equatable {
        var tripId: String
        var destinationName: String?
        var eta: Date?
        var startedAt: Date?
        var mode: String?
        var arrivedAt: Date?
        /// Only while the guardian may see the location
        var latitude: Double?
        var longitude: Double?
        /// The person's zone (IANA id): the ETA and arrival are shown on their clock
        var timeZone: String?

        var zone: TimeZone? { timeZone.flatMap(TimeZone.init(identifier:)) }

        init(tripId: String, destinationName: String?, eta: Date?, startedAt: Date?, mode: String?,
             arrivedAt: Date? = nil, latitude: Double? = nil, longitude: Double? = nil, timeZone: String? = nil) {
            self.tripId = tripId
            self.destinationName = destinationName
            self.eta = eta
            self.startedAt = startedAt
            self.mode = mode
            self.arrivedAt = arrivedAt
            self.latitude = latitude
            self.longitude = longitude
            self.timeZone = timeZone
        }

        init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            tripId = try c.decode(String.self, forKey: .tripId)
            destinationName = c.lossy(String.self, .destinationName)
            eta = c.lossy(Date.self, .eta)
            startedAt = c.lossy(Date.self, .startedAt)
            mode = c.lossy(String.self, .mode)
            arrivedAt = c.lossy(Date.self, .arrivedAt)
            latitude = c.lossy(Double.self, .latitude)
            longitude = c.lossy(Double.self, .longitude)
            timeZone = c.lossy(String.self, .timeZone)
        }

        /// Past the ETA by more than 20 minutes and not there yet (same as the server's trip_late)
        func isLate(at now: Date = Date()) -> Bool {
            guard arrivedAt == nil, let eta else { return false }
            return now.timeIntervalSince(eta) > GuardianWatch.lateAfter
        }
    }

    static let lateAfter: TimeInterval = 20 * 60

    init(lastHeartbeatAt: Date? = nil, offlineSince: Date? = nil, activeToday: Bool? = nil, longInactive: Bool? = nil,
         lastActiveAt: Date? = nil, activitySource: String? = nil, inactivity: Inactivity? = nil,
         attention: Attention? = nil, settings: WatchSettings? = nil, activeTrip: SharedTrip? = nil) {
        self.lastHeartbeatAt = lastHeartbeatAt
        self.offlineSince = offlineSince
        self.activeToday = activeToday
        self.longInactive = longInactive
        self.lastActiveAt = lastActiveAt
        self.activitySource = activitySource
        self.inactivity = inactivity
        self.attention = attention
        self.settings = settings
        self.activeTrip = activeTrip
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        lastHeartbeatAt = c.lossy(Date.self, .lastHeartbeatAt)
        offlineSince = c.lossy(Date.self, .offlineSince)
        activeToday = c.lossy(Bool.self, .activeToday)
        longInactive = c.lossy(Bool.self, .longInactive)
        lastActiveAt = c.lossy(Date.self, .lastActiveAt)
        activitySource = c.lossy(String.self, .activitySource)
        inactivity = c.lossy(Inactivity.self, .inactivity)
        attention = c.lossy(Attention.self, .attention)
        settings = c.lossy(WatchSettings.self, .settings)
        activeTrip = c.lossy(SharedTrip.self, .activeTrip)
    }

    // MARK: What needs the guardian

    /// The one thing to show first, most serious first
    enum Concern: Equatable {
        case inactive(hours: Int)
        case offline(hours: Int)
        case tripLate(destination: String?)

        var ackKind: WatchAck.Kind {
            switch self {
            case .inactive: return .inactivity
            case .offline: return .offline
            case .tripLate: return .late
            }
        }
    }

    func concern(at now: Date = Date()) -> Concern? {
        if longInactive == true {
            let since = inactivity?.since ?? lastActiveAt
            return .inactive(hours: since.map { Self.hours(from: $0, to: now) } ?? 0)
        }
        if let offlineSince {
            return .offline(hours: Self.hours(from: offlineSince, to: now))
        }
        if let trip = activeTrip, trip.isLate(at: now) {
            return .tripLate(destination: trip.destinationName)
        }
        return nil
    }

    /// A concern someone already answered "they're safe" for doesn't need the others
    func needsAttention(at now: Date = Date()) -> Bool {
        guard let concern = concern(at: now) else { return false }
        if let attention, attention.kind == concern.ackKind.rawValue, attention.action == WatchAck.Action.safe.rawValue {
            return false
        }
        return true
    }

    static func hours(from start: Date, to end: Date) -> Int {
        max(0, Int(end.timeIntervalSince(start) / 3600))
    }
}

// MARK: - Settings, per guardian and person (PUT /v1/guardian/watch/:id/settings)

struct WatchSettings: Codable, Equatable {
    var enabled: Bool = true
    var thresholdHours: Int = 12
    var askFirstMinutes: Int = 30
    var realActivityOnly: Bool = false

    static let thresholdChoices = [6, 12, 24, 48]
    static let askFirstChoices = [0, 15, 30, 60]

    init(enabled: Bool = true, thresholdHours: Int = 12, askFirstMinutes: Int = 30, realActivityOnly: Bool = false) {
        self.enabled = enabled
        self.thresholdHours = thresholdHours
        self.askFirstMinutes = askFirstMinutes
        self.realActivityOnly = realActivityOnly
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let d = WatchSettings()
        enabled = c.lossy(Bool.self, .enabled) ?? d.enabled
        thresholdHours = c.lossy(Int.self, .thresholdHours).flatMap { Self.thresholdChoices.contains($0) ? $0 : nil } ?? d.thresholdHours
        askFirstMinutes = c.lossy(Int.self, .askFirstMinutes).flatMap { Self.askFirstChoices.contains($0) ? $0 : nil } ?? d.askFirstMinutes
        realActivityOnly = c.lossy(Bool.self, .realActivityOnly) ?? d.realActivityOnly
    }
}

// MARK: - "I'll contact them" / "They're safe" (POST /v1/guardian/watch/:id/ack)

struct WatchAck: Encodable, Equatable {
    enum Kind: String, Codable { case offline, inactivity, overdue, late }
    enum Action: String, Codable { case contacting, safe }
    var kind: Kind
    var action: Action
}

// MARK: - The person's own side (GET / PUT /v1/protected/inactivity-settings)

struct PersonInactivitySettings: Codable, Equatable {
    var enabled: Bool = true
    var sleepStart: String = "23:00"
    var sleepEnd: String = "07:00"
    var shareActivityDetail: Bool = false

    init(enabled: Bool = true, sleepStart: String = "23:00", sleepEnd: String = "07:00", shareActivityDetail: Bool = false) {
        self.enabled = enabled
        self.sleepStart = sleepStart
        self.sleepEnd = sleepEnd
        self.shareActivityDetail = shareActivityDetail
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let d = PersonInactivitySettings()
        enabled = c.lossy(Bool.self, .enabled) ?? d.enabled
        sleepStart = c.lossy(String.self, .sleepStart).flatMap(Self.validHHMM) ?? d.sleepStart
        sleepEnd = c.lossy(String.self, .sleepEnd).flatMap(Self.validHHMM) ?? d.sleepEnd
        shareActivityDetail = c.lossy(Bool.self, .shareActivityDetail) ?? d.shareActivityDetail
    }

    /// "HH:mm" → minutes since midnight
    static func minutes(_ hhmm: String) -> Int? {
        let parts = hhmm.split(separator: ":")
        guard parts.count == 2, let h = Int(parts[0]), let m = Int(parts[1]), (0..<24).contains(h), (0..<60).contains(m) else { return nil }
        return h * 60 + m
    }

    static func hhmm(_ minutes: Int) -> String {
        let m = ((minutes % 1440) + 1440) % 1440
        return String(format: "%02d:%02d", m / 60, m % 60)
    }

    private static func validHHMM(_ s: String) -> String? { minutes(s).map(hhmm) }
}
