import Foundation
import CoreLocation
import MapKit
import UIKit

// MARK: - Trip statistics
//
// Shared by the live track screen, the trip detail map and the PDF report.
// Pure functions of the recorded points, so they are unit-tested directly.

struct TripStats: Equatable {
    var distanceMeters: Double = 0
    var durationSeconds: TimeInterval = 0
    /// Time spent faster than a slow walk (stops and GPS jitter don't count)
    var movingSeconds: TimeInterval = 0
    /// Over the moving time, m/s
    var averageSpeed: Double = 0
    /// m/s; a single GPS jump can't set it (see `segmentSpeed`)
    var maxSpeed: Double = 0
    /// Metres climbed / descended, ignoring wobbles under `elevationNoise`
    var elevationGain: Double = 0
    var elevationLoss: Double = 0
    var minAltitude: Double?
    var maxAltitude: Double?
    /// Median horizontal accuracy, metres
    var typicalAccuracy: Double?

    static let movingThreshold: Double = 0.5        // m/s
    static let elevationNoise: Double = 3           // m
    /// Faster than this between two fixes is a GPS jump, not travel
    static let implausibleSpeed: Double = 120       // m/s (≈ 430 km/h)

    static func compute(_ points: [TripPoint]) -> TripStats {
        var s = TripStats()
        guard let first = points.first, let last = points.last else { return s }
        // Duration: first to last point (the server's definition too)
        s.durationSeconds = max(0, last.timestamp.timeIntervalSince(first.timestamp))

        // Distance and moving time: the server's rule (TrackAccumulator), so the list,
        // the trip screen and the PDF give the same figure
        let track = TrackAccumulator.totals(points)
        s.distanceMeters = track.distanceMeters
        s.movingSeconds = track.movingSeconds
        for (a, b) in zip(points, points.dropFirst()) where b.accuracy <= TrackAccumulator.maxAccuracy {
            let d = distance(a, b)
            let dt = b.timestamp.timeIntervalSince(a.timestamp)
            guard let v = segmentSpeed(a, b, distance: d, dt: dt) else { continue }
            s.maxSpeed = max(s.maxSpeed, v)
        }
        s.averageSpeed = s.movingSeconds > 0 ? s.distanceMeters / s.movingSeconds : 0
        // The phone's speed readings lag distance / time a little: an average above
        // the top speed reads as a bug
        s.maxSpeed = max(s.maxSpeed, s.averageSpeed)

        // Climb with hysteresis: only count a change once it exceeds the noise
        let altitudes = points.compactMap(\.altitude)
        if let a0 = altitudes.first {
            s.minAltitude = altitudes.min()
            s.maxAltitude = altitudes.max()
            var anchor = a0
            for a in altitudes.dropFirst() {
                let delta = a - anchor
                if delta >= elevationNoise { s.elevationGain += delta; anchor = a }
                else if delta <= -elevationNoise { s.elevationLoss -= delta; anchor = a }
            }
        }

        let accuracies = points.map(\.accuracy).filter { $0 >= 0 }.sorted()
        if !accuracies.isEmpty { s.typicalAccuracy = accuracies[accuracies.count / 2] }
        return s
    }

    /// Speed between two fixes: the phone's own reading when it has one,
    /// else distance / time. nil for a GPS jump (implausibly fast).
    static func segmentSpeed(_ a: TripPoint, _ b: TripPoint, distance d: Double, dt: TimeInterval) -> Double? {
        let derived = dt > 0 ? d / dt : 0
        if dt > 0, derived > implausibleSpeed { return nil }
        if let reported = b.speed, reported >= 0 { return min(reported, implausibleSpeed) }
        return derived
    }

    static func distance(_ a: TripPoint, _ b: TripPoint) -> Double {
        CLLocation(latitude: a.latitude, longitude: a.longitude)
            .distance(from: CLLocation(latitude: b.latitude, longitude: b.longitude))
    }

    /// Compass bearing a → b in degrees (0 = north)
    static func bearing(from a: CLLocationCoordinate2D, to b: CLLocationCoordinate2D) -> Double {
        let rad = Double.pi / 180
        let la1 = a.latitude * rad, la2 = b.latitude * rad, dLon = (b.longitude - a.longitude) * rad
        let y = sin(dLon) * cos(la2)
        let x = cos(la1) * sin(la2) - sin(la1) * cos(la2) * cos(dLon)
        let deg = atan2(y, x) / rad
        return deg < 0 ? deg + 360 : deg
    }

    /// Places the person stayed within `radius` metres for at least `minDuration`
    static func stops(_ points: [TripPoint], radius: Double = 50, minDuration: TimeInterval = 180) -> [TripStop] {
        var stops: [TripStop] = []
        var i = 0
        while i < points.count {
            let anchor = points[i]
            var j = i + 1
            while j < points.count, distance(anchor, points[j]) <= radius { j += 1 }
            let end = points[j - 1]
            let duration = end.timestamp.timeIntervalSince(anchor.timestamp)
            if duration >= minDuration {
                stops.append(TripStop(latitude: anchor.latitude, longitude: anchor.longitude,
                                      start: anchor.timestamp, end: end.timestamp))
                i = j
            } else {
                i += 1
            }
        }
        return stops
    }
}

// MARK: - Distance / moving time (the server's rule)

/// Distance and moving time of a track, with the same rule as the server
/// (functions/src/services/tripTrack.ts `advanceTrack`):
///  1. a fix less accurate than 50 m is left out (it still counts for duration);
///  2. a fix more than 120 m/s from the last one taken is a jump: left out (three in a
///     row: the phone really moved — start again from there, nothing counted);
///  3. the position is the average of the last 5 accurate fixes within 30 s, its
///     accuracy their mean accuracy ÷ √n;
///  4. a step from the last counted position counts once it is longer than twice the
///     two positions' accuracy, at 0.5 m/s or more (the phone's speed, else
///     distance ÷ time); a slower step only moves the anchor;
///  5. moving time: each counted step's distance ÷ its speed (at most its time).
/// GPS wander while standing still adds nothing; a 1 km walk reads about 1 km.
struct TrackAccumulator: Equatable {
    static let maxAccuracy: Double = 50
    static let minMovingSpeed: Double = 0.5
    static let implausibleSpeed: Double = 120
    static let smoothFixes = 5
    static let smoothWindow: TimeInterval = 30
    static let stepAccuracyFactor: Double = 2
    static let jumpReset = 3

    private struct Fix: Equatable { var latitude: Double; var longitude: Double; var accuracy: Double; var t: Date }

    private(set) var distanceMeters: Double = 0
    private(set) var movingSeconds: TimeInterval = 0
    private(set) var maxSpeed: Double = 0
    /// Points with a time (accurate or not)
    private(set) var usable = 0
    private(set) var firstAt: Date?
    private(set) var lastAt: Date?
    private var window: [Fix] = []
    private var anchor: Fix?
    private var lastFix: Fix?
    private var jumps = 0

    /// First to last point
    var durationSeconds: TimeInterval {
        guard usable >= 2, let firstAt, let lastAt else { return 0 }
        return max(0, lastAt.timeIntervalSince(firstAt))
    }

    /// A whole track, in time order
    static func totals(_ points: [TripPoint]) -> TrackAccumulator {
        var t = TrackAccumulator()
        for p in points.enumerated().sorted(by: { ($0.element.timestamp, $0.offset) < ($1.element.timestamp, $1.offset) }) {
            t.add(p.element)
        }
        return t
    }

