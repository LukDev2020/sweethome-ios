import XCTest
import CoreLocation
@testable import ShouDeng

// Automatic trips (1.1): ride detection, exit point, engine, store.
// CoreMotion has no data in the simulator, so every test scripts the activity.

private let t0 = Date(timeIntervalSince1970: 1_800_000_000)
private func at(_ s: TimeInterval) -> Date { t0.addingTimeInterval(s) }
private func a(_ s: TimeInterval, _ k: ActivitySample.Kind, _ c: Int = 2) -> ActivitySample {
    ActivitySample(start: at(s), kind: k, confidence: c)
}
/// A fix `metersNorth` of a fixed origin (Toronto) at t0 + s
private func fix(_ metersNorth: Double, _ s: TimeInterval, acc: Double = 8, speed: Double? = nil) -> LocationFix {
    LocationFix(latitude: 43.65 + metersNorth / 111_320, longitude: -79.38, accuracy: acc, speed: speed, timestamp: at(s))
}

final class RideDetectorTests: XCTestCase {

    func testCommuteWithRedLightsIsOneRideEndingAtTheWalk() {
        let samples = [a(0, .walking), a(60, .automotive), a(400, .stationary), a(460, .automotive),
                       a(900, .stationary), a(1000, .automotive), a(1500, .stationary), a(1530, .walking)]
        let rides = RideDetector.detect(samples, now: at(1700))
        XCTAssertEqual(rides.count, 1)
        XCTAssertEqual(rides[0].start, at(60))
        XCTAssertEqual(rides[0].end, at(1500))
        XCTAssertEqual(rides[0].exitTime, at(1530))
        XCTAssertEqual(rides[0].state, .final)
        XCTAssertEqual(rides[0].confidence, .high)
    }

    func testStillDrivingIsOngoing() {
        let rides = RideDetector.detect([a(0, .walking), a(60, .automotive)], now: at(600))
        XCTAssertEqual(rides.map(\.state), [.ongoing])
    }

    func testStoppedWithoutWalkingIsPendingThenLowConfidence() {
        let samples = [a(0, .automotive), a(600, .stationary)]
        XCTAssertEqual(RideDetector.detect(samples, now: at(900)).map(\.state), [.pending])
        let late = RideDetector.detect(samples, now: at(600 + 1801))
        XCTAssertEqual(late.map(\.state), [.final])
        XCTAssertEqual(late[0].exitTime, at(600))
        XCTAssertEqual(late[0].confidence, .low)
    }

    func testShortRideIsIgnored() {
        XCTAssertTrue(RideDetector.detect([a(0, .automotive), a(90, .walking)], now: at(400)).isEmpty)
    }

    func testCyclingIsNotARide() {
        XCTAssertTrue(RideDetector.detect([a(0, .walking), a(60, .cycling), a(2000, .walking)], now: at(3000)).isEmpty)
    }

    func testLowConfidenceSamplesAreIgnored() {
        XCTAssertTrue(RideDetector.detect([a(0, .walking), a(60, .automotive, 0), a(900, .walking)], now: at(1200)).isEmpty)
    }

    func testLongStopSplitsIntoTwoRides() {
        // Petrol station: 10 minutes standing, then on again, then out
        let samples = [a(0, .automotive), a(600, .walking), a(1200, .automotive), a(1800, .walking)]
        let rides = RideDetector.detect(samples, now: at(2000))
        XCTAssertEqual(rides.count, 2)
        XCTAssertEqual(rides.map(\.exitTime), [at(600), at(1800)])
    }

    func testBusWithManyStopsAndUnknownGaps() {
        var samples: [ActivitySample] = [a(0, .walking)]
        for i in 0..<6 {
            samples.append(a(100 + Double(i) * 200, .automotive))
            samples.append(a(250 + Double(i) * 200, .unknown))
        }
        samples.append(a(1400, .walking))
        let rides = RideDetector.detect(samples, now: at(1600))
        XCTAssertEqual(rides.count, 1)
        XCTAssertEqual(rides[0].exitTime, at(1400))
    }

