import Foundation
import CoreLocation
import MapKit
import UserNotifications

// MARK: - Automatic trips engine
//
// Turns activity history + location into rides, vehicle exits (下车点) and places
// stayed. Every wake-up (significant change, visit, leaving the departure fence,
// coming to the front, background refresh) runs `handleWake`: it reads the activity
// history since the last processed moment, finalizes rides whose exit is known and
// queues them for upload. While the person is in a vehicle the location manager
// switches to continuous GPS ("vehicle ride" mode) so the exit point is precise.
// Design: docs/design/1.1-auto-trip-dropoff.md §2.

/// What the engine needs from the location manager (AdaptiveLocationManager)
protocol AutoTripLocationControl: AnyObject {
    func setVehicleRide(_ on: Bool)
    func setVisitMonitoring(_ on: Bool)
    func setDepartureRegion(center: CLLocationCoordinate2D?)
    /// iOS paused vehicle GPS on its own (`pausesLocationUpdatesAutomatically`) and the
    /// ride goes on: start it again. Apple never restarts it for us.
    func resumeVehicleRide()
    /// No SOS, manual trip, low battery, Low Power Mode or paused sharing
    var canStartVehicleRide: Bool { get }
    /// Paused location sharing: record nothing at all
    var isSharingPaused: Bool { get }
}

/// The server calls (a fake in tests; nothing in the demo)
protocol AutoTripServer: AnyObject {
    func upload(_ ride: AutoTripUpload) async throws -> AutoTripUploadResponse
    func upload(visits: [PlaceVisitUpload]) async throws
}

enum AutoTripServerError: Error, Equatable {
    /// The server says automatic trips are off for this account (403)
    case featureOff
    /// The server will never take this item (bad data, id clash, too big): sending it again can't help.
    /// Dropped from the queue so it doesn't hold back everything after it.
    case rejected(status: Int)
}

protocol PlaceNaming: AnyObject {
    func name(for coordinate: CLLocationCoordinate2D) async -> (placeName: String?, address: String?)
}

/// Used on the main thread: the location manager, CoreMotion's callbacks and the
/// background task all call in on it, and `flush` (the uploads) is main-actor
/// isolated, so the store is never read or changed from two threads at once.
final class AutoTripEngine: ObservableObject {

    enum WakeReason: String {
        case foreground, relaunch, significantChange, visit, departure, paused, live, background, enabled
    }

    /// Newest exit (home card, SOS)
    @Published private(set) var lastExit: VehicleExit?
    @Published private(set) var isInVehicle = false
    @Published private(set) var isRunning = false

    let store: AutoTripStore
    private let activity: ActivityHistorySource
    private weak var location: AutoTripLocationControl?
    private var server: AutoTripServer?
    private let namer: PlaceNaming?
    private let config: RideDetector.Config
    private let now: () -> Date

    @Published var settings = AutoTripSettings()
    /// A manual trip or a rider's shift is recording: no automatic rides meanwhile
    var isSuppressed: () -> Bool = { false }
    /// Local "you got out at …" notification (the person's own choice, off by default)
    var exitNotificationsEnabled: () -> Bool = { false }
    /// Safe-zone name for a place (visits inside a zone take its name)
    var safeZoneAt: (CLLocationCoordinate2D) -> (id: String, name: String)? = { _ in nil }

    /// Vehicle mode stays on this long after the exit (the first steps pin the point)
    static let exitGrace: TimeInterval = 120
    /// Longest continuous-GPS stretch (a long drive falls back to significant changes)
    static let maxVehicleMode: TimeInterval = 4 * 3600
    /// Uploaded line: at most this many points (Firestore batch limit)
    static let maxUploadPoints = 450
    /// History we look at the first time (and after a long sleep)
    static let initialLookback: TimeInterval = 6 * 3600
    static let ownVehicleRadius: CLLocationDistance = 150
    /// After iOS paused vehicle GPS, a wake-up at least this much later that still
    /// finds the ride under way turns it back on (the pause wake-up itself must not)
    static let pausedGPSResumeAfter: TimeInterval = 30

