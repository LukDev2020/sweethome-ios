import XCTest
import CoreLocation
@testable import ShouDeng

/// WGS-84 ↔ GCJ-02 for drawing on Apple Maps in mainland China (ChinaCoordinates).
final class ChinaCoordinatesTests: XCTestCase {

    private func c(_ lat: Double, _ lon: Double) -> CLLocationCoordinate2D {
        CLLocationCoordinate2D(latitude: lat, longitude: lon)
    }

    private func meters(_ a: CLLocationCoordinate2D, _ b: CLLocationCoordinate2D) -> Double {
        CLLocation(latitude: a.latitude, longitude: a.longitude)
            .distance(from: CLLocation(latitude: b.latitude, longitude: b.longitude))
    }

    // MARK: - Where it applies

    func testMainlandCitiesUseGCJ02() {
        for (name, lat, lon) in [("Shanghai Bund", 31.2400, 121.4900), ("Beijing", 39.9087, 116.3975),
                                 ("Shenzhen Futian", 22.5431, 114.0579), ("Shekou", 22.4800, 113.9100),
                                 ("Zhuhai Hengqin", 22.1200, 113.5200), ("Urumqi", 43.8256, 87.6168),
                                 ("Lhasa", 29.6500, 91.1000), ("Sanya", 18.2500, 109.5000),
                                 ("Harbin", 45.7500, 126.6500), ("Xiamen", 24.4798, 118.0894)] {
            XCTAssertTrue(ChinaCoordinates.usesGCJ02(c(lat, lon)), name)
        }
    }

    func testHongKongMacauTaiwanAndAbroadStayWGS84() {
        for (name, lat, lon) in [("HK Central", 22.2800, 114.1600), ("HK airport", 22.3080, 113.9185),
                                 ("Tuen Mun", 22.3910, 113.9770), ("Sai Kung", 22.3810, 114.2700),
                                 ("Lok Ma Chau (HK side)", 22.5080, 114.0700),
                                 ("Macau peninsula", 22.1987, 113.5439), ("Taipa", 22.1560, 113.5560),
                                 ("Taipei", 25.0330, 121.5654), ("Kaohsiung", 22.6273, 120.3014),
                                 ("Toronto", 43.6500, -79.3800), ("Vancouver", 49.2827, -123.1207),
                                 ("Tokyo", 35.6762, 139.6503), ("Seoul", 37.5665, 126.9780),
                                 ("Ulaanbaatar", 47.8864, 106.9057), ("Hanoi", 21.0278, 105.8342),
                                 ("Null Island", 0, 0)] {
            XCTAssertFalse(ChinaCoordinates.usesGCJ02(c(lat, lon)), name)
            XCTAssertEqual(ChinaCoordinates.wgs84ToGCJ02(c(lat, lon)).latitude, lat, name)
            XCTAssertEqual(ChinaCoordinates.wgs84ToGCJ02(c(lat, lon)).longitude, lon, name)
        }
    }

    func testInvalidCoordinatesAreLeftAlone() {
        XCTAssertFalse(ChinaCoordinates.usesGCJ02(latitude: .nan, longitude: 121.49))
        XCTAssertFalse(ChinaCoordinates.usesGCJ02(latitude: 31.24, longitude: .infinity))
    }

    // MARK: - Known offsets

    /// The audit measured ~480 m at the Bund and ~556 m at Tiananmen between the
    /// phone's fix and Apple Maps' drawing; the transform must move points by that much.
    func testBundIsMovedAbout480Metres() {
        let wgs = c(31.2400, 121.4900)
        let gcj = ChinaCoordinates.wgs84ToGCJ02(wgs)
        XCTAssertEqual(gcj.latitude, 31.2380155, accuracy: 1e-6)
        XCTAssertEqual(gcj.longitude, 121.4944680, accuracy: 1e-6)
        XCTAssertEqual(meters(wgs, gcj), 479, accuracy: 5)
    }

    func testTiananmenIsMovedAbout556Metres() {
        let wgs = c(39.9087, 116.3975)
        let gcj = ChinaCoordinates.wgs84ToGCJ02(wgs)
        XCTAssertEqual(gcj.latitude, 39.9101035, accuracy: 1e-6)
        XCTAssertEqual(gcj.longitude, 116.4037436, accuracy: 1e-6)
        XCTAssertEqual(meters(wgs, gcj), 556, accuracy: 5)
    }

    func testOffsetStaysInTheKnownRangeAcrossTheMainland() {
        for lat in stride(from: 22.0, through: 45.0, by: 1.5) {
            for lon in stride(from: 100.0, through: 125.0, by: 2.5) {
                let wgs = c(lat, lon)
                guard ChinaCoordinates.usesGCJ02(wgs) else { continue }
                let d = meters(wgs, ChinaCoordinates.wgs84ToGCJ02(wgs))
                XCTAssertGreaterThan(d, 50, "\(lat),\(lon)")
                XCTAssertLessThan(d, 800, "\(lat),\(lon)")
            }
        }
    }

