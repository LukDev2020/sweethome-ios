import Foundation
import CoreLocation
import UIKit

// MARK: - Adaptive Location Manager
//
// Algorithm from PDF section 6: 位置采集与自适应采样
//
// Five sampling modes that switch automatically based on state:
//   - Safe:       In known safe zone → significant changes only (~0% battery)
//   - Unknown:    Stationary in unknown area → every 10 min
//   - Moving:     In transit → every 60 sec
//   - SOS:        Emergency → every 5 sec, best accuracy
//   - LowBattery: Battery < 15% → halve frequency, reduce accuracy
//
// Also handles:
//   - iOS 20-region geofence limit via dynamic swap scheduling (section 9)
//   - Dwell-point clustering to auto-discover safe zones (section 8)
//   - Deduplication to avoid flooding the server
//   - Hysteresis zone to avoid border flickering

final class AdaptiveLocationManager: NSObject {

    // MARK: - Location Modes

    enum LocationMode: String {
        case safe           // In known safe zone
        case unknown        // Stationary but not in safe zone
        case moving         // In transit
        case sos            // Emergency — max accuracy
        case lowBattery     // Battery < 15% — halve frequency, reduce accuracy

        var desiredAccuracy: CLLocationAccuracy {
            switch self {
            case .safe: return kCLLocationAccuracyHundredMeters
            case .unknown: return kCLLocationAccuracyHundredMeters
            case .moving: return kCLLocationAccuracyNearestTenMeters
            case .sos: return kCLLocationAccuracyBest
            case .lowBattery: return kCLLocationAccuracyHundredMeters
            }
        }

        var distanceFilter: CLLocationDistance {
            switch self {
            case .safe: return kCLDistanceFilterNone
            case .unknown: return 50
            case .moving: return 30
            case .sos: return kCLDistanceFilterNone
            case .lowBattery: return 100
            }
        }

        var reportIntervalSec: TimeInterval {
            switch self {
            case .safe: return .infinity     // Only on significant change
            case .unknown: return 600        // 10 minutes
            case .moving: return 60          // 1 minute
            case .sos: return 5              // 5 seconds
            case .lowBattery: return 1200    // 20 minutes (double unknown)
            }
        }
    }

    // MARK: - Configuration

    struct Config {
        var movingSpeedThreshold: Double = 1.5         // m/s — walking speed
        var stationarySpeedThreshold: Double = 0.5     // m/s
        var deduplicationDistanceMeters: Double = 50    // Don't report if moved < 50m
        var deduplicationTimeSec: TimeInterval = 120    // Don't report more than once per 2 min (except SOS)
        var maxGeofenceRegions: Int = 19                // Reserve 1 of iOS's 20 for buffer zone
        var dwellPointRadiusMeters: Double = 200
        var dwellPointMinDurationSec: TimeInterval = 1200  // 20 minutes
        var safeZoneHysteresisMeters: Double = 50      // Extra buffer to prevent border flickering
        var lowBatteryThreshold: Double = 0.15         // 15%
    }

    // MARK: - Properties

    /// Readable for tests (how vehicle mode sets it up); only this class changes it
    private(set) lazy var locationManager = CLLocationManager()
    private let config: Config
    private(set) var currentMode: LocationMode = .safe
    private var safeZones: [SafeZone] = []
    private var monitoredRegionIds: Set<String> = []
    /// False for the demo coordinator's manager: monitoredRegions is shared by the whole
    /// app, and demo zones must never replace the real ones (home included)
    private var monitorsRegions = true

    // Buffer zone for geofence rebalancing
    private var bufferZoneCenter: CLLocation?
    private let bufferZoneRadius: CLLocationDistance = 2000  // 2km radius

    // Reporting
    private var storedLastReportedLocation: CLLocation?
    private(set) var lastReportedLocation: CLLocation? {
        get { ExploreMode.isActive ? demoLocation : storedLastReportedLocation }
        set { storedLastReportedLocation = newValue }
    }

    /// Explore Mode: the persona's fixed position (Chengdu / Toronto). The demo
    /// never shows this phone's real location.
    var demoLocation: CLLocation?
    private var lastReportTime: Date?

    // Tracking pause — suppresses location reports (SOS overrides)
    var isTrackingPaused = false

    /// Best available location: last reported, or iOS cached location
    var bestAvailableLocation: CLLocation? {
        // Explore Mode must never fall back to the device's real (cached) GPS fix.
        if ExploreMode.isActive { return demoLocation }
        // Prefer the fresher of lastReportedLocation and CLLocationManager's cache
        if let reported = lastReportedLocation, let cached = locationManager.location {
            return reported.timestamp > cached.timestamp ? reported : cached
        }
        return lastReportedLocation ?? locationManager.location
    }

    /// Request a single fresh location fix (e.g. when home view appears)
    func requestSingleLocation() {
        guard !ExploreMode.isActive else { return }
        // The delegate is normally set in start(); the home screen can call
        // this first (e.g. right after login), and requestLocation() throws
        // without a delegate.
        if locationManager.delegate == nil {
            locationManager.delegate = self
        }
        locationManager.requestLocation()
    }