    private var vehicleModeSince: Date?
    /// The 4 h cap ended GPS for the ride still under way: it stays off until that ride ends
    private var vehicleCapped = false
    private var exitGraceUntil: Date?
    /// iOS paused vehicle GPS at this moment (nil: running, or not in a vehicle)
    private(set) var vehicleGPSPausedAt: Date?
    private var isProcessing = false
    private var wakeAgain = false
    private var isFlushing = false
    private var lastWakeAt: Date?
    /// Upload after each wake-up (tests flush by hand)
    var autoFlush = true

    init(activity: ActivityHistorySource, store: AutoTripStore, location: AutoTripLocationControl?,
         server: AutoTripServer?, namer: PlaceNaming?, config: RideDetector.Config = .init(),
         now: @escaping () -> Date = Date.init) {
        self.activity = activity
        self.store = store
        self.location = location
        self.server = server
        self.namer = namer
        self.config = config
        self.now = now
        lastExit = store.state.recentExits.first
    }

    func setServer(_ server: AutoTripServer?) { self.server = server }

    // MARK: - Start / stop

    /// Feature on (and allowed): visits + wake-ups. Safe to call repeatedly.
    func start() {
        guard SafetyFeatures.autoTrips, settings.enabled, !ExploreMode.isActive else { return }
        let wasRunning = isRunning
        isRunning = true
        location?.setVisitMonitoring(settings.recordPlaces)
        if let exit = lastExit { location?.setDepartureRegion(center: exit.coordinate) }
        if !wasRunning { handleWake(.enabled) }
    }

    /// Feature off / signed out. `forget`: also wipe what is on this phone.
    func stop(forget: Bool) {
        isRunning = false
        endVehicleMode()
        vehicleCapped = false
        location?.setVisitMonitoring(false)
        location?.setDepartureRegion(center: nil)
        if forget {
            store.clear()
            lastExit = nil
        }
    }

    // MARK: - Inputs

    /// Every location fix the app sees (significant change, vehicle GPS, reports)
    func ingest(_ fix: CLLocation) {
        guard isRunning, fix.horizontalAccuracy >= 0, fix.horizontalAccuracy <= 1500 else { return }
        if location?.isSharingPaused == true { return }
        // In memory now. In a vehicle (a fix a second, the GPS keeps the app running) on
        // disk within `fixSaveDelay`; otherwise within seconds: a fix outside a vehicle
        // often comes with a short background wake-up, then iOS suspends the app and may
        // end it, and the exit of a ride must not be lost with it
        store.appendFix(LocationFix(fix), urgent: !isInVehicle)
        if isInVehicle, let until = exitGraceUntil, now() >= until { endVehicleMode() }
        // A fix is also a wake-up (significant change while suspended, vehicle GPS)
        let interval: TimeInterval = isInVehicle ? 60 : 120
        if lastWakeAt.map({ now().timeIntervalSince($0) >= interval }) ?? true { handleWake(.significantChange) }
    }

    /// CLVisit: arrival (departure = distantFuture) or a full visit
    func handleVisit(arrival: Date, departure: Date?, coordinate: CLLocationCoordinate2D, accuracy: Double) {
        guard isRunning, settings.recordPlaces, location?.isSharingPaused != true else { return }
        let zone = safeZoneAt(coordinate)
        let here = CLLocation(latitude: coordinate.latitude, longitude: coordinate.longitude)
        store.update { s in
            if let i = s.recentVisits.firstIndex(where: {
                abs($0.arrivalTime.timeIntervalSince(arrival)) < 120
                    && CLLocation(latitude: $0.latitude, longitude: $0.longitude).distance(from: here) < 150
            }) {
                s.recentVisits[i].departureTime = departure
                let updated = s.recentVisits[i]
                s.pendingVisits.removeAll { $0.clientVisitId == updated.clientVisitId }
                s.pendingVisits.append(updated)
            } else {
                let v = PlaceVisitUpload(clientVisitId: UUID().uuidString, arrivalTime: arrival,
                                         departureTime: departure, latitude: coordinate.latitude,
                                         longitude: coordinate.longitude, accuracy: accuracy,
                                         placeName: zone?.name, address: nil, safeZoneId: zone?.id)
                s.recentVisits.insert(v, at: 0)
                s.pendingVisits.append(v)
            }
        }
        handleWake(.visit)
    }

