import XCTest
import CoreLocation
import UIKit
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
    private(set) var resumes = 0
    func setVehicleRide(_ on: Bool) { vehicleRide = on }
    func setVisitMonitoring(_ on: Bool) { visits = on }
    func setDepartureRegion(center: CLLocationCoordinate2D?) { departure = center }
    func resumeVehicleRide() { resumes += 1 }
}

final class FakeServer: AutoTripServer {
    var rides: [AutoTripUpload] = []
    var visits: [PlaceVisitUpload] = []
    var fail = false
    var off = false
    /// Ids the server refuses for good (as a 400 would)
    var refuse: Set<String> = []
    var visitBatches = 0
    /// Runs as each ride arrives (before it is accepted)
    var onRide: ((AutoTripUpload) -> Void)?
    func upload(_ ride: AutoTripUpload) async throws -> AutoTripUploadResponse {
        await MainActor.run { onRide?(ride) }
        if off { throw AutoTripServerError.featureOff }
        if fail { throw URLError(.notConnectedToInternet) }
        if refuse.contains(ride.clientTripId) { throw AutoTripServerError.rejected(status: 400) }
        rides.append(ride)
        return AutoTripUploadResponse(tripId: "auto_\(ride.clientTripId)", created: true)
    }
    func upload(visits v: [PlaceVisitUpload]) async throws {
        visitBatches += 1
        if off { throw AutoTripServerError.featureOff }
        if fail { throw URLError(.notConnectedToInternet) }
        // The server checks the whole batch: one bad visit refuses all of it
        if v.contains(where: { refuse.contains($0.clientVisitId) }) { throw AutoTripServerError.rejected(status: 400) }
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

    private func copy(_ r: AutoTripUpload, id: String) -> AutoTripUpload {
        AutoTripUpload(clientTripId: id, startTime: r.startTime, endTime: r.endTime, start: r.start, exit: r.exit,
                       segments: r.segments, points: r.points, totalDistanceMeters: r.totalDistanceMeters)
    }

    private func visit(_ id: String, _ s: TimeInterval) -> PlaceVisitUpload {
        PlaceVisitUpload(clientVisitId: id, arrivalTime: at(s), departureTime: at(s + 1800),
                         latitude: 43.65, longitude: -79.38, accuracy: 30)
    }

    /// A ride the server refuses for good used to sit first in the queue forever,
    /// and every ride and place after it never went out.
    func testRefusedRideIsDroppedAndTheRidesBehindItStillUpload() async {
        engine.start()
        feedDrive(from: 0, meters: 5000, seconds: 600)
        engine.process([a(0, .automotive), a(600, .walking)], now: at(900))
        let good = engine.store.state.pendingRides[0]
        engine.store.update { s in
            s.pendingRides.insert(self.copy(good, id: "bad"), at: 0)
            s.pendingRides.append(self.copy(good, id: "later"))
            s.pendingVisits = [self.visit("v1", 2000)]
        }
        server.refuse = ["bad"]

        await engine.flush()
        XCTAssertEqual(server.rides.map(\.clientTripId), [good.clientTripId, "later"])
        XCTAssertTrue(engine.store.state.pendingRides.isEmpty, "the refused ride is not kept for another try")
        XCTAssertEqual(server.visits.map(\.clientVisitId), ["v1"], "places behind it go out too")

        await engine.flush()
        XCTAssertEqual(server.rides.count, 2, "never sent again")
    }

    func testOfflineAfterARefusedRideKeepsTheRestForLater() async {
        engine.start()
        feedDrive(from: 0, meters: 5000, seconds: 600)
        engine.process([a(0, .automotive), a(600, .walking)], now: at(900))
        let good = engine.store.state.pendingRides[0]
        engine.store.update { s in s.pendingRides.insert(self.copy(good, id: "bad"), at: 0) }
        server.refuse = ["bad"]
        server.fail = true   // offline: nothing is refused, nothing is dropped
        await engine.flush()
        XCTAssertEqual(engine.store.state.pendingRides.map(\.clientTripId), ["bad", good.clientTripId])
        server.fail = false
        await engine.flush()
        XCTAssertEqual(server.rides.map(\.clientTripId), [good.clientTripId])
        XCTAssertTrue(engine.store.state.pendingRides.isEmpty)
    }

    func testRefusedVisitDoesNotHoldBackTheOthers() async {
        engine.start()
        engine.store.update { s in
            s.pendingVisits = [self.visit("v1", 0), self.visit("v2", 4000), self.visit("v3", 8000)]
        }
        server.refuse = ["v2"]
        await engine.flush()
        XCTAssertEqual(server.visits.map(\.clientVisitId), ["v1", "v3"])
        XCTAssertTrue(engine.store.state.pendingVisits.isEmpty)
        XCTAssertEqual(server.visitBatches, 4, "the batch, then one at a time")
    }

    func testServerErrorsAreSortedIntoDropOrRetryLater() {
        func outcome(_ e: Error) -> String {
            switch APIAutoTripServer.classify(e) {
            case AutoTripServerError.featureOff: return "off"
            case AutoTripServerError.rejected: return "drop"
            default: return "retry"
            }
        }
        // Never accepted: drop that one item
        XCTAssertEqual(outcome(APIError.serverError(400)), "drop")
        XCTAssertEqual(outcome(APIError.serverError(413)), "drop")
        XCTAssertEqual(outcome(APIError.validation("bad")), "drop")
        XCTAssertEqual(outcome(APIError.conflict), "drop")
        XCTAssertEqual(outcome(APIError.decoding(URLError(.cannotParseResponse))), "drop")
        // Feature off on the server: the whole queue goes
        XCTAssertEqual(outcome(APIError.forbidden), "off")
        // Might work later: keep everything
        XCTAssertEqual(outcome(APIError.serverError(500)), "retry")
        XCTAssertEqual(outcome(APIError.serverError(503)), "retry")
        XCTAssertEqual(outcome(APIError.serverError(408)), "retry")
        XCTAssertEqual(outcome(APIError.rateLimited), "retry")
        XCTAssertEqual(outcome(APIError.unauthorized), "retry")
        XCTAssertEqual(outcome(APIError.notFound), "retry", "a backend without the route yet must not cost the rides")
        XCTAssertEqual(outcome(APIError.networkError(URLError(.notConnectedToInternet))), "retry")
        XCTAssertEqual(outcome(URLError(.timedOut)), "retry")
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

    // MARK: Turning it off / pausing in the middle of a ride

    private func startRide() {
        engine.start()
        engine.process([a(0, .walking), a(60, .automotive)], now: at(300))
        XCTAssertTrue(location.vehicleRide, "precondition: GPS on in the car")
        XCTAssertTrue(activity.liveRunning)
        XCTAssertTrue(engine.isInVehicle)
    }

    private func assertGPSAndMotionOff(_ message: String = "", file: StaticString = #filePath, line: UInt = #line) {
        XCTAssertFalse(location.vehicleRide, "GPS vehicle mode off \(message)", file: file, line: line)
        XCTAssertFalse(activity.liveRunning, "live motion updates off \(message)", file: file, line: line)
        XCTAssertFalse(engine.isInVehicle, file: file, line: line)
    }

    func testTurningOffMidRideStopsGPSAndMotionButKeepsThePhonesData() {
        startRide()
        engine.store.update { $0.fixes.append(fix(100, 290)) }
        engine.stop(forget: false)
        assertGPSAndMotionOff()
        XCTAssertFalse(engine.isRunning)
        XCTAssertFalse(location.visits)
        XCTAssertNil(location.departure)
        XCTAssertFalse(engine.store.state.fixes.isEmpty, "\"turn off\" without \"delete\" keeps what is on the phone")
        // Wake-ups after that do nothing
        engine.handleWake(.foreground)
        XCTAssertFalse(location.vehicleRide)
    }

    func testTurningOffAndDeletingMidRideStopsGPSAndWipes() {
        startRide()
        engine.stop(forget: true)
        assertGPSAndMotionOff()
        XCTAssertEqual(engine.store.state, AutoTripState())
    }

    func testPausingSharingMidRideStopsGPS() {
        startRide()
        location.isSharingPaused = true
        engine.process([a(0, .walking), a(60, .automotive)], now: at(400))
        assertGPSAndMotionOff("while sharing is paused")
        XCTAssertTrue(engine.store.state.pendingRides.isEmpty)
        // Still paused, still in the car: GPS stays off
        engine.process([a(0, .walking), a(60, .automotive)], now: at(500))
        XCTAssertFalse(location.vehicleRide)
    }

    func testNoVehicleModeWhenTheLocationRulesSayNo() {
        location.canStartVehicleRide = false   // low battery, Low Power Mode, SOS, manual trip…
        engine.start()
        engine.process([a(0, .walking), a(60, .automotive)], now: at(300))
        XCTAssertFalse(location.vehicleRide)
        XCTAssertFalse(activity.liveRunning)
    }

    /// The 4 h cap used to last only until the next wake-up of the same drive:
    /// ending vehicle mode forgot when it began, so the next wake turned GPS on again.
    func testFourHourCapHoldsUntilTheRideEnds() {
        startRide()
        let drive = [a(0, .walking), a(60, .automotive)]
        let capped = 300 + AutoTripEngine.maxVehicleMode + 60
        engine.process(drive, now: at(capped))
        assertGPSAndMotionOff("after the cap")
        // Same drive, later wake-ups: stays off
        engine.process(drive, now: at(capped + 600))
        engine.process(drive, now: at(capped + 3600))
        XCTAssertFalse(location.vehicleRide, "the cap holds for the rest of this ride")
        XCTAssertFalse(activity.liveRunning)

        // The ride ends; the next ride gets GPS again
        let ended = drive + [a(capped + 4000, .walking)]
        engine.process(ended, now: at(capped + 4200))
        let next = ended + [a(capped + 5000, .automotive)]
        engine.process(next, now: at(capped + 5100))
        XCTAssertTrue(location.vehicleRide, "a new ride is not capped")
    }

    // MARK: What the SOS carries

    func testSOSCarriesTheExitOnlyWhenAllowed() throws {
        engine.start()
        feedDrive(from: 0, meters: 5000, seconds: 600)
        engine.process([a(0, .automotive), a(600, .walking)], now: at(900))
        let exit = try XCTUnwrap(engine.lastExit)

        // Shared, recent: attached, and sent under the key the server reads
        let carried = try XCTUnwrap(AppCoordinator.vehicleExitForSOS(engine: engine, isDemo: false, at: at(3600)))
        XCTAssertEqual(carried.latitude, exit.latitude, accuracy: 1e-9)
        XCTAssertEqual(carried.time, exit.time)
        var request = SOSTriggerRequest(protectedPersonId: "mom", triggerMethod: .longPress, latitude: 43.6,
                                        longitude: -79.3, batteryLevel: 0.5, clientSOSId: "c1", clientTriggeredAt: at(3600))
        request.lastVehicleExit = carried
        let body = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(request)) as? [String: Any])
        let sent = try XCTUnwrap(body["lastVehicleExit"] as? [String: Any])
        XCTAssertNotNil(sent["latitude"]); XCTAssertNotNil(sent["longitude"]); XCTAssertNotNil(sent["accuracy"])
        XCTAssertNotNil(sent["time"]); XCTAssertEqual(sent["precision"] as? String, exit.precision.rawValue)

        // Never from the demo, never when not shared, never when switched off, never when old
        XCTAssertNil(AppCoordinator.vehicleExitForSOS(engine: engine, isDemo: true, at: at(3600)))
        XCTAssertNil(AppCoordinator.vehicleExitForSOS(engine: engine, isDemo: false, at: at(600 + 12 * 3600 + 60)))
        engine.settings.shareWithGuardians = false
        XCTAssertNil(AppCoordinator.vehicleExitForSOS(engine: engine, isDemo: false, at: at(3600)))
        engine.settings.shareWithGuardians = true
        engine.settings.enabled = false
        XCTAssertNil(AppCoordinator.vehicleExitForSOS(engine: engine, isDemo: false, at: at(3600)))
    }
}