    /// Earth radius of the server's haversine (the two must agree to the metre)
    static func haversine(_ lat1: Double, _ lon1: Double, _ lat2: Double, _ lon2: Double) -> Double {
        let r = 6_371_000.0, rad = Double.pi / 180
        let dLat = (lat2 - lat1) * rad, dLon = (lon2 - lon1) * rad
        let a = pow(sin(dLat / 2), 2) + cos(lat1 * rad) * cos(lat2 * rad) * pow(sin(dLon / 2), 2)
        return r * 2 * atan2(sqrt(a), sqrt(1 - a))
    }

    /// The next point (time order; an older one is ignored)
    mutating func add(_ p: TripPoint) {
        guard p.latitude.isFinite, p.longitude.isFinite else { return }
        if let lastAt, p.timestamp < lastAt { return }
        usable += 1
        if firstAt == nil { firstAt = p.timestamp }
        lastAt = p.timestamp

        let acc = p.accuracy.isFinite && p.accuracy >= 0 ? p.accuracy : 0
        guard acc <= Self.maxAccuracy else { return }
        let fix = Fix(latitude: p.latitude, longitude: p.longitude, accuracy: acc, t: p.timestamp)
        if let last = lastFix {
            let dt = fix.t.timeIntervalSince(last.t)
            guard dt > 0 else { return }
            let d = Self.haversine(last.latitude, last.longitude, fix.latitude, fix.longitude)
            if d / dt > Self.implausibleSpeed {
                jumps += 1
                if jumps < Self.jumpReset { return }
                window = []
                anchor = nil
            }
        }
        jumps = 0
        lastFix = fix
        window.append(fix)
        window = Array(window.filter { fix.t.timeIntervalSince($0.t) <= Self.smoothWindow }.suffix(Self.smoothFixes))
        let n = Double(window.count)
        let here = Fix(latitude: window.reduce(0) { $0 + $1.latitude } / n,
                       longitude: window.reduce(0) { $0 + $1.longitude } / n,
                       accuracy: window.reduce(0) { $0 + $1.accuracy } / n / n.squareRoot(),
                       t: fix.t)
        guard let from = anchor else { anchor = here; return }
        let dt = here.t.timeIntervalSince(from.t)
        guard dt > 0 else { return }
        let d = Self.haversine(from.latitude, from.longitude, here.latitude, here.longitude)
        guard d >= Self.stepAccuracyFactor * (from.accuracy + here.accuracy) else { return }
        let v = (p.speed.map { $0.isFinite && $0 >= 0 } ?? false) ? p.speed! : d / dt
        if v < Self.minMovingSpeed || d / dt > Self.implausibleSpeed { anchor = here; return }
        distanceMeters += d
        movingSeconds += min(dt, d / v)
        maxSpeed = max(maxSpeed, min(v, Self.implausibleSpeed))
        anchor = here
    }
}

// MARK: - Times in the person's zone

/// A time shown where the person was: "10:20", with the zone's abbreviation when the
/// viewer's clock differs ("10:20 GMT+8") and the date when it isn't today there
/// ("Dec 4 10:20"). A guardian in Toronto watching a trip in Shanghai used to see
/// Toronto times without a word.
enum ZonedTime {
    static func string(_ date: Date, zone: TimeZone?, viewer: TimeZone = .current, now: Date = Date(),
                       locale: Locale? = nil, timeFormat: String? = "HH:mm") -> String {
        let z = zone ?? viewer
        let loc = locale ?? Locale(identifier: LanguageManager.shared.current.rawValue)
        let tf = DateFormatter()
        tf.locale = loc
        tf.timeZone = z
        if let timeFormat { tf.dateFormat = timeFormat } else { tf.dateStyle = .none; tf.timeStyle = .short }
        var out = tf.string(from: date)
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = z
        if !cal.isDate(date, inSameDayAs: now) {
            let df = DateFormatter()
            df.locale = loc
            df.timeZone = z
            df.setLocalizedDateFormatFromTemplate("MMMd")
            out = df.string(from: date) + " " + out
        }
        if differs(z, viewer, at: date) { out += " " + abbreviation(z, at: date) }
        return out
    }

    /// The two clocks read differently at `date`
    static func differs(_ a: TimeZone, _ b: TimeZone, at date: Date) -> Bool {
        a.secondsFromGMT(for: date) != b.secondsFromGMT(for: date)
    }

    /// "GMT+8", "EST", "GMT+5:30"
    static func abbreviation(_ zone: TimeZone, at date: Date) -> String {
        zone.abbreviation(for: date) ?? zone.identifier
    }
}

/// A file name safe on every system: no path or reserved characters, no control characters
enum TripFileName {
    static func sanitize(_ s: String, maxLength: Int = 40) -> String {
        let banned = CharacterSet(charactersIn: "/\\:?%*|\"<>").union(.controlCharacters).union(.newlines)
        let cleaned = s.unicodeScalars.map { banned.contains($0) ? " " : String($0) }.joined()
            .split(whereSeparator: { $0 == " " }).joined(separator: "-")
            .trimmingCharacters(in: CharacterSet(charactersIn: ".-"))
        return String(cleaned.prefix(maxLength))
    }

    /// "trip-2026-12-09-Park.gpx": the date where the person was, the destination when known
    static func gpx(kind: String, start: Date, zone: TimeZone?, destination: String?) -> String {
        let df = DateFormatter()
        df.locale = Locale(identifier: "en_US_POSIX")
        df.timeZone = zone ?? .current
        df.dateFormat = "yyyy-MM-dd"
        var name = "\(kind)-\(df.string(from: start))"
        let place = destination.map { sanitize($0) } ?? ""
        if !place.isEmpty { name += "-\(place)" }
        return name + ".gpx"
    }
}

struct TripStop: Equatable {
    let latitude: Double
    let longitude: Double
    let start: Date
    let end: Date
    var duration: TimeInterval { end.timeIntervalSince(start) }
}

// MARK: - Speed colours (Garmin-style track)

enum TrackSpeedBand: Int, CaseIterable {
    case slow, moderate, fast, veryFast

    /// < 5 km/h walking · < 20 km/h running / cycling · < 60 km/h town driving · faster
    static func band(for speed: Double) -> TrackSpeedBand {
        switch speed * 3.6 {
        case ..<5: return .slow
        case ..<20: return .moderate
        case ..<60: return .fast
        default: return .veryFast
        }
    }

    var uiColor: UIColor {
        switch self {
        case .slow: return UIColor(red: 63/255, green: 143/255, blue: 110/255, alpha: 1)    // green
        case .moderate: return UIColor(red: 61/255, green: 154/255, blue: 192/255, alpha: 1) // blue
        case .fast: return UIColor(red: 232/255, green: 163/255, blue: 61/255, alpha: 1)     // amber
        case .veryFast: return UIColor(red: 214/255, green: 69/255, blue: 65/255, alpha: 1)  // red
        }
    }

    var rangeLabel: String {
        switch self {
        case .slow: return "< 5 km/h"
        case .moderate: return "5–20 km/h"
        case .fast: return "20–60 km/h"
        case .veryFast: return "> 60 km/h"
        }
    }
}

/// A run of consecutive points in one speed band (the line is drawn as a few
/// coloured polylines, not one per point).
struct TrackRun: Equatable {
    let band: TrackSpeedBand
    let coordinates: [CLLocationCoordinate2D]

    static func == (l: TrackRun, r: TrackRun) -> Bool {
        l.band == r.band && l.coordinates.count == r.coordinates.count
            && zip(l.coordinates, r.coordinates).allSatisfy { $0.latitude == $1.latitude && $0.longitude == $1.longitude }
    }