    /// iOS paused location updates (vehicle mode lets it, when the car stops)
    func locationUpdatesPaused() {
        guard isRunning else { return }
        if isInVehicle {
            vehicleGPSPausedAt = now()
            Diag.log(.gps, "vehiclePaused")
        }
        handleWake(.paused)
    }

    // MARK: - Wake-up

    func handleWake(_ reason: WakeReason, completion: (() -> Void)? = nil) {
        guard isRunning else { completion?(); return }
        if isProcessing { wakeAgain = true; completion?(); return }
        isProcessing = true
        let t = now()
        lastWakeAt = t
        let from = store.state.cursor ?? t.addingTimeInterval(-Self.initialLookback)
        activity.query(from: from, to: t) { [weak self] samples in
            guard let self else { return }
            self.process(samples, now: t)
            self.isProcessing = false
            // Before any upload, and before iOS gets the wake-up back (it may suspend the
            // app right after): the fixes go to disk (the store holds a background task
            // until they are written)
            self.store.persistFixes(wait: false)
            if self.wakeAgain {
                self.wakeAgain = false
                self.handleWake(.live, completion: completion)
            } else if self.autoFlush {
                Task { @MainActor in await self.flush(); completion?() }
            } else {
                completion?()
            }
        }
    }

    /// Runs detection over the samples and acts on it (internal for tests)
    func process(_ samples: [ActivitySample], now t: Date) {
        if location?.isSharingPaused == true {
            // Paused: nothing is recorded, and the paused time is never looked at later
            store.update { $0.cursor = t }
            endVehicleMode()
            return
        }
        let rides = RideDetector.detect(samples, now: t, config: config)
        let suppressed = isSuppressed()
        var newCursor = store.state.cursor ?? t.addingTimeInterval(-Self.initialLookback)
        var holdCursorAt: Date?

        for ride in rides {
            switch ride.state {
            case .ongoing:
                holdCursorAt = holdCursorAt ?? ride.start
                if !suppressed { beginVehicleMode(at: t) }
            case .pending:
                holdCursorAt = holdCursorAt ?? ride.start
            case .final:
                guard let exitTime = ride.exitTime else { continue }
                if !suppressed, !store.state.processedRideStarts.contains(ride.start) {
                    finalize(ride, exitTime: exitTime)
                }
                newCursor = max(newCursor, exitTime)
                if isInVehicle, exitGraceUntil == nil { exitGraceUntil = t.addingTimeInterval(Self.exitGrace) }
            }
        }

        // Nothing open: keep a small margin so a ride that just began is seen whole
        let margin = t.addingTimeInterval(-config.maxGap - 60)
        let cursor = holdCursorAt.map { min($0.addingTimeInterval(-1), max(newCursor, margin)) } ?? max(newCursor, margin)
        store.update { $0.cursor = cursor }

        if !rides.contains(where: { $0.state == .ongoing }) {
            vehicleCapped = false
            if isInVehicle && exitGraceUntil == nil { exitGraceUntil = t.addingTimeInterval(Self.exitGrace) }
            if let until = exitGraceUntil, t >= until { endVehicleMode() }
        }
        if let since = vehicleModeSince, t.timeIntervalSince(since) > Self.maxVehicleMode {
            endVehicleMode()
            vehicleCapped = true
            Diag.log(.gps, "vehicleCapped", ["hours": "\(Int(Self.maxVehicleMode / 3600))"])
        }
    }

    // MARK: - Vehicle mode

    private func beginVehicleMode(at t: Date) {
        exitGraceUntil = nil
        if isInVehicle {
            // Still riding after iOS paused the GPS (traffic, a toll): turn it back on
            if let pausedAt = vehicleGPSPausedAt, t.timeIntervalSince(pausedAt) >= Self.pausedGPSResumeAfter {
                vehicleGPSPausedAt = nil
                Diag.log(.gps, "vehicleResumed", ["after": "\(Int(t.timeIntervalSince(pausedAt)))s"])
                location?.resumeVehicleRide()
            }
            return
        }
        guard !vehicleCapped, location?.canStartVehicleRide ?? false else { return }
        isInVehicle = true
        vehicleModeSince = vehicleModeSince ?? t
        Diag.log(.gps, "vehicleOn")
        location?.setVehicleRide(true)
        activity.startLive { [weak self] _ in self?.handleWake(.live) }
    }