    func testAShuffleIsNotTheExitButAWalkIs() {
        let samples = [a(0, .automotive), a(600, .walking), a(610, .stationary), a(700, .walking)]
        let rides = RideDetector.detect(samples, now: at(900))
        XCTAssertEqual(rides[0].exitTime, at(700))
    }

    func testWalkTooShortSoFarWaits() {
        let rides = RideDetector.detect([a(0, .automotive), a(600, .walking)], now: at(610))
        XCTAssertEqual(rides.map(\.state), [.pending])
    }
}

final class VehicleExitLocatorTests: XCTestCase {

    func testPrefersASlowAccurateFixAtTheStop() {
        let fixes = [fix(0, 0, speed: 15), fix(3000, 590, speed: 12), fix(3050, 600, speed: 0.5), fix(3100, 640, speed: 1.3)]
        let r = VehicleExitLocator.locate(exitTime: at(620), rideEnd: at(600), fixes: fixes)
        XCTAssertEqual(r?.fix, fixes[2])
        XCTAssertEqual(r?.precision, .precise)
    }

    func testFallsBackToFirstSteps() {
        let fixes = [fix(3000, 590, acc: 80, speed: 12), fix(3120, 700, speed: 1.4)]
        let r = VehicleExitLocator.locate(exitTime: at(660), rideEnd: at(600), fixes: fixes)
        XCTAssertEqual(r?.fix, fixes[1])
        XCTAssertEqual(r?.precision, .precise)
    }

    func testOnlyACoarseSignificantChangeFix() {
        let fixes = [fix(3000, 1200, acc: 600)]
        let r = VehicleExitLocator.locate(exitTime: at(660), rideEnd: at(600), fixes: fixes)
        XCTAssertEqual(r?.precision, .coarse)
    }

    func testNothingNearTheExit() {
        XCTAssertNil(VehicleExitLocator.locate(exitTime: at(10_000), rideEnd: at(9_900), fixes: [fix(0, 0)]))
    }

    func testPrecisionBands() {
        XCTAssertEqual(ExitPrecision.from(accuracy: 20), .precise)
        XCTAssertEqual(ExitPrecision.from(accuracy: 120), .approximate)
        XCTAssertEqual(ExitPrecision.from(accuracy: 20, timeGap: 120), .approximate)
        XCTAssertEqual(ExitPrecision.from(accuracy: 20, timeGap: 400), .coarse)
        XCTAssertEqual(ExitPrecision.from(accuracy: 500), .coarse)
    }

    func testSimplifierKeepsEndsAndFits() {
        let pts = (0..<1000).map { fix(Double($0) * 10, Double($0)).tripPoint }
        let out = RouteSimplifier.simplify(pts, maxPoints: 450)
        XCTAssertLessThanOrEqual(out.count, 450)
        XCTAssertEqual(out.first, pts.first)
        XCTAssertEqual(out.last, pts.last)
    }
}

// MARK: - Engine

final class FakeActivitySource: ActivityHistorySource {
    var samples: [ActivitySample] = []
    var isAvailable = true
    var isAuthorized = true
    private(set) var liveRunning = false
    private(set) var queries: [(Date, Date)] = []
    func query(from: Date, to: Date, completion: @escaping ([ActivitySample]) -> Void) {
        queries.append((from, to))
        // CoreMotion returns the activity in progress at `from` too
        let before = samples.last { $0.start <= from }
        completion((before.map { [$0] } ?? []) + samples.filter { $0.start > from && $0.start <= to })
    }
    func startLive(_ handler: @escaping (ActivitySample) -> Void) { liveRunning = true }
    func stopLive() { liveRunning = false }
}

final class FakeLocationControl: AutoTripLocationControl {
    var vehicleRide = false
    var visits = false
    var departure: CLLocationCoordinate2D?
    var canStartVehicleRide = true
    var isSharingPaused = false
    func setVehicleRide(_ on: Bool) { vehicleRide = on }
    func setVisitMonitoring(_ on: Bool) { visits = on }
    func setDepartureRegion(center: CLLocationCoordinate2D?) { departure = center }
}

