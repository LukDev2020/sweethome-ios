import Foundation
import CoreLocation

// MARK: - My places on the home map: home, a second place, and the way since leaving
//
// The simple home and the rider home show a small Apple map with home, one more place
// the person picks (work, school, the pick-up point…) and, after leaving one of them,
// the way walked or ridden since then with how far it is. All of it stays on this
// phone: the second place is not backed up and the way is never uploaded (location
// reports already go to the family as before; this only draws them). Nothing is kept
// while location sharing is paused.

/// What the second place is (its icon, and its name when the person gave none)
enum PlaceKind: String, Codable, CaseIterable, Identifiable {
    case work, school, pickup, family, other

    var id: String { rawValue }

    var icon: String {
        switch self {
        case .work: return "briefcase.fill"
        case .school: return "graduationcap.fill"
        case .pickup: return "bag.fill"
        case .family: return "person.2.fill"
        case .other: return "mappin"
        }
    }

    var nameKey: String { "places.kind.\(rawValue)" }
}

/// The second place: where it is (same circle rules as home) and what it is called
struct SecondPlace: Codable, Equatable {
    var place: HomePlace
    var kind: PlaceKind = .work
    /// The person's own name for it; nil or empty = the kind's name in today's language
    var name: String?

    func displayName(_ lang: LanguageManager = .shared) -> String {
        if let name = name?.trimmingCharacters(in: .whitespacesAndNewlines), !name.isEmpty { return name }
        return lang.localized(kind.nameKey)
    }
}

/// Which saved place
enum PlaceRef: String, Codable, Equatable {
    case home, second
}

struct TrailPoint: Codable, Equatable {
    var latitude: Double
    var longitude: Double
    var at: Date

    init(latitude: Double, longitude: Double, at: Date) {
        self.latitude = latitude
        self.longitude = longitude
        self.at = at
    }

    init(_ c: CLLocationCoordinate2D, at: Date) {
        self.init(latitude: c.latitude, longitude: c.longitude, at: at)
    }

    var coordinate: CLLocationCoordinate2D { CLLocationCoordinate2D(latitude: latitude, longitude: longitude) }
    var location: CLLocation { CLLocation(latitude: latitude, longitude: longitude) }
}

/// The way since leaving a saved place. Starts at the place itself.
struct DepartureTrail: Codable, Equatable {
    var from: PlaceRef
    var leftAt: Date
    var points: [TrailPoint]

    /// Metres along the way (straight lines between the kept points)
    var travelled: Double {
        zip(points, points.dropFirst()).reduce(0) { $0 + $1.0.location.distance(from: $1.1.location) }
    }
}

/// Keeps the way since the last saved place. Pure and Codable (saved with each change).
struct PlaceTrailRecorder: Codable, Equatable {
    /// Beyond the circle by this much = left (same margin as the home-arrival detector)
    static let leaveMargin: Double = HomeArrivalDetector.awayMargin
    /// A new point only this far from the last one (GPS jitter while standing still)
    static let minStep: Double = 25
    /// At most this many points; older ones are thinned, the start is kept
    static let maxPoints = 1500
    /// A way older than this is dropped (yesterday's trip says nothing now)
    static let maxAge: TimeInterval = 24 * 3600

    /// The saved place the phone was in last (nil: none yet, or it was removed)
    var lastPlace: PlaceRef?
    /// The way since leaving it (nil: at a place, or never been at one)
    var trail: DepartureTrail?

    /// A position report. Inside a place ends the way; far enough outside the last place
    /// starts one; while away each fix `minStep` from the last becomes a point.
    /// Returns true when something changed (to save and redraw).
    mutating func noteFix(_ fix: CLLocation, at date: Date, places: [PlaceRef: HomePlace]) -> Bool {
        if let inside = places.first(where: { fix.distance(from: $0.value.location) <= $0.value.radius })?.key {
            let changed = trail != nil || lastPlace != inside
            lastPlace = inside
            trail = nil
            return changed
        }
        if var t = trail {
            if date.timeIntervalSince(t.leftAt) > Self.maxAge {
                trail = nil
                lastPlace = nil
                return true
            }
            if let last = t.points.last, last.location.distance(from: fix) < Self.minStep { return false }
            t.points.append(TrailPoint(fix.coordinate, at: date))
            if t.points.count > Self.maxPoints { t.points = Self.thinned(t.points) }
            trail = t
            return true
        }
        guard let from = lastPlace, let place = places[from],
              fix.distance(from: place.location) > place.radius + Self.leaveMargin else { return false }
        trail = DepartureTrail(from: from, leftAt: date,
                               points: [TrailPoint(place.coordinate, at: date), TrailPoint(fix.coordinate, at: date)])
        return true
    }