    static func runs(_ points: [TripPoint]) -> [TrackRun] {
        guard points.count > 1 else { return [] }
        var runs: [TrackRun] = []
        var band: TrackSpeedBand?
        var coords: [CLLocationCoordinate2D] = []
        for (a, b) in zip(points, points.dropFirst()) {
            let d = TripStats.distance(a, b)
            let dt = b.timestamp.timeIntervalSince(a.timestamp)
            let v = TripStats.segmentSpeed(a, b, distance: d, dt: dt) ?? 0
            let next = TrackSpeedBand.band(for: v)
            let ca = CLLocationCoordinate2D(latitude: a.latitude, longitude: a.longitude)
            let cb = CLLocationCoordinate2D(latitude: b.latitude, longitude: b.longitude)
            if next == band {
                coords.append(cb)
            } else {
                if let band, coords.count > 1 { runs.append(TrackRun(band: band, coordinates: coords)) }
                band = next
                coords = [ca, cb]   // shares the joint with the previous run: no gaps
            }
        }
        if let band, coords.count > 1 { runs.append(TrackRun(band: band, coordinates: coords)) }
        return runs
    }
}

// MARK: - Formatting

enum TripFormat {
    static func distance(_ m: Double) -> String {
        m >= 1000 ? String(format: "%.2f km", m / 1000) : String(format: "%.0f m", m)
    }

    static func speed(_ mps: Double) -> String {
        String(format: "%.1f km/h", mps * 3.6)
    }

    static func duration(_ s: TimeInterval) -> String {
        let t = Int(max(0, s))
        return t >= 3600
            ? String(format: "%d:%02d:%02d", t / 3600, (t % 3600) / 60, t % 60)
            : String(format: "%02d:%02d", t / 60, t % 60)
    }

    static func metres(_ m: Double?) -> String {
        guard let m else { return "—" }
        return String(format: "%.0f m", m)
    }
}

// MARK: - PDF report

struct TripReportInput {
    var personName: String
    var points: [TripPoint]
    /// Still being recorded (live track export)
    var inProgress: Bool = false
    var generatedAt: Date = Date()

    // Automatic rides (1.1)
    enum Kind { case trip, day }
    var kind: Kind = .trip
    var start: RideEndpoint?
    var exit: VehicleExit?
    var segments: [TripRecord.TripSegment] = []
    /// Places stayed (day report)
    var visits: [PlaceVisit] = []
    /// The day report's rides
    var rides: [DayRide] = []
    /// A guardian exported someone else's data: named in the footer
    var exportedBy: String?
    /// Next stop the trip was started with: where to, expected and actual arrival
    var destination: TripDestination?
    var eta: Date?
    var arrivedAt: Date?
    /// The trip's totals as the server keeps them (the list and trip screen show
    /// these): the summary prints the same figures. nil: computed from `points`.
    var serverDistanceMeters: Double?
    var serverDurationSeconds: TimeInterval?
    /// The zone every time in the report is shown in (and printed on it).
    /// nil: the zone of the place the trip started (looked up when the map is
    /// drawn), else the phone's. A Shanghai ride exported on a Toronto phone
    /// used to show Toronto times, unlabelled — the previous evening.
    var timeZone: TimeZone?

    /// The zone the report is drawn in
    var reportTimeZone: TimeZone { timeZone ?? .current }

    /// Day report: the window the rides and places were picked from (a calendar day
    /// in `timeZone`), printed as the report's date and period. nil: the date of
    /// the first ride (or place).
    var dayWindow: DateInterval?

    /// Each ride is its own line: the day report used to join one ride's end to
    /// the next ride's start with a straight line across the map
    var tracks: [[TripPoint]] {
        if kind == .day {
            let rides = rides.map(\.points).filter { !$0.isEmpty }
            if !rides.isEmpty { return rides }
        }
        return points.isEmpty ? [] : [points]
    }

    struct DayRide {
        let start: Date
        let end: Date
        let distanceMeters: Double
        let exit: VehicleExit?
        let points: [TripPoint]
    }

    /// Pins on the map: exits and places
    var markers: [ReportMarker] {
        var m: [ReportMarker] = []
        if let exit { m.append(ReportMarker(coordinate: exit.coordinate, kind: exit.parked ? .parked : .exit)) }
        for r in rides { if let e = r.exit { m.append(ReportMarker(coordinate: e.coordinate, kind: e.parked ? .parked : .exit)) } }
        for v in visits where !v.hidden { m.append(ReportMarker(coordinate: v.coordinate, kind: .place)) }
        return m
    }
}

struct ReportMarker {
    enum Kind { case exit, parked, place }
    let coordinate: CLLocationCoordinate2D
    let kind: Kind
}

// MARK: - GPX (trip detail, day export)

enum TripGPX {
    static let namespace = "http://www.topografix.com/GPX/1/1"
    /// Garmin's TrackPointExtension v2 carries speed (m/s); GPX 1.1 has no <speed>
    static let tpxNamespace = "http://www.garmin.com/xmlschemas/TrackPointExtension/v2"
    /// A new <trkseg> after this long without a point…
    static let gapSeconds: TimeInterval = 5 * 60
    /// …or a step this long that is also implausibly fast (a GPS jump)
    static let jumpMeters: Double = 1000

    /// Text for an element: characters XML 1.0 forbids (control characters, U+FFFE/F)
    /// dropped, markup escaped. A name with a stray control character made the whole
    /// file unreadable.
    static func escape(_ s: String) -> String {
        let allowed = s.unicodeScalars.filter { u in
            switch u.value {
            case 0x9, 0xA, 0xD: return true
            case 0x0...0x1F, 0x7F, 0xFFFE, 0xFFFF: return false
            default: return true
            }
        }
        return String(String.UnicodeScalarView(allowed))
            .replacingOccurrences(of: "&", with: "&amp;").replacingOccurrences(of: "<", with: "&lt;")
            .replacingOccurrences(of: ">", with: "&gt;").replacingOccurrences(of: "\"", with: "&quot;")
            .replacingOccurrences(of: "'", with: "&apos;")
    }

    private static let iso = ISO8601DateFormatter()

    /// One trip: waypoints (where the person got out, places) first, as GPX 1.1 orders them
    static func build(name: String, points: [TripPoint], auto: Bool, exit: VehicleExit?, visits: [PlaceVisit]) -> String {
        buildDay(rides: [(name, points, exit)], auto: auto, visits: visits)
    }