    // MARK: - Inverse

    func testGCJ02BackToWGS84IsWithinAMetre() {
        for (lat, lon) in [(31.2400, 121.4900), (39.9087, 116.3975), (22.5431, 114.0579), (30.5728, 104.0668)] {
            let wgs = c(lat, lon)
            let back = ChinaCoordinates.gcj02ToWGS84(ChinaCoordinates.wgs84ToGCJ02(wgs))
            XCTAssertLessThan(meters(wgs, back), 0.5, "\(lat),\(lon)")
        }
    }

    func testInverseOutsideChinaIsIdentity() {
        let toronto = c(43.65, -79.38)
        XCTAssertEqual(ChinaCoordinates.gcj02ToWGS84(toronto).latitude, 43.65)
        XCTAssertEqual(ChinaCoordinates.gcj02ToWGS84(toronto).longitude, -79.38)
    }

    // MARK: - Display layer

    func testDisplayHelpersFollowTheSwitch() {
        let bund = c(31.2400, 121.4900)
        XCTAssertGreaterThan(meters(bund, ChinaCoordinates.toMap(bund, enabled: true)), 400)
        XCTAssertEqual(ChinaCoordinates.toMap(bund, enabled: false).latitude, bund.latitude)
        XCTAssertEqual(ChinaCoordinates.fromMap(bund, enabled: false).longitude, bund.longitude)
        let line = [bund, c(31.2410, 121.4910)]
        XCTAssertEqual(ChinaCoordinates.toMap(line, enabled: false).map(\.latitude), line.map(\.latitude))
        XCTAssertEqual(ChinaCoordinates.toMap(line, enabled: true).count, 2)
    }

    func testSwitchDefaultsToOnAndCanBeTurnedOff() {
        let defaults = UserDefaults.standard
        let saved = defaults.object(forKey: ChinaCoordinates.defaultsKey)
        defer { defaults.set(saved, forKey: ChinaCoordinates.defaultsKey) }

        defaults.removeObject(forKey: ChinaCoordinates.defaultsKey)
        XCTAssertTrue(ChinaCoordinates.isEnabled)
        let bund = c(31.2400, 121.4900)
        XCTAssertGreaterThan(meters(bund, bund.onMap), 400)

        defaults.set(false, forKey: ChinaCoordinates.defaultsKey)
        XCTAssertFalse(ChinaCoordinates.isEnabled)
        XCTAssertEqual(bund.onMap.latitude, bund.latitude)
        XCTAssertEqual([bund].onMap.first?.longitude, bund.longitude)
    }

    /// A MapKit result next to the phone's own fix: converting it back gives the
    /// real distance, not the ~500 m datum error.
    func testDistanceBetweenAMapKitPlaceAndTheFixUsesOneDatum() {
        let me = c(31.2400, 121.4900)
        let placeOnMap = ChinaCoordinates.wgs84ToGCJ02(c(31.2409, 121.4900)) // 100 m north, as MapKit returns it
        XCTAssertGreaterThan(meters(me, placeOnMap), 350)                      // naive: wrong
        XCTAssertEqual(meters(me, ChinaCoordinates.fromMap(placeOnMap, enabled: true)), 100, accuracy: 1)
    }

    // MARK: - SOS shared destination contract (POST /v1/sos/route)

    /// The destination goes out in map space (GCJ-02 in mainland China), unconverted:
    /// shipped guardian apps (1.0 build 69) draw latitude/longitude as-is on Apple Maps.
    /// If this ever sends WGS-84, their "heading to" marker moves ~500 m in China.
    func testSOSRouteRequestSendsTheMapKitCoordinateUnchanged() throws {
        let onMap = ChinaCoordinates.wgs84ToGCJ02(c(31.2400, 121.4900)) // as MapKit returns it at the Bund
        let req = SOSRouteRequest(name: "Hospital", mapCoordinate: onMap, mode: "walking")
        XCTAssertEqual(req.latitude, onMap.latitude)
        XCTAssertEqual(req.longitude, onMap.longitude)

        let json = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(req)) as? [String: Any])
        XCTAssertEqual(Set(json.keys), ["name", "latitude", "longitude", "mode"])  // the keys 1.0 guardians read
        XCTAssertEqual(json["latitude"] as? Double, onMap.latitude)
        XCTAssertEqual(json["longitude"] as? Double, onMap.longitude)
    }

    /// What the guardian receives back draws on the same spot the person picked.
    func testSOSSharedRouteRoundTripsInMapSpace() throws {
        let onMap = ChinaCoordinates.wgs84ToGCJ02(c(39.9087, 116.3975))
        let data = try JSONEncoder().encode(SOSRouteRequest(name: "Police", mapCoordinate: onMap, mode: "driving"))
        let route = try JSONDecoder().decode(SOSSharedRoute.self, from: data)
        XCTAssertEqual(route.latitude, onMap.latitude)
        XCTAssertEqual(route.longitude, onMap.longitude)
    }
}