    // Dwell-point tracking
    private var dwellCandidates: [DwellCandidate] = []
    private var locationHistory: [CLLocation] = []
    private let historyLimit = 500

    // Callbacks
    var onLocationReport: ((Location) -> Void)?
    var onModeChange: ((LocationMode, LocationMode) -> Void)?
    var onSafeZoneEnter: ((SafeZone) -> Void)?
    var onSafeZoneExit: ((SafeZone) -> Void)?
    /// Every exit iOS reports for a safe zone, before the hysteresis check (which needs a
    /// recent fix — after a background relaunch the last one can be hours old)
    var onSafeZoneRegionExit: ((SafeZone) -> Void)?
    /// iOS's answer to requestRegionState, and the state it reports by itself for a
    /// zone (after monitoring starts, on crossings)
    var onSafeZoneState: ((SafeZone, CLRegionState) -> Void)?
    /// A zone that always gets one of iOS's 20 regions, however far away (home)
    var priorityZoneId: String?
    var onDwellPointDiscovered: ((DwellPoint) -> Void)?

    // MARK: - Init

    init(config: Config = Config()) {
        self.config = config
        super.init()
    }

    // MARK: - Start / Stop

    func start() {
        guard !ExploreMode.isActive else { return }
        #if DEBUG
        if ProcessInfo.processInfo.arguments.contains("-screenshot") { return }
        #endif

        // Set delegate here (not in init) to avoid triggering
        // the location authorization dialog before onboarding completes.
        locationManager.delegate = self

        let status = locationManager.authorizationStatus
        guard status == .authorizedAlways || status == .authorizedWhenInUse else {
            Diag.log(.gps, "notStarted", ["permission": Self.permissionName(status)])
            locationManager.requestAlwaysAuthorization()
            return
        }

        // Configure after authorization
        locationManager.allowsBackgroundLocationUpdates = true
        locationManager.pausesLocationUpdatesAutomatically = false
        locationManager.showsBackgroundLocationIndicator = false

        // Always monitor significant location changes (survives app termination)
        locationManager.startMonitoringSignificantLocationChanges()

        // Start in safe mode (an authorization change during an SOS must not downgrade it)
        if currentMode != .sos {
            switchMode(.safe)
        }
    }

    func stop() {
        Diag.log(.gps, "stopped")
        locationManager.stopUpdatingLocation()
        locationManager.stopMonitoringSignificantLocationChanges()

        for region in locationManager.monitoredRegions where Self.isOwnRegion(region.identifier) {
            locationManager.stopMonitoring(for: region)
        }
        // Nothing is monitored now: the next zones register from scratch
        monitoredRegionIds = []
        bufferZoneCenter = nil
    }

    // MARK: - Mode Switching

    func switchMode(_ newMode: LocationMode) {
        guard !ExploreMode.isActive else { return }
        let oldMode = currentMode
        guard newMode != oldMode else { return }

        configure(for: newMode)
        Diag.log(.gps, "mode", ["from": "\(oldMode)", "to": "\(newMode)",
                                "vehicle": isVehicleRide ? "yes" : "no", "trip": isRecordingTrip ? "yes" : "no"])

        currentMode = newMode
        onModeChange?(oldMode, newMode)
    }

    // MARK: - Trip recording

    /// While the person records a trip, GPS stays on at ~10 m with a 15 m
    /// distance filter whatever the mode (SOS keeps its own, stricter setting),
    /// and every fix goes to `onTripLocation` — not only the de-duplicated reports,
    /// which can be ten minutes apart.
    private(set) var isRecordingTrip = false
    var onTripLocation: ((CLLocation) -> Void)?

    func setTripRecording(_ on: Bool) {
        guard !ExploreMode.isActive, on != isRecordingTrip else { return }
        isRecordingTrip = on
        configure(for: currentMode)
    }

    // MARK: - Automatic trips (1.1)

    /// In a vehicle (automatic trips): continuous GPS tuned for driving, only for
    /// the ride. Ranks below SOS and a manual trip; never in low-battery mode.
    private(set) var isVehicleRide = false
    /// iOS paused vehicle GPS on its own (the car stopped). Nothing more comes from the
    /// standard service until the app starts it again — Apple never does.
    private(set) var isVehicleGPSPaused = false
    /// Every fix (significant change, vehicle GPS, mode updates)
    var onAnyFix: ((CLLocation) -> Void)?
    var onVisit: ((CLVisit) -> Void)?
    /// iOS paused updates on its own (vehicle mode): the car has stopped
    var onLocationUpdatesPaused: (() -> Void)?
    /// Left the fence around the last exit / stay: probably setting off
    var onDepartureRegionExit: (() -> Void)?
    static let departureRegionId = "autotrip:departure"
    static let departureRegionRadius: CLLocationDistance = 150
    private(set) var departureRegionCenter: CLLocationCoordinate2D?
    private(set) var isMonitoringVisits = false

    func setVehicleRide(_ on: Bool) {
        guard !ExploreMode.isActive, on != isVehicleRide else { return }
        isVehicleRide = on
        configure(for: currentMode)
    }

