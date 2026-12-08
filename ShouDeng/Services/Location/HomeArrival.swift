import Foundation
import CoreLocation

// MARK: - Arrived home → tell my family
//
// The person sets their home once (on this phone only — it is never uploaded). With the
// switch on, iOS watches a circle around it (region monitoring: works in the background
// and after the app was closed, with "Always" location). Coming home after being away
// sends the same "arrived safely" push as the manual arrival report, to everyone who
// looks after them.
//
// What counts as an arrival (HomeArrivalDetector):
//   • they were away first — out of the circle for at least `minAway` (a walk to the
//     bin or a GPS jump does not count),
//   • at most one notice per `cooldown` (a phone at the edge of the circle flickers in
//     and out),
//   • never during an SOS or while location sharing is paused (see AppCoordinator).

/// Home, as the person set it. Radius stays ≥ 100 m: smaller circles make iOS late or
/// flaky (Wi-Fi/cell positioning indoors).
struct HomePlace: Codable, Equatable {
    var latitude: Double
    var longitude: Double
    var radius: Double = HomePlace.defaultRadius
    /// Address or "My location", shown under the switch
    var label: String?

    static let defaultRadius: Double = 150
    static let minRadius: Double = 100

    var coordinate: CLLocationCoordinate2D { CLLocationCoordinate2D(latitude: latitude, longitude: longitude) }
    var location: CLLocation { CLLocation(latitude: latitude, longitude: longitude) }
}

struct HomeArrivalSettings: Codable, Equatable {
    var enabled = false
    var home: HomePlace?
}

/// When an arrival at home becomes a notice. Pure and Codable so it survives the app
/// being relaunched in the background for a region event.
struct HomeArrivalDetector: Codable, Equatable {
    /// Away at least this long before coming home counts
    static let minAway: TimeInterval = 5 * 60
    /// At most one notice in this time
    static let cooldown: TimeInterval = 30 * 60
    /// A fix this far beyond the circle means "away" (GPS error indoors is ~50–100 m)
    static let awayMargin: Double = 100

    /// First moment seen away since the last time home; nil = home (or unknown)
    var awaySince: Date?
    var lastNoticeAt: Date?

    /// iOS says the phone left the circle
    mutating func didLeave(at date: Date) {
        if awaySince == nil { awaySince = date }
    }

    /// A position report: far outside the circle starts "away"; inside is the same as
    /// an arrival (the region event can come late or not at all in the foreground).
    /// Returns true when the family should be told now.
    mutating func noteFix(_ fix: CLLocation, home: HomePlace, at date: Date) -> Bool {
        let distance = fix.distance(from: home.location)
        if distance > home.radius + Self.awayMargin {
            didLeave(at: date)
            return false
        }
        if distance <= home.radius { return didArrive(at: date) }
        return false   // the margin: neither
    }

    /// iOS says the phone came into the circle. True when the family should be told.
    mutating func didArrive(at date: Date) -> Bool {
        guard let since = awaySince else { return false }   // never left: no arrival
        awaySince = nil
        guard date.timeIntervalSince(since) >= Self.minAway else { return false }
        if let last = lastNoticeAt, date.timeIntervalSince(last) < Self.cooldown { return false }
        lastNoticeAt = date
        return true
    }

    /// Switched on or home moved: start from where the phone is now
    mutating func reset(current: CLLocation?, home: HomePlace?, at date: Date) {
        lastNoticeAt = nil
        if let current, let home, current.distance(from: home.location) > home.radius + Self.awayMargin {
            awaySince = date
        } else {
            awaySince = nil
        }
    }
}

/// Settings + detector state, in the coordinator's UserDefaults (the demo coordinator
/// has a throw-away suite, so trying it out never changes the real setting). Used on
/// the main thread (Core Location delivers region events there).
final class HomeArrivalStore: ObservableObject {
    @Published private(set) var settings: HomeArrivalSettings
    private(set) var detector: HomeArrivalDetector
    /// The last automatic notice that went out (shown under the switch)
    @Published private(set) var lastSentAt: Date?

    private let defaults: UserDefaults
    static let settingsKey = "home_arrival_settings_v1"
    static let detectorKey = "home_arrival_detector_v1"
    static let lastSentKey = "home_arrival_last_sent"
    /// Region id of home in AdaptiveLocationManager's safe zones
    static let zoneId = "home-arrival"

    init(defaults: UserDefaults) {
        self.defaults = defaults
        let decoder = JSONDecoder()
        settings = defaults.data(forKey: Self.settingsKey).flatMap { try? decoder.decode(HomeArrivalSettings.self, from: $0) }
            ?? HomeArrivalSettings()
        detector = defaults.data(forKey: Self.detectorKey).flatMap { try? decoder.decode(HomeArrivalDetector.self, from: $0) }
            ?? HomeArrivalDetector()
        lastSentAt = defaults.object(forKey: Self.lastSentKey) as? Date
    }

    var isOn: Bool { settings.enabled && settings.home != nil }

    /// Home as a geofence for AdaptiveLocationManager (nil when off)
    var zone: SafeZone? {
        guard isOn, let home = settings.home else { return nil }
        return SafeZone(id: Self.zoneId, name: LanguageManager.shared.localized("homeArrival.zoneName"),
                        latitude: home.latitude, longitude: home.longitude,
                        radius: max(HomePlace.minRadius, home.radius),
                        isAutoSuggested: false, visitFrequency: 0, typicalHours: nil)
    }

    func setEnabled(_ on: Bool, current: CLLocation?) {
        settings.enabled = on
        if on { detector.reset(current: current, home: settings.home, at: Date()) }
        save()
    }

    func setHome(_ home: HomePlace?, current: CLLocation?) {
        settings.home = home
        detector.reset(current: current, home: home, at: Date())
        save()
    }

    func update(_ change: (inout HomeArrivalDetector) -> Bool) -> Bool {
        let fire = change(&detector)
        saveDetector()
        return fire
    }

    func noteSent(at date: Date) {
        lastSentAt = date
        defaults.set(date, forKey: Self.lastSentKey)
    }

    private func save() {
        if let data = try? JSONEncoder().encode(settings) { defaults.set(data, forKey: Self.settingsKey) }
        saveDetector()
    }

    private func saveDetector() {
        if let data = try? JSONEncoder().encode(detector) { defaults.set(data, forKey: Self.detectorKey) }
    }
}
