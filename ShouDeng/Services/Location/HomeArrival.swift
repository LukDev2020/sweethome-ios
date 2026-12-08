import Foundation
import CoreLocation

// MARK: - Arrived home → tell my family
//
// The person sets their home once. It lives on this phone and is backed up to their own
// account (PUT /v1/safe-zone/home, owner only) so a new phone gets it back; family never
// see it. With the switch on, iOS watches a circle around it (region monitoring: works in
// the background and after the app was closed, with "Always" location). Coming home after
// being away sends the same "arrived safely" push as the manual arrival report, with no
// position, to everyone who looks after them.
//
// What counts as an arrival (HomeArrivalDetector):
//   • they were away first — out of the circle for at least `minAway` (a walk to the
//     bin or a GPS jump does not count),
//   • position reports need two fixes inside, `confirmInside` apart (a rider passing
//     their own street is one fix); iOS's region entry counts by itself,
//   • at most one notice per `cooldown` (a phone at the edge of the circle flickers in
//     and out),
//   • never during an SOS, a shift, or while location sharing is paused — those hold the
//     arrival without using it up (see AppCoordinator).

/// Home, as the person set it. Radius stays ≥ 100 m: smaller circles make iOS late or
/// flaky (Wi-Fi/cell positioning indoors).
struct HomePlace: Codable, Equatable {
    var latitude: Double
    var longitude: Double
    var radius: Double = HomePlace.defaultRadius
    /// Address, shown under the switch; nil = "my location when set" (worded at display
    /// time, so a language switch changes it too)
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
    /// Position reports: the second fix inside must come this long after the first
    static let confirmInside: TimeInterval = 30
    /// A fix older than this says nothing about where the phone is now
    static let freshFixAge: TimeInterval = 2 * 60

    /// First moment seen away since the last time home; nil = home (or unknown)
    var awaySince: Date?
    var lastNoticeAt: Date?
    /// First position report inside the circle while away (waits for a second one)
    var insideSince: Date?

    /// iOS says the phone left the circle
    mutating func didLeave(at date: Date) {
        if awaySince == nil { awaySince = date }
        insideSince = nil
    }

    /// A position report: far outside the circle starts "away"; two reports inside (at
    /// least `confirmInside` apart) are an arrival — the region event can come late or
    /// not at all in the foreground. With `mayArrive` false (the send is held) an inside
    /// fix changes nothing, so the arrival is still there once the hold ends. A `moving`
    /// fix (riding or driving past home) is never an arrival and starts the two over.
    /// Returns true when the family should be told now.
    mutating func noteFix(_ fix: CLLocation, home: HomePlace, at date: Date,
                          mayArrive: Bool = true, moving: Bool = false) -> Bool {
        let distance = fix.distance(from: home.location)
        if distance > home.radius + Self.awayMargin {
            didLeave(at: date)
            return false
        }
        guard distance <= home.radius, !moving else {
            insideSince = nil   // the margin (neither), or passing by
            return false
        }
        guard mayArrive, awaySince != nil else { return false }
        guard let first = insideSince else {
            insideSince = date
            return false
        }
        guard date.timeIntervalSince(first) >= Self.confirmInside else { return false }
        return didArrive(at: date)
    }

    /// iOS says the phone came into the circle. True when the family should be told.
    mutating func didArrive(at date: Date) -> Bool {
        insideSince = nil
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
        insideSince = nil
        if let current, let home, current.distance(from: home.location) > home.radius + Self.awayMargin {
            awaySince = date
        } else {
            awaySince = nil
        }
    }

    /// Recent and accurate enough to say where the phone is now
    static func isFresh(_ fix: CLLocation, maxAccuracy: Double, now: Date = Date()) -> Bool {
        fix.horizontalAccuracy >= 0 && fix.horizontalAccuracy <= maxAccuracy
            && now.timeIntervalSince(fix.timestamp) <= freshFixAge
    }

    /// iOS reported leaving home, but a fresh, good fix says the phone is still there
    /// (indoor Wi-Fi/cell positioning can cross a 100–150 m circle without moving)
    static func exitIsSpurious(fix: CLLocation?, home: HomePlace, now: Date = Date()) -> Bool {
        guard let fix, isFresh(fix, maxAccuracy: 100, now: now) else { return false }
        return fix.distance(from: home.location) <= home.radius + awayMargin
    }
}

/// One detected arrival on its way to the server
struct PendingHomeArrival: Codable, Equatable {
    /// Made once per arrival: the server tells the family once for it
    let clientId: String
    let arrivedAt: Date