    /// Vehicle GPS back on after an automatic pause, while the ride goes on
    /// (the engine saw it still under way, or the car moved far enough for a
    /// significant-change fix)
    func resumeVehicleRide() {
        guard !ExploreMode.isActive, isVehicleRide, isVehicleGPSPaused else { return }
        Diag.log(.gps, "vehicleGPSRestarted")
        configure(for: currentMode)
    }

    func setVisitMonitoring(_ on: Bool) {
        guard !ExploreMode.isActive, on != isMonitoringVisits else { return }
        if locationManager.delegate == nil { locationManager.delegate = self }
        isMonitoringVisits = on
        if on { locationManager.startMonitoringVisits() } else { locationManager.stopMonitoringVisits() }
    }

    func setDepartureRegion(center: CLLocationCoordinate2D?) {
        guard !ExploreMode.isActive else { return }
        if locationManager.delegate == nil { locationManager.delegate = self }
        for region in locationManager.monitoredRegions where region.identifier == Self.departureRegionId {
            locationManager.stopMonitoring(for: region)
        }
        let hadRegion = departureRegionCenter != nil
        departureRegionCenter = center
        if let center, CLLocationCoordinate2DIsValid(center) {
            let region = CLCircularRegion(center: center, radius: Self.departureRegionRadius,
                                          identifier: Self.departureRegionId)
            region.notifyOnEntry = false
            region.notifyOnExit = true
            locationManager.startMonitoring(for: region)
        }
        // The safe-zone budget changed: rebalance on the next fix
        if hadRegion != (center != nil) { bufferZoneCenter = nil }
    }

    /// Vehicle mode may start: no SOS / manual trip, enough battery, not paused
    var canStartVehicleRide: Bool {
        Self.vehicleRideAllowed(exploreMode: ExploreMode.isActive, mode: currentMode,
                                recordingTrip: isRecordingTrip, sharingPaused: isTrackingPaused,
                                lowPowerMode: ProcessInfo.processInfo.isLowPowerModeEnabled,
                                authorization: locationManager.authorizationStatus)
    }

    /// The rule itself, apart from the system state it reads (tested on its own)
    static func vehicleRideAllowed(exploreMode: Bool, mode: LocationMode, recordingTrip: Bool,
                                   sharingPaused: Bool, lowPowerMode: Bool,
                                   authorization: CLAuthorizationStatus) -> Bool {
        !exploreMode && mode != .sos && mode != .lowBattery && !recordingTrip
            && !sharingPaused && !lowPowerMode && authorization == .authorizedAlways
    }

    private func configure(for newMode: LocationMode) {
        // Stop current tracking
        locationManager.stopUpdatingLocation()
        // Whatever comes next is (re)started below
        isVehicleGPSPaused = false
        // Only vehicle mode drives these two
        locationManager.activityType = .other
        locationManager.pausesLocationUpdatesAutomatically = false

        if isVehicleRide && !isRecordingTrip && newMode != .sos && newMode != .lowBattery {
            locationManager.activityType = .automotiveNavigation
            locationManager.desiredAccuracy = kCLLocationAccuracyNearestTenMeters
            locationManager.distanceFilter = 20
            // Lets iOS pause when the car stops (a strong "parked" hint); the
            // significant-change service stays on to wake us after the pause
            locationManager.pausesLocationUpdatesAutomatically = true
            locationManager.showsBackgroundLocationIndicator = true
            locationManager.startMonitoringSignificantLocationChanges()
            locationManager.startUpdatingLocation()
            return
        }

        if isRecordingTrip && newMode != .sos {
            locationManager.stopMonitoringSignificantLocationChanges()
            locationManager.desiredAccuracy = kCLLocationAccuracyNearestTenMeters
            locationManager.distanceFilter = 15
            locationManager.showsBackgroundLocationIndicator = true
            locationManager.startUpdatingLocation()
            return
        }

        switch newMode {
        case .safe:
            locationManager.startMonitoringSignificantLocationChanges()
            locationManager.showsBackgroundLocationIndicator = false

        case .unknown, .lowBattery:
            locationManager.desiredAccuracy = newMode.desiredAccuracy
            locationManager.distanceFilter = newMode.distanceFilter
            locationManager.showsBackgroundLocationIndicator = false
            locationManager.startUpdatingLocation()

        case .moving:
            locationManager.desiredAccuracy = newMode.desiredAccuracy
            locationManager.distanceFilter = newMode.distanceFilter
            locationManager.showsBackgroundLocationIndicator = false
            locationManager.startUpdatingLocation()

        case .sos:
            locationManager.desiredAccuracy = newMode.desiredAccuracy
            locationManager.distanceFilter = newMode.distanceFilter
            locationManager.showsBackgroundLocationIndicator = !sosIndicatorHidden
            locationManager.startUpdatingLocation()
        }
    }

    /// The SOS must not show on this phone (silent / duress SOS, or one "ended" with the
    /// duress code): keep SOS-rate location but no blue location pill in the status bar.
    private(set) var sosIndicatorHidden = false

    /// Enter SOS mode — maximum accuracy, maximum frequency. `hidden`: no location
    /// indicator (see `sosIndicatorHidden`).
    func enterSOSMode(hidden: Bool = false) {
        sosIndicatorHidden = hidden
        if currentMode == .sos {
            locationManager.showsBackgroundLocationIndicator = !hidden
        } else {
            switchMode(.sos)
        }
    }

