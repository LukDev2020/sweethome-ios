import XCTest
import CoreLocation
@testable import ShouDeng

/// "Tell my family when I get home": when an arrival becomes a notice
final class HomeArrivalTests: XCTestCase {
    private let home = HomePlace(latitude: 30.6586, longitude: 104.0647, radius: 150, label: "Home")
    private let t0 = Date(timeIntervalSince1970: 1_800_000_000)

    /// A point `meters` north of home
    private func fix(_ meters: Double) -> CLLocation {
        CLLocation(latitude: home.latitude + meters / 111_000, longitude: home.longitude)
    }

    private func at(_ minutes: Double) -> Date { t0.addingTimeInterval(minutes * 60) }

    func testComingHomeAfterBeingAwayTellsTheFamilyOnce() {
        var d = HomeArrivalDetector()
        d.didLeave(at: at(0))
        XCTAssertTrue(d.didArrive(at: at(40)))
        // iOS repeats the entry (Wi-Fi flicker): no second notice
        XCTAssertFalse(d.didArrive(at: at(41)))
    }

    func testNeverLeftMeansNoArrival() {
        var d = HomeArrivalDetector()
        XCTAssertFalse(d.didArrive(at: at(0)))
        XCTAssertFalse(d.noteFix(fix(10), home: home, at: at(1)))
    }

    func testAShortTripOutDoesNotCount() {
        var d = HomeArrivalDetector()
        d.didLeave(at: at(0))
        XCTAssertFalse(d.didArrive(at: at(2)), "taking out the bin is not coming home")
        // …and the next real trip still counts
        d.didLeave(at: at(10))
        XCTAssertTrue(d.didArrive(at: at(30)))
    }

    func testAtMostOneNoticePerHalfHour() {
        var d = HomeArrivalDetector()
        d.didLeave(at: at(0))
        XCTAssertTrue(d.didArrive(at: at(10)))
        d.didLeave(at: at(11))
        XCTAssertFalse(d.didArrive(at: at(25)), "back again within 30 min")
        d.didLeave(at: at(30))
        XCTAssertTrue(d.didArrive(at: at(50)))
    }

    func testPositionReportsAloneCanDetectAnArrival() {
        var d = HomeArrivalDetector()
        XCTAssertFalse(d.noteFix(fix(2_000), home: home, at: at(0)))
        XCTAssertNotNil(d.awaySince)
        XCTAssertTrue(d.noteFix(fix(30), home: home, at: at(20)))
    }

    func testTheEdgeOfTheCircleIsNeitherAwayNorHome() {
        var d = HomeArrivalDetector()
        // Just outside the radius but within the margin: GPS error indoors, not "away"
        XCTAssertFalse(d.noteFix(fix(200), home: home, at: at(0)))
        XCTAssertNil(d.awaySince)
    }

    func testTurningOnAwayFromHomeCountsAsAway() {
        var d = HomeArrivalDetector()
        d.reset(current: fix(5_000), home: home, at: at(0))
        XCTAssertTrue(d.didArrive(at: at(30)))
        d.reset(current: fix(0), home: home, at: at(60))
        XCTAssertFalse(d.didArrive(at: at(90)), "turned on at home: nothing to report yet")
    }

    func testStoreKeepsTheSettingAndStateAcrossLaunches() {
        let suite = "HomeArrivalTests-\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }

        let store = HomeArrivalStore(defaults: defaults)
        XCTAssertFalse(store.isOn)
        XCTAssertNil(store.zone)
        store.setEnabled(true, current: nil)
        XCTAssertFalse(store.isOn, "no home yet: not on")
        store.setHome(home, current: fix(3_000))
        XCTAssertTrue(store.isOn)
        XCTAssertEqual(store.zone?.id, HomeArrivalStore.zoneId)
        XCTAssertEqual(store.zone?.radius, 150)

        // Relaunched in the background by a region event: same state
        let again = HomeArrivalStore(defaults: defaults)
        XCTAssertTrue(again.isOn)
        XCTAssertEqual(again.settings.home, home)
        XCTAssertNotNil(again.detector.awaySince)
        XCTAssertTrue(again.update { $0.didArrive(at: Date().addingTimeInterval(3600)) })
    }

    func testATinyCircleIsMonitoredAtTheMinimum() {
        let suite = "HomeArrivalTests-\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        let store = HomeArrivalStore(defaults: defaults)
        store.setHome(HomePlace(latitude: 1, longitude: 2, radius: 20), current: nil)
        store.setEnabled(true, current: nil)
        XCTAssertEqual(store.zone?.radius, HomePlace.minRadius)
    }
}