    static func buildDay(rides: [(name: String, points: [TripPoint], exit: VehicleExit?)], auto: Bool = true,
                         visits: [PlaceVisit]) -> String {
        let L = LanguageManager.shared
        var gpx = "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n"
        gpx += "<gpx version=\"1.1\" creator=\"Beaconify\" xmlns=\"\(namespace)\" xmlns:gpxtpx=\"\(tpxNamespace)\""
        gpx += " xmlns:xsi=\"http://www.w3.org/2001/XMLSchema-instance\""
        gpx += " xsi:schemaLocation=\"\(namespace) http://www.topografix.com/GPX/1/1/gpx.xsd\">\n"
        for ride in rides {
            guard let e = ride.exit else { continue }
            let title = String(format: L.localized("trip.row.gotOut"), AutoTripFormat.time(e.time))
            gpx += "  <wpt lat=\"\(e.latitude)\" lon=\"\(e.longitude)\">\n"
            gpx += "    <time>\(iso.string(from: e.time))</time>\n"
            gpx += "    <name>\(escape(title))</name>\n"
            if let d = e.displayName { gpx += "    <desc>\(escape(d))</desc>\n" }
            gpx += "    <type>\(e.parked ? "parked" : "vehicle_exit")</type>\n  </wpt>\n"
        }
        for v in visits where !v.hidden {
            gpx += "  <wpt lat=\"\(v.latitude)\" lon=\"\(v.longitude)\">\n"
            gpx += "    <time>\(iso.string(from: v.arrivalTime))</time>\n"
            gpx += "    <name>\(escape(v.displayName ?? L.localized("autotrip.places.unnamed")))</name>\n"
            gpx += "    <desc>\(escape(AutoTripFormat.range(v)))</desc>\n"
            gpx += "    <type>visit</type>\n  </wpt>\n"
        }
        for ride in rides {
            gpx += "  <trk>\n    <name>\(escape(ride.name))</name>\n"
            if auto { gpx += "    <type>automotive</type>\n" }
            // The ride and the walk after it are separate segments; so are both sides
            // of a gap or a GPS jump (no straight line drawn across)
            let groups = segments(ride.points)
            for group in groups {
                gpx += "    <trkseg>\n"
                for p in group {
                    gpx += "      <trkpt lat=\"\(p.latitude)\" lon=\"\(p.longitude)\">\n"
                    if let alt = p.altitude { gpx += "        <ele>\(alt)</ele>\n" }
                    gpx += "        <time>\(iso.string(from: p.timestamp))</time>\n"
                    if let spd = p.speed, spd.isFinite, spd >= 0 {
                        gpx += "        <extensions><gpxtpx:TrackPointExtension><gpxtpx:speed>\(spd)</gpxtpx:speed>"
                        gpx += "</gpxtpx:TrackPointExtension></extensions>\n"
                    }
                    gpx += "      </trkpt>\n"
                }
                gpx += "    </trkseg>\n"
            }
            gpx += "  </trk>\n"
        }
        gpx += "</gpx>\n"
        return gpx
    }

    /// Split where the line must not be drawn through: a gap over 5 min, a jump, a mode change
    static func segments(_ points: [TripPoint]) -> [[TripPoint]] {
        var groups: [[TripPoint]] = []
        var prev: TripPoint?
        for p in points where p.latitude.isFinite && p.longitude.isFinite {
            var split = prev == nil
            if let a = prev {
                let dt = p.timestamp.timeIntervalSince(a.timestamp)
                let d = TrackAccumulator.haversine(a.latitude, a.longitude, p.latitude, p.longitude)
                if dt > gapSeconds { split = true }
                else if d > jumpMeters, dt <= 0 || d / dt > TrackAccumulator.implausibleSpeed { split = true }
                else if a.activityType != p.activityType { split = true }
            }
            if split { groups.append([]) }
            groups[groups.count - 1].append(p)
            prev = p
        }
        return groups
    }
}

enum TripReportPDF {

    static let pageSize = CGSize(width: 595, height: 842)   // A4 at 72 dpi
    static let margin: CGFloat = 40
    static let maxLogRows = 300

    private static let navy = UIColor(red: 1/255, green: 69/255, blue: 129/255, alpha: 1)
    private static let ink = UIColor(red: 14/255, green: 43/255, blue: 74/255, alpha: 1)
    private static let muted = UIColor(red: 14/255, green: 43/255, blue: 74/255, alpha: 0.55)
    private static let rule = UIColor(red: 1/255, green: 69/255, blue: 129/255, alpha: 0.15)

    /// The PDF, with an Apple Maps picture of the route (`includeMap`; falls back
    /// to a plain drawing of the line when the map can't be loaded, e.g. offline).
    /// With `includeMap` (the online path) and no `input.timeZone`, the zone of the
    /// first position is looked up too; otherwise the phone's zone is used.
    static func render(_ input: TripReportInput, includeMap: Bool = true) async -> Data {
        var input = input
        let first = input.tracks.first?.first
        if input.timeZone == nil, includeMap, let first {
            input.timeZone = await placeTimeZone(latitude: first.latitude, longitude: first.longitude)
        }
        if input.timeZone == nil { input.timeZone = .current }
        var mapImage: UIImage?
        let markers = input.markers
        if includeMap, input.points.count > 1 || !markers.isEmpty {
            mapImage = await snapshot(input.tracks, markers: markers,
                                      size: CGSize(width: pageSize.width - 2 * margin, height: 330))
        }
        return input.kind == .day ? drawDay(input, mapImage: mapImage) : draw(input, mapImage: mapImage)
    }

    /// The time zone at a place (reverse geocoding), nil offline or after `timeout` s
    static func placeTimeZone(latitude: Double, longitude: Double, timeout: TimeInterval = 4) async -> TimeZone? {
        let geocoder = CLGeocoder()
        let location = CLLocation(latitude: latitude, longitude: longitude)
        let timer = Task {
            try? await Task.sleep(nanoseconds: UInt64(timeout * 1_000_000_000))
            if !Task.isCancelled { geocoder.cancelGeocode() }
        }
        defer { timer.cancel() }
        return (try? await geocoder.reverseGeocodeLocation(location))?.first?.timeZone
    }

    /// The calendar day the person picked on the phone (`day` read with the phone's
    /// calendar), as that same date where the person was (`zone`). "Dec 4" exported
    /// on a Toronto phone for someone in Shanghai is Shanghai's Dec 4, 00:00–24:00,
    /// not Toronto's (which is Shanghai's Dec 4 13:00 to Dec 5 13:00).
    static func dayWindow(_ day: Date, pickedIn phone: Calendar = .current, zone: TimeZone) -> DateInterval? {
        let date = phone.dateComponents([.era, .year, .month, .day], from: day)
        var cal = phone
        cal.timeZone = zone
        guard let picked = cal.date(from: date) else { return nil }
        let from = cal.startOfDay(for: picked)
        guard let to = cal.date(byAdding: .day, value: 1, to: from) else { return nil }
        return DateInterval(start: from, end: to)
    }

    /// Every instant that is `day`'s date in some time zone (UTC−12 … UTC+14), on
    /// the phone's calendar: where to look for the rides that tell which zone it is
    static func dayWindowAnyZone(_ day: Date, pickedIn phone: Calendar = .current) -> DateInterval? {
        guard let utc = TimeZone(identifier: "UTC"), let w = dayWindow(day, pickedIn: phone, zone: utc) else { return nil }
        return DateInterval(start: w.start.addingTimeInterval(-14 * 3600), end: w.end.addingTimeInterval(12 * 3600))
    }

    /// The position closest in time to `date` (for looking up the day's zone)
    static func nearest(_ fixes: [(time: Date, latitude: Double, longitude: Double)],
                        to date: Date) -> (latitude: Double, longitude: Double)? {
        fixes.min { abs($0.time.timeIntervalSince(date)) < abs($1.time.timeIntervalSince(date)) }
            .map { ($0.latitude, $0.longitude) }
    }

    /// "Asia/Shanghai (GMT+8)", the offset at `date` (summer time included)
    static func zoneLabel(_ zone: TimeZone, at date: Date) -> String {
        let seconds = zone.secondsFromGMT(for: date)
        let sign = seconds < 0 ? "-" : "+"
        let h = abs(seconds) / 3600, m = (abs(seconds) % 3600) / 60
        let offset = m == 0 ? "GMT\(sign)\(h)" : String(format: "GMT%@%d:%02d", sign, h, m)
        return "\(zone.identifier) (\(offset))"
    }