final class FakeServer: AutoTripServer {
    var rides: [AutoTripUpload] = []
    var visits: [PlaceVisitUpload] = []
    var fail = false
    var off = false
    func upload(_ ride: AutoTripUpload) async throws -> AutoTripUploadResponse {
        if off { throw AutoTripServerError.featureOff }
        if fail { throw URLError(.notConnectedToInternet) }
        rides.append(ride)
        return AutoTripUploadResponse(tripId: "auto_\(ride.clientTripId)", created: true)
    }
    func upload(visits v: [PlaceVisitUpload]) async throws {
        if off { throw AutoTripServerError.featureOff }
        if fail { throw URLError(.notConnectedToInternet) }
        visits.append(contentsOf: v)
    }
}

final class AutoTripEngineTests: XCTestCase {
    var activity: FakeActivitySource!
    var location: FakeLocationControl!
    var server: FakeServer!
    var clock = t0
    var engine: AutoTripEngine!

    override func setUp() {
        activity = FakeActivitySource()
        location = FakeLocationControl()
        server = FakeServer()
        clock = t0
        engine = AutoTripEngine(activity: activity, store: AutoTripStore(directory: nil), location: location,
                                server: server, namer: nil, now: { [unowned self] in self.clock })
        engine.settings = AutoTripSettings(enabled: true, recordPlaces: true, shareWithGuardians: true)
        engine.autoFlush = false
    }

    private func feedDrive(from s0: TimeInterval, meters: Double, seconds: TimeInterval, offset: Double = 0) {
        let n = Int(seconds / 10)
        for i in 0...n {
            let s = s0 + Double(i) * 10
            let f = fix(offset + meters * Double(i) / Double(n), s, speed: i == n ? 0.3 : 12)
            engine.store.update { $0.fixes.append(f) }
        }
    }

    func testRideIsDetectedQueuedAndUploaded() async {
        engine.start()
        activity.samples = [a(0, .walking), a(60, .automotive), a(1260, .stationary), a(1290, .walking)]
        feedDrive(from: 60, meters: 12_000, seconds: 1200)
        engine.store.update { $0.fixes.append(fix(12_030, 1330, speed: 1.4)) }
        clock = at(1500)
        engine.process(activity.samples, now: clock)
        XCTAssertEqual(engine.store.state.pendingRides.count, 1)
        let ride = engine.store.state.pendingRides[0]
        XCTAssertEqual(ride.exit.precision, .precise)
        XCTAssertEqual(ride.exit.time, at(1290))
        XCTAssertEqual(ride.segments.first?.transportMode, "automotive")
        XCTAssertGreaterThan(ride.totalDistanceMeters, 11_000)
        XCTAssertLessThanOrEqual(ride.points.count, AutoTripEngine.maxUploadPoints)
        XCTAssertEqual(engine.lastExit?.time, at(1290))
        XCTAssertNotNil(location.departure)

        await engine.flush()
        XCTAssertEqual(server.rides.count, 1)
        XCTAssertTrue(engine.store.state.pendingRides.isEmpty)
        XCTAssertEqual(engine.lastExit?.tripId, "auto_\(ride.clientTripId)")

        // Seen again on the next wake-up: never a second upload
        engine.process(activity.samples, now: at(1600))
        XCTAssertTrue(engine.store.state.pendingRides.isEmpty)
    }

    func testOngoingRideTurnsOnVehicleModeAndTheExitTurnsItOff() {
        engine.start()
        engine.process([a(0, .walking), a(60, .automotive)], now: at(300))
        XCTAssertTrue(location.vehicleRide)
        XCTAssertTrue(activity.liveRunning)
        XCTAssertTrue(engine.isInVehicle)
        // Out of the car: GPS stays on for the first steps, then goes back
        feedDrive(from: 60, meters: 5000, seconds: 600)
        let samples = [a(0, .walking), a(60, .automotive), a(660, .walking)]
        engine.process(samples, now: at(700))
        XCTAssertTrue(location.vehicleRide)
        engine.process(samples, now: at(700 + AutoTripEngine.exitGrace + 1))
        XCTAssertFalse(location.vehicleRide)
        XCTAssertFalse(activity.liveRunning)
    }

