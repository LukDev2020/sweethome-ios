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
        XCTAssertFalse(d.noteFix(fix(30), home: home, at: at(20)), "one fix inside: wait for a second")
        XCTAssertTrue(d.noteFix(fix(40), home: home, at: at(21)))
    }

    func testTheSecondFixInsideMustComeAtLeast30SecondsLater() {
        var d = HomeArrivalDetector()
        d.didLeave(at: at(0))
        XCTAssertFalse(d.noteFix(fix(10), home: home, at: at(20)))
        XCTAssertFalse(d.noteFix(fix(10), home: home, at: at(20).addingTimeInterval(10)))
        XCTAssertTrue(d.noteFix(fix(10), home: home, at: at(20).addingTimeInterval(30)))
    }

    func testRidingPastHomeIsNotAnArrival() {
        var d = HomeArrivalDetector()
        d.didLeave(at: at(0))
        // Stopped at the lights in front of home, then rode on: the two never pair up
        XCTAssertFalse(d.noteFix(fix(20), home: home, at: at(20)))
        XCTAssertFalse(d.noteFix(fix(60), home: home, at: at(21), moving: true))
        XCTAssertNil(d.insideSince)
        XCTAssertFalse(d.noteFix(fix(20), home: home, at: at(22)))
        XCTAssertNotNil(d.awaySince, "still away")
        // A fix out of the circle in between starts the pair over too
        XCTAssertFalse(d.noteFix(fix(200), home: home, at: at(23)))
        XCTAssertFalse(d.noteFix(fix(20), home: home, at: at(24)))
        XCTAssertTrue(d.noteFix(fix(20), home: home, at: at(25)))
    }

    func testARegionEntryCountsByItself() {
        var d = HomeArrivalDetector()
        d.didLeave(at: at(0))
        XCTAssertFalse(d.noteFix(fix(20), home: home, at: at(20)))
        XCTAssertTrue(d.didArrive(at: at(20)))
        XCTAssertNil(d.insideSince)
    }

    func testAHeldArrivalIsKeptForLater() {
        var d = HomeArrivalDetector()
        d.didLeave(at: at(0))
        // On shift / sharing paused: inside fixes change nothing
        XCTAssertFalse(d.noteFix(fix(20), home: home, at: at(20), mayArrive: false))
        XCTAssertFalse(d.noteFix(fix(20), home: home, at: at(21), mayArrive: false))
        XCTAssertEqual(d.awaySince, at(0))
        XCTAssertNil(d.insideSince)
        // …and away fixes still count as away
        var e = HomeArrivalDetector()
        XCTAssertFalse(e.noteFix(fix(2_000), home: home, at: at(0), mayArrive: false))
        XCTAssertEqual(e.awaySince, at(0))
        // The hold ends at home: the arrival is still there
        XCTAssertTrue(d.didArrive(at: at(60)))
    }

    func testFreshFixRules() {
        let now = at(0)
        let good = CLLocation(coordinate: home.coordinate, altitude: 0, horizontalAccuracy: 30,
                              verticalAccuracy: -1, timestamp: now.addingTimeInterval(-60))
        let old = CLLocation(coordinate: home.coordinate, altitude: 0, horizontalAccuracy: 30,
                             verticalAccuracy: -1, timestamp: now.addingTimeInterval(-180))
        let rough = CLLocation(coordinate: home.coordinate, altitude: 0, horizontalAccuracy: 400,
                               verticalAccuracy: -1, timestamp: now)
        XCTAssertTrue(HomeArrivalDetector.isFresh(good, maxAccuracy: 150, now: now))
        XCTAssertFalse(HomeArrivalDetector.isFresh(old, maxAccuracy: 150, now: now), "older than 2 min")
        XCTAssertFalse(HomeArrivalDetector.isFresh(rough, maxAccuracy: 150, now: now))
    }

    func testAnExitWithAGoodFixAtHomeIsIgnored() {
        let now = at(0)
        func located(_ meters: Double, accuracy: Double, age: TimeInterval) -> CLLocation {
            CLLocation(coordinate: fix(meters).coordinate, altitude: 0, horizontalAccuracy: accuracy,
                       verticalAccuracy: -1, timestamp: now.addingTimeInterval(-age))
        }
        XCTAssertTrue(HomeArrivalDetector.exitIsSpurious(fix: located(180, accuracy: 50, age: 10), home: home, now: now))
        XCTAssertFalse(HomeArrivalDetector.exitIsSpurious(fix: located(600, accuracy: 50, age: 10), home: home, now: now))
        XCTAssertFalse(HomeArrivalDetector.exitIsSpurious(fix: located(50, accuracy: 150, age: 10), home: home, now: now),
                       "too rough to overrule iOS")
        XCTAssertFalse(HomeArrivalDetector.exitIsSpurious(fix: located(50, accuracy: 50, age: 600), home: home, now: now),
                       "too old to overrule iOS")
        XCTAssertFalse(HomeArrivalDetector.exitIsSpurious(fix: nil, home: home, now: now))
    }

    func testAnOlderSavedDetectorStillLoads() throws {
        let old = #"{"awaySince":800000000}"#.data(using: .utf8)!
        let d = try JSONDecoder().decode(HomeArrivalDetector.self, from: old)
        XCTAssertNotNil(d.awaySince)
        XCTAssertNil(d.insideSince)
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

    func testStoreReloadsWhatWasSavedMeanwhile() {
        let suite = "HomeArrivalTests-\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }

        // Read before the first unlock: nothing there yet
        let store = HomeArrivalStore(defaults: defaults)
        XCTAssertFalse(store.isOn)
        // What the phone really has (another store writes it, as it was before the reboot)
        let saved = HomeArrivalStore(defaults: defaults)
        saved.setHome(home, current: fix(3_000))
        saved.setEnabled(true, current: fix(3_000))
        saved.noteSent(at: at(5))

        store.reload()
        XCTAssertTrue(store.isOn)
        XCTAssertEqual(store.settings.home, home)
        XCTAssertEqual(store.lastSentAt, at(5))
        XCTAssertNotNil(store.detector.awaySince)
    }

    func testSignOutResetClearsEverything() {
        let suite = "HomeArrivalTests-\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        let store = HomeArrivalStore(defaults: defaults)
        store.setHome(home, current: fix(3_000))
        store.setEnabled(true, current: fix(3_000))
        store.noteSent(at: at(1))
        store.setPending(PendingHomeArrival(arrivedAt: at(2)))
        store.reset()
        XCTAssertFalse(store.isOn)
        XCTAssertNil(store.lastSentAt)
        XCTAssertNil(store.pending)
        XCTAssertEqual(store.detector, HomeArrivalDetector())
        for key in [HomeArrivalStore.settingsKey, HomeArrivalStore.detectorKey,
                    HomeArrivalStore.lastSentKey, HomeArrivalStore.pendingKey] {
            XCTAssertNil(defaults.object(forKey: key), key)
        }
        let again = HomeArrivalStore(defaults: defaults)
        XCTAssertFalse(again.isOn)
        XCTAssertNil(again.settings.home)
    }

    func testAPendingArrivalSurvivesARelaunch() {
        let suite = "HomeArrivalTests-\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        let arrival = PendingHomeArrival(arrivedAt: at(3))
        HomeArrivalStore(defaults: defaults).setPending(arrival)
        let again = HomeArrivalStore(defaults: defaults)
        XCTAssertEqual(again.pending, arrival)
        again.setPending(nil)
        XCTAssertNil(HomeArrivalStore(defaults: defaults).pending)
    }

    func testAnUnsentBackupIsRememberedUntilSentOrSignedOut() {
        let suite = "HomeArrivalTests-\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        let store = HomeArrivalStore(defaults: defaults)
        XCTAssertFalse(store.backupUnsent)
        // Home removed offline: the next launch must send the removal, not restore
        store.setHome(nil, current: nil)
        store.setBackupUnsent(true)
        XCTAssertTrue(HomeArrivalStore(defaults: defaults).backupUnsent)
        store.setBackupUnsent(false)
        XCTAssertFalse(HomeArrivalStore(defaults: defaults).backupUnsent)
        store.setBackupUnsent(true)
        store.inFlight.insert("abc")
        store.reset()
        XCTAssertFalse(store.backupUnsent)
        XCTAssertTrue(store.inFlight.isEmpty)
        XCTAssertNil(defaults.object(forKey: HomeArrivalStore.backupUnsentKey))
    }

    func testRestoringTheBackupSetsHomeAndSwitch() {
        let suite = "HomeArrivalTests-\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        let store = HomeArrivalStore(defaults: defaults)
        store.restore(home: HomePlace(latitude: home.latitude, longitude: home.longitude, radius: 200, label: nil),
                      enabled: true, current: nil)
        XCTAssertTrue(store.isOn)
        XCTAssertNil(store.settings.home?.label, "worded at display time")
        XCTAssertTrue(HomeArrivalStore(defaults: defaults).isOn)
    }

    // MARK: Request

    func testAHomeArrivalSendsNoPositionButAnIdAndTime() throws {
        let arrival = PendingHomeArrival(clientId: "abc-123", arrivedAt: Date(timeIntervalSince1970: 1_800_000_000))
        let data = try JSONEncoder().encode(arrival.request(placeName: "Home"))
        let json = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        XCTAssertNil(json["latitude"])
        XCTAssertNil(json["longitude"])
        XCTAssertEqual(json["kind"] as? String, "home")
        XCTAssertEqual(json["clientId"] as? String, "abc-123")
        XCTAssertEqual(json["arrivedAt"] as? String, "2027-01-15T08:00:00Z")
    }

    func testEachArrivalGetsItsOwnValidClientId() {
        let a = PendingHomeArrival(arrivedAt: at(0)), b = PendingHomeArrival(arrivedAt: at(0))
        XCTAssertNotEqual(a.clientId, b.clientId)
        let allowed = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "-"))
        XCTAssertTrue((1...64).contains(a.clientId.count))
        XCTAssertTrue(a.clientId.unicodeScalars.allSatisfy { allowed.contains($0) })
    }

    func testAnOlderServerAnswerStillDecodes() throws {
        let old = try JSONDecoder().decode(ArrivalReportResponse.self,
                                           from: #"{"success":true,"reportId":"r1"}"#.data(using: .utf8)!)
        XCTAssertNil(old.notified)
        let new = try JSONDecoder().decode(ArrivalReportResponse.self,
                                           from: #"{"success":true,"reportId":"r1","guardians":2,"notified":0}"#.data(using: .utf8)!)
        XCTAssertEqual(new.guardians, 2)
        XCTAssertEqual(new.notified, 0)
    }

    func testTheHomeBackupDecodesEmptyAndSet() throws {
        let none = try JSONDecoder().decode(HomeBackupResponse.self, from: #"{"home":null}"#.data(using: .utf8)!)
        XCTAssertNil(none.home)
        let some = try JSONDecoder().decode(HomeBackupResponse.self, from: #"""
            {"home":{"latitude":30.6,"longitude":104.1,"radius":150,"enabled":true,"updatedAt":"2026-12-08T10:00:00Z"}}
            """#.data(using: .utf8)!)
        XCTAssertEqual(some.home?.radius, 150)
        XCTAssertEqual(some.home?.enabled, true)
    }

    // MARK: Regions

    func testAMovedOrResizedHomeIsMonitoredAgain() {
        let zone = SafeZone(id: HomeArrivalStore.zoneId, name: "Home", latitude: home.latitude, longitude: home.longitude,
                            radius: 150, isAutoSuggested: false, visitFrequency: 0, typicalHours: nil)
        let same = CLCircularRegion(center: home.coordinate, radius: 150, identifier: "safezone:home-arrival")
        let moved = CLCircularRegion(center: fix(300).coordinate, radius: 150, identifier: "safezone:home-arrival")
        let bigger = CLCircularRegion(center: home.coordinate, radius: 300, identifier: "safezone:home-arrival")
        XCTAssertFalse(AdaptiveLocationManager.needsMonitoring(zone, current: same))
        XCTAssertTrue(AdaptiveLocationManager.needsMonitoring(zone, current: moved))
        XCTAssertTrue(AdaptiveLocationManager.needsMonitoring(zone, current: bigger))
        XCTAssertTrue(AdaptiveLocationManager.needsMonitoring(zone, current: nil))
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
