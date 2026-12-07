import Foundation
import CoreLocation

// MARK: - Demo: automatic trips (1.1)
//
// Sample rides, the place the person got out and places they stayed, for the
// demo family — public landmarks only (Chengdu for Mom, Toronto for Sarah).
// Mom shares with her guardians; Dad hasn't turned it on (so a guardian sees
// "Ask them to turn it on"). Nothing is read from sensors, nothing is sent.
// Same shapes as routes/trip.ts and routes/places.ts.

final class DemoAutoTrips {
    private let lock = NSLock()
    private var deletedTrips: Set<String> = []
    private var deletedVisits: Set<String> = []
    private var hiddenVisits: Set<String> = []
    private var parked: [String: Bool] = [:]

    private struct Ride {
        let id: String
        let start: Date
        let end: Date
        let from: (lat: Double, lng: Double, name: String)
        let to: (lat: Double, lng: Double, name: String)
        let precision: ExitPrecision
        let parked: Bool
    }

    private static let encoder: JSONEncoder = {
        let e = JSONEncoder()
        e.dateEncodingStrategy = .iso8601
        return e
    }()

    /// People who share their automatic trips with their guardians in the demo
    static func shares(_ personId: String) -> Bool { personId == DemoDataset.momId }

    // MARK: Routing

    /// (status, body), or nil if not an automatic-trips route
    func respond(method: String, path: String, query: [String: String], body: Data?, me: String, language: AppLanguage) -> (Int, Data)? {
        let who = query["userId"] ?? me
        let isMe = who == me
        let t = Names(language: language)
        switch (method, path) {
        case ("GET", "/v1/trip/auto/settings") where !isMe:
            return (200, json(["shared": Self.shares(who)]))

        case ("GET", "/v1/trip/last-exit"):
            guard isMe || Self.shares(who) else { return (403, json(["error": "Not shared"])) }
            let exit = rides(of: who, t).first.map { exitObject($0) }
            return (200, json(["exit": (exit as Any?) ?? NSNull()]))

        case ("GET", "/v1/trip/list"):
            guard isMe || Self.shares(who) else {
                return query["source"] == "auto" ? (403, json(["error": "Not shared"])) : (200, json(["trips": [Any]()]))
            }
            if query["source"] == "manual" { return (200, json(["trips": [Any]()])) }
            return (200, json(["trips": rides(of: who, t).map { summary($0, userId: who) }]))

        case ("GET", "/v1/places/visits"):
            guard isMe || Self.shares(who) else { return (403, json(["error": "Not shared"])) }
            let iso = ISO8601DateFormatter()
            let from = query["from"].flatMap { iso.date(from: $0) } ?? .distantPast
            let to = query["to"].flatMap { iso.date(from: $0) } ?? .distantFuture
            let list = visits(of: who, t)
                .filter { $0.arrivalTime <= to && ($0.departureTime ?? Date()) >= from }
                .filter { isMe || !$0.hidden }
            return (200, encodeObject(["visits": list]))

        case ("PUT", let p) where p.hasPrefix("/v1/places/visits/"):
            let id = String(p.dropFirst("/v1/places/visits/".count))
            if let hidden = bodyBool(body, "hidden") {
                lock.withLock { if hidden { hiddenVisits.insert(id) } else { hiddenVisits.remove(id) } }
            }
            return (200, json(["success": true]))

        case ("DELETE", let p) where p.hasPrefix("/v1/places/visits/"):
            let id = String(p.dropFirst("/v1/places/visits/".count))
            lock.withLock { _ = deletedVisits.insert(id) }
            return (200, json(["success": true]))

        case ("PUT", let p) where p.hasPrefix("/v1/trip/auto_") && p.hasSuffix("/exit"):
            let id = String(p.dropFirst("/v1/trip/".count).dropLast("/exit".count))
            if let value = bodyBool(body, "parked") { lock.withLock { parked[id] = value } }
            return (200, json(["success": true]))

        case ("DELETE", let p) where p.hasPrefix("/v1/trip/auto_"):
            let id = String(p.dropFirst("/v1/trip/".count))
            lock.withLock { _ = deletedTrips.insert(id) }
            return (200, json(["success": true]))

        case ("GET", let p) where p.hasPrefix("/v1/trip/auto_"):
            let id = String(p.dropFirst("/v1/trip/".count))
            let owner = id.contains("sarah") ? DemoDataset.sarahId : DemoDataset.momId
            guard owner == me || Self.shares(owner),
                  let ride = rides(of: owner, t).first(where: { $0.id == id }) else {
                return (404, json(["error": "Trip not found"]))
            }
            let points = Self.points(for: ride)
            let detail: [String: Any] = [
                "trip": summary(ride, userId: owner),
                "points": points.map { ["latitude": $0.latitude, "longitude": $0.longitude, "accuracy": $0.accuracy,
                                        "speed": $0.speed ?? 0, "timestamp": Self.iso($0.timestamp),
                                        "activityType": $0.activityType ?? "automotive"] },
                "segments": [["startTime": Self.iso(ride.start), "endTime": Self.iso(ride.end), "transportMode": "driving",
                              "distanceMeters": Self.distance(points), "pointCount": points.count]],
            ]
            return (200, json(detail))

        default:
            return nil
        }
    }