    func testNoVehicleModeWhenNotAllowed() {
        engine.start()
        location.canStartVehicleRide = false // SOS, manual trip, low battery…
        engine.process([a(0, .automotive)], now: at(300))
        XCTAssertFalse(location.vehicleRide)
    }

    func testManualTripSuppressesAutomaticRides() {
        engine.start()
        engine.isSuppressed = { true }
        feedDrive(from: 0, meters: 5000, seconds: 600)
        engine.process([a(0, .automotive), a(600, .walking)], now: at(900))
        XCTAssertTrue(engine.store.state.pendingRides.isEmpty)
        XCTAssertFalse(location.vehicleRide)
    }

    func testPausedSharingRecordsNothing() {
        engine.start()
        location.isSharingPaused = true
        engine.ingest(CLLocation(latitude: 43.65, longitude: -79.38))
        feedDrive(from: 0, meters: 5000, seconds: 600)
        engine.process([a(0, .automotive), a(600, .walking)], now: at(900))
        XCTAssertTrue(engine.store.state.pendingRides.isEmpty)
        XCTAssertEqual(engine.store.state.cursor, at(900))
    }

    func testSittingInACarIsNotARide() {
        engine.start()
        feedDrive(from: 0, meters: 80, seconds: 600)
        engine.process([a(0, .automotive), a(600, .walking)], now: at(900))
        XCTAssertTrue(engine.store.state.pendingRides.isEmpty)
    }

    func testDrivingOffFromAnEarlierExitIsProbablyOwnCar() {
        engine.start()
        feedDrive(from: 0, meters: 5000, seconds: 600)
        engine.process([a(0, .automotive), a(600, .walking)], now: at(900))
        XCTAssertFalse(engine.lastExit?.likelyOwnVehicle ?? true)
        // Back to the car later, drive home
        feedDrive(from: 4000, meters: -5000, seconds: 600, offset: 5000)
        engine.process([a(0, .automotive), a(600, .walking), a(4000, .automotive), a(4600, .walking)], now: at(4900))
        XCTAssertEqual(engine.store.state.pendingRides.count, 2)
        XCTAssertTrue(engine.lastExit?.likelyOwnVehicle ?? false)
    }

    func testOfflineKeepsTheRideAndFeatureOffDropsIt() async {
        engine.start()
        feedDrive(from: 0, meters: 5000, seconds: 600)
        engine.process([a(0, .automotive), a(600, .walking)], now: at(900))
        server.fail = true
        await engine.flush()
        XCTAssertEqual(engine.store.state.pendingRides.count, 1)
        server.fail = false
        server.off = true
        await engine.flush()
        XCTAssertTrue(engine.store.state.pendingRides.isEmpty)
    }

    func testVisitsJoinArrivalAndDeparture() async {
        engine.start()
        let c = CLLocationCoordinate2D(latitude: 43.65, longitude: -79.38)
        engine.handleVisit(arrival: at(0), departure: nil, coordinate: c, accuracy: 30)
        engine.handleVisit(arrival: at(10), departure: at(3600), coordinate: c, accuracy: 30)
        XCTAssertEqual(engine.store.state.recentVisits.count, 1)
        XCTAssertEqual(engine.store.state.recentVisits[0].departureTime, at(3600))
        XCTAssertEqual(engine.store.state.pendingVisits.count, 1)
        await engine.flush()
        XCTAssertEqual(server.visits.count, 1)
        XCTAssertTrue(engine.store.state.pendingVisits.isEmpty)
    }

    func testVisitsOffWhenPlacesAreOff() {
        engine.settings.recordPlaces = false
        engine.start()
        XCTAssertFalse(location.visits)
        engine.handleVisit(arrival: at(0), departure: nil, coordinate: .init(latitude: 1, longitude: 1), accuracy: 30)
        XCTAssertTrue(engine.store.state.recentVisits.isEmpty)
    }

    func testNothingRunsWhenOff() {
        engine.settings.enabled = false
        engine.start()
        XCTAssertFalse(engine.isRunning)
        engine.handleWake(.foreground)
        XCTAssertTrue(activity.queries.isEmpty)
    }

