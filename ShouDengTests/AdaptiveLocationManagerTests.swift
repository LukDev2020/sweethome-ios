import XCTest
import CoreLocation
@testable import ShouDeng

final class AdaptiveLocationManagerTests: XCTestCase {

    private var manager: AdaptiveLocationManager!

    override func setUp() {
        super.setUp()
        manager = AdaptiveLocationManager()
    }

    override func tearDown() {
        manager = nil
        super.tearDown()
    }

    // MARK: - Location Mode Properties

    func testSOSModeHasBestAccuracy() {
        let mode = AdaptiveLocationManager.LocationMode.sos
        XCTAssertEqual(mode.desiredAccuracy, kCLLocationAccuracyBest)
    }

    func testSOSModeReportsEvery5Seconds() {
        let mode = AdaptiveLocationManager.LocationMode.sos
        XCTAssertEqual(mode.reportIntervalSec, 5)
    }

    func testSafeModeReportsOnlyOnSignificantChange() {
        let mode = AdaptiveLocationManager.LocationMode.safe
        XCTAssertEqual(mode.reportIntervalSec, .infinity)
    }

    func testMovingModeReportsEvery60Seconds() {
        let mode = AdaptiveLocationManager.LocationMode.moving
        XCTAssertEqual(mode.reportIntervalSec, 60)
    }

    func testUnknownModeReportsEvery10Minutes() {
        let mode = AdaptiveLocationManager.LocationMode.unknown
        XCTAssertEqual(mode.reportIntervalSec, 600)
    }

    func testLowBatteryModeDoubleUnknownInterval() {
        let unknown = AdaptiveLocationManager.LocationMode.unknown
        let lowBattery = AdaptiveLocationManager.LocationMode.lowBattery
        XCTAssertEqual(lowBattery.reportIntervalSec, unknown.reportIntervalSec * 2)
    }

    func testLowBatteryModeHasLargerDistanceFilter() {
        let moving = AdaptiveLocationManager.LocationMode.moving
        let lowBattery = AdaptiveLocationManager.LocationMode.lowBattery
        XCTAssertGreaterThan(lowBattery.distanceFilter, moving.distanceFilter)
    }

    // MARK: - Initial State

    func testInitialModeIsSafe() {
        XCTAssertEqual(manager.currentMode, .safe)
    }

    // MARK: - Mode Switching

    func testEnterSOSMode() {
        manager.enterSOSMode()
        XCTAssertEqual(manager.currentMode, .sos)
    }

    func testExitSOSModeWithoutLocationGoesToUnknown() {
        manager.enterSOSMode()
        manager.exitSOSMode()
        XCTAssertEqual(manager.currentMode, .unknown)
    }

    func testModeChangeCallback() {
        var oldModes: [AdaptiveLocationManager.LocationMode] = []
        var newModes: [AdaptiveLocationManager.LocationMode] = []

        manager.onModeChange = { old, new in
            oldModes.append(old)
            newModes.append(new)
        }

        manager.enterSOSMode()

        XCTAssertEqual(oldModes, [.safe])
        XCTAssertEqual(newModes, [.sos])
    }

    func testSwitchToSameModeIsNoOp() {
        var callCount = 0
        manager.onModeChange = { _, _ in callCount += 1 }

        manager.switchMode(.safe) // Already in safe mode
        XCTAssertEqual(callCount, 0)
    }

    // MARK: - Configuration Defaults

    func testDefaultConfigValues() {
        let config = AdaptiveLocationManager.Config()
        XCTAssertEqual(config.movingSpeedThreshold, 1.5, accuracy: 0.01)
        XCTAssertEqual(config.stationarySpeedThreshold, 0.5, accuracy: 0.01)
        XCTAssertEqual(config.deduplicationDistanceMeters, 50, accuracy: 0.01)
        XCTAssertEqual(config.deduplicationTimeSec, 120, accuracy: 0.01)
        XCTAssertEqual(config.maxGeofenceRegions, 19)
        XCTAssertEqual(config.dwellPointRadiusMeters, 200, accuracy: 0.01)
        XCTAssertEqual(config.dwellPointMinDurationSec, 1200, accuracy: 0.01)
        XCTAssertEqual(config.safeZoneHysteresisMeters, 50, accuracy: 0.01)
        XCTAssertEqual(config.lowBatteryThreshold, 0.15, accuracy: 0.01)
    }

    // MARK: - Dwell Classification