    /// Show or hide the location pill of a running SOS (a duress "end" hides it; a
    /// visible press during a hidden SOS shows it again)
    func setSOSIndicatorHidden(_ hidden: Bool) {
        sosIndicatorHidden = hidden
        if currentMode == .sos { locationManager.showsBackgroundLocationIndicator = !hidden }
    }

    /// Exit SOS mode — return to automatic mode selection. (autoSelectMode
    /// refuses to leave .sos, so this must pick the target mode itself —
    /// otherwise GPS stays at best accuracy forever after an SOS.)
    func exitSOSMode() {
        sosIndicatorHidden = false
        guard currentMode == .sos else { return }
        if let lastLocation = lastReportedLocation {
            switchMode(preferredMode(for: lastLocation, current: .unknown) ?? .unknown)
        } else {
            switchMode(.unknown)
        }
    }

    // MARK: - Auto Mode Selection

    private func autoSelectMode(for location: CLLocation) {
        // Don't downgrade during SOS
        if currentMode == .sos { return }
        if let mode = preferredMode(for: location, current: currentMode), mode != currentMode {
            switchMode(mode)
        }
    }

    /// Mode the location suggests (nil = keep the current one). Never returns .sos.
    func preferredMode(
        for location: CLLocation,
        current: LocationMode,
        batteryLevel: Double = Double(UIDevice.current.batteryLevel),
        charging: Bool = UIDevice.current.batteryState == .charging
    ) -> LocationMode? {
        // Low battery overrides other modes except SOS
        if batteryLevel >= 0 && batteryLevel <= config.lowBatteryThreshold && !charging {
            return .lowBattery
        }

        let speed = location.speed
        let inSafeZone = isInAnySafeZone(location: location)

        if inSafeZone && speed < config.stationarySpeedThreshold {
            return .safe
        } else if speed > config.movingSpeedThreshold {
            return .moving
        } else if !inSafeZone {
            return .unknown
        }
        return current == .sos ? .unknown : nil
    }

    // MARK: - Safe Zone Management

    /// `monitor` false: keep the zones in memory only (Explore Mode), no geofences
    func updateSafeZones(_ zones: [SafeZone], monitor: Bool = true) {
        self.safeZones = zones
        monitorsRegions = monitor
        guard monitor else { return }
        bufferZoneCenter = nil // force a rebalance with the new set
        // Without a fix yet, rebalanceGeofences returns early; the first location
        // update registers the regions (see didUpdateLocations).
        rebalanceGeofences(currentLocation: lastReportedLocation ?? locationManager.location)
    }

    /// Geofence regions this manager owns. monitoredRegions is shared by every
    /// CLLocationManager in the app (BLE beacon regions too) — never touch others.
    static let safeZoneRegionPrefix = "safezone:"
    static func regionIdentifier(for zone: SafeZone) -> String { safeZoneRegionPrefix + zone.id }
    static func isOwnRegion(_ identifier: String) -> Bool {
        identifier.hasPrefix(safeZoneRegionPrefix) || identifier == "buffer_zone" || identifier == departureRegionId
    }

    private func isInAnySafeZone(location: CLLocation) -> Bool {
        safeZones.contains { zone in
            let center = CLLocation(latitude: zone.latitude, longitude: zone.longitude)
            return location.distance(from: center) <= zone.radius
        }
    }

    /// Exits iOS reported that wait for a fresh fix to confirm them (see PendingZoneExits)
    private(set) var pendingZoneExits = PendingZoneExits()
    /// Seconds between the bounded re-checks of a pending exit
    static let zoneExitRecheckDelay: TimeInterval = 60

    /// The safe zone a point is in (automatic trips name visits after it)
    func safeZone(at coordinate: CLLocationCoordinate2D) -> SafeZone? {
        safeZoneContaining(location: CLLocation(latitude: coordinate.latitude, longitude: coordinate.longitude))
    }

    private func safeZoneContaining(location: CLLocation) -> SafeZone? {
        safeZones.first { zone in
            let center = CLLocation(latitude: zone.latitude, longitude: zone.longitude)
            return location.distance(from: center) <= zone.radius
        }
    }

    // MARK: - iOS 20-Region Geofence Scheduling (PDF section 9)
    //
    // Algorithm:
    //   1. Sort all safe zones by distance from current position
    //   2. Take closest N (iOS: 19, reserve 1 for buffer zone)
    //   3. Register 1 extra large zone around current position as buffer
    //   4. Only rebalance when leaving the buffer zone