    // MARK: Data

    private struct Names {
        let language: AppLanguage
        func pick(_ en: String, _ zh: String, _ fr: String, _ ja: String) -> String {
            switch language {
            case .japanese: return ja
            case .french: return fr
            case .traditionalChinese: return zh.applyingTransform(StringTransform("Hans-Hant"), reverse: false) ?? zh
            case .chinese: return zh
            default: return en
            }
        }
        var home: String { pick("Home", "家", "Maison", "自宅") }
        var chunxi: String { pick("Chunxi Road", "春熙路", "Rue Chunxi", "春熙路") }
        var taikoo: String { pick("Taikoo Li", "太古里", "Taikoo Li", "太古里") }
        var park: String { pick("People's Park", "人民公园", "Parc du Peuple", "人民公園") }
        var union: String { pick("Union Station", "联合车站", "Union Station", "ユニオン駅") }
        var market: String { pick("St. Lawrence Market", "圣劳伦斯市场", "Marché St. Lawrence", "セント・ローレンス・マーケット") }
        var office: String { pick("King St W", "国王街西", "King St O", "キング・ストリート西") }
    }

    private func rides(of personId: String, _ t: Names, now: Date = Date()) -> [Ride] {
        let home = DemoStore.spot(of: DemoDataset.momId)
        let all: [Ride]
        switch personId {
        case DemoDataset.momId:
            all = [
                Ride(id: "auto_demo_mom_1", start: now.addingTimeInterval(-2.6 * 3600), end: now.addingTimeInterval(-2.3 * 3600),
                     from: (home.latitude, home.longitude, t.home), to: (30.6573, 104.0808, t.chunxi),
                     precision: .precise, parked: false),
                Ride(id: "auto_demo_mom_2", start: now.addingTimeInterval(-26 * 3600), end: now.addingTimeInterval(-25.6 * 3600),
                     from: (30.6553, 104.0830, t.taikoo), to: (home.latitude, home.longitude, t.home),
                     precision: .precise, parked: false),
                Ride(id: "auto_demo_mom_3", start: now.addingTimeInterval(-29 * 3600), end: now.addingTimeInterval(-28.7 * 3600),
                     from: (30.6575, 104.0590, t.park), to: (30.6553, 104.0830, t.taikoo),
                     precision: .approximate, parked: false),
            ]
        case DemoDataset.sarahId:
            all = [
                Ride(id: "auto_demo_sarah_1", start: now.addingTimeInterval(-3.2 * 3600), end: now.addingTimeInterval(-2.9 * 3600),
                     from: (43.6453, -79.3806, t.union), to: (43.6487, -79.3716, t.market),
                     precision: .precise, parked: true),
                Ride(id: "auto_demo_sarah_2", start: now.addingTimeInterval(-27 * 3600), end: now.addingTimeInterval(-26.7 * 3600),
                     from: (43.6476, -79.3871, t.office), to: (43.6453, -79.3806, t.union),
                     precision: .approximate, parked: false),
            ]
        default:
            all = []
        }
        return lock.withLock {
            all.filter { !deletedTrips.contains($0.id) }.map {
                Ride(id: $0.id, start: $0.start, end: $0.end, from: $0.from, to: $0.to,
                     precision: $0.precision, parked: parked[$0.id] ?? $0.parked)
            }
        }
    }

