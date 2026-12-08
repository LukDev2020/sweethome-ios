import Foundation
import CoreLocation

struct TripRecord: Codable, Identifiable {
    let id: String
    let userId: String
    var status: TripStatus
    let startTime: Date
    var endTime: Date?
    var totalDistanceMeters: Double
    var pointCount: Int
    var segments: [TripSegment]

    enum TripStatus: String, Codable {
        case recording
        case completed
        case cancelled
    }

    struct TripSegment: Codable {
        let startTime: Date
        let endTime: Date
        let transportMode: String  // walking, driving, cycling, stationary
        let distanceMeters: Double
        let pointCount: Int
    }
}

struct TripPoint: Codable, Equatable {
    let latitude: Double
    let longitude: Double
    let accuracy: Double
    let altitude: Double?
    let speed: Double?
    let timestamp: Date
    let activityType: String?
}

// Response types for API
struct TripListResponse: Codable {
    let trips: [TripSummary]

    init(trips: [TripSummary]) { self.trips = trips }

    /// Trip by trip: one the app can't read (an exit with a null time…) is left
    /// out instead of blanking the whole list
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        trips = (try? c.decode(LossyArray<TripSummary>.self, forKey: .trips))?.elements ?? []
    }
}

struct TripSummary: Codable, Identifiable {
    let id: String
    let userId: String
    let status: String
    let startTime: String
    let endTime: String?
    let totalDistanceMeters: Double
    let pointCount: Int
    let durationSeconds: Double
    let primaryTransportMode: String?
    /// "auto" (automatic ride) or "manual"; nil from older servers = manual
    var source: String? = nil
    /// Where the person got out (automatic rides)
    var exit: VehicleExit? = nil
    var start: RideEndpoint? = nil
    /// The next stop the trip was started with (newer servers; name/address only)
    var destination: TripDestination? = nil
    var eta: String? = nil
    var arrivedAt: String? = nil
    /// The person's time zone (IANA id; newer servers): times are shown there
    var timeZone: String? = nil
    /// The mode in the shared vocabulary (walking/running/cycling/automotive/stationary)
    var transportMode: String? = nil

    var isAuto: Bool { source == "auto" }

    /// The person's zone; nil when the server didn't say (older servers)
    var zone: TimeZone? { timeZone.flatMap(TimeZone.init(identifier:)) }

    /// The mode's string key suffix (`trip.mode.<key>`), whichever vocabulary the server sent
    var modeKey: String? { TripTransport.displayKey(transportMode ?? primaryTransportMode) }

    /// "To Market · arrived 10:20" / "To Market · ETA 10:20" / "To Market"; nil without a next stop
    func nextStopLine(_ localized: (String) -> String, time: (Date) -> String) -> String? {
        guard let name = destination?.name, !name.isEmpty else { return nil }
        if let at = arrivedAt.flatMap(ISODates.parse) {
            let line = String(format: localized("trip.nextStop.arrived"), name, time(at))
            // The expected time stays next to the arrival (how late or early shows)
            guard let expected = eta.flatMap(ISODates.parse) else { return line }
            return line + " · " + localized("report.trip.eta") + " " + time(expected)
        }
        if let at = eta.flatMap(ISODates.parse) {
            return String(format: localized("trip.nextStop.eta"), name, time(at))
        }
        return String(format: localized("trip.nextStop.plain"), name)
    }
}

extension TripSummary {
    /// The trip's identity and time must be there; everything else is read leniently
    /// (a malformed exit, place or zone is left out, the trip stays in the list)
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        userId = c.lossy(String.self, .userId) ?? ""
        status = c.lossy(String.self, .status) ?? "completed"
        startTime = try c.decode(String.self, forKey: .startTime)
        endTime = c.lossy(String.self, .endTime)
        totalDistanceMeters = c.lossy(Double.self, .totalDistanceMeters) ?? 0
        pointCount = c.lossy(Int.self, .pointCount) ?? 0
        durationSeconds = c.lossy(Double.self, .durationSeconds) ?? 0
        primaryTransportMode = c.lossy(String.self, .primaryTransportMode)
        source = c.lossy(String.self, .source)
        exit = c.lossy(VehicleExit.self, .exit)
        start = c.lossy(RideEndpoint.self, .start)
        destination = c.lossy(TripDestination.self, .destination)
        eta = c.lossy(String.self, .eta)
        arrivedAt = c.lossy(String.self, .arrivedAt)
        timeZone = c.lossy(String.self, .timeZone)
        transportMode = c.lossy(String.self, .transportMode)
    }
}

/// Where a trip was headed. Decoded leniently: a bad value is no destination, not a lost trip.
struct TripDestination: Codable, Equatable {
    var name: String?
    var address: String?

    init(name: String?, address: String? = nil) { self.name = name; self.address = address }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        name = try? c.decodeIfPresent(String.self, forKey: .name)
        address = try? c.decodeIfPresent(String.self, forKey: .address)
    }
}