    private func endVehicleMode() {
        exitGraceUntil = nil
        vehicleGPSPausedAt = nil
        guard isInVehicle else { vehicleModeSince = nil; return }
        Diag.log(.gps, "vehicleOff", ["mins": "\(Int(now().timeIntervalSince(vehicleModeSince ?? now())) / 60)"])
        isInVehicle = false
        vehicleModeSince = nil
        activity.stopLive()
        location?.setVehicleRide(false)
        // The ride's fixes go to disk now: the app may be suspended from here on
        store.persistFixes(wait: false)
    }

    // MARK: - A finished ride

    private func finalize(_ ride: DetectedRide, exitTime: Date) {
        let fixes = store.state.fixes
        guard let (exitFix, precision) = VehicleExitLocator.locate(exitTime: exitTime, rideEnd: ride.end, fixes: fixes) else {
            // No position anywhere near the exit: nothing useful to show
            store.update { $0.processedRideStarts.append(ride.start) }
            return
        }
        let startFix = VehicleExitLocator.nearest(to: ride.start, in: fixes)
        if let startFix, startFix.distance(to: exitFix) < config.minDisplacement,
           startFix.accuracy <= 200, exitFix.accuracy <= 200 {
            // Sat in a car, a car park, a lift: not a ride
            store.update { $0.processedRideStarts.append(ride.start) }
            return
        }

        let linePoints = fixes.filter {
            $0.timestamp >= ride.start.addingTimeInterval(-60)
                && $0.timestamp <= exitTime.addingTimeInterval(Self.exitGrace)
                && $0.accuracy <= 65
        }.sorted { $0.timestamp < $1.timestamp }
        let rideFixes = linePoints.filter { $0.timestamp <= exitTime }
        let walkFixes = linePoints.filter { $0.timestamp > exitTime }
        func tagged(_ f: [LocationFix], _ mode: String) -> [TripPoint] {
            f.map { TripPoint(latitude: $0.latitude, longitude: $0.longitude, accuracy: $0.accuracy,
                              altitude: $0.altitude, speed: $0.speed, timestamp: $0.timestamp, activityType: mode) }
        }
        let ridePts = tagged(rideFixes, "automotive")
        let walkPts = tagged(walkFixes, "walking")
        let points = RouteSimplifier.simplify(ridePts + walkPts, maxPoints: Self.maxUploadPoints)
        let rideDistance = Self.length(ridePts)
        let walkDistance = Self.length(walkPts)
        var segments = [AutoTripUpload.Segment(startTime: ride.start, endTime: exitTime, transportMode: "automotive",
                                               distanceMeters: rideDistance, pointCount: ridePts.count)]
        if let lastWalk = walkPts.last {
            segments.append(.init(startTime: exitTime, endTime: lastWalk.timestamp, transportMode: "walking",
                                  distanceMeters: walkDistance, pointCount: walkPts.count))
        }
        let start = startFix ?? rideFixes.first ?? exitFix
        // Drove off from where an earlier ride ended: that was probably the person's car
        let ownVehicle = store.state.recentExits.contains {
            CLLocation(latitude: $0.latitude, longitude: $0.longitude).distance(from: start.location) <= Self.ownVehicleRadius
                && start.accuracy <= 100
        }

        let upload = AutoTripUpload(
            clientTripId: UUID().uuidString,
            startTime: ride.start, endTime: walkPts.last?.timestamp ?? exitTime,
            start: RideEndpoint(latitude: start.latitude, longitude: start.longitude, accuracy: start.accuracy),
            exit: .init(latitude: exitFix.latitude, longitude: exitFix.longitude, accuracy: exitFix.accuracy,
                        time: exitTime, precision: precision, confidence: ride.confidence,
                        likelyOwnVehicle: ownVehicle),
            segments: segments, points: points, totalDistanceMeters: rideDistance + walkDistance)
        let exit = upload.localExit
        store.update { s in
            s.processedRideStarts.append(ride.start)
            s.pendingRides.append(upload)
            s.recentExits.insert(exit, at: 0)
        }
        lastExit = store.state.recentExits.first
        location?.setDepartureRegion(center: exit.coordinate)
        if exitNotificationsEnabled() { notifyExit(exit) }
    }

