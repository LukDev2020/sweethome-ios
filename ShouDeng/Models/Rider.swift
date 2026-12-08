import Foundation
import CoreLocation

// MARK: - Rider mode (delivery / rideshare riders)
//
// A protected person who rides for work turns on Rider mode (Settings → Home screen).
// They work in shifts and look out for other riders in a small invite-only crew: an
// SOS alerts the crew nearest first, alongside their guardians. Server: /v1/crew.

struct Crew: Codable, Equatable {
    let id: String
    let name: String
    let inviteCode: String
    let isOwner: Bool
    let members: [CrewMember]
    let cautions: [CrewCaution]
    /// Who watches my shifts (crew mates and guardians); the next shift starts with them
    var myWatcherIds: [String]? = nil
    /// Settings → Rider, as the server holds them
    var myPrefs: RiderCrewPrefs? = nil

    /// Joining link shown as a QR code. A web link (universal link): opens the app when
    /// installed, otherwise a page with the code and the App Store (web/crew.html)
    var inviteURL: URL { URL(string: "\(DeepLinkRouter.webBase)/crew/\(inviteCode)")! }
}

struct CrewMember: Codable, Identifiable, Equatable {
    let id: String
    let name: String
    let initial: String
    let onShift: Bool
    let latitude: Double?
    let longitude: Double?
    let locationAt: Date?
    let distanceM: Int?
    /// They watch my shifts / I watch theirs
    var watchesMe: Bool? = nil
    var iWatch: Bool? = nil
    /// They chose to show the crew an approximate position (~200 m)
    var approximate: Bool? = nil

    var coordinate: CLLocationCoordinate2D? {
        guard let latitude, let longitude else { return nil }
        return CLLocationCoordinate2D(latitude: latitude, longitude: longitude)
    }
}

struct CrewCaution: Codable, Identifiable, Equatable {
    let id: String
    let latitude: Double
    let longitude: Double
    let note: String
    let createdAt: Date?
    var coordinate: CLLocationCoordinate2D { CLLocationCoordinate2D(latitude: latitude, longitude: longitude) }
}

struct CrewResponseEntry: Codable, Identifiable, Equatable {
    let memberId: String
    let name: String
    let response: String   // "going" | "cant_help"
    let at: Date?
    let distanceM: Int?
    var id: String { memberId }
    var isGoing: Bool { response == "going" }
}

/// A crew mate's open SOS, as the crew sees it.
struct CrewAlert: Codable, Identifiable, Equatable {
    let sosEventId: String
    let riderId: String
    let riderName: String
    let triggeredAt: Date?
    let latitude: Double?
    let longitude: Double?
    let distanceM: Int?
    let myResponse: String?
    let responses: [CrewResponseEntry]
    var id: String { sosEventId }

    var coordinate: CLLocationCoordinate2D? {
        guard let latitude, let longitude else { return nil }
        return CLLocationCoordinate2D(latitude: latitude, longitude: longitude)
    }
}

struct CrewEnvelope: Decodable { let crew: Crew? }
/// A crew mate set off somewhere and told the crew ("on my way"); no coordinates
struct CrewDepart: Decodable, Identifiable, Equatable {
    let tripId: String
    let riderId: String
    let riderName: String
    let destinationName: String?
    let eta: Date?
    let startedAt: Date?
    var id: String { tripId }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        tripId = try c.decode(String.self, forKey: .tripId)
        riderId = c.lossy(String.self, .riderId) ?? ""
        riderName = c.lossy(String.self, .riderName) ?? ""
        destinationName = c.lossy(String.self, .destinationName)
        eta = c.lossy(Date.self, .eta)
        startedAt = c.lossy(Date.self, .startedAt)
    }

    init(tripId: String, riderId: String, riderName: String, destinationName: String?, eta: Date?, startedAt: Date?) {
        self.tripId = tripId
        self.riderId = riderId
        self.riderName = riderName
        self.destinationName = destinationName
        self.eta = eta
        self.startedAt = startedAt
    }

    private enum CodingKeys: String, CodingKey { case tripId, riderId, riderName, destinationName, eta, startedAt }
}

struct CrewAlertsEnvelope: Decodable {
    let alerts: [CrewAlert]
    /// Crew mates on their way somewhere (absent from older servers)
    var departs: [CrewDepart] = []

    private enum CodingKeys: String, CodingKey { case alerts, departs }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        alerts = try c.decode([CrewAlert].self, forKey: .alerts)
        departs = c.lossy(LossyArray<CrewDepart>.self, .departs)?.elements ?? []
    }
}

/// The rider's current shift (kept on the phone; the server knows on/off and the planned end).
struct RiderShift: Codable, Equatable {
    let startedAt: Date
    let plannedEnd: Date?
    /// Crew mates and family watching this shift
    var watcherIds: [String]? = nil
}

enum RiderFormat {
    /// "220 m" / "1.2 km"
    static func distance(_ meters: Int?) -> String? {
        guard let meters else { return nil }
        return meters >= 1000 ? String(format: "%.1f km", Double(meters) / 1000) : "\(max(10, (meters / 10) * 10)) m"
    }

    /// Police assistance (non-emergency) line, where we know it
    static func policeAssistanceNumber(country: String) -> String? {
        switch country.uppercased() {
        case "AU": return "131444"
        case "GB": return "101"
        case "NZ": return "105"
        default: return nil
        }
    }
}

// MARK: - Family watch back
//
// The person being cared for can look after their guardian too (the guardian agrees).
// Covered by the carer's plan — it takes no household seat. Server: /v1/watch-back.

struct WatchBackEntry: Codable, Identifiable, Equatable {
    let id: String
    let name: String
    /// "none" | "pending" | "active"
    let state: String
}

struct WatchBackOverview: Codable, Equatable {
    /// My guardians and whether I watch them back
    let guardians: [WatchBackEntry]
    /// People I look after and whether they watch me back
    let people: [WatchBackEntry]
}

struct WatchBackStateResponse: Decodable { let state: String? }