// MARK: - When vehicle GPS may run, and how it is set up

final class VehicleRideLocationRulesTests: XCTestCase {

    private func allowed(explore: Bool = false, mode: AdaptiveLocationManager.LocationMode = .moving,
                         trip: Bool = false, paused: Bool = false, lowPower: Bool = false,
                         auth: CLAuthorizationStatus = .authorizedAlways) -> Bool {
        AdaptiveLocationManager.vehicleRideAllowed(exploreMode: explore, mode: mode, recordingTrip: trip,
                                                   sharingPaused: paused, lowPowerMode: lowPower, authorization: auth)
    }

    func testOnlyWhenNothingElseNeedsTheBatteryOrTheGPS() {
        XCTAssertTrue(allowed())
        XCTAssertTrue(allowed(mode: .safe))
        XCTAssertTrue(allowed(mode: .unknown))
        XCTAssertFalse(allowed(mode: .sos), "an SOS has the GPS")
        XCTAssertFalse(allowed(mode: .lowBattery), "low battery")
        XCTAssertFalse(allowed(lowPower: true), "Low Power Mode")
        XCTAssertFalse(allowed(trip: true), "a manual trip is recording")
        XCTAssertFalse(allowed(paused: true), "sharing paused")
        XCTAssertFalse(allowed(explore: true), "the demo")
        XCTAssertFalse(allowed(auth: .authorizedWhenInUse), "needs Always")
        XCTAssertFalse(allowed(auth: .denied))
        XCTAssertFalse(allowed(auth: .notDetermined))
    }

    func testVehicleModeSetsUpCarGPSAndUndoesIt() {
        let manager = AdaptiveLocationManager()
        manager.setVehicleRide(true)
        XCTAssertTrue(manager.isVehicleRide)
        XCTAssertEqual(manager.locationManager.activityType, .automotiveNavigation)
        XCTAssertEqual(manager.locationManager.distanceFilter, 20)
        XCTAssertEqual(manager.locationManager.desiredAccuracy, kCLLocationAccuracyNearestTenMeters)
        // pausesLocationUpdatesAutomatically isn't checked: without a location permission the
        // simulator's CLLocationManager keeps it false whatever the app sets

        manager.setVehicleRide(false)
        XCTAssertFalse(manager.isVehicleRide)
        XCTAssertEqual(manager.locationManager.activityType, .other)
    }