    private func visits(of personId: String, _ t: Names, now: Date = Date()) -> [PlaceVisit] {
        let list: [PlaceVisit]
        switch personId {
        case DemoDataset.momId:
            list = [
                PlaceVisit(id: "demo_mom_v1", arrivalTime: now.addingTimeInterval(-2.25 * 3600), departureTime: now.addingTimeInterval(-0.9 * 3600),
                           latitude: 30.6573, longitude: 104.0808, accuracy: 25, placeName: t.chunxi),
                PlaceVisit(id: "demo_mom_v2", arrivalTime: now.addingTimeInterval(-28.6 * 3600), departureTime: now.addingTimeInterval(-26.1 * 3600),
                           latitude: 30.6553, longitude: 104.0830, accuracy: 30, placeName: t.taikoo),
                PlaceVisit(id: "demo_mom_v3", arrivalTime: now.addingTimeInterval(-31 * 3600), departureTime: now.addingTimeInterval(-29.1 * 3600),
                           latitude: 30.6575, longitude: 104.0590, accuracy: 40, placeName: t.park),
            ]
        case DemoDataset.sarahId:
            list = [
                PlaceVisit(id: "demo_sarah_v1", arrivalTime: now.addingTimeInterval(-2.85 * 3600), departureTime: now.addingTimeInterval(-1.5 * 3600),
                           latitude: 43.6487, longitude: -79.3716, accuracy: 20, placeName: t.market),
                PlaceVisit(id: "demo_sarah_v2", arrivalTime: now.addingTimeInterval(-34 * 3600), departureTime: now.addingTimeInterval(-27.1 * 3600),
                           latitude: 43.6476, longitude: -79.3871, accuracy: 35, placeName: t.office),
            ]
        default:
            list = []
        }
        return lock.withLock {
            list.filter { !deletedVisits.contains($0.id) }.map {
                var v = $0
                v.hidden = hiddenVisits.contains(v.id)
                return v
            }
        }
    }

    // MARK: Shapes

    private func exitObject(_ r: Ride) -> [String: Any] {
        ["tripId": r.id, "latitude": r.to.lat, "longitude": r.to.lng, "accuracy": r.precision == .precise ? 12 : 90,
         "time": Self.iso(r.end.addingTimeInterval(45)), "precision": r.precision.rawValue, "confidence": "high",
         "placeName": r.to.name, "parked": r.parked, "likelyOwnVehicle": false]
    }

    private func summary(_ r: Ride, userId: String) -> [String: Any] {
        let points = Self.points(for: r)
        return [
            "id": r.id, "userId": userId, "status": "completed",
            "startTime": Self.iso(r.start), "endTime": Self.iso(r.end),
            "totalDistanceMeters": Self.distance(points), "pointCount": points.count,
            "durationSeconds": r.end.timeIntervalSince(r.start), "primaryTransportMode": "driving",
            "source": "auto", "exit": exitObject(r),
            "start": ["latitude": r.from.lat, "longitude": r.from.lng, "accuracy": 20, "placeName": r.from.name],
        ]
    }

    /// A gently curved line between the two ends, one point every ~30 s
    private static func points(for r: Ride) -> [TripPoint] {
        let n = 24
        let duration = r.end.timeIntervalSince(r.start)
        return (0...n).map { i in
            let f = Double(i) / Double(n)
            let bend = sin(f * .pi) * 0.0025
            return TripPoint(latitude: r.from.lat + (r.to.lat - r.from.lat) * f + bend,
                             longitude: r.from.lng + (r.to.lng - r.from.lng) * f - bend,
                             accuracy: 10, altitude: nil, speed: i == 0 || i == n ? 0 : 9,
                             timestamp: r.start.addingTimeInterval(duration * f), activityType: "automotive")
        }
    }

    private static func distance(_ points: [TripPoint]) -> Double {
        zip(points, points.dropFirst()).reduce(0) { sum, pair in
            sum + CLLocation(latitude: pair.0.latitude, longitude: pair.0.longitude)
                .distance(from: CLLocation(latitude: pair.1.latitude, longitude: pair.1.longitude))
        }
    }

    private static func iso(_ date: Date) -> String {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f.string(from: date)
    }

    private func bodyBool(_ body: Data?, _ key: String) -> Bool? {
        guard let data = body,
              let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return nil }
        return object[key] as? Bool
    }

    private func json(_ object: Any) -> Data {
        (try? JSONSerialization.data(withJSONObject: object)) ?? Data("null".utf8)
    }

    private func encodeObject<T: Encodable>(_ value: T) -> Data {
        (try? Self.encoder.encode(value)) ?? Data("null".utf8)
    }
}
