import Foundation
import CoreLocation

// MARK: - Automatic trips (1.1)
//
// A ride in a vehicle (car, taxi, bus — we can't tell driver from passenger),
// the place the person got out ("vehicle exit", 下车点) and places they stayed
// (CLVisit). Design: docs/design/1.1-auto-trip-dropoff.md.

/// The person's choices. Server copy: users/{uid}.autoTrips; mirrored in
/// `coordinator.defaults` (the demo has its own defaults).
struct AutoTripSettings: Codable, Equatable {
    var enabled = false
    var recordPlaces = true
    var shareWithGuardians = false
    var consentVersion: String?
    var updatedAt: String?

    static let consentCopyVersion = "v1.0"
    static let defaultsKey = "auto_trips_settings"
    /// "Tell me where I got out" local notification (off by default)
    static let exitNotifyKey = "auto_trips_exit_notify"

    static func load(from defaults: UserDefaults) -> AutoTripSettings {
        guard let data = defaults.data(forKey: defaultsKey),
              let s = try? JSONDecoder().decode(AutoTripSettings.self, from: data) else { return AutoTripSettings() }
        return s
    }

    func save(to defaults: UserDefaults) {
        if let data = try? JSONEncoder().encode(self) { defaults.set(data, forKey: Self.defaultsKey) }
    }
}

struct AutoTripSettingsRequest: Encodable {
    let enabled: Bool
    let recordPlaces: Bool
    let shareWithGuardians: Bool
    let consentVersion: String?
}

/// What a guardian learns about someone else's automatic trips
struct AutoTripSharedResponse: Codable {
    let shared: Bool
}

enum ExitPrecision: String, Codable {
    /// ≤ 30 m
    case precise
    /// ≤ 200 m
    case approximate
    /// Further, or an old fix: "near …"
    case coarse

    static func from(accuracy: Double, timeGap: TimeInterval = 0) -> ExitPrecision {
        if timeGap > 300 || accuracy > 200 { return .coarse }
        if timeGap > 60 || accuracy > 30 { return .approximate }
        return .precise
    }
}

enum ExitConfidence: String, Codable {
    /// Walking was seen right after the ride
    case high
    /// No walking afterwards (phone left in the car, or the person sat still)
    case low
}

/// Where the person got out of a vehicle
struct VehicleExit: Codable, Equatable, Identifiable {
    var tripId: String?
    let latitude: Double
    let longitude: Double
    let accuracy: Double
    let time: Date
    let precision: ExitPrecision
    let confidence: ExitConfidence
    var address: String?
    var placeName: String?
    var parked: Bool = false
    /// The ride started where an earlier ride ended — probably the person's own car
    var likelyOwnVehicle: Bool = false

    var id: String { tripId ?? "\(time.timeIntervalSince1970)" }
    var coordinate: CLLocationCoordinate2D { CLLocationCoordinate2D(latitude: latitude, longitude: longitude) }
    /// Name for the card / Apple Maps: place, else street address
    var displayName: String? { placeName ?? address }

    init(tripId: String? = nil, latitude: Double, longitude: Double, accuracy: Double, time: Date,
         precision: ExitPrecision, confidence: ExitConfidence, address: String? = nil,
         placeName: String? = nil, parked: Bool = false, likelyOwnVehicle: Bool = false) {
        self.tripId = tripId; self.latitude = latitude; self.longitude = longitude; self.accuracy = accuracy
        self.time = time; self.precision = precision; self.confidence = confidence; self.address = address
        self.placeName = placeName; self.parked = parked; self.likelyOwnVehicle = likelyOwnVehicle
    }

    private enum CodingKeys: String, CodingKey {
        case tripId, latitude, longitude, accuracy, time, precision, confidence, address, placeName, parked, likelyOwnVehicle
    }

    /// Lenient: older / partial copies miss the flags
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        tripId = try c.decodeIfPresent(String.self, forKey: .tripId)
        latitude = try c.decode(Double.self, forKey: .latitude)
        longitude = try c.decode(Double.self, forKey: .longitude)
        accuracy = try c.decodeIfPresent(Double.self, forKey: .accuracy) ?? 0
        time = try c.decode(Date.self, forKey: .time)
        precision = (try? c.decodeIfPresent(ExitPrecision.self, forKey: .precision)) ?? .approximate
        // Missing (older server / SOS copy): the lowest confidence, never a guessed "high"
        confidence = (try? c.decodeIfPresent(ExitConfidence.self, forKey: .confidence)) ?? .low
        address = try c.decodeIfPresent(String.self, forKey: .address)
        placeName = try c.decodeIfPresent(String.self, forKey: .placeName)
        parked = try c.decodeIfPresent(Bool.self, forKey: .parked) ?? false
        likelyOwnVehicle = try c.decodeIfPresent(Bool.self, forKey: .likelyOwnVehicle) ?? false
    }
}

struct LastExitResponse: Codable {
    let exit: VehicleExit?
}