    init(clientId: String = UUID().uuidString, arrivedAt: Date) {
        self.clientId = clientId
        self.arrivedAt = arrivedAt
    }

    /// POST /v1/arrival-report: kind "home" sends no position (family get "got home",
    /// never where home is)
    func request(placeName: String?) -> ArrivalReportRequest {
        ArrivalReportRequest(latitude: nil, longitude: nil, placeName: placeName, kind: "home",
                             clientId: clientId, arrivedAt: ISO8601DateFormatter().string(from: arrivedAt))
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
    /// An arrival being sent right now. On disk, so one cut short (the app suspended
    /// mid-request) goes again later with the same clientId.
    private(set) var pending: PendingHomeArrival?
    /// Read before the first unlock after a reboot (UserDefaults came back empty):
    /// read again once the phone is unlocked. Not saved.
    var readBeforeUnlock = false
    /// Arrivals whose direct send is running now (this launch only)
    var inFlight = Set<String>()
    /// A home change not yet on the account (PUT/DELETE failed or still running). On
    /// disk: sign-in sends it again rather than restoring the account's older copy.
    private(set) var backupUnsent: Bool

    private let defaults: UserDefaults
    static let settingsKey = "home_arrival_settings_v1"
    static let detectorKey = "home_arrival_detector_v1"
    static let lastSentKey = "home_arrival_last_sent"
    static let pendingKey = "home_arrival_pending"
    static let backupUnsentKey = "home_arrival_backup_unsent"
    /// Region id of home in AdaptiveLocationManager's safe zones
    static let zoneId = "home-arrival"

    init(defaults: UserDefaults) {
        self.defaults = defaults
        let saved = HomeArrivalStore.read(defaults)
        settings = saved.settings
        detector = saved.detector
        lastSentAt = saved.lastSentAt
        pending = saved.pending
        backupUnsent = defaults.bool(forKey: Self.backupUnsentKey)
    }

    private static func read(_ defaults: UserDefaults) -> (settings: HomeArrivalSettings, detector: HomeArrivalDetector,
                                                         lastSentAt: Date?, pending: PendingHomeArrival?) {
        let decoder = JSONDecoder()
        let settings = defaults.data(forKey: settingsKey).flatMap { try? decoder.decode(HomeArrivalSettings.self, from: $0) }
            ?? HomeArrivalSettings()
        let detector = defaults.data(forKey: detectorKey).flatMap { try? decoder.decode(HomeArrivalDetector.self, from: $0) }
            ?? HomeArrivalDetector()
        let pending = defaults.data(forKey: pendingKey).flatMap { try? decoder.decode(PendingHomeArrival.self, from: $0) }
        return (settings, detector, defaults.object(forKey: lastSentKey) as? Date, pending)
    }

    /// Read again: launched in the background before the first unlock, UserDefaults
    /// came back empty (the store then held "off, no home")
    func reload() {
        let saved = Self.read(defaults)
        settings = saved.settings
        detector = saved.detector
        lastSentAt = saved.lastSentAt
        pending = saved.pending
        backupUnsent = defaults.bool(forKey: Self.backupUnsentKey)
    }

    func setBackupUnsent(_ unsent: Bool) {
        backupUnsent = unsent
        defaults.set(unsent, forKey: Self.backupUnsentKey)
    }

    /// Signed out: the next account on this phone starts with nothing
    func reset() {
        settings = HomeArrivalSettings()
        detector = HomeArrivalDetector()
        lastSentAt = nil
        pending = nil
        inFlight = []
        backupUnsent = false
        for key in [Self.settingsKey, Self.detectorKey, Self.lastSentKey, Self.pendingKey, Self.backupUnsentKey] {
            defaults.removeObject(forKey: key)
        }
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

    /// The backup from the account, on a phone that has no home yet
    func restore(home: HomePlace, enabled: Bool, current: CLLocation?) {
        settings = HomeArrivalSettings(enabled: enabled, home: home)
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

    func setPending(_ arrival: PendingHomeArrival?) {
        pending = arrival
        if let arrival, let data = try? JSONEncoder().encode(arrival) {
            defaults.set(data, forKey: Self.pendingKey)
        } else {
            defaults.removeObject(forKey: Self.pendingKey)
        }
    }

    private func save() {
        if let data = try? JSONEncoder().encode(settings) { defaults.set(data, forKey: Self.settingsKey) }
        saveDetector()
    }

    private func saveDetector() {
        if let data = try? JSONEncoder().encode(detector) { defaults.set(data, forKey: Self.detectorKey) }
    }
}