    /// A formatter in the report's zone and language
    private static func formatter(_ input: TripReportInput, format: String? = nil,
                                  date: DateFormatter.Style = .none, time: DateFormatter.Style = .none) -> DateFormatter {
        let df = DateFormatter()
        df.timeZone = input.reportTimeZone
        if let format {
            df.locale = Locale(identifier: "en_US_POSIX")
            df.dateFormat = format
        } else {
            df.locale = Locale(identifier: LanguageManager.shared.current.rawValue)
            df.dateStyle = date
            df.timeStyle = time
        }
        return df
    }

    /// Writes the report to a file named after the person and date (for sharing).
    static func write(_ data: Data, input: TripReportInput) throws -> URL {
        let df = formatter(input, format: "yyyy-MM-dd_HHmm")
        let stamp = df.string(from: input.points.first?.timestamp ?? input.rides.first?.start ?? input.generatedAt)
        let name = input.personName.isEmpty ? LanguageManager.shared.current.brandName : input.personName
        let safe = name.components(separatedBy: CharacterSet(charactersIn: "/\\:?%*|\"<>")).joined()
        let kind = input.kind == .day ? "day" : (input.exit != nil ? "ride" : "trip")
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("\(safe)_\(kind)_\(stamp).pdf")
        try data.write(to: url, options: .atomic)
        #if DEBUG
        // Simulator runs: keep a copy where `simctl get_app_container … data` finds it
        if let docs = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first {
            let dir = docs.appendingPathComponent("TripReports")
            try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            try? data.write(to: dir.appendingPathComponent(url.lastPathComponent), options: .atomic)
        }
        #endif
        return url
    }

    // MARK: Drawing

    private static func L(_ key: String) -> String { LanguageManager.shared.localized(key) }

    private static func draw(_ input: TripReportInput, mapImage: UIImage?) -> Data {
        var stats = TripStats.compute(input.points)
        if let d = input.serverDistanceMeters {
            stats.distanceMeters = d
            stats.averageSpeed = stats.movingSeconds > 0 ? d / stats.movingSeconds : 0
            stats.maxSpeed = max(stats.maxSpeed, stats.averageSpeed)
        }
        if let t = input.serverDurationSeconds { stats.durationSeconds = t }
        let stops = TripStats.stops(input.points)
        let renderer = UIGraphicsPDFRenderer(bounds: CGRect(origin: .zero, size: pageSize),
                                             format: pdfFormat(input))
        var pageNumber = 0
        return renderer.pdfData { ctx in
            func newPage() -> CGFloat {
                ctx.beginPage()
                pageNumber += 1
                footer(input, page: pageNumber)
                return margin
            }

            // Page 1: header, summary, map
            var y = newPage()
            y = header(input, y: y)
            y = section(L("report.trip.summary"), y: y + 14)
            y = statGrid(stats, pointCount: input.points.count, y: y + 6)
            if let exit = input.exit {
                y = section(L("report.ride.section"), y: y + 14)
                y = rideRows(input, start: input.start, startTime: input.points.first?.timestamp, exit: exit, y: y + 6)
            }
            if y > pageSize.height - 420 { y = newPage() }
            y = section(L("report.trip.route"), y: y + 18)
            let mapRect = CGRect(x: margin, y: y + 6, width: pageSize.width - 2 * margin, height: 330)
            if let mapImage {
                mapImage.draw(in: mapRect)
            } else {
                drawPlainTrack(input.tracks, markers: input.markers, in: mapRect)
            }
            UIColor.clear.setFill()
            rule.setStroke()
            UIBezierPath(roundedRect: mapRect, cornerRadius: 6).stroke()
            y = legend(y: mapRect.maxY + 8)
            if !input.markers.isEmpty { y = markerLegend(y: y + 4) }

            // Page 2: charts and stops
            y = newPage()
            y = section(L("report.trip.speedChart"), y: y)
            y = chart(input.points, value: { $0.speed.map { max(0, $0) * 3.6 } }, unit: "km/h",
                      color: TrackSpeedBand.moderate.uiColor, y: y + 6)
            if let lo = stats.minAltitude, let hi = stats.maxAltitude, hi - lo >= 1 {
                y = section(L("report.trip.elevChart"), y: y + 18)
                y = chart(input.points, value: \.altitude, unit: "m",
                          color: TrackSpeedBand.slow.uiColor, y: y + 6)
            }
            y = section(L("report.trip.stops"), y: y + 18)
            y = stopsTable(stops, input: input, y: y + 6) { newPage() }

            // GPS log (sampled), on as many pages as it needs
            y = newPage()
            y = section(L("report.trip.log"), y: y)
            let sampled = sample(input.points, max: maxLogRows)
            let note = String(format: L("report.trip.log.note"), sampled.count, input.points.count)
            y = text(note, at: CGPoint(x: margin, y: y + 4), font: .systemFont(ofSize: 9), color: muted) + 6
            y = logTable(sampled, input: input, y: y) { newPage() }
        }
    }

    private static func pdfFormat(_ input: TripReportInput) -> UIGraphicsPDFRendererFormat {
        let f = UIGraphicsPDFRendererFormat()
        f.documentInfo = [
            kCGPDFContextTitle as String: L("report.trip.title"),
            kCGPDFContextAuthor as String: input.personName,
            kCGPDFContextCreator as String: "Beaconify",
        ]
        return f
    }

    @discardableResult
    private static func text(_ s: String, at p: CGPoint, font: UIFont, color: UIColor = ink,
                             width: CGFloat? = nil, alignment: NSTextAlignment = .left) -> CGFloat {
        let style = NSMutableParagraphStyle()
        style.alignment = alignment
        style.lineBreakMode = .byWordWrapping
        let attrs: [NSAttributedString.Key: Any] = [.font: font, .foregroundColor: color, .paragraphStyle: style]
        let w = width ?? (pageSize.width - margin - p.x)
        let rect = (s as NSString).boundingRect(with: CGSize(width: w, height: .greatestFiniteMagnitude),
                                                options: [.usesLineFragmentOrigin], attributes: attrs, context: nil)
        (s as NSString).draw(with: CGRect(x: p.x, y: p.y, width: w, height: ceil(rect.height)),
                             options: [.usesLineFragmentOrigin], attributes: attrs, context: nil)
        return p.y + ceil(rect.height)
    }