    func testAManualTripOrAnSOSTakesOverFromVehicleMode() {
        let manager = AdaptiveLocationManager()
        manager.setVehicleRide(true)
        manager.setTripRecording(true)
        XCTAssertEqual(manager.locationManager.activityType, .other, "the manual trip's own GPS set-up wins")
        XCTAssertEqual(manager.locationManager.distanceFilter, 15)
        manager.setTripRecording(false)
        XCTAssertEqual(manager.locationManager.activityType, .automotiveNavigation)

        manager.enterSOSMode()
        XCTAssertEqual(manager.locationManager.activityType, .other, "SOS has its own GPS set-up")
        manager.exitSOSMode()
        manager.setVehicleRide(false)
    }
}

// MARK: - A guardian the location is hidden from (canSeeLocation = false)

final class AutoTripHiddenGuardianTests: XCTestCase {

    override func setUp() { super.setUp(); StubURLProtocol.reset() }
    override func tearDown() { StubURLProtocol.reset(); super.tearDown() }

    private func json(_ s: String) -> Data { s.data(using: .utf8)! }

    private func makeCoordinator() async -> AppCoordinator {
        let coordinator = AppCoordinator(environment: .init(
            isDemo: true, // in-memory LocalStore; requests still go to the stub
            baseURL: "https://api.test",
            sessionConfiguration: StubURLProtocol.session(),
            offlineQueue: OfflineQueue(fileURL: nil),
            defaults: UserDefaults(suiteName: "autotrip-hidden-\(UUID().uuidString)")!
        ))
        try? await Task.sleep(nanoseconds: 100_000_000)
        StubURLProtocol.requests = []
        return coordinator
    }