struct TripDetailResponse: Codable {
    let trip: TripSummary
    let points: [TripPoint]
    let segments: [TripRecord.TripSegment]
    /// Newer servers, with `?since=`: the time of the trip's newest point (the points
    /// are then only those after `since`). Older servers ignore `since`.
    var latestPointAt: String? = nil
    /// Newer servers: the write-order cursor for the next poll (`?sinceSeq=`). Exact:
    /// a batch uploaded late (older points) is still picked up, which `since` misses.
    var latestSeq: Int? = nil
}

/// One transport vocabulary (the server's services/tripTrack.ts): any word an app or
/// server version has sent, read as the shared one.
enum TripTransport {
    static let modes = ["walking", "running", "cycling", "automotive", "stationary", "unknown"]

    private static let aliases: [String: String] = [
        "walking": "walking", "walk": "walking", "foot": "walking", "onfoot": "walking", "pedestrian": "walking",
        "running": "running", "run": "running",
        "cycling": "cycling", "cycle": "cycling", "bike": "cycling", "bicycle": "cycling", "biking": "cycling",
        "automotive": "automotive", "driving": "automotive", "drive": "automotive", "car": "automotive", "vehicle": "automotive",
        "stationary": "stationary", "still": "stationary",
        "unknown": "unknown",
    ]

    /// nil for nothing; "unknown" for a word not in the vocabulary
    static func normalize(_ v: String?) -> String? {
        guard let v, !v.trimmingCharacters(in: .whitespaces).isEmpty else { return nil }
        return aliases[v.trimmingCharacters(in: .whitespaces).lowercased()] ?? "unknown"
    }

    /// `trip.mode.<key>` (the strings say "driving" for a car)
    static func displayKey(_ v: String?) -> String? {
        switch normalize(v) {
        case nil: return nil
        case "automotive": return "driving"
        case let m?: return m
        }
    }

    static func icon(_ v: String?) -> String {
        switch normalize(v) {
        case "walking": return "figure.walk"
        case "running": return "figure.run"
        case "cycling": return "bicycle"
        case "automotive": return "car.fill"
        default: return "mappin"
        }
    }
}

/// Live trip polling: only the points after the newest one held are asked for
/// (`GET /v1/trip/:id?since=`), and the answer is merged in. A server that ignores
/// `since` sends every point again; the merge dedupes them by time either way.
enum TripPointMerge {
    /// Points of both, one per timestamp (the incoming copy wins), oldest first.
    static func merge(_ existing: [TripPoint], _ incoming: [TripPoint]) -> [TripPoint] {
        var byTime: [Date: TripPoint] = [:]
        for p in existing { byTime[p.timestamp] = p }
        for p in incoming { byTime[p.timestamp] = p }
        return byTime.values.sorted { $0.timestamp < $1.timestamp }
    }

    /// Where the next poll starts: the newest point held, or the server's
    /// `latestPointAt` if that is newer.
    static func cursor(points: [TripPoint], latestPointAt: String?) -> Date? {
        let held = points.map(\.timestamp).max()
        let server = latestPointAt.flatMap(ISODates.parse)
        switch (held, server) {
        case let (h?, s?): return max(h, s)
        case let (h?, nil): return h
        case let (nil, s?): return s
        default: return nil
        }
    }

    private static let formatter: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()

    /// `/v1/trip/<id>?sinceSeq=<n>` when the server gave a write-order cursor, else
    /// the time cursor (older servers)
    static func path(tripId: String, sinceSeq: Int?, since: Date?) -> String {
        if let sinceSeq { return "/v1/trip/\(tripId)?sinceSeq=\(max(0, sinceSeq))" }
        return path(tripId: tripId, since: since)
    }

    /// `/v1/trip/<id>` or `/v1/trip/<id>?since=<ISO 8601, UTC, milliseconds>`.
    static func path(tripId: String, since: Date?) -> String {
        guard let since else { return "/v1/trip/\(tripId)" }
        let stamp = formatter.string(from: since)
        let encoded = stamp.addingPercentEncoding(withAllowedCharacters: .alphanumerics.union(CharacterSet(charactersIn: "-._:"))) ?? stamp
        return "/v1/trip/\(tripId)?since=\(encoded)"
    }
}

/// `POST /v1/trip/start`: all optional; nil fields are left out (an older server
/// ignores them). Coordinates are WGS-84.
struct TripStartBody: Encodable, Equatable {
    struct Destination: Encodable, Equatable {
        var name: String
        var address: String?
        var latitude: Double
        var longitude: Double
    }
    var destination: Destination?
    /// ISO-8601
    var eta: String?
    /// walk | bike | drive
    var mode: String?
    var shareWithGuardians: Bool?
    var shareWithCrew: Bool?
}

struct TripStartResponse: Codable {
    let tripId: String
    let startTime: String
}

struct TripEndResponse: Codable {
    let tripId: String
    let totalDistanceMeters: Double
    let pointCount: Int
    let durationSeconds: Double
}