    func testStopForgetWipesThePhone() {
        engine.start()
        feedDrive(from: 0, meters: 5000, seconds: 600)
        engine.process([a(0, .automotive), a(600, .walking)], now: at(900))
        engine.stop(forget: true)
        XCTAssertNil(engine.lastExit)
        XCTAssertEqual(engine.store.state, AutoTripState())
        XCTAssertFalse(location.visits)
        XCTAssertNil(location.departure)
    }

    func testSOSExitOnlyWhenSharedAndRecent() {
        engine.start()
        feedDrive(from: 0, meters: 5000, seconds: 600)
        engine.process([a(0, .automotive), a(600, .walking)], now: at(900))
        XCTAssertNotNil(engine.exitForSOS(at: at(3600)))
        XCTAssertNil(engine.exitForSOS(at: at(600 + 12 * 3600 + 1)))
        engine.settings.shareWithGuardians = false
        XCTAssertNil(engine.exitForSOS(at: at(3600)))
    }

    func testCursorHoldsAtAnOpenRide() {
        engine.start()
        engine.process([a(0, .walking), a(600, .automotive)], now: at(900))
        XCTAssertLessThan(engine.store.state.cursor!, at(600))
        engine.process([a(0, .walking), a(600, .automotive), a(1500, .walking)], now: at(1600))
        XCTAssertGreaterThanOrEqual(engine.store.state.cursor!, at(1500))
    }

    func testExploreModeNeverStarts() {
        ExploreMode.setActive(true)
        defer { ExploreMode.setActive(false) }
        engine.start()
        XCTAssertFalse(engine.isRunning)
    }
}

final class AutoTripStoreTests: XCTestCase {

    func testPersistsAcrossRelaunchWithBackgroundSafeProtection() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("autotrip-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: dir) }
        let store = AutoTripStore(directory: dir)
        store.update { $0.cursor = Date(timeIntervalSince1970: 1000); $0.fixes.append(fix(0, Date().timeIntervalSince(t0))) }
        let again = AutoTripStore(directory: dir)
        XCTAssertEqual(again.state.cursor, Date(timeIntervalSince1970: 1000))
        XCTAssertEqual(again.state.fixes.count, 1)
        // Readable after first unlock (a locked phone wakes us in the background)
        let attrs = try FileManager.default.attributesOfItem(atPath: dir.appendingPathComponent("auto_trips.json").path)
        if let protection = attrs[.protectionKey] as? FileProtectionType {
            XCTAssertNotEqual(protection, .complete)
        }
    }

    func testTrimsOldAndOversizedData() {
        let store = AutoTripStore(directory: nil)
        let now = Date()
        store.update { s in
            s.fixes = (0..<(AutoTripStore.maxFixes + 10)).map {
                LocationFix(latitude: 0, longitude: 0, accuracy: 5, timestamp: now.addingTimeInterval(-Double($0)))
            }
            s.fixes.append(LocationFix(latitude: 0, longitude: 0, accuracy: 5, timestamp: now.addingTimeInterval(-7 * 3600)))
            s.recentExits = (0..<30).map {
                VehicleExit(latitude: 0, longitude: 0, accuracy: 5, time: now.addingTimeInterval(-Double($0) * 60),
                            precision: .precise, confidence: .high)
            }
        }
        XCTAssertLessThanOrEqual(store.state.fixes.count, AutoTripStore.maxFixes)
        XCTAssertFalse(store.state.fixes.contains { $0.timestamp < now.addingTimeInterval(-AutoTripStore.fixMaxAge) })
        XCTAssertEqual(store.state.recentExits.count, AutoTripStore.maxRecentExits)
    }

    func testSettingsRoundTripInTheirOwnDefaults() {
        let d = UserDefaults(suiteName: "autotrip-test-\(UUID().uuidString)")!
        XCTAssertFalse(AutoTripSettings.load(from: d).enabled)
        AutoTripSettings(enabled: true, recordPlaces: false, shareWithGuardians: true).save(to: d)
        let s = AutoTripSettings.load(from: d)
        XCTAssertTrue(s.enabled)
        XCTAssertFalse(s.recordPlaces)
        XCTAssertTrue(s.shareWithGuardians)
    }
}