    func rebalanceGeofences(currentLocation: CLLocation?) {
        guard monitorsRegions, let current = currentLocation else { return }

        // Check if we're still inside the buffer zone — skip rebalancing if so
        if let bufferCenter = bufferZoneCenter,
           current.distance(from: bufferCenter) < bufferZoneRadius * 0.8 {
            return
        }

        // Sort all safe zones by distance from current location (the priority zone first)
        let sorted = safeZones.sorted { a, b in
            if a.id == priorityZoneId || b.id == priorityZoneId { return a.id == priorityZoneId && b.id != priorityZoneId }
            let distA = CLLocation(latitude: a.latitude, longitude: a.longitude)
                .distance(from: current)
            let distB = CLLocation(latitude: b.latitude, longitude: b.longitude)
                .distance(from: current)
            return distA < distB
        }

        // Take the closest N zones
        // An automatic-trips departure fence takes one of iOS's 20 regions
        let budget = config.maxGeofenceRegions - (departureRegionCenter == nil ? 0 : 1)
        let toMonitor = Array(sorted.prefix(max(0, budget)))
        let targetIds = Set(toMonitor.map { Self.regionIdentifier(for: $0) })

        // Remove our regions that are no longer needed (leave BLE beacon regions alone)
        for region in locationManager.monitoredRegions {
            let id = region.identifier
            if id.hasPrefix(Self.safeZoneRegionPrefix) && !targetIds.contains(id) {
                locationManager.stopMonitoring(for: region)
            }
        }

        let currentlyMonitored = Dictionary(locationManager.monitoredRegions.map { ($0.identifier, $0) },
                                            uniquingKeysWith: { first, _ in first })

        // Add new regions, and again for a zone that moved or changed size (home keeps its
        // id; starting a region with the same id replaces the old one)
        for zone in toMonitor where Self.needsMonitoring(zone, current: currentlyMonitored[Self.regionIdentifier(for: zone)]) {
            let region = CLCircularRegion(
                center: CLLocationCoordinate2D(latitude: zone.latitude, longitude: zone.longitude),
                radius: zone.radius,
                identifier: Self.regionIdentifier(for: zone)
            )
            region.notifyOnEntry = true
            region.notifyOnExit = true
            locationManager.startMonitoring(for: region)
        }

        // Register buffer zone around current position
        locationManager.stopMonitoring(for: CLCircularRegion(
            center: current.coordinate,
            radius: bufferZoneRadius,
            identifier: "buffer_zone"
        ))
        let bufferRegion = CLCircularRegion(
            center: current.coordinate,
            radius: bufferZoneRadius,
            identifier: "buffer_zone"
        )
        bufferRegion.notifyOnEntry = false
        bufferRegion.notifyOnExit = true
        locationManager.startMonitoring(for: bufferRegion)
        bufferZoneCenter = current

        monitoredRegionIds = targetIds
    }

    /// Not monitored yet, or monitored with another center or radius
    static func needsMonitoring(_ zone: SafeZone, current: CLRegion?) -> Bool {
        guard let current else { return true }
        guard let circle = current as? CLCircularRegion else { return true }
        let center = CLLocation(latitude: circle.center.latitude, longitude: circle.center.longitude)
        let target = CLLocation(latitude: zone.latitude, longitude: zone.longitude)
        // A metre or so is float noise, not a change
        return center.distance(from: target) > 5 || abs(circle.radius - zone.radius) > 1
    }

    // MARK: - Location Reporting with Deduplication

    private func reportIfNeeded(_ location: CLLocation) {
        let now = Date()

        // In SOS mode, always report
        if currentMode == .sos {
            report(location)
            return
        }

        // If tracking is paused, skip location reports (SOS already handled above)
        if isTrackingPaused { return }

        // Deduplication: skip if too close in space or time
        if let lastLocation = lastReportedLocation,
           let lastTime = lastReportTime {

            let distanceMoved = location.distance(from: lastLocation)
            let timeSinceLastReport = now.timeIntervalSince(lastTime)

            if distanceMoved < config.deduplicationDistanceMeters
                && timeSinceLastReport < config.deduplicationTimeSec {
                return
            }
        }

        // Check if enough time has passed for current mode's interval
        if let lastTime = lastReportTime {
            let interval = now.timeIntervalSince(lastTime)
            if interval < currentMode.reportIntervalSec {
                return
            }
        }

        report(location)
    }

    /// Current detected activity type (fed by MotionService via CMMotionActivityManager)
    var detectedActivityType: Location.ActivityType = .unknown

    private func report(_ clLocation: CLLocation) {
        // Infer activity from speed if motion service hasn't classified yet
        let activity: Location.ActivityType = {
            if detectedActivityType != .unknown { return detectedActivityType }
            let speed = clLocation.speed
            if speed < 0 { return .unknown }
            if speed < 0.5 { return .stationary }
            if speed < 2.0 { return .walking }
            if speed < 4.0 { return .running }
            return .driving
        }()

        let location = Location(
            latitude: clLocation.coordinate.latitude,
            longitude: clLocation.coordinate.longitude,
            accuracy: clLocation.horizontalAccuracy,
            altitude: clLocation.altitude,
            speed: clLocation.speed >= 0 ? clLocation.speed : nil,
            timestamp: clLocation.timestamp,
            address: nil,
            isInSafeZone: isInAnySafeZone(location: clLocation),
            safeZoneName: safeZoneContaining(location: clLocation)?.name,
            activityType: activity
        )

        lastReportedLocation = clLocation
        lastReportTime = Date()

        onLocationReport?(location)

        // Feed to dwell-point tracker
        trackDwellPoint(clLocation)
    }
}

// MARK: - CLLocationManagerDelegate