    func testDwellClassificationRawValues() {
        XCTAssertEqual(AdaptiveLocationManager.DwellClassification.home.rawValue, "住所")
        XCTAssertEqual(AdaptiveLocationManager.DwellClassification.workSchool.rawValue, "学校/工作地")
        XCTAssertEqual(AdaptiveLocationManager.DwellClassification.frequent.rawValue, "常去地点")
        XCTAssertEqual(AdaptiveLocationManager.DwellClassification.unfamiliar.rawValue, "陌生地点")
    }

    // MARK: - Cluster Dwell Points (empty history)

    func testClusterDwellPointsEmptyReturnsEmpty() {
        let result = manager.clusterDwellPoints()
        XCTAssertTrue(result.isEmpty)
    }

    // MARK: - All Modes Exist

    func testAllLocationModesExist() {
        let modes: [AdaptiveLocationManager.LocationMode] = [
            .safe, .unknown, .moving, .sos, .lowBattery,
        ]
        XCTAssertEqual(modes.count, 5)
    }

    // MARK: - Safe-zone exit confirmation (PendingZoneExits)

    private func zone(_ id: String, _ lat: Double, _ lng: Double, radius: Double = 150) -> SafeZone {
        SafeZone(id: id, name: id, latitude: lat, longitude: lng, radius: radius,
                 isAutoSuggested: false, visitFrequency: 0, typicalHours: nil)
    }

    private func fix(_ lat: Double, _ lng: Double, accuracy: Double = 20, at: Date) -> CLLocation {
        CLLocation(coordinate: CLLocationCoordinate2D(latitude: lat, longitude: lng), altitude: 0,
                   horizontalAccuracy: accuracy, verticalAccuracy: -1, timestamp: at)
    }

    func testExitIsConfirmedOnlyForTheZoneBeingLeft() {
        let t0 = Date(timeIntervalSince1970: 1_800_000_000)
        let home = zone("home", 30.0, 104.0)
        var p = PendingZoneExits()
        p.begin(home, at: t0)
        // ~1.1 km north of home, a fresh and accurate fix
        let left = p.evaluate(fix: fix(30.01, 104.0, at: t0.addingTimeInterval(5)), hysteresis: 50, now: t0.addingTimeInterval(5))
        XCTAssertEqual(left.map(\.id), ["home"])
        XCTAssertTrue(p.isEmpty)
    }

    func testStaleOrVagueFixConfirmsNothing() {
        let t0 = Date(timeIntervalSince1970: 1_800_000_000)
        var p = PendingZoneExits()
        p.begin(zone("home", 30.0, 104.0), at: t0)
        // A fix from minutes before iOS reported the exit is not evidence
        XCTAssertTrue(p.evaluate(fix: fix(30.01, 104.0, at: t0.addingTimeInterval(-120)), hysteresis: 50, now: t0).isEmpty)
        // A 1 km-accuracy fix decides nothing
        XCTAssertTrue(p.evaluate(fix: fix(30.01, 104.0, accuracy: 1000, at: t0), hysteresis: 50, now: t0).isEmpty)
        // Still inside radius + hysteresis: not left
        XCTAssertTrue(p.evaluate(fix: fix(30.0015, 104.0, at: t0), hysteresis: 50, now: t0).isEmpty)
        XCTAssertFalse(p.isEmpty)
    }

    func testRecheckIsBoundedAndExpires() {
        let t0 = Date(timeIntervalSince1970: 1_800_000_000)
        var p = PendingZoneExits()
        p.begin(zone("home", 30.0, 104.0), at: t0)
        let granted = (0..<10).filter { _ in p.takeRequest(now: t0) }.count
        XCTAssertEqual(granted, PendingZoneExits.maxRequests)
        // After the window the pending exit is dropped: no more requests, nothing confirmed
        let late = t0.addingTimeInterval(PendingZoneExits.window + 1)
        XCTAssertTrue(p.evaluate(fix: fix(30.01, 104.0, at: late), hysteresis: 50, now: late).isEmpty)
        XCTAssertTrue(p.isEmpty)
        XCTAssertFalse(p.takeRequest(now: late))
    }

    func testReEnteringCancelsThePendingExit() {
        let t0 = Date(timeIntervalSince1970: 1_800_000_000)
        var p = PendingZoneExits()
        p.begin(zone("home", 30.0, 104.0), at: t0)
        p.cancel(zoneId: "home")
        XCTAssertTrue(p.evaluate(fix: fix(30.01, 104.0, at: t0), hysteresis: 50, now: t0).isEmpty)
    }
}
