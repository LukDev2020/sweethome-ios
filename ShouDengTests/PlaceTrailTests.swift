import XCTest
import CoreLocation
@testable import ShouDeng

// The home map: the second place and the way since leaving a place (PlaceTrail.swift)

final class PlaceTrailTests: XCTestCase {

    private let home = HomePlace(latitude: 30.6598, longitude: 104.0633, radius: 150)
    private let work = HomePlace(latitude: 30.6780, longitude: 104.0850, radius: 150)
    private let t0 = Date(timeIntervalSince1970: 1_800_000_000)

    /// A point `north` metres north and `east` metres east of home
    private func fix(north: Double, east: Double = 0) -> CLLocation {
        let lat = home.latitude + north / 111_000
        let lon = home.longitude + east / (111_000 * cos(home.latitude * .pi / 180))
        return CLLocation(latitude: lat, longitude: lon)
    }

    private var places: [PlaceRef: HomePlace] { [.home: home, .second: work] }

    func testNoWayBeforeTheFirstPlace() {
        var r = PlaceTrailRecorder()
        XCTAssertFalse(r.noteFix(fix(north: 2000), at: t0, places: places))
        XCTAssertNil(r.trail, "never been at a place: nothing to draw from")
    }

    func testLeavingHomeStartsAWayFromHome() throws {
        var r = PlaceTrailRecorder()
        XCTAssertTrue(r.noteFix(fix(north: 20), at: t0, places: places))
        XCTAssertEqual(r.lastPlace, .home)
        // Inside the margin (150 + 100 m): not left yet
        XCTAssertFalse(r.noteFix(fix(north: 220), at: t0.addingTimeInterval(60), places: places))
        XCTAssertNil(r.trail)
        XCTAssertTrue(r.noteFix(fix(north: 400), at: t0.addingTimeInterval(120), places: places))
        let trail = try XCTUnwrap(r.trail)
        XCTAssertEqual(trail.from, .home)
        XCTAssertEqual(trail.leftAt, t0.addingTimeInterval(120))
        XCTAssertEqual(trail.points.count, 2, "home itself, then the fix")
        XCTAssertEqual(trail.points[0].latitude, home.latitude, accuracy: 1e-9)
        XCTAssertEqual(trail.travelled, 400, accuracy: 5)
    }

    func testPointsAreKeptOnlyWhenTheyMoveFarEnough() throws {
        var r = PlaceTrailRecorder()
        _ = r.noteFix(fix(north: 0), at: t0, places: places)
        _ = r.noteFix(fix(north: 400), at: t0.addingTimeInterval(60), places: places)
        XCTAssertFalse(r.noteFix(fix(north: 410), at: t0.addingTimeInterval(120), places: places), "10 m: jitter")
        XCTAssertTrue(r.noteFix(fix(north: 600), at: t0.addingTimeInterval(180), places: places))
        XCTAssertEqual(try XCTUnwrap(r.trail).points.count, 3)
        XCTAssertEqual(try XCTUnwrap(r.trail).travelled, 600, accuracy: 5)
    }

    func testArrivingAtAPlaceEndsTheWay() {
        var r = PlaceTrailRecorder()
        _ = r.noteFix(fix(north: 0), at: t0, places: places)
        _ = r.noteFix(fix(north: 800), at: t0.addingTimeInterval(60), places: places)
        XCTAssertNotNil(r.trail)
        XCTAssertTrue(r.noteFix(work.location, at: t0.addingTimeInterval(900), places: places))
        XCTAssertNil(r.trail)
        XCTAssertEqual(r.lastPlace, .second)
        // Leaving work draws the way from work
        _ = r.noteFix(fix(north: 800), at: t0.addingTimeInterval(4000), places: places)
        XCTAssertEqual(r.trail?.from, .second)
    }

    func testAWayOlderThanADayIsDropped() {
        var r = PlaceTrailRecorder()
        _ = r.noteFix(fix(north: 0), at: t0, places: places)
        _ = r.noteFix(fix(north: 800), at: t0, places: places)
        XCTAssertTrue(r.noteFix(fix(north: 1600), at: t0.addingTimeInterval(PlaceTrailRecorder.maxAge + 1), places: places))
        XCTAssertNil(r.trail)
        XCTAssertNil(r.lastPlace)
    }