    /// The server answers 403 "Not shared" to everything automatic-trip for this guardian
    func testEveryReadComesBackEmptyNotAnError() async {
        let coordinator = await makeCoordinator()
        StubURLProtocol.handler = { _ in (403, self.json(#"{"error":"Not shared"}"#)) }
        let lastExit = await coordinator.fetchLastExit(of: "mom")
        XCTAssertNil(lastExit)
        let shared = await coordinator.fetchAutoTripsShared(by: "mom")
        XCTAssertFalse(shared)
        let visits = await coordinator.fetchPlaceVisits(of: "mom", from: Date().addingTimeInterval(-86_400), to: Date())
        XCTAssertNil(visits)
        XCTAssertTrue(StubURLProtocol.requests.allSatisfy { $0.path.hasPrefix("/v1/trip") || $0.path.hasPrefix("/v1/places") })
    }

    /// Her SOS view has no position and no exit: no exit card, nothing decoded from elsewhere
    func testHerSOSViewHasNoExitAndNoPosition() async throws {
        let coordinator = await makeCoordinator()
        StubURLProtocol.handler = { _ in (200, self.json(#"""
        {"active":true,"sos":{"sosEventId":"s1","protectedPersonId":"mom","personName":"Mom",
         "triggeredAt":"2026-12-03T11:58:00.000Z","triggerMethod":"longPress","latitude":null,"longitude":null,
         "batteryLevel":0.5,"escalationState":"hop1_notified","nextStep":null,"nextStepAt":null,
         "guardiansNotified":2,"callsPlaced":0,"shareLinkSent":false,"noGuardians":false,
         "emergencyContactsNotified":0,"acknowledgedBy":null,"acknowledgedByName":null,"acknowledgedAt":null,
         "elapsedSeconds":30}}
        """#)) }
        await coordinator.fetchGuardianSOS(personId: "mom")
        let sos = try XCTUnwrap(coordinator.guardianSOS["mom"])
        XCTAssertNil(sos.lastVehicleExit, "nothing for the exit card to show")
        XCTAssertNil(sos.latitude)
    }

    /// The other guardian (may see location) gets the exit in the same SOS view
    func testAGuardianWhoMaySeeLocationGetsTheExit() async throws {
        let coordinator = await makeCoordinator()
        StubURLProtocol.handler = { _ in (200, self.json(#"""
        {"active":true,"sos":{"sosEventId":"s1","protectedPersonId":"mom","personName":"Mom",
         "triggeredAt":"2026-12-03T11:58:00.000Z","triggerMethod":"longPress","latitude":43.85,"longitude":-79.21,
         "batteryLevel":0.5,"escalationState":"hop1_notified","nextStep":null,"nextStepAt":null,
         "guardiansNotified":2,"callsPlaced":0,"shareLinkSent":false,"noGuardians":false,
         "emergencyContactsNotified":0,"acknowledgedBy":null,"acknowledgedByName":null,"acknowledgedAt":null,
         "elapsedSeconds":30,
         "lastVehicleExit":{"latitude":43.84,"longitude":-79.2,"accuracy":15,"time":"2026-12-03T11:35:00.000Z",
                            "address":"311 Valleymede Dr","precision":"precise","parked":true}}}
        """#)) }
        await coordinator.fetchGuardianSOS(personId: "mom")
        let exit = try XCTUnwrap(coordinator.guardianSOS["mom"]?.lastVehicleExit)
        XCTAssertEqual(exit.latitude, 43.84, accuracy: 1e-9)
        XCTAssertTrue(exit.parked)
    }
}

final class AutoTripStoreTests: XCTestCase {

    func testPersistsAcrossRelaunchWithBackgroundSafeProtection() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("autotrip-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: dir) }
        let store = AutoTripStore(directory: dir)
        store.update { $0.cursor = Date(timeIntervalSince1970: 1000); $0.fixes.append(fix(0, Date().timeIntervalSince(t0))) }
        store.persistFixes(wait: true)   // as on going to the background
        let again = AutoTripStore(directory: dir)
        XCTAssertEqual(again.state.cursor, Date(timeIntervalSince1970: 1000))
        XCTAssertEqual(again.state.fixes.count, 1)
        // Readable after first unlock (a locked phone wakes us in the background)
        let attrs = try FileManager.default.attributesOfItem(atPath: dir.appendingPathComponent("auto_trips.json").path)
        if let protection = attrs[.protectionKey] as? FileProtectionType {
            XCTAssertNotEqual(protection, .complete)
        }
        let fixAttrs = try FileManager.default.attributesOfItem(atPath: dir.appendingPathComponent("auto_trip_fixes.json").path)
        if let protection = fixAttrs[.protectionKey] as? FileProtectionType {
            XCTAssertNotEqual(protection, .complete)
        }
    }

    private func tempDir() -> URL {
        FileManager.default.temporaryDirectory.appendingPathComponent("autotrip-\(UUID().uuidString)")
    }

    private func liveFix(_ secondsAgo: TimeInterval) -> LocationFix {
        LocationFix(latitude: 43.65, longitude: -79.38, accuracy: 8, timestamp: Date().addingTimeInterval(-secondsAgo))
    }

    /// A fix a second in a vehicle used to rewrite the whole state file (~700 KB) on the
    /// main thread each time. Now fixes stay in memory and go to their own file later.
    func testFixesAreNotWrittenOnEveryFix() throws {
        let dir = tempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        let store = AutoTripStore(directory: dir, fixSaveDelay: 3600)
        store.update { $0.cursor = Date(timeIntervalSince1970: 1000) }
        let main = dir.appendingPathComponent("auto_trips.json")
        let fixes = dir.appendingPathComponent("auto_trip_fixes.json")
        let mainBefore = try Data(contentsOf: main)

        for i in 0..<300 { store.appendFix(liveFix(Double(300 - i))) }
        XCTAssertEqual(store.state.fixes.count, 300)
        XCTAssertTrue(store.fixesDirty)
        XCTAssertFalse(FileManager.default.fileExists(atPath: fixes.path), "nothing written per fix")
        XCTAssertEqual(try Data(contentsOf: main), mainBefore, "the main file isn't touched by fixes")

        store.persistFixes(wait: true)
        XCTAssertFalse(store.fixesDirty)
        let mainJSON = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: main)) as? [String: Any])
        XCTAssertEqual((mainJSON["fixes"] as? [Any])?.count ?? 0, 0, "fixes live in their own file")
        let again = AutoTripStore(directory: dir)
        XCTAssertEqual(again.state.fixes.count, 300)
        XCTAssertEqual(again.state.cursor, Date(timeIntervalSince1970: 1000))
    }

    func testFixesAreWrittenOnTheirOwnShortlyAfter() throws {
        let dir = tempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        let store = AutoTripStore(directory: dir, fixSaveDelay: 0.2)
        store.appendFix(liveFix(5))
        store.appendFix(liveFix(4))
        let fixes = dir.appendingPathComponent("auto_trip_fixes.json")
        XCTAssertFalse(FileManager.default.fileExists(atPath: fixes.path))
        let written = expectation(description: "debounced write")
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.6) { store.waitForWrites(); written.fulfill() }
        wait(for: [written], timeout: 5)
        XCTAssertFalse(store.fixesDirty)
        XCTAssertEqual(AutoTripStore(directory: dir).state.fixes.count, 2)
    }

    func testGoingToTheBackgroundWritesTheFixes() {
        let dir = tempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        let store = AutoTripStore(directory: dir, fixSaveDelay: 3600)
        store.appendFix(liveFix(1))
        NotificationCenter.default.post(name: UIApplication.didEnterBackgroundNotification, object: nil)
        XCTAssertFalse(store.fixesDirty)
        XCTAssertEqual(AutoTripStore(directory: dir).state.fixes.count, 1)
    }

    /// 1.1 (71) kept the fixes inside auto_trips.json: they still load, and move to their own file
    func testOldSingleFileStillLoads() throws {
        let dir = tempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        var old = AutoTripState()
        old.cursor = Date(timeIntervalSince1970: 2000)
        old.fixes = [liveFix(30), liveFix(20)]
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .secondsSince1970
        try encoder.encode(old).write(to: dir.appendingPathComponent("auto_trips.json"))

        let store = AutoTripStore(directory: dir, fixSaveDelay: 3600)
        XCTAssertEqual(store.state.fixes.count, 2)
        XCTAssertEqual(store.state.cursor, Date(timeIntervalSince1970: 2000))
        XCTAssertTrue(store.fixesDirty, "moved to the fixes file on the next write")
        store.persistFixes(wait: true)
        XCTAssertTrue(FileManager.default.fileExists(atPath: dir.appendingPathComponent("auto_trip_fixes.json").path))
    }

    func testClearLeavesNothingBehindEvenWithAWriteOnItsWay() {
        let dir = tempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        let store = AutoTripStore(directory: dir, fixSaveDelay: 3600)
        store.update { $0.cursor = Date() }
        store.appendFix(liveFix(1))
        store.persistFixes(wait: false)   // queued, maybe not written yet
        store.clear()
        store.waitForWrites()
        XCTAssertEqual(store.state, AutoTripState())
        XCTAssertFalse(FileManager.default.fileExists(atPath: dir.appendingPathComponent("auto_trips.json").path))
        XCTAssertFalse(FileManager.default.fileExists(atPath: dir.appendingPathComponent("auto_trip_fixes.json").path))
        XCTAssertEqual(AutoTripStore(directory: dir).state, AutoTripState())
    }

    // MARK: Background wake-ups (a fix must be on disk before iOS may suspend and end the app)

    /// Counts background tasks; `expire()` plays iOS about to suspend the app
    private final class FakeBackgroundTasks {
        var begun = 0
        var ended = 0
        var expired: [() -> Void] = []
        var open: Int { begun - ended }
        func start(_ onExpire: @escaping () -> Void) -> () -> Void {
            begun += 1
            expired.append(onExpire)
            var done = false
            return { [weak self] in
                guard !done else { return }
                done = true
                self?.ended += 1
            }
        }
        func expire() { expired.forEach { $0() } }
    }

    /// Lets main-queue work already queued (ending a background task) run
    private func drainMain() {
        let e = expectation(description: "main drained")
        DispatchQueue.main.async { e.fulfill() }
        wait(for: [e], timeout: 5)
    }

    private func fileFixCount(_ dir: URL) -> Int {
        AutoTripStore(directory: dir, beginBackgroundTask: { _ in {} }).state.fixes.count
    }

    /// Relaunched for a significant change (not in a vehicle): the fix is on disk once the
    /// wake-up is done, with no write asked for by hand and no background task left open.
    func testAFixFromABackgroundWakeIsOnDiskWhenTheWakeEnds() {
        let dir = tempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        let tasks = FakeBackgroundTasks()
        let store = AutoTripStore(directory: dir, fixSaveDelay: 3600, beginBackgroundTask: tasks.start)
        var clock = t0
        let engine = AutoTripEngine(activity: FakeActivitySource(), store: store, location: FakeLocationControl(),
                                    server: FakeServer(), namer: nil, now: { clock })
        engine.settings = AutoTripSettings(enabled: true, recordPlaces: true, shareWithGuardians: true)
        engine.autoFlush = false
        engine.start()
        clock = at(600)

        let here = CLLocation(coordinate: CLLocationCoordinate2D(latitude: 43.65, longitude: -79.38), altitude: 0,
                              horizontalAccuracy: 500, verticalAccuracy: -1, timestamp: Date())
        engine.ingest(here)   // runs a wake-up (first fix in a while)
        XCTAssertFalse(engine.isInVehicle)
        XCTAssertFalse(store.fixesDirty, "written as the wake-up ends")
        store.waitForWrites()
        drainMain()
        XCTAssertEqual(fileFixCount(dir), 1)
        XCTAssertEqual(tasks.open, 0, "the background task ends once the fix is on disk")
        XCTAssertGreaterThan(tasks.begun, 0, "the app was kept awake until then")
    }

    /// A second fix right after (no new wake-up): written within seconds, not 30 s,
    /// and the app is kept from being suspended until it is
    func testAFixOutsideAVehicleIsWrittenWithinSeconds() {
        let dir = tempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        let tasks = FakeBackgroundTasks()
        let store = AutoTripStore(directory: dir, fixSaveDelay: 3600, beginBackgroundTask: tasks.start)
        store.appendFix(liveFix(1), urgent: true)
        XCTAssertTrue(store.holdsBackgroundTask)
        XCTAssertEqual(tasks.open, 1)
        let written = expectation(description: "urgent write")
        DispatchQueue.main.asyncAfter(deadline: .now() + AutoTripStore.urgentFixSaveDelay + 0.5) {
            store.waitForWrites()
            DispatchQueue.main.async { written.fulfill() }
        }
        wait(for: [written], timeout: 10)
        XCTAssertFalse(store.fixesDirty)
        XCTAssertFalse(store.holdsBackgroundTask)
        XCTAssertEqual(tasks.open, 0)
        XCTAssertEqual(fileFixCount(dir), 1)
    }

    /// An urgent fix after a vehicle fix moves the planned write earlier
    func testAnUrgentFixBringsThePlannedWriteForward() {
        let dir = tempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        let tasks = FakeBackgroundTasks()
        let store = AutoTripStore(directory: dir, fixSaveDelay: 3600, beginBackgroundTask: tasks.start)
        store.appendFix(liveFix(2))
        store.appendFix(liveFix(1), urgent: true)
        XCTAssertEqual(tasks.begun, 1, "one background task for all fixes in memory")
        let written = expectation(description: "write")
        DispatchQueue.main.asyncAfter(deadline: .now() + AutoTripStore.urgentFixSaveDelay + 0.5) {
            store.waitForWrites()
            DispatchQueue.main.async { written.fulfill() }
        }
        wait(for: [written], timeout: 10)
        XCTAssertEqual(fileFixCount(dir), 2)
        XCTAssertEqual(tasks.open, 0)
    }

    /// In a vehicle (writes every 30 s): if iOS is about to suspend the app first, the
    /// fixes still in memory are written then
    func testFixesAreWrittenWhenTheBackgroundTimeRunsOut() {
        let dir = tempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        let tasks = FakeBackgroundTasks()
        let store = AutoTripStore(directory: dir, fixSaveDelay: 3600, beginBackgroundTask: tasks.start)
        for i in 0..<10 { store.appendFix(liveFix(Double(10 - i))) }
        XCTAssertEqual(tasks.begun, 1)
        tasks.expire()
        XCTAssertFalse(store.fixesDirty)
        XCTAssertEqual(tasks.open, 0)
        XCTAssertEqual(fileFixCount(dir), 10)
    }

    func testClearEndsTheBackgroundTask() {
        let dir = tempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        let tasks = FakeBackgroundTasks()
        let store = AutoTripStore(directory: dir, fixSaveDelay: 3600, beginBackgroundTask: tasks.start)
        store.appendFix(liveFix(1), urgent: true)
        store.clear()
        XCTAssertEqual(tasks.open, 0)
        XCTAssertFalse(store.holdsBackgroundTask)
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

// MARK: - Decoding, GPX, demo routes

final class AutoTripDecodingTests: XCTestCase {
    private var decoder: JSONDecoder {
        let d = JSONDecoder()
        d.dateDecodingStrategy = .custom { decoder in
            let c = try decoder.singleValueContainer()
            let s = try c.decode(String.self)
            guard let date = ISODates.parse(s) else {
                throw DecodingError.dataCorruptedError(in: c, debugDescription: s)
            }
            return date
        }
        return d
    }

    func testVehicleExitDecodesPartialServerCopy() throws {
        let json = #"{"latitude":30.65,"longitude":104.08,"time":"2026-12-03T08:56:12.345Z"}"#
        let exit = try decoder.decode(VehicleExit.self, from: Data(json.utf8))
        XCTAssertEqual(exit.precision, .approximate)
        // A copy without confidence must never look certain
        XCTAssertEqual(exit.confidence, .low)
        XCTAssertFalse(exit.parked)
        XCTAssertFalse(exit.likelyOwnVehicle)
        XCTAssertNil(exit.tripId)
        XCTAssertEqual(exit.accuracy, 0)
    }

    func testVehicleExitUnknownPrecisionFallsBack() throws {
        let json = #"{"latitude":1,"longitude":2,"accuracy":40,"time":"2026-12-03T08:56:12Z","precision":"laser","parked":true}"#
        let exit = try decoder.decode(VehicleExit.self, from: Data(json.utf8))
        XCTAssertEqual(exit.precision, .approximate)
        XCTAssertTrue(exit.parked)
    }

    func testTripSummaryWithAutoFields() throws {
        let json = #"""
        {"trips":[{"id":"auto_x","userId":"u","status":"completed","startTime":"2026-12-03T08:30:00.000Z",
          "endTime":"2026-12-03T08:56:00.000Z","totalDistanceMeters":5400,"pointCount":120,"durationSeconds":1560,
          "primaryTransportMode":"driving","source":"auto",
          "exit":{"tripId":"auto_x","latitude":30.65,"longitude":104.08,"accuracy":12,"time":"2026-12-03T08:56:30.000Z",
                  "precision":"precise","confidence":"high","placeName":"Chunxi Road","parked":false,"likelyOwnVehicle":false},
          "start":{"latitude":30.6,"longitude":104.0,"accuracy":20}},
         {"id":"m","userId":"u","status":"completed","startTime":"2026-12-02T08:30:00.000Z","endTime":null,
          "totalDistanceMeters":0,"pointCount":0,"durationSeconds":0,"primaryTransportMode":null}]}
        """#
        let list = try decoder.decode(TripListResponse.self, from: Data(json.utf8))
        XCTAssertTrue(list.trips[0].isAuto)
        XCTAssertEqual(list.trips[0].exit?.displayName, "Chunxi Road")
        XCTAssertEqual(list.trips[0].start?.accuracy, 20)
        XCTAssertFalse(list.trips[1].isAuto)
        XCTAssertNil(list.trips[1].exit)
    }

    func testPlaceVisitDecodesWithoutOptionalFields() throws {
        let json = #"{"visits":[{"id":"u_v1","arrivalTime":"2026-12-03T09:00:00.000Z","latitude":1,"longitude":2}]}"#
        let r = try decoder.decode(PlaceVisitsResponse.self, from: Data(json.utf8))
        XCTAssertEqual(r.visits.count, 1)
        XCTAssertFalse(r.visits[0].hidden)
        XCTAssertNil(r.visits[0].departureTime)
        XCTAssertNil(r.visits[0].duration)
    }

    func testSOSVehicleExitUsesPlaceNameThenAddress() {
        var exit = VehicleExit(latitude: 1, longitude: 2, accuracy: 10, time: Date(), precision: .precise,
                               confidence: .high, address: "1 Main St")
        XCTAssertEqual(SOSVehicleExit(exit).address, "1 Main St")
        exit.placeName = "Union Station"
        XCTAssertEqual(SOSVehicleExit(exit).address, "Union Station")
    }
}

final class TripGPXTests: XCTestCase {
    private func point(_ t: TimeInterval, _ mode: String) -> TripPoint {
        TripPoint(latitude: 43.6 + t / 10_000, longitude: -79.3, accuracy: 5, altitude: nil, speed: 8,
                  timestamp: Date(timeIntervalSince1970: 1_800_000_000 + t), activityType: mode)
    }

    func testRideAndWalkAreSeparateSegmentsWithExitWaypoint() {
        let points = [point(0, "automotive"), point(30, "automotive"), point(60, "walking"), point(90, "walking")]
        let exit = VehicleExit(latitude: 43.606, longitude: -79.3, accuracy: 8,
                               time: Date(timeIntervalSince1970: 1_800_000_060), precision: .precise,
                               confidence: .high, placeName: "Tom & Jerry's <Bar>", parked: true)
        let gpx = TripGPX.build(name: "Ride", points: points, auto: true, exit: exit, visits: [])
        XCTAssertEqual(gpx.components(separatedBy: "<trkseg>").count - 1, 2)
        XCTAssertTrue(gpx.contains("<type>parked</type>"))
        XCTAssertTrue(gpx.contains("Tom &amp; Jerry&apos;s"))
        XCTAssertTrue(gpx.contains("&lt;Bar&gt;"))
        XCTAssertFalse(gpx.contains("<Bar>"))
        // Waypoints come before the track (GPX 1.1 order)
        XCTAssertLessThan(gpx.range(of: "<wpt")!.lowerBound, gpx.range(of: "<trk>")!.lowerBound)
    }

    func testHiddenVisitsAreLeftOut() {
        let visible = PlaceVisit(id: "a", arrivalTime: Date(), latitude: 1, longitude: 2, accuracy: 10, placeName: "Market")
        let hidden = PlaceVisit(id: "b", arrivalTime: Date(), latitude: 3, longitude: 4, accuracy: 10,
                                placeName: "Clinic", hidden: true)
        let gpx = TripGPX.buildDay(rides: [], visits: [visible, hidden])
        XCTAssertTrue(gpx.contains("Market"))
        XCTAssertFalse(gpx.contains("Clinic"))
        XCTAssertTrue(gpx.contains("<type>visit</type>"))
    }
}

final class DemoAutoTripsTests: XCTestCase {
    private let decoder: JSONDecoder = {
        let d = JSONDecoder()
        d.dateDecodingStrategy = .custom { decoder in
            let c = try decoder.singleValueContainer()
            let s = try c.decode(String.self)
            guard let date = ISODates.parse(s) else { throw DecodingError.dataCorruptedError(in: c, debugDescription: s) }
            return date
        }
        return d
    }()

    private func get<T: Decodable>(_ demo: DemoAutoTrips, _ path: String, _ query: [String: String] = [:],
                                   me: String, as: T.Type) throws -> (Int, T?) {
        let r = try XCTUnwrap(demo.respond(method: "GET", path: path, query: query, body: nil, me: me, language: .english))
        return (r.0, r.0 == 200 ? try decoder.decode(T.self, from: r.1) : nil)
    }

    func testMomHasRidesExitAndPlaces() throws {
        let demo = DemoAutoTrips()
        let me = DemoDataset.momId
        let (_, exit) = try get(demo, "/v1/trip/last-exit", me: me, as: LastExitResponse.self)
        XCTAssertNotNil(exit?.exit)
        XCTAssertEqual(exit?.exit?.placeName, "Chunxi Road")
        let (_, list) = try get(demo, "/v1/trip/list", ["source": "auto"], me: me, as: TripListResponse.self)
        XCTAssertEqual(list?.trips.count, 3)
        XCTAssertTrue(list?.trips.allSatisfy(\.isAuto) ?? false)
        let id = try XCTUnwrap(list?.trips.first?.id)
        let (_, detail) = try get(demo, "/v1/trip/\(id)", me: me, as: TripDetailResponse.self)
        XCTAssertGreaterThan(detail?.points.count ?? 0, 10)
        XCTAssertEqual(detail?.trip.exit?.tripId, id)
        let (_, visits) = try get(demo, "/v1/places/visits", me: me, as: PlaceVisitsResponse.self)
        XCTAssertEqual(visits?.visits.count, 3)
    }

    func testGuardianSeesMomButNotDad() throws {
        let demo = DemoAutoTrips()
        let me = DemoDataset.sarahId
        let (_, momShared) = try get(demo, "/v1/trip/auto/settings", ["userId": DemoDataset.momId], me: me,
                                     as: AutoTripSharedResponse.self)
        XCTAssertEqual(momShared?.shared, true)
        let (_, dadShared) = try get(demo, "/v1/trip/auto/settings", ["userId": DemoDataset.dadId], me: me,
                                     as: AutoTripSharedResponse.self)
        XCTAssertEqual(dadShared?.shared, false)
        let (status, _) = try get(demo, "/v1/trip/last-exit", ["userId": DemoDataset.dadId], me: me, as: LastExitResponse.self)
        XCTAssertEqual(status, 403)
        let (_, momExit) = try get(demo, "/v1/trip/last-exit", ["userId": DemoDataset.momId], me: me, as: LastExitResponse.self)
        XCTAssertNotNil(momExit?.exit)
    }

    func testHiddenPlaceIsNotShownToGuardianAndDeleteSticks() throws {
        let demo = DemoAutoTrips()
        let body = try JSONSerialization.data(withJSONObject: ["hidden": true])
        _ = demo.respond(method: "PUT", path: "/v1/places/visits/demo_mom_v2", query: [:], body: body,
                         me: DemoDataset.momId, language: .english)
        let (_, mine) = try get(demo, "/v1/places/visits", me: DemoDataset.momId, as: PlaceVisitsResponse.self)
        XCTAssertEqual(mine?.visits.first { $0.id == "demo_mom_v2" }?.hidden, true)
        let (_, theirs) = try get(demo, "/v1/places/visits", ["userId": DemoDataset.momId], me: DemoDataset.sarahId,
                                  as: PlaceVisitsResponse.self)
        XCTAssertEqual(theirs?.visits.count, 2)

        _ = demo.respond(method: "DELETE", path: "/v1/trip/auto_demo_mom_1", query: [:], body: nil,
                         me: DemoDataset.momId, language: .english)
        let (_, list) = try get(demo, "/v1/trip/list", ["source": "auto"], me: DemoDataset.momId, as: TripListResponse.self)
        XCTAssertEqual(list?.trips.count, 2)
    }

    func testOtherRoutesAreLeftToDemoStore() {
        XCTAssertNil(DemoAutoTrips().respond(method: "GET", path: "/v1/timeline", query: [:], body: nil,
                                             me: DemoDataset.momId, language: .english))
    }
}

// MARK: - Drop-off card & ride route (redesign)

final class DropOffCardTests: XCTestCase {
    func testPrimaryActionWalkBackOnlyForMyOwnNearbyWellPlacedExit() {
        typealias C = VehicleExitCardContent
        XCTAssertEqual(C.primaryAction(isMine: true, precision: .precise, metersAway: 300), .walkBack)
        XCTAssertEqual(C.primaryAction(isMine: true, precision: .approximate, metersAway: 1_999), .walkBack)
        // Too far to walk, or we don't know where the phone is
        XCTAssertEqual(C.primaryAction(isMine: true, precision: .precise, metersAway: 2_500), .directions)
        XCTAssertEqual(C.primaryAction(isMine: true, precision: .precise, metersAway: nil), .directions)
        // A guardian picks someone up: always directions
        XCTAssertEqual(C.primaryAction(isMine: false, precision: .precise, metersAway: 100), .directions)
        // A rough fix never pretends to be precise
        XCTAssertEqual(C.primaryAction(isMine: true, precision: .coarse, metersAway: 100), .showMap)
        XCTAssertEqual(C.primaryAction(isMine: false, precision: .coarse, metersAway: nil), .showMap)
    }

    func testWalkMinutesAddsStreetDetourAndNeverZero() {
        XCTAssertEqual(AutoTripFormat.walkMinutes(0), 1)
        XCTAssertEqual(AutoTripFormat.walkMinutes(300), 5)      // 300 m × 1.25 / 80 m/min = 4.7
        XCTAssertEqual(AutoTripFormat.walkMinutes(1_600), 25)
    }

    func testAgoSaysJustNowUnderAMinute() {
        let now = Date()
        XCTAssertEqual(AutoTripFormat.ago(now.addingTimeInterval(-20), now: now),
                       LanguageManager.shared.localized("autotrip.card.justNow"))
        XCTAssertNotEqual(AutoTripFormat.ago(now.addingTimeInterval(-12 * 60), now: now),
                          LanguageManager.shared.localized("autotrip.card.justNow"))
    }

    func testTripDatesParseWithAndWithoutFractionalSeconds() {
        XCTAssertNotNil(TripDates.parse("2026-12-03T10:11:00Z"))
        XCTAssertNotNil(TripDates.parse("2026-12-03T10:11:00.123Z"))
        XCTAssertNil(TripDates.parse("yesterday"))
        XCTAssertNil(TripDates.parse(nil))
    }

    func testRideDurationShowsMinutesAndHours() {
        XCTAssertTrue(TripDates.duration(18 * 60).contains("18"))
        let long = TripDates.duration(65 * 60)
        XCTAssertTrue(long.contains("1") && long.contains("5"), long)
        XCTAssertFalse(TripDates.duration(10).isEmpty)          // under a minute still says 1
    }

    func testNewStringsExistInEveryLanguage() throws {
        let keys = ["autotrip.card.gotOutAgo", "autotrip.card.parkedAgo", "autotrip.card.personGotOut",
                    "autotrip.card.personParked", "autotrip.card.justNow", "autotrip.card.fromYou",
                    "autotrip.card.walkMin", "autotrip.card.walkBack", "autotrip.card.within",
                    "trip.row.gotIn", "trip.row.gotOutPlain", "trip.detail.gotIn"]
        for lang in ["en", "zh-Hans", "zh-Hant", "fr", "ja"] {
            let path = try XCTUnwrap(Bundle(for: AppCoordinator.self).path(forResource: lang, ofType: "lproj"), lang)
            let bundle = try XCTUnwrap(Bundle(path: path))
            for key in keys {
                let value = bundle.localizedString(forKey: key, value: "␀", table: nil)
                XCTAssertNotEqual(value, "␀", "\(lang): \(key) missing")
            }
        }
    }
}

// MARK: - Reliability (pre-launch audit 2026-12-04, package P5)

final class AutoTripReliabilityTests: XCTestCase {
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

    /// A ride from `s0` for `seconds`, `meters` north of `offset`, then out and walking
    private func ride(from s0: TimeInterval, meters: Double, seconds: TimeInterval, offset: Double = 0) {
        let n = Int(seconds / 10)
        for i in 0...n {
            let f = fix(offset + meters * Double(i) / Double(n), s0 + Double(i) * 10, speed: i == n ? 0.3 : 12)
            engine.store.update { $0.fixes.append(f) }
        }
    }

    // MARK: A deleted ride's exit (home card, SOS, departure fence)

    func testDeletingARideTakesItsExitOffTheCardTheSOSAndTheFence() async throws {
        engine.start()
        ride(from: 0, meters: 5000, seconds: 600)
        ride(from: 4000, meters: 3000, seconds: 600, offset: 20_000)
        let samples = [a(0, .automotive), a(600, .walking), a(4000, .automotive), a(4600, .walking)]
        engine.process(samples, now: at(4900))
        await engine.flush()
        XCTAssertEqual(server.rides.count, 2)
        let exits = engine.store.state.recentExits
        XCTAssertEqual(exits.count, 2)
        let newest = try XCTUnwrap(exits.first?.tripId)
        let older = try XCTUnwrap(exits.last)
        XCTAssertEqual(engine.lastExit?.tripId, newest)
        XCTAssertEqual(engine.exitForSOS(at: at(5000))?.tripId, newest)

        // The person deletes the newest ride
        engine.removeExits(tripId: newest)
        XCTAssertEqual(engine.lastExit?.tripId, older.tripId, "the home card shows the ride before it")
        XCTAssertEqual(engine.exitForSOS(at: at(5000))?.tripId, older.tripId, "the SOS never carries a deleted exit")
        XCTAssertEqual(location.departure?.latitude ?? 0, older.latitude, accuracy: 1e-9, "the fence moves too")

        // And the other one: nothing left anywhere
        engine.removeExits(tripId: try XCTUnwrap(older.tripId))
        XCTAssertNil(engine.lastExit)
        XCTAssertNil(engine.exitForSOS(at: at(5000)))
        XCTAssertNil(location.departure)
        XCTAssertTrue(engine.store.state.recentExits.isEmpty)
    }

    func testDeletingAManualTripLeavesTheExitAlone() {
        engine.start()
        ride(from: 0, meters: 5000, seconds: 600)
        engine.process([a(0, .automotive), a(600, .walking)], now: at(900))
        let before = engine.lastExit
        engine.removeExits(tripId: "manual-trip-1")
        XCTAssertEqual(engine.lastExit, before)
        XCTAssertNotNil(location.departure)
    }

    // MARK: iOS pausing vehicle GPS

    private let drive = [a(0, .walking), a(60, .automotive)]

    private func inTheCar() {
        engine.start()
        activity.samples = drive
        clock = at(300)
        engine.process(drive, now: clock)
        XCTAssertTrue(location.vehicleRide, "precondition: vehicle GPS on")
    }

    func testGPSComesBackWhenThePausedRideGoesOn() {
        inTheCar()
        clock = at(400)
        engine.locationUpdatesPaused()            // stopped at a toll
        XCTAssertEqual(engine.vehicleGPSPausedAt, at(400))
        XCTAssertEqual(location.resumes, 0, "the pause wake-up itself keeps the pause")
        XCTAssertTrue(location.vehicleRide)

        clock = at(400 + AutoTripEngine.pausedGPSResumeAfter + 30)
        engine.handleWake(.live)                   // moving again, still in the car
        XCTAssertEqual(location.resumes, 1, "GPS back on for the rest of the ride")
        XCTAssertNil(engine.vehicleGPSPausedAt)

        clock = at(600)
        engine.handleWake(.live)
        XCTAssertEqual(location.resumes, 1, "only once per pause")
    }

    func testGPSStaysOffWhenThePauseWasTheEndOfTheRide() {
        inTheCar()
        ride(from: 60, meters: 5000, seconds: 600)
        clock = at(670)
        engine.locationUpdatesPaused()             // parked
        activity.samples = drive + [a(680, .walking)]
        clock = at(760)
        engine.handleWake(.live)
        XCTAssertEqual(location.resumes, 0, "out of the car: no GPS restart")
        XCTAssertEqual(engine.store.state.pendingRides.count, 1)
        clock = at(760 + AutoTripEngine.exitGrace + 1)
        engine.handleWake(.live)
        XCTAssertFalse(location.vehicleRide)
        XCTAssertNil(engine.vehicleGPSPausedAt)
    }

    func testAPauseOutsideVehicleModeIsJustAWakeUp() {
        engine.start()
        engine.locationUpdatesPaused()
        XCTAssertNil(engine.vehicleGPSPausedAt)
        XCTAssertEqual(activity.queries.count, 2, "start + the pause wake-up")
    }

    // MARK: Uploads on the main thread, and stopping mid-way

    func testWakeUpUploadsOnTheMainThread() {
        engine.autoFlush = true
        engine.start()                              // its own wake-up flushes in the background
        ride(from: 0, meters: 5000, seconds: 600)
        activity.samples = [a(0, .automotive), a(600, .walking)]
        clock = at(900)
        var callbackOnMain = false
        server.onRide = { _ in XCTAssertTrue(Thread.isMainThread) }
        let done = expectation(description: "wake-up finished")
        // Let the start-up wake-up finish first
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) {
            self.engine.handleWake(.foreground) {
                callbackOnMain = Thread.isMainThread
                done.fulfill()
            }
        }
        wait(for: [done], timeout: 5)
        XCTAssertTrue(callbackOnMain, "the wake-up's flush runs on the main actor")
        XCTAssertEqual(server.rides.count, 1)
        XCTAssertTrue(engine.store.state.pendingRides.isEmpty)
    }

    func testTurningOffWhileSendingStopsBeforeTheNextRide() async {
        engine.start()
        ride(from: 0, meters: 5000, seconds: 600)
        ride(from: 4000, meters: 3000, seconds: 600, offset: 20_000)
        engine.process([a(0, .automotive), a(600, .walking), a(4000, .automotive), a(4600, .walking)], now: at(4900))
        XCTAssertEqual(engine.store.state.pendingRides.count, 2)
        server.onRide = { [unowned self] _ in self.engine.stop(forget: false) }
        await engine.flush()
        XCTAssertEqual(server.rides.count, 1, "the ride already on its way lands; the next one is not sent")
        XCTAssertEqual(engine.store.state.pendingRides.count, 1)
    }

    // MARK: "Turn off and delete everything"

    private func withPendingRide() {
        engine.start()
        ride(from: 0, meters: 5000, seconds: 600)
        engine.process([a(0, .automotive), a(600, .walking)], now: at(900))
        XCTAssertEqual(engine.store.state.pendingRides.count, 1)
    }

    func testDeleteEverythingFailingOnTheServerChangesNothing() async {
        withPendingRide()
        var saved = false
        var restarted = false
        let ok = await AppCoordinator.turnOffAutoTrips(
            deleteAll: true, engine: engine,
            eraseServerCopy: { false },
            saveOff: { saved = true; return true },
            restartIfStillOn: { [unowned self] in restarted = true; self.engine.start() })
        XCTAssertFalse(ok, "never reported as deleted")
        XCTAssertFalse(saved, "not turned off either: the same button works again")
        XCTAssertTrue(restarted)
        XCTAssertTrue(engine.isRunning)
        XCTAssertEqual(engine.store.state.pendingRides.count, 1, "the phone copy is kept")
        XCTAssertNotNil(engine.lastExit)
    }

    func testDeleteEverythingConfirmedWipesAndTurnsOff() async {
        withPendingRide()
        var order: [String] = []
        let ok = await AppCoordinator.turnOffAutoTrips(
            deleteAll: true, engine: engine,
            eraseServerCopy: { [unowned self] in
                XCTAssertFalse(self.engine.isRunning, "nothing is sent while the server copy is erased")
                order.append("erase"); return true
            },
            saveOff: { order.append("off"); return true },
            restartIfStillOn: { order.append("restart") })
        XCTAssertTrue(ok)
        XCTAssertEqual(order, ["erase", "off"])
        XCTAssertFalse(engine.isRunning)
        XCTAssertEqual(engine.store.state, AutoTripState())
        XCTAssertNil(engine.lastExit)
    }

    func testErasedButNotTurnedOffSaysSoAndKeepsRecording() async {
        withPendingRide()
        var restarted = false
        let ok = await AppCoordinator.turnOffAutoTrips(
            deleteAll: true, engine: engine,
            eraseServerCopy: { true },
            saveOff: { false },
            restartIfStillOn: { [unowned self] in restarted = true; self.engine.start() })
        XCTAssertFalse(ok)
        XCTAssertTrue(restarted)
        XCTAssertEqual(engine.store.state.pendingRides.count, 0, "the server copy is gone, so is the phone's")
    }

    func testTurnOffKeepingDataNeverTouchesTheServerCopy() async {
        withPendingRide()
        var erased = false
        let ok = await AppCoordinator.turnOffAutoTrips(
            deleteAll: false, engine: engine,
            eraseServerCopy: { erased = true; return true },
            saveOff: { true }, restartIfStillOn: {})
        XCTAssertTrue(ok)
        XCTAssertFalse(erased)
        XCTAssertFalse(engine.isRunning)
        XCTAssertEqual(engine.store.state.pendingRides.count, 1)
    }

    func testServerDeleteAllIsOnlyDoneWhenTheServerSaysSo() async {
        StubURLProtocol.reset()
        defer { StubURLProtocol.reset() }
        let coordinator = AppCoordinator(environment: .init(
            isDemo: true, baseURL: "https://api.test", sessionConfiguration: StubURLProtocol.session(),
            offlineQueue: OfflineQueue(fileURL: nil),
            defaults: UserDefaults(suiteName: "autotrip-delete-\(UUID().uuidString)")!))
        StubURLProtocol.handler = { _ in (500, Data(#"{"error":"Failed to delete automatic trips"}"#.utf8)) }
        let failed = await coordinator.deleteAllAutoTripsOnServer()
        XCTAssertFalse(failed)
        StubURLProtocol.handler = { _ in (200, Data(#"{"deletedTrips":3,"deletedVisits":4}"#.utf8)) }
        let deleted = await coordinator.deleteAllAutoTripsOnServer()
        XCTAssertTrue(deleted)
        XCTAssertTrue(StubURLProtocol.requests.contains { $0.path == "/v1/trip/auto/all" })
    }
}

// MARK: - Vehicle GPS after iOS pauses it (AdaptiveLocationManager)

final class VehicleGPSPauseTests: XCTestCase {

    func testPausedVehicleGPSIsRestarted() {
        let manager = AdaptiveLocationManager()
        manager.setVehicleRide(true)
        var paused = 0
        manager.onLocationUpdatesPaused = { paused += 1 }
        manager.locationManagerDidPauseLocationUpdates(manager.locationManager)
        XCTAssertEqual(paused, 1)
        XCTAssertTrue(manager.isVehicleGPSPaused)

        manager.resumeVehicleRide()
        XCTAssertFalse(manager.isVehicleGPSPaused)
        XCTAssertEqual(manager.locationManager.activityType, .automotiveNavigation, "still set up for the car")
        manager.setVehicleRide(false)
    }

    func testASignificantChangeFixWhilePausedRestartsIt() {
        let manager = AdaptiveLocationManager()
        manager.setVehicleRide(true)
        manager.locationManagerDidPauseLocationUpdates(manager.locationManager)
        XCTAssertTrue(manager.isVehicleGPSPaused)
        let moved = CLLocation(coordinate: CLLocationCoordinate2D(latitude: 43.66, longitude: -79.38), altitude: 0,
                               horizontalAccuracy: 500, verticalAccuracy: -1, timestamp: Date())
        manager.locationManager(manager.locationManager, didUpdateLocations: [moved])
        XCTAssertFalse(manager.isVehicleGPSPaused)
        manager.setVehicleRide(false)
    }

    func testAPauseOutsideVehicleModeIsNotTracked() {
        let manager = AdaptiveLocationManager()
        manager.locationManagerDidPauseLocationUpdates(manager.locationManager)
        XCTAssertFalse(manager.isVehicleGPSPaused)
        manager.resumeVehicleRide()   // nothing to do
        XCTAssertFalse(manager.isVehicleRide)
    }
}