    static func length(_ pts: [TripPoint]) -> Double {
        zip(pts, pts.dropFirst()).reduce(0) { $0 + TripStats.distance($1.0, $1.1) }
    }

    // MARK: - Upload

    /// Names places (when the phone gives us time), then sends rides and visits. Idempotent.
    /// On the main actor: only the network calls run elsewhere.
    @MainActor
    func flush() async {
        guard !isFlushing, isRunning, let server else { return }
        isFlushing = true
        defer { isFlushing = false }
        await nameUnnamed()

        for ride in store.state.pendingRides {
            // Turned off (or "delete everything") while we were sending: stop here
            guard isRunning else { return }
            do {
                let response = try await server.upload(ride)
                store.update { s in
                    s.pendingRides.removeAll { $0.clientTripId == ride.clientTripId }
                    if let i = s.recentExits.firstIndex(where: { $0.tripId == "auto_\(ride.clientTripId)" }) {
                        s.recentExits[i].tripId = response.tripId
                    }
                }
                lastExit = store.state.recentExits.first
            } catch AutoTripServerError.featureOff {
                Diag.log(.upload, "autoTripFeatureOff", ["rides": "\(store.state.pendingRides.count)",
                                                          "visits": "\(store.state.pendingVisits.count)"])
                store.update { $0.pendingRides = []; $0.pendingVisits = [] }
                return
            } catch AutoTripServerError.rejected(let status) {
                Diag.log(.upload, "autoTripRefused", ["kind": "ride", "status": "\(status)"])
                // Never accepted, so never retried: the rides behind it still go out
                #if DEBUG
                print("[AutoTrip] ride \(ride.clientTripId) refused (\(status)), dropped")
                #endif
                store.update { s in s.pendingRides.removeAll { $0.clientTripId == ride.clientTripId } }
                continue
            } catch {
                Diag.log(.upload, "autoTripRetryLater", ["rides": "\(store.state.pendingRides.count)",
                                                          "error": DiagnosticLog.describe(error)])
                return // offline: try again at the next wake-up
            }
            Diag.log(.upload, "autoTripRideSent")
        }

        let visits = store.state.pendingVisits
        guard !visits.isEmpty, isRunning else { return }
        for chunk in stride(from: 0, to: visits.count, by: 50).map({ Array(visits[$0..<min($0 + 50, visits.count)]) }) {
            do {
                try await server.upload(visits: chunk)
                removeVisits(chunk)
                Diag.log(.upload, "autoTripVisitsSent", ["count": "\(chunk.count)"])
            } catch AutoTripServerError.featureOff {
                Diag.log(.upload, "autoTripFeatureOff", ["visits": "\(store.state.pendingVisits.count)"])
                store.update { $0.pendingVisits = [] }
                return
            } catch AutoTripServerError.rejected {
                // One bad visit must not hold back the rest: one at a time, drop the ones refused
                for visit in chunk {
                    do {
                        try await server.upload(visits: [visit])
                        removeVisits([visit])
                    } catch AutoTripServerError.featureOff {
                        store.update { $0.pendingVisits = [] }
                        return
                    } catch AutoTripServerError.rejected(let status) {
                        Diag.log(.upload, "autoTripRefused", ["kind": "visit", "status": "\(status)"])
                        removeVisits([visit])
                    } catch {
                        Diag.log(.upload, "autoTripRetryLater", ["visits": "\(store.state.pendingVisits.count)",
                                                                  "error": DiagnosticLog.describe(error)])
                        return
                    }
                }
            } catch {
                Diag.log(.upload, "autoTripRetryLater", ["visits": "\(store.state.pendingVisits.count)",
                                                          "error": DiagnosticLog.describe(error)])
                return
            }
        }
    }