    /// Places were changed or removed: a way from a place that is gone, or that moved, ends
    mutating func placesChanged(_ places: [PlaceRef: HomePlace], before: [PlaceRef: HomePlace]) {
        if let from = trail?.from, places[from] == nil || places[from] != before[from] { trail = nil }
        if let last = lastPlace, places[last] == nil || places[last] != before[last] { lastPlace = nil }
    }

    /// Every second point dropped, keeping the first and the newest
    static func thinned(_ points: [TrailPoint]) -> [TrailPoint] {
        guard points.count > 2 else { return points }
        var kept = points.enumerated().filter { $0.offset % 2 == 0 }.map(\.element)
        if kept.last != points.last, let last = points.last { kept.append(last) }
        return kept
    }
}

/// The second place and the way, in the coordinator's UserDefaults (the demo has a
/// throw-away suite). Main thread.
final class PlacesStore: ObservableObject {
    @Published private(set) var second: SecondPlace?
    @Published private(set) var recorder: PlaceTrailRecorder
    /// The map card on the simple and rider home (Settings › My places can hide it)
    @Published private(set) var mapShown: Bool

    private let defaults: UserDefaults
    static let secondKey = "places_second_v1"
    static let recorderKey = "places_trail_v1"
    static let mapShownKey = "places_map_shown"

    init(defaults: UserDefaults) {
        self.defaults = defaults
        let decoder = JSONDecoder()
        second = defaults.data(forKey: Self.secondKey).flatMap { try? decoder.decode(SecondPlace.self, from: $0) }
        recorder = defaults.data(forKey: Self.recorderKey).flatMap { try? decoder.decode(PlaceTrailRecorder.self, from: $0) }
            ?? PlaceTrailRecorder()
        mapShown = defaults.object(forKey: Self.mapShownKey) as? Bool ?? true
    }

    #if DEBUG
    /// `-placesSampleTrail` (Explore Mode): a second place and a way, to see the card
    func replaceForDebug(second: SecondPlace?, recorder: PlaceTrailRecorder) {
        self.second = second
        self.recorder = recorder
        save()
    }
    #endif

    func setMapShown(_ shown: Bool) {
        mapShown = shown
        defaults.set(shown, forKey: Self.mapShownKey)
    }

    var trail: DepartureTrail? { recorder.trail }

    func setSecond(_ place: SecondPlace?, home: HomePlace?) {
        let before = Self.places(home: home, second: second)
        second = place
        recorder.placesChanged(Self.places(home: home, second: place), before: before)
        save()
    }

    /// Home was set, moved or removed (HomeArrivalStore keeps it)
    func homeChanged(from old: HomePlace?, to new: HomePlace?) {
        var r = recorder
        r.placesChanged(Self.places(home: new, second: second), before: Self.places(home: old, second: second))
        if r != recorder { recorder = r; save() }
    }

    func noteFix(_ fix: CLLocation, at date: Date, home: HomePlace?) {
        var r = recorder
        if r.noteFix(fix, at: date, places: Self.places(home: home, second: second)) {
            recorder = r
            save()
        }
    }

    /// Signed out: the next account on this phone starts with nothing
    func reset() {
        second = nil
        recorder = PlaceTrailRecorder()
        mapShown = true
        for key in [Self.secondKey, Self.recorderKey, Self.mapShownKey] { defaults.removeObject(forKey: key) }
    }

    static func places(home: HomePlace?, second: SecondPlace?) -> [PlaceRef: HomePlace] {
        var out: [PlaceRef: HomePlace] = [:]
        if let home { out[.home] = home }
        if let second { out[.second] = second.place }
        return out
    }

    private func save() {
        let encoder = JSONEncoder()
        if let second, let data = try? encoder.encode(second) {
            defaults.set(data, forKey: Self.secondKey)
        } else {
            defaults.removeObject(forKey: Self.secondKey)
        }
        if let data = try? encoder.encode(recorder) { defaults.set(data, forKey: Self.recorderKey) }
    }
}