extension AdaptiveLocationManager: CLLocationManagerDelegate {

    func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
        guard let location = locations.last else { return }

        // A fix while vehicle GPS is paused can only be a significant change: the car
        // has moved on (hundreds of metres), so GPS goes back on for the rest of the ride
        if isVehicleGPSPaused { resumeVehicleRide() }

        if !isTrackingPaused, let onAnyFix {
            for fix in locations where fix.horizontalAccuracy >= 0 { onAnyFix(fix) }
        }

        // A recorded trip keeps every reasonably accurate fix (not paused)
        if isRecordingTrip, !isTrackingPaused {
            for fix in locations where fix.horizontalAccuracy >= 0 && fix.horizontalAccuracy <= 65 {
                onTripLocation?(fix)
            }
        }

        // Store in history
        locationHistory.append(location)
        if locationHistory.count > historyLimit {
            locationHistory.removeFirst(locationHistory.count - historyLimit)
        }

        // Auto mode selection
        autoSelectMode(for: location)

        // A region exit waiting for a fresh fix: confirm it, or ask again a bit later
        if !pendingZoneExits.isEmpty {
            confirmZoneExits(with: location)
            if !pendingZoneExits.isEmpty {
                DispatchQueue.main.asyncAfter(deadline: .now() + Self.zoneExitRecheckDelay) { [weak self] in
                    guard let self, !self.pendingZoneExits.isEmpty else { return }
                    self.pendingZoneExits.expire(now: Date())
                    self.requestZoneExitFix()
                }
            }
        }

        // Safe zones arrived before the first fix: register their geofences now
        if !safeZones.isEmpty && monitoredRegionIds.isEmpty {
            rebalanceGeofences(currentLocation: location)
        }

        // Report with deduplication
        reportIfNeeded(location)
    }

    /// Ask iOS whether the phone is in a zone's region now. False when the zone isn't
    /// registered (no fix yet, Explore Mode).
    @discardableResult
    func requestRegionState(forZoneId id: String) -> Bool {
        guard monitorsRegions,
              let region = locationManager.monitoredRegions.first(where: { $0.identifier == Self.safeZoneRegionPrefix + id })
        else { return false }
        locationManager.requestState(for: region)
        return true
    }

    func locationManager(_ manager: CLLocationManager, didDetermineState state: CLRegionState, for region: CLRegion) {
        guard region is CLCircularRegion, let zone = zone(forRegion: region.identifier) else { return }
        onSafeZoneState?(zone, state)
    }

    private func zone(forRegion identifier: String) -> SafeZone? {
        safeZones.first { Self.regionIdentifier(for: $0) == identifier || $0.id == identifier }
    }

    func locationManager(_ manager: CLLocationManager, didEnterRegion region: CLRegion) {
        guard let circularRegion = region as? CLCircularRegion else { return }
        if let zone = zone(forRegion: circularRegion.identifier) {
            pendingZoneExits.cancel(zoneId: zone.id)   // back in before the exit was confirmed
            onSafeZoneEnter?(zone)
            // Never downgrade tracking during an SOS
            if currentMode != .sos { switchMode(.safe) }
        }
    }

    func locationManager(_ manager: CLLocationManager, didExitRegion region: CLRegion) {
        guard let circularRegion = region as? CLCircularRegion else { return }

        if circularRegion.identifier == Self.departureRegionId {
            onDepartureRegionExit?()
            return
        }

        // Buffer zone exit → rebalance geofences
        if circularRegion.identifier == "buffer_zone" {
            if let lastLocation = lastReportedLocation {
                rebalanceGeofences(currentLocation: lastLocation)
            }
            return
        }

        if let zone = zone(forRegion: circularRegion.identifier) {
            onSafeZoneRegionExit?(zone)
            // Hysteresis against a FRESH fix, for THIS zone only: the last throttled
            // report can be hours old, and being inside another zone says nothing about
            // leaving this one. Not confirmed yet → re-checked on the next fixes (bounded).
            pendingZoneExits.begin(zone, at: Date())
            if let last = lastReportedLocation { confirmZoneExits(with: last) }
            if !pendingZoneExits.isEmpty { requestZoneExitFix() }
        }
    }

    /// Fires onSafeZoneExit for every pending exit `fix` confirms (drops expired ones)
    private func confirmZoneExits(with fix: CLLocation) {
        guard !pendingZoneExits.isEmpty else { return }
        let left = pendingZoneExits.evaluate(fix: fix, hysteresis: config.safeZoneHysteresisMeters, now: Date())
        for zone in left { onSafeZoneExit?(zone) }
        // Left a zone but still inside another: stays in safe mode
        if !left.isEmpty, currentMode != .sos, !isInAnySafeZone(location: fix) { switchMode(.unknown) }
    }

    /// One more fix for a pending exit, at most PendingZoneExits.maxRequests times
    private func requestZoneExitFix() {
        guard monitorsRegions, !ExploreMode.isActive, pendingZoneExits.takeRequest(now: Date()) else { return }
        if locationManager.delegate == nil { locationManager.delegate = self }
        locationManager.requestLocation()
    }

    func locationManager(_ manager: CLLocationManager, didVisit visit: CLVisit) {
        onVisit?(visit)
    }

    func locationManagerDidPauseLocationUpdates(_ manager: CLLocationManager) {
        if isVehicleRide { isVehicleGPSPaused = true }
        onLocationUpdatesPaused?()
    }

    func locationManagerDidResumeLocationUpdates(_ manager: CLLocationManager) {
        isVehicleGPSPaused = false
    }

    func locationManager(_ manager: CLLocationManager, didFailWithError error: Error) {
        if currentMode == .sos {
            locationManager.startMonitoringSignificantLocationChanges()
        }
    }

    func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
        Self.logPermissionIfChanged(manager)
        // Start on When-In-Use too (the user may never grant Always)
        switch manager.authorizationStatus {
        case .authorizedAlways, .authorizedWhenInUse:
            start()
        default:
            break
        }
    }
}

