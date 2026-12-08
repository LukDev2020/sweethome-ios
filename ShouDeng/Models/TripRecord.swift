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

    var isAuto: Bool { source == "auto" }

    /// "To Market · arrived 10:20" / "To Market · ETA 10:20" / "To Market"; nil without a next stop
    func nextStopLine(_ localized: (String) -> String, time: (Date) -> String) -> String? {
        guard let name = destination?.name, !name.isEmpty else { return nil }
        if let at = arrivedAt.flatMap(ISODates.parse) {
            return String(format: localized("trip.nextStop.arrived"), name, time(at))
        }
        if let at = eta.flatMap(ISODates.parse) {
            return String(format: localized("trip.nextStop.eta"), name, time(at))
        }
        return String(format: localized("trip.nextStop.plain"), name)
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