    func testRemovingOrMovingThePlaceEndsItsWay() {
        var r = PlaceTrailRecorder()
        _ = r.noteFix(fix(north: 0), at: t0, places: places)
        _ = r.noteFix(fix(north: 800), at: t0, places: places)
        var moved = places
        moved[.home] = HomePlace(latitude: 30.70, longitude: 104.10)
        r.placesChanged(moved, before: places)
        XCTAssertNil(r.trail)
        XCTAssertNil(r.lastPlace)

        var r2 = PlaceTrailRecorder()
        _ = r2.noteFix(fix(north: 0), at: t0, places: places)
        _ = r2.noteFix(fix(north: 800), at: t0, places: places)
        r2.placesChanged([.home: home], before: places)   // only the second place removed
        XCTAssertNotNil(r2.trail, "a way from home stays")
    }

    func testThinningKeepsTheStartAndTheNewest() {
        let points = (0..<7).map { TrailPoint(latitude: Double($0), longitude: 0, at: t0) }
        let kept = PlaceTrailRecorder.thinned(points)
        XCTAssertEqual(kept.first, points.first)
        XCTAssertEqual(kept.last, points.last)
        XCTAssertEqual(kept.count, 4)
        let even = (0..<6).map { TrailPoint(latitude: Double($0), longitude: 0, at: t0) }
        XCTAssertEqual(PlaceTrailRecorder.thinned(even).last, even.last)
    }

    func testTheWayStaysWithinItsLimit() throws {
        var r = PlaceTrailRecorder()
        _ = r.noteFix(fix(north: 0), at: t0, places: places)
        for i in 1...(PlaceTrailRecorder.maxPoints + 50) {
            _ = r.noteFix(fix(north: 300 + Double(i) * 30), at: t0.addingTimeInterval(Double(i)), places: places)
        }
        let trail = try XCTUnwrap(r.trail)
        XCTAssertLessThanOrEqual(trail.points.count, PlaceTrailRecorder.maxPoints)
        XCTAssertEqual(trail.points[0].latitude, home.latitude, accuracy: 1e-9, "still starts at home")
    }

    // MARK: Store

    private func freshDefaults() -> UserDefaults {
        let name = "PlaceTrailTests-\(UUID().uuidString)"
        let d = UserDefaults(suiteName: name)!
        d.removePersistentDomain(forName: name)
        return d
    }

    func testTheStoreKeepsTheSecondPlaceAndTheWayAcrossLaunches() {
        let d = freshDefaults()
        let store = PlacesStore(defaults: d)
        XCTAssertTrue(store.mapShown)
        store.setSecond(SecondPlace(place: work, kind: .pickup, name: " 店 "), home: home)
        store.noteFix(fix(north: 0), at: t0, home: home)
        store.noteFix(fix(north: 800), at: t0.addingTimeInterval(60), home: home)
        store.setMapShown(false)

        let again = PlacesStore(defaults: d)
        XCTAssertEqual(again.second?.kind, .pickup)
        XCTAssertEqual(again.second?.displayName(), "店")
        XCTAssertEqual(again.trail?.from, .home)
        XCTAssertFalse(again.mapShown)

        again.reset()
        let afterSignOut = PlacesStore(defaults: d)
        XCTAssertNil(afterSignOut.second)
        XCTAssertNil(afterSignOut.trail)
        XCTAssertTrue(afterSignOut.mapShown)
    }

    func testRemovingTheSecondPlaceEndsAWayFromIt() {
        let store = PlacesStore(defaults: freshDefaults())
        store.setSecond(SecondPlace(place: work), home: home)
        store.noteFix(work.location, at: t0, home: home)
        store.noteFix(fix(north: 0, east: 300), at: t0.addingTimeInterval(60), home: nil)
        XCTAssertEqual(store.trail?.from, .second)
        store.setSecond(nil, home: home)
        XCTAssertNil(store.trail)
    }

    func testANamelessPlaceUsesItsKindsName() {
        XCTAssertEqual(SecondPlace(place: work, kind: .school, name: "  ").displayName(),
                       LanguageManager.shared.localized("places.kind.school"))
    }

    func testOldHomeArrivalSettingsStillLoad() throws {
        // Build 78 wrote these: unchanged by the home map
        let json = #"{"enabled":true,"home":{"latitude":30.6,"longitude":104.0,"radius":150}}"#
        let settings = try JSONDecoder().decode(HomeArrivalSettings.self, from: Data(json.utf8))
        XCTAssertEqual(settings.home?.radius, 150)
    }
}