// MARK: - Dwell-Point Clustering (PDF section 8)
//
// Classification rules:
//   住所:       nighttime (22:00-06:00) highest frequency
//   学校/工作地: weekday daytime highest, distance > 500m from home
//   常去地点:    ≥ 2 visits per week
//   陌生地点:    never seen or ≤ 1 visit

extension AdaptiveLocationManager {

    struct DwellCandidate {
        var center: CLLocation
        var firstSeen: Date
        var lastSeen: Date
        var pointCount: Int

        var durationSec: TimeInterval {
            lastSeen.timeIntervalSince(firstSeen)
        }
    }

    struct DwellPoint {
        let latitude: Double
        let longitude: Double
        let totalVisits: Int
        let averageDurationMin: Double
        let suggestedName: String?
        let typicalHours: [Int]
        let classification: DwellClassification
    }

    enum DwellClassification: String {
        case home = "住所"
        case workSchool = "学校/工作地"
        case frequent = "常去地点"
        case unfamiliar = "陌生地点"
    }

    private func trackDwellPoint(_ location: CLLocation) {
        let now = Date()

        if let idx = dwellCandidates.firstIndex(where: {
            location.distance(from: $0.center) < config.dwellPointRadiusMeters
        }) {
            dwellCandidates[idx].lastSeen = now
            dwellCandidates[idx].pointCount += 1

            if dwellCandidates[idx].durationSec >= config.dwellPointMinDurationSec
                && dwellCandidates[idx].pointCount >= 3 {
                promoteToDwellPoint(dwellCandidates[idx])
            }
        } else {
            dwellCandidates.append(DwellCandidate(
                center: location,
                firstSeen: now,
                lastSeen: now,
                pointCount: 1
            ))
        }

        dwellCandidates.removeAll {
            now.timeIntervalSince($0.lastSeen) > 3600 && $0.durationSec < config.dwellPointMinDurationSec
        }
    }

    private func promoteToDwellPoint(_ candidate: DwellCandidate) {
        let calendar = Calendar.current
        let hour = calendar.component(.hour, from: candidate.firstSeen)

        let classification = classifyDwellPoint(
            hour: hour,
            location: candidate.center,
            visitCount: candidate.pointCount
        )

        let dwellPoint = DwellPoint(
            latitude: candidate.center.coordinate.latitude,
            longitude: candidate.center.coordinate.longitude,
            totalVisits: candidate.pointCount,
            averageDurationMin: candidate.durationSec / 60.0,
            suggestedName: classification.rawValue,
            typicalHours: [hour],
            classification: classification
        )

        onDwellPointDiscovered?(dwellPoint)
    }

    private func classifyDwellPoint(
        hour: Int,
        location: CLLocation,
        visitCount: Int
    ) -> DwellClassification {
        // Nighttime dwell → home
        if hour >= 22 || hour <= 6 {
            return .home
        }

        // Check distance from home zones
        let homeSafeZones = safeZones.filter { $0.name == "住所" }
        let isFarFromHome = homeSafeZones.allSatisfy { zone in
            let center = CLLocation(latitude: zone.latitude, longitude: zone.longitude)
            return location.distance(from: center) > 500
        }

        // Weekday business hours + far from home → work/school
        let calendar = Calendar.current
        let weekday = calendar.component(.weekday, from: Date())
        let isWeekday = weekday >= 2 && weekday <= 6
        if isWeekday && hour >= 9 && hour <= 17 && isFarFromHome {
            return .workSchool
        }

        // Frequent visitor
        if visitCount >= 2 {
            return .frequent
        }

        return .unfamiliar
    }