    /// An upload already on its way finishes (a few seconds at most) — before the
    /// server copy is erased, so nothing lands after it
    @MainActor
    func waitForUploads(timeout: TimeInterval = 10) async {
        let deadline = Date().addingTimeInterval(timeout)
        while isFlushing, Date() < deadline {
            try? await Task.sleep(nanoseconds: 100_000_000)
        }
    }

    @MainActor
    private func removeVisits(_ sent: [PlaceVisitUpload]) {
        let keys = Set(sent.map(Self.visitKey))
        store.update { s in s.pendingVisits.removeAll { keys.contains(Self.visitKey($0)) } }
    }

    /// A visit is sent twice (arrival, then departure): both count
    private static func visitKey(_ v: PlaceVisitUpload) -> String {
        "\(v.clientVisitId)|\(v.departureTime?.timeIntervalSince1970 ?? 0)"
    }

    /// Addresses / place names for what is about to be sent (Apple Maps, on the phone)
    @MainActor
    private func nameUnnamed() async {
        guard let namer else { return }
        for ride in store.state.pendingRides where ride.exit.address == nil && ride.exit.placeName == nil {
            let exitName = await namer.name(for: CLLocationCoordinate2D(latitude: ride.exit.latitude, longitude: ride.exit.longitude))
            let startName = ride.start.address == nil
                ? await namer.name(for: CLLocationCoordinate2D(latitude: ride.start.latitude, longitude: ride.start.longitude))
                : (ride.start.placeName, ride.start.address)
            store.update { s in
                guard let i = s.pendingRides.firstIndex(where: { $0.clientTripId == ride.clientTripId }) else { return }
                s.pendingRides[i].exit.address = exitName.address
                s.pendingRides[i].exit.placeName = exitName.placeName
                s.pendingRides[i].start.address = startName.1
                s.pendingRides[i].start.placeName = startName.0
                if let j = s.recentExits.firstIndex(where: { $0.tripId == "auto_\(ride.clientTripId)" }) {
                    s.recentExits[j].address = exitName.address
                    s.recentExits[j].placeName = exitName.placeName
                }
            }
            lastExit = store.state.recentExits.first
        }
        for v in store.state.pendingVisits where v.placeName == nil && v.address == nil {
            let n = await namer.name(for: CLLocationCoordinate2D(latitude: v.latitude, longitude: v.longitude))
            store.update { s in
                for i in s.pendingVisits.indices where s.pendingVisits[i].clientVisitId == v.clientVisitId {
                    s.pendingVisits[i].placeName = n.placeName
                    s.pendingVisits[i].address = n.address
                }
                for i in s.recentVisits.indices where s.recentVisits[i].clientVisitId == v.clientVisitId {
                    s.recentVisits[i].placeName = n.placeName
                    s.recentVisits[i].address = n.address
                }
            }
        }
    }

    // MARK: - The person's own edits

    /// "This is where I parked" (kept on the phone at once; the server copy via the API)
    func markParked(_ exitId: String, parked: Bool) {
        store.update { s in
            if let i = s.recentExits.firstIndex(where: { $0.id == exitId }) { s.recentExits[i].parked = parked }
        }
        lastExit = store.state.recentExits.first
    }

    /// A ride the person deleted: its exit leaves the home card, the next SOS and the
    /// departure fence at once (not only at the next ride or relaunch)
    func removeExits(tripId: String) {
        let queued = store.state.pendingRides.contains { "auto_\($0.clientTripId)" == tripId }
        guard queued || store.state.recentExits.contains(where: { $0.tripId == tripId }) else { return }
        store.update { s in
            s.recentExits.removeAll { $0.tripId == tripId }
            s.pendingRides.removeAll { "auto_\($0.clientTripId)" == tripId }
        }
        let newest = store.state.recentExits.first
        let moved = newest?.id != lastExit?.id
        lastExit = newest
        if moved, isRunning { location?.setDepartureRegion(center: newest?.coordinate) }
    }