/// Start of a ride (same shape the server stores as `trip.start`)
struct RideEndpoint: Codable, Equatable {
    let latitude: Double
    let longitude: Double
    let accuracy: Double
    var address: String?
    var placeName: String?
}

/// A place the person stayed (CLVisit)
struct PlaceVisit: Codable, Identifiable, Equatable {
    let id: String
    let arrivalTime: Date
    var departureTime: Date?
    let latitude: Double
    let longitude: Double
    let accuracy: Double
    var placeName: String?
    var address: String?
    var safeZoneId: String?
    var hidden: Bool = false

    var coordinate: CLLocationCoordinate2D { CLLocationCoordinate2D(latitude: latitude, longitude: longitude) }
    var duration: TimeInterval? { departureTime.map { $0.timeIntervalSince(arrivalTime) } }
    var displayName: String? { placeName ?? address }

    init(id: String, arrivalTime: Date, departureTime: Date? = nil, latitude: Double, longitude: Double,
         accuracy: Double, placeName: String? = nil, address: String? = nil, safeZoneId: String? = nil, hidden: Bool = false) {
        self.id = id; self.arrivalTime = arrivalTime; self.departureTime = departureTime
        self.latitude = latitude; self.longitude = longitude; self.accuracy = accuracy
        self.placeName = placeName; self.address = address; self.safeZoneId = safeZoneId; self.hidden = hidden
    }

    private enum CodingKeys: String, CodingKey {
        case id, arrivalTime, departureTime, latitude, longitude, accuracy, placeName, address, safeZoneId, hidden
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        arrivalTime = try c.decode(Date.self, forKey: .arrivalTime)
        departureTime = try c.decodeIfPresent(Date.self, forKey: .departureTime)
        latitude = try c.decode(Double.self, forKey: .latitude)
        longitude = try c.decode(Double.self, forKey: .longitude)
        accuracy = try c.decodeIfPresent(Double.self, forKey: .accuracy) ?? 0
        placeName = try c.decodeIfPresent(String.self, forKey: .placeName)
        address = try c.decodeIfPresent(String.self, forKey: .address)
        safeZoneId = try c.decodeIfPresent(String.self, forKey: .safeZoneId)
        hidden = try c.decodeIfPresent(Bool.self, forKey: .hidden) ?? false
    }
}

struct PlaceVisitsResponse: Codable {
    let visits: [PlaceVisit]
}

// MARK: - Upload bodies (routes/trip.ts POST /v1/trip/auto, routes/places.ts)

struct AutoTripUpload: Codable, Equatable {
    struct Exit: Codable, Equatable {
        let latitude: Double
        let longitude: Double
        let accuracy: Double
        let time: Date
        let precision: ExitPrecision
        let confidence: ExitConfidence
        var address: String?
        var placeName: String?
        var likelyOwnVehicle: Bool
    }
    struct Segment: Codable, Equatable {
        let startTime: Date
        let endTime: Date
        let transportMode: String
        let distanceMeters: Double
        let pointCount: Int
    }

    let clientTripId: String
    let startTime: Date
    let endTime: Date
    var start: RideEndpoint
    var exit: Exit
    let segments: [Segment]
    let points: [TripPoint]
    let totalDistanceMeters: Double

    /// The exit as the app shows it before the server has it
    var localExit: VehicleExit {
        VehicleExit(tripId: "auto_\(clientTripId)", latitude: exit.latitude, longitude: exit.longitude,
                    accuracy: exit.accuracy, time: exit.time, precision: exit.precision,
                    confidence: exit.confidence, address: exit.address, placeName: exit.placeName,
                    parked: false, likelyOwnVehicle: exit.likelyOwnVehicle)
    }
}

struct AutoTripUploadResponse: Codable {
    let tripId: String
    let created: Bool
}

struct PlaceVisitUpload: Codable, Equatable {
    let clientVisitId: String
    let arrivalTime: Date
    var departureTime: Date?
    let latitude: Double
    let longitude: Double
    let accuracy: Double
    var placeName: String?
    var address: String?
    var safeZoneId: String?
}

struct PlaceVisitsUploadBody: Encodable {
    let visits: [PlaceVisitUpload]
}

struct ExitUpdateBody: Encodable {
    var parked: Bool?
    var placeName: String?
    var address: String?
}

struct VisitUpdateBody: Encodable {
    var hidden: Bool?
    var placeName: String?
}

/// Sent with an SOS (SOSTriggerRequest.lastVehicleExit)
struct SOSVehicleExit: Codable, Equatable {
    let latitude: Double
    let longitude: Double
    let accuracy: Double
    let time: Date
    let address: String?
    let precision: ExitPrecision
    let parked: Bool
    /// Sent so the guardians' copy keeps it (the server stores "low" when it is missing)
    var confidence: ExitConfidence? = nil

    init(_ exit: VehicleExit) {
        latitude = exit.latitude; longitude = exit.longitude; accuracy = exit.accuracy
        time = exit.time; address = exit.displayName; precision = exit.precision; parked = exit.parked
        confidence = exit.confidence
    }
}