    /// Run full clustering on historical data — called periodically (e.g., daily)
    func clusterDwellPoints() -> [DwellPoint] {
        guard locationHistory.count > 20 else { return [] }

        var clusters: [(center: CLLocation, points: [CLLocation], times: [Date])] = []

        for location in locationHistory {
            var merged = false
            for i in clusters.indices {
                if location.distance(from: clusters[i].center) < config.dwellPointRadiusMeters {
                    clusters[i].points.append(location)
                    clusters[i].times.append(location.timestamp)
                    let avgLat = clusters[i].points.reduce(0) { $0 + $1.coordinate.latitude } / Double(clusters[i].points.count)
                    let avgLng = clusters[i].points.reduce(0) { $0 + $1.coordinate.longitude } / Double(clusters[i].points.count)
                    clusters[i].center = CLLocation(latitude: avgLat, longitude: avgLng)
                    merged = true
                    break
                }
            }

            if !merged {
                clusters.append((center: location, points: [location], times: [location.timestamp]))
            }
        }

        let calendar = Calendar.current
        return clusters
            .filter { $0.points.count >= 3 }
            .compactMap { cluster -> DwellPoint? in
                guard let first = cluster.times.min(),
                      let last = cluster.times.max() else { return nil }

                let duration = last.timeIntervalSince(first)
                guard duration >= config.dwellPointMinDurationSec else { return nil }

                let hours = cluster.times.map { calendar.component(.hour, from: $0) }
                let mostCommonHour = hours.reduce(into: [Int: Int]()) { $0[$1, default: 0] += 1 }
                    .max(by: { $0.value < $1.value })?.key ?? 12

                let classification = classifyDwellPoint(
                    hour: mostCommonHour,
                    location: cluster.center,
                    visitCount: cluster.points.count
                )

                return DwellPoint(
                    latitude: cluster.center.coordinate.latitude,
                    longitude: cluster.center.coordinate.longitude,
                    totalVisits: cluster.points.count,
                    averageDurationMin: duration / 60.0,
                    suggestedName: classification.rawValue,
                    typicalHours: Array(Set(hours)).sorted(),
                    classification: classification
                )
            }
            .sorted { $0.totalVisits > $1.totalVisits }
    }
}

// MARK: - Diagnostics

extension AdaptiveLocationManager {
    private static var lastLoggedPermission: String?

    /// iOS calls the delegate at every start; only a change (or the first one this launch) is logged
    static func logPermissionIfChanged(_ manager: CLLocationManager) {
        let status = permissionName(manager.authorizationStatus)
        let precise = manager.accuracyAuthorization == .fullAccuracy ? "precise" : "approximate"
        let key = status + "/" + precise
        guard key != lastLoggedPermission else { return }
        lastLoggedPermission = key
        Diag.log(.permission, "location", ["status": status, "accuracy": precise])
    }

    static func permissionName(_ status: CLAuthorizationStatus) -> String {
        switch status {
        case .authorizedAlways: return "always"
        case .authorizedWhenInUse: return "whenInUse"
        case .denied: return "denied"
        case .restricted: return "restricted"
        case .notDetermined: return "notAsked"
        @unknown default: return "unknown"
        }
    }
}

// MARK: - Confirming a safe-zone exit

/// Region exits iOS reported, each waiting for a fresh fix that shows the phone outside
/// THAT zone's radius + hysteresis. A fix older than the exit (the last throttled
/// report) never decides; a fix still inside keeps the exit pending, and it is checked
/// again on later fixes until `window` passes (then it is dropped: the phone stayed at
/// the edge). Being inside another zone does not hide the exit.
struct PendingZoneExits {
    struct Pending {
        let zone: SafeZone
        let since: Date
    }

    /// How long an exit may wait for a confirming fix
    static let window: TimeInterval = 10 * 60
    /// Extra fixes asked for one batch of pending exits
    static let maxRequests = 3
    /// A fix up to this long before iOS reported the exit still counts as fresh
    static let freshSlack: TimeInterval = 30
    /// Fixes vaguer than this decide nothing
    static let maxAccuracy: CLLocationAccuracy = 200

    private(set) var pending: [String: Pending] = [:]
    private(set) var requests = 0

    var isEmpty: Bool { pending.isEmpty }

    mutating func begin(_ zone: SafeZone, at now: Date) {
        if pending.isEmpty { requests = 0 }
        pending[zone.id] = Pending(zone: zone, since: now)
    }

    mutating func cancel(zoneId: String) {
        pending[zoneId] = nil
    }

    mutating func expire(now: Date) {
        pending = pending.filter { now.timeIntervalSince($0.value.since) <= Self.window }
    }

    /// May another fix be requested? Counts the request.
    mutating func takeRequest(now: Date) -> Bool {
        expire(now: now)
        guard !pending.isEmpty, requests < Self.maxRequests else { return false }
        requests += 1
        return true
    }

    /// The zones `fix` shows the phone has left (removed from pending). Expired exits
    /// are dropped first; a stale or vague fix confirms nothing.
    mutating func evaluate(fix: CLLocation, hysteresis: Double, now: Date) -> [SafeZone] {
        expire(now: now)
        guard fix.horizontalAccuracy >= 0, fix.horizontalAccuracy <= Self.maxAccuracy else { return [] }
        var left: [SafeZone] = []
        for (id, p) in pending where fix.timestamp >= p.since.addingTimeInterval(-Self.freshSlack) {
            if Self.isOutside(p.zone, fix: fix, hysteresis: hysteresis) {
                left.append(p.zone)
                pending[id] = nil
            }
        }
        return left.sorted { $0.id < $1.id }
    }

    /// Outside this zone's radius plus the hysteresis buffer
    static func isOutside(_ zone: SafeZone, fix: CLLocation, hysteresis: Double) -> Bool {
        fix.distance(from: CLLocation(latitude: zone.latitude, longitude: zone.longitude)) > zone.radius + hysteresis
    }
}