    /// The server's newest exit, when it is newer than ours (another phone, a reinstall)
    func adoptServerExit(_ exit: VehicleExit?) {
        guard let exit else { return }
        if let mine = lastExit, mine.time >= exit.time.addingTimeInterval(-1) {
            // Same exit: take the server's id and edits
            if abs(mine.time.timeIntervalSince(exit.time)) < 2 {
                store.update { s in if !s.recentExits.isEmpty { s.recentExits[0] = exit } }
                lastExit = store.state.recentExits.first
            }
            return
        }
        store.update { $0.recentExits.insert(exit, at: 0) }
        lastExit = store.state.recentExits.first
    }

    /// Exit for an SOS: shared with guardians, within 12 hours
    func exitForSOS(at t: Date) -> VehicleExit? {
        guard settings.enabled, settings.shareWithGuardians, let exit = lastExit,
              t.timeIntervalSince(exit.time) <= 12 * 3600, t >= exit.time else { return nil }
        return exit
    }

    // MARK: - Notification

    private func notifyExit(_ exit: VehicleExit) {
        let content = UNMutableNotificationContent()
        content.title = LanguageManager.shared.localized("autotrip.notify.title")
        let time = DateFormatter.localizedString(from: exit.time, dateStyle: .none, timeStyle: .short)
        content.body = String(format: LanguageManager.shared.localized("autotrip.notify.body"), time)
        content.userInfo = ["action": "auto_trip_exit"]
        let request = UNNotificationRequest(identifier: "auto_trip_exit_\(exit.id)", content: content, trigger: nil)
        UNUserNotificationCenter.current().add(request)
    }
}

// MARK: - Apple Maps naming (on the phone)

final class MapKitPlaceNamer: PlaceNaming {
    func name(for coordinate: CLLocationCoordinate2D) async -> (placeName: String?, address: String?) {
        let location = CLLocation(latitude: coordinate.latitude, longitude: coordinate.longitude)
        var placeName: String?
        let request = MKLocalPointsOfInterestRequest(center: coordinate, radius: 50)
        if let response = try? await MKLocalSearch(request: request).start() {
            let close = response.mapItems.filter {
                guard let l = $0.placemark.location else { return false }
                return l.distance(from: location) <= 40
            }
            // Only one clear match — never guess between neighbours
            if close.count == 1 { placeName = close[0].name }
        }
        var address: String?
        let language = LanguageManager.shared.current.rawValue
        if let mark = try? await CLGeocoder().reverseGeocodeLocation(location, preferredLocale: Locale(identifier: language)).first {
            address = [mark.subThoroughfare, mark.thoroughfare].compactMap { $0 }.joined(separator: " ")
            if address?.isEmpty ?? true { address = mark.name }
        }
        return (placeName, address)
    }
}

// MARK: - API

final class APIAutoTripServer: AutoTripServer {
    private let api: APIClient
    init(api: APIClient) { self.api = api }

    func upload(_ ride: AutoTripUpload) async throws -> AutoTripUploadResponse {
        do {
            return try await api.post("/v1/trip/auto", body: ride)
        } catch {
            throw Self.classify(error)
        }
    }

    func upload(visits: [PlaceVisitUpload]) async throws {
        do {
            let _: [String: Int] = try await api.post("/v1/places/visits", body: PlaceVisitsUploadBody(visits: visits))
        } catch {
            throw Self.classify(error)
        }
    }

    /// Which failures mean "never send this again" and which mean "try later".
    /// APIClient reports a plain 400 / 413 as serverError(code), so those are told apart here.
    static func classify(_ error: Error) -> Error {
        switch error {
        case APIError.forbidden:
            return AutoTripServerError.featureOff
        case APIError.conflict:
            return AutoTripServerError.rejected(status: 409)
        case APIError.validation:
            return AutoTripServerError.rejected(status: 422)
        case APIError.serverError(let code) where (400..<500).contains(code) && code != 408:
            return AutoTripServerError.rejected(status: code)
        case APIError.decoding:
            // Saved (2xx) but the answer didn't parse: sending it again would loop on the same answer
            return AutoTripServerError.rejected(status: 200)
        default:
            // Offline, 5xx, 401 (token refresh), 404 (backend not deployed yet), 408, 429: keep it
            return error
        }
    }
}

extension AdaptiveLocationManager: AutoTripLocationControl {
    var isSharingPaused: Bool { isTrackingPaused }
}