    private static func header(_ input: TripReportInput, y: CGFloat) -> CGFloat {
        let band = CGRect(x: 0, y: 0, width: pageSize.width, height: 86)
        navy.setFill()
        UIRectFill(band)
        text(LanguageManager.shared.current.brandName, at: CGPoint(x: margin, y: 20), font: .boldSystemFont(ofSize: 13),
             color: UIColor.white.withAlphaComponent(0.8))
        text(L("report.trip.title"), at: CGPoint(x: margin, y: 38), font: .boldSystemFont(ofSize: 22), color: .white)

        var y = band.maxY + 16
        let df = formatter(input, date: .medium, time: .short)
        let from = input.points.first.map { df.string(from: $0.timestamp) } ?? "—"
        var to = input.points.last.map { df.string(from: $0.timestamp) } ?? "—"
        if input.inProgress { to += " (\(L("report.trip.inProgress")))" }
        if !input.personName.isEmpty {
            y = row(L("report.trip.person"), input.personName, y: y)
        }
        y = row(L("report.trip.period"), "\(from) → \(to)", y: y + 2)
        if let name = input.destination?.name, !name.isEmpty {
            let place = [name, input.destination?.address].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: "  ·  ")
            y = row(L("report.trip.destination"), place, y: y + 2)
            let tf = formatter(input, format: "HH:mm")
            if let arrived = input.arrivedAt {
                // The expected time stays beside the arrival (late or early shows)
                let expected = input.eta.map { "  ·  " + L("report.trip.eta") + " " + tf.string(from: $0) } ?? ""
                y = row(L("report.trip.arrived"), tf.string(from: arrived) + expected, y: y + 2)
            } else if let eta = input.eta {
                y = row(L("report.trip.eta"), tf.string(from: eta) + "  ·  " + L("report.trip.notArrived"), y: y + 2)
            }
        }
        let at = input.points.first?.timestamp ?? input.generatedAt
        y = row(L("report.field.timeZone"), zoneLabel(input.reportTimeZone, at: at), y: y + 2)
        return y
    }

    private static func row(_ label: String, _ value: String, y: CGFloat) -> CGFloat {
        text(label, at: CGPoint(x: margin, y: y), font: .systemFont(ofSize: 10), color: muted, width: 110)
        return text(value, at: CGPoint(x: margin + 115, y: y), font: .systemFont(ofSize: 11, weight: .medium))
    }

    private static func section(_ title: String, y: CGFloat) -> CGFloat {
        let bottom = text(title.uppercased(), at: CGPoint(x: margin, y: y), font: .boldSystemFont(ofSize: 10), color: navy)
        rule.setFill()
        UIRectFill(CGRect(x: margin, y: bottom + 3, width: pageSize.width - 2 * margin, height: 0.75))
        return bottom + 4
    }

    private static func statGrid(_ s: TripStats, pointCount: Int, y: CGFloat) -> CGFloat {
        let items: [(String, String)] = [
            (L("report.trip.distance"), TripFormat.distance(s.distanceMeters)),
            (L("report.trip.duration"), TripFormat.duration(s.durationSeconds)),
            (L("report.trip.moving"), TripFormat.duration(s.movingSeconds)),
            (L("report.trip.avgSpeed"), TripFormat.speed(s.averageSpeed)),
            (L("report.trip.maxSpeed"), TripFormat.speed(s.maxSpeed)),
            (L("report.trip.elevGain"), TripFormat.metres(s.elevationGain)),
            (L("report.trip.points"), "\(pointCount)"),
            (L("report.trip.accuracy"), s.typicalAccuracy.map { String(format: "± %.0f m", $0) } ?? "—"),
        ]
        let cols = 4
        let w = (pageSize.width - 2 * margin) / CGFloat(cols)
        var bottom = y
        for (i, item) in items.enumerated() {
            let x = margin + CGFloat(i % cols) * w
            let top = y + CGFloat(i / cols) * 44
            let value = item.1
            text(item.0, at: CGPoint(x: x, y: top), font: .systemFont(ofSize: 9), color: muted, width: w - 8)
            bottom = max(bottom, text(value, at: CGPoint(x: x, y: top + 13), font: .boldSystemFont(ofSize: 15), width: w - 8))
        }
        return bottom
    }

    private static func legend(y: CGFloat) -> CGFloat {
        var x = margin
        let title = L("report.trip.speed") + ":"
        text(title, at: CGPoint(x: x, y: y), font: .systemFont(ofSize: 9), color: muted, width: 80)
        x += (title as NSString).size(withAttributes: [.font: UIFont.systemFont(ofSize: 9)]).width + 8
        for band in TrackSpeedBand.allCases {
            band.uiColor.setFill()
            UIBezierPath(roundedRect: CGRect(x: x, y: y + 3, width: 16, height: 5), cornerRadius: 2.5).fill()
            x += 20
            text(band.rangeLabel, at: CGPoint(x: x, y: y), font: .systemFont(ofSize: 9), color: ink, width: 70)
            x += (band.rangeLabel as NSString).size(withAttributes: [.font: UIFont.systemFont(ofSize: 9)]).width + 14
        }
        return y + 14
    }

    private static func chart(_ points: [TripPoint], value: (TripPoint) -> Double?, unit: String,
                              color: UIColor, y: CGFloat) -> CGFloat {
        let rect = CGRect(x: margin + 34, y: y + 4, width: pageSize.width - 2 * margin - 34, height: 150)
        let samples: [(TimeInterval, Double)] = points.compactMap { p in
            value(p).map { (p.timestamp.timeIntervalSince(points[0].timestamp), $0) }
        }
        rule.setStroke()
        UIBezierPath(rect: rect).stroke()
        guard samples.count > 1, let tMax = samples.last?.0, tMax > 0 else {
            text("—", at: CGPoint(x: rect.midX, y: rect.midY - 6), font: .systemFont(ofSize: 10), color: muted)
            return rect.maxY + 16
        }
        let vMin = min(0, samples.map(\.1).min() ?? 0)
        let vMax = max(samples.map(\.1).max() ?? 1, vMin + 4)
        let grid = 4
        for i in 0...grid {
            let gy = rect.maxY - CGFloat(i) / CGFloat(grid) * rect.height
            rule.setFill()
            UIRectFill(CGRect(x: rect.minX, y: gy, width: rect.width, height: 0.5))
            let v = vMin + (vMax - vMin) * Double(i) / Double(grid)
            text(String(format: "%.0f", v), at: CGPoint(x: margin, y: gy - 6), font: .systemFont(ofSize: 8),
                 color: muted, width: 30, alignment: .right)
        }
        text(unit, at: CGPoint(x: rect.minX + 5, y: rect.minY + 3), font: .systemFont(ofSize: 8), color: muted, width: 40)
        let path = UIBezierPath()
        for (i, s) in samples.enumerated() {
            let p = CGPoint(x: rect.minX + CGFloat(s.0 / tMax) * rect.width,
                            y: rect.maxY - CGFloat((s.1 - vMin) / (vMax - vMin)) * rect.height)
            i == 0 ? path.move(to: p) : path.addLine(to: p)
        }
        color.setStroke()
        path.lineWidth = 1.5
        path.lineJoinStyle = .round
        path.stroke()
        text(TripFormat.duration(tMax), at: CGPoint(x: rect.maxX - 80, y: rect.maxY + 3), font: .systemFont(ofSize: 8),
             color: muted, width: 80, alignment: .right)
        text("0:00", at: CGPoint(x: rect.minX, y: rect.maxY + 3), font: .systemFont(ofSize: 8), color: muted, width: 40)
        return rect.maxY + 16
    }

    private static func stopsTable(_ stops: [TripStop], input: TripReportInput, y: CGFloat, newPage: () -> CGFloat) -> CGFloat {
        guard !stops.isEmpty else {
            return text(L("report.trip.noStops"), at: CGPoint(x: margin, y: y), font: .systemFont(ofSize: 10), color: muted)
        }
        let tf = formatter(input, format: "HH:mm")
        var y = y
        for (i, stop) in stops.enumerated() {
            if y > pageSize.height - 90 { y = newPage() }
            let line = String(format: "%d.  %@–%@  ·  %@  ·  %.5f, %.5f", i + 1,
                              tf.string(from: stop.start), tf.string(from: stop.end),
                              TripFormat.duration(stop.duration), stop.latitude, stop.longitude)
            y = text(line, at: CGPoint(x: margin, y: y), font: .monospacedDigitSystemFont(ofSize: 9.5, weight: .regular)) + 3
        }
        return y
    }

    private static func logTable(_ points: [TripPoint], input: TripReportInput, y: CGFloat, newPage: () -> CGFloat) -> CGFloat {
        let cols: [(String, CGFloat)] = [
            ("#", 30), (L("report.trip.col.time"), 70), (L("report.trip.col.lat"), 85),
            (L("report.trip.col.lon"), 90), (L("report.trip.col.acc"), 70),
            (L("report.trip.col.speed"), 80), (L("report.trip.col.alt"), 90),
        ]
        let tf = formatter(input, format: "HH:mm:ss")
        let mono = UIFont.monospacedDigitSystemFont(ofSize: 8.5, weight: .regular)
        func headerRow(_ y: CGFloat) -> CGFloat {
            var x = margin
            for (title, w) in cols {
                text(title, at: CGPoint(x: x, y: y), font: .boldSystemFont(ofSize: 8.5), color: navy, width: w - 4)
                x += w
            }
            rule.setFill()
            UIRectFill(CGRect(x: margin, y: y + 13, width: pageSize.width - 2 * margin, height: 0.5))
            return y + 16
        }
        var y = headerRow(y)
        for (i, p) in points.enumerated() {
            if y > pageSize.height - 80 { y = headerRow(newPage()) }
            let cells = [
                "\(i + 1)", tf.string(from: p.timestamp),
                String(format: "%.5f", p.latitude), String(format: "%.5f", p.longitude),
                p.accuracy >= 0 ? String(format: "± %.0f m", p.accuracy) : "—",
                p.speed.map { $0 >= 0 ? TripFormat.speed($0) : "—" } ?? "—",
                TripFormat.metres(p.altitude),
            ]
            var x = margin
            for (cell, col) in zip(cells, cols) {
                text(cell, at: CGPoint(x: x, y: y), font: mono, width: col.1 - 4)
                x += col.1
            }
            y += 12.5
        }
        return y
    }

    private static func footer(_ input: TripReportInput, page: Int) {
        let df = formatter(input, date: .medium, time: .short)
        let y = pageSize.height - 50
        rule.setFill()
        UIRectFill(CGRect(x: margin, y: y, width: pageSize.width - 2 * margin, height: 0.5))
        let below = text(L("report.trip.disclaimer"), at: CGPoint(x: margin, y: y + 5), font: .systemFont(ofSize: 7.5),
                         color: muted, width: pageSize.width - 2 * margin)
        var right = String(format: L("report.trip.generated"), df.string(from: input.generatedAt))
            + " · " + String(format: L("report.trip.page"), page)
        if let by = input.exportedBy, !by.isEmpty {
            right = String(format: L("report.ride.exportedBy"), by, input.personName) + " · " + right
        }
        text(right, at: CGPoint(x: margin, y: below + 2), font: .systemFont(ofSize: 7.5),
             color: muted, width: pageSize.width - 2 * margin, alignment: .right)
    }

    /// At most `max` points, evenly spread, always keeping the first and last
    static func sample(_ points: [TripPoint], max: Int) -> [TripPoint] {
        guard points.count > max, max > 1 else { return points }
        let step = Double(points.count - 1) / Double(max - 1)
        return (0..<max).map { points[Int((Double($0) * step).rounded())] }
    }

    // MARK: Map picture

    static func region(for points: [TripPoint], markers: [ReportMarker] = []) -> MKCoordinateRegion {
        let lats = points.map(\.latitude) + markers.map(\.coordinate.latitude)
        let lons = points.map(\.longitude) + markers.map(\.coordinate.longitude)
        let center = CLLocationCoordinate2D(latitude: (lats.min()! + lats.max()!) / 2,
                                            longitude: (lons.min()! + lons.max()!) / 2)
        let span = MKCoordinateSpan(latitudeDelta: max((lats.max()! - lats.min()!) * 1.35, 0.004),
                                    longitudeDelta: max((lons.max()! - lons.min()!) * 1.35, 0.004))
        return MKCoordinateRegion(center: center, span: span)
    }

    private static func snapshot(_ tracks: [[TripPoint]], markers: [ReportMarker] = [], size: CGSize) async -> UIImage? {
        let options = MKMapSnapshotter.Options()
        options.region = region(for: tracks.flatMap { $0 }, markers: markers)
        options.size = size
        options.scale = 2
        options.pointOfInterestFilter = .excludingAll
        let snapshotter = MKMapSnapshotter(options: options)
        guard let snap = try? await snapshotter.start() else { return nil }
        let format = UIGraphicsImageRendererFormat()
        format.scale = 2
        return UIGraphicsImageRenderer(size: size, format: format).image { _ in
            snap.image.draw(at: .zero)
            for track in tracks { drawTrack(track) { snap.point(for: $0) } }
            drawMarkers(markers) { snap.point(for: $0) }
        }
    }

    /// No map available: the line on a plain background, north up
    private static func drawPlainTrack(_ tracks: [[TripPoint]], markers: [ReportMarker] = [], in rect: CGRect) {
        UIColor(red: 0.95, green: 0.96, blue: 0.97, alpha: 1).setFill()
        UIBezierPath(roundedRect: rect, cornerRadius: 6).fill()
        let points = tracks.flatMap { $0 }
        guard points.count > 1 || !markers.isEmpty else { return }
        let r = region(for: points, markers: markers)
        let cosLat = cos(r.center.latitude * .pi / 180)
        let spanX = r.span.longitudeDelta * cosLat, spanY = r.span.latitudeDelta
        let scale = min(rect.width / CGFloat(spanX), rect.height / CGFloat(spanY))
        let project: (CLLocationCoordinate2D) -> CGPoint = { c in
            CGPoint(x: rect.midX + CGFloat((c.longitude - r.center.longitude) * cosLat) * scale,
                    y: rect.midY - CGFloat(c.latitude - r.center.latitude) * scale)
        }
        for track in tracks { drawTrack(track, project: project) }
        drawMarkers(markers, project: project)
    }

    static let exitColor = UIColor(red: 46/255, green: 112/255, blue: 190/255, alpha: 1)
    static let placeColor = UIColor(red: 63/255, green: 143/255, blue: 110/255, alpha: 1)

    /// Exits: a blue square ("P" when parked); places: a green ring
    private static func drawMarkers(_ markers: [ReportMarker], project: (CLLocationCoordinate2D) -> CGPoint) {
        for m in markers {
            let c = project(m.coordinate)
            switch m.kind {
            case .exit, .parked:
                let r = CGRect(x: c.x - 8, y: c.y - 8, width: 16, height: 16)
                exitColor.setFill()
                UIBezierPath(roundedRect: r, cornerRadius: 3).fill()
                UIColor.white.setStroke()
                let ring = UIBezierPath(roundedRect: r, cornerRadius: 3)
                ring.lineWidth = 1.5
                ring.stroke()
                let label = m.kind == .parked ? "P" : "↓"
                let attrs: [NSAttributedString.Key: Any] = [.font: UIFont.boldSystemFont(ofSize: 10), .foregroundColor: UIColor.white]
                let size = (label as NSString).size(withAttributes: attrs)
                (label as NSString).draw(at: CGPoint(x: c.x - size.width / 2, y: c.y - size.height / 2), withAttributes: attrs)
            case .place:
                let r = CGRect(x: c.x - 6, y: c.y - 6, width: 12, height: 12)
                UIColor.white.setFill()
                UIBezierPath(ovalIn: r).fill()
                placeColor.setStroke()
                let ring = UIBezierPath(ovalIn: r)
                ring.lineWidth = 3
                ring.stroke()
            }
        }
    }

    private static func markerLegend(y: CGFloat) -> CGFloat {
        let line = "■ " + L("report.ride.legend.exit") + "    ○ " + L("report.ride.legend.place")
        return text(line, at: CGPoint(x: margin, y: y), font: .systemFont(ofSize: 9), color: muted)
    }

    // MARK: Automatic rides

    private static func rideRows(_ input: TripReportInput, start: RideEndpoint?, startTime: Date?, exit: VehicleExit, y: CGFloat) -> CGFloat {
        let tf = formatter(input, format: "HH:mm")
        var y = y
        let startPlace = start.flatMap { $0.placeName ?? $0.address }
            ?? start.map { String(format: "%.5f, %.5f", $0.latitude, $0.longitude) } ?? "—"
        y = row(L("report.ride.boarded"), "\(startTime.map { tf.string(from: $0) } ?? "—")  ·  \(startPlace)", y: y)
        let exitPlace = exit.displayName ?? String(format: "%.5f, %.5f", exit.latitude, exit.longitude)
        y = row(L("report.ride.gotOut"), "\(tf.string(from: exit.time))  ·  \(exitPlace)", y: y + 2)
        y = row(L("report.ride.precision"), L("report.ride.precision.\(exit.precision.rawValue)"), y: y + 2)
        if exit.parked { y = row(L("report.ride.parked"), L("report.ride.parked.yes"), y: y + 2) }
        return y
    }

    /// One day: rides, where the person got out, places stayed — on one map
    private static func drawDay(_ input: TripReportInput, mapImage: UIImage?) -> Data {
        let renderer = UIGraphicsPDFRenderer(bounds: CGRect(origin: .zero, size: pageSize), format: pdfFormat(input))
        var pageNumber = 0
        let tf = formatter(input, format: "HH:mm")
        return renderer.pdfData { ctx in
            func newPage() -> CGFloat {
                ctx.beginPage()
                pageNumber += 1
                footer(input, page: pageNumber)
                return margin
            }
            var y = newPage()
            y = dayHeader(input, y: y)
            y = section(L("report.trip.summary"), y: y + 14)
            let rideDistance = input.rides.reduce(0) { $0 + $1.distanceMeters }
            let rideTime = input.rides.reduce(0) { $0 + $1.end.timeIntervalSince($1.start) }
            y = row(L("report.day.rides"), "\(input.rides.count)", y: y + 6)
            y = row(L("report.day.rideDistance"), TripFormat.distance(rideDistance), y: y + 2)
            y = row(L("report.day.rideTime"), TripFormat.duration(rideTime), y: y + 2)
            y = row(L("report.day.places"), "\(input.visits.filter { !$0.hidden }.count)", y: y + 2)
            y = section(L("report.trip.route"), y: y + 18)
            let mapRect = CGRect(x: margin, y: y + 6, width: pageSize.width - 2 * margin, height: 330)
            if let mapImage { mapImage.draw(in: mapRect) } else { drawPlainTrack(input.tracks, markers: input.markers, in: mapRect) }
            rule.setStroke()
            UIBezierPath(roundedRect: mapRect, cornerRadius: 6).stroke()
            y = markerLegend(y: mapRect.maxY + 8)

            y = newPage()
            y = section(L("report.day.ridesTable"), y: y)
            if input.rides.isEmpty {
                y = text(L("report.day.noRides"), at: CGPoint(x: margin, y: y + 6), font: .systemFont(ofSize: 10), color: muted)
            }
            for (i, r) in input.rides.enumerated() {
                if y > pageSize.height - 90 { y = newPage() }
                var line = String(format: "%d.  %@ → %@  ·  %@", i + 1, tf.string(from: r.start), tf.string(from: r.end),
                                  TripFormat.distance(r.distanceMeters))
                if let e = r.exit {
                    let place = e.displayName ?? String(format: "%.5f, %.5f", e.latitude, e.longitude)
                    line += "  ·  " + String(format: L("trip.row.gotOut"), tf.string(from: e.time)) + " " + place
                    if e.precision != .precise { line += " (≈)" }
                    if e.parked { line += "  🅿︎" }
                }
                y = text(line, at: CGPoint(x: margin, y: y + 6), font: .systemFont(ofSize: 10))
            }
            y = section(L("report.day.placesTable"), y: y + 18)
            let places = input.visits.filter { !$0.hidden }.sorted { $0.arrivalTime < $1.arrivalTime }
            if places.isEmpty {
                y = text(L("report.day.noPlaces"), at: CGPoint(x: margin, y: y + 6), font: .systemFont(ofSize: 10), color: muted)
            }
            for v in places {
                if y > pageSize.height - 90 { y = newPage() }
                var line = v.departureTime.map { "\(tf.string(from: v.arrivalTime)) – \(tf.string(from: $0))" }
                    ?? String(format: L("autotrip.places.since"), tf.string(from: v.arrivalTime))
                if let d = v.duration { line += "  ·  " + TripFormat.duration(d) }
                line += "  ·  " + (v.displayName ?? L("autotrip.places.unnamed"))
                y = text(line, at: CGPoint(x: margin, y: y + 6), font: .systemFont(ofSize: 10))
            }
            _ = text(L("report.day.note"), at: CGPoint(x: margin, y: y + 16), font: .systemFont(ofSize: 8.5), color: muted)
        }
    }

    private static func dayHeader(_ input: TripReportInput, y: CGFloat) -> CGFloat {
        let band = CGRect(x: 0, y: 0, width: pageSize.width, height: 86)
        navy.setFill()
        UIRectFill(band)
        text(LanguageManager.shared.current.brandName, at: CGPoint(x: margin, y: 20), font: .boldSystemFont(ofSize: 13),
             color: UIColor.white.withAlphaComponent(0.8))
        text(L("report.day.title"), at: CGPoint(x: margin, y: 38), font: .boldSystemFont(ofSize: 22), color: .white)
        var y = band.maxY + 16
        let df = formatter(input, date: .full)
        if !input.personName.isEmpty { y = row(L("report.trip.person"), input.personName, y: y) }
        let day = input.dayWindow?.start ?? input.rides.first?.start ?? input.visits.first?.arrivalTime ?? input.generatedAt
        y = row(L("report.day.date"), df.string(from: day), y: y + 2)
        if let window = input.dayWindow {
            // The exact window the rides and places were picked from, in the report's zone
            let pf = formatter(input, date: .medium, time: .short)
            y = row(L("report.trip.period"), "\(pf.string(from: window.start)) → \(pf.string(from: window.end))", y: y + 2)
        }
        return row(L("report.field.timeZone"), zoneLabel(input.reportTimeZone, at: day), y: y + 2)
    }

    private static func drawTrack(_ points: [TripPoint], project: (CLLocationCoordinate2D) -> CGPoint) {
        for run in TrackRun.runs(points) {
            let path = UIBezierPath()
            for (i, c) in run.coordinates.enumerated() {
                i == 0 ? path.move(to: project(c)) : path.addLine(to: project(c))
            }
            path.lineWidth = 4
            path.lineCapStyle = .round
            path.lineJoinStyle = .round
            UIColor.white.withAlphaComponent(0.9).setStroke()
            let halo = path.copy() as! UIBezierPath
            halo.lineWidth = 6.5
            halo.stroke()
            run.band.uiColor.setStroke()
            path.stroke()
        }
        func dot(_ p: TripPoint, _ color: UIColor) {
            let c = project(CLLocationCoordinate2D(latitude: p.latitude, longitude: p.longitude))
            let r = CGRect(x: c.x - 6, y: c.y - 6, width: 12, height: 12)
            color.setFill()
            UIBezierPath(ovalIn: r).fill()
            UIColor.white.setStroke()
            let ring = UIBezierPath(ovalIn: r)
            ring.lineWidth = 2
            ring.stroke()
        }
        if let first = points.first { dot(first, UIColor(red: 63/255, green: 143/255, blue: 110/255, alpha: 1)) }
        if let last = points.last { dot(last, UIColor(red: 214/255, green: 69/255, blue: 65/255, alpha: 1)) }
    }
}
