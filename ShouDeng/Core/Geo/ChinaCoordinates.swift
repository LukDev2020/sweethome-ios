import Foundation
import CoreLocation

// MARK: - China map coordinates (WGS-84 ↔ GCJ-02)
//
// CoreLocation and our backend use WGS-84. Inside mainland China, Apple Maps draws
// AutoNavi data in GCJ-02 ("Mars coordinates"), and MapKit search / directions
// return GCJ-02 too. A WGS-84 point drawn there lands about 100-700 m from where
// it should be (≈480 m at the Bund). The blue dot is fine: MapKit shifts it itself.
//
// Rules:
// - Storage, the API, the diagnostic log and CLGeocoder stay WGS-84.
// - `onMap` (WGS-84 → map) only where one of our coordinates is drawn on a MapKit
//   map, used as a camera centre, or handed to MapKit search/directions.
// - `fromMap` (map → WGS-84) where a MapKit result is compared with CoreLocation
//   (distances) or stored.
// - Never convert a MapKit-made value (MKMapItem, MKRoute.polyline, camera region)
//   with `onMap`: it is already in map space. Converting twice doubles the error.
// - Outside mainland China (and in Hong Kong, Macau and Taiwan) both are identity.
//
// `geo.gcj02Display` (UserDefaults, default on) turns the correction off for a
// field comparison: `-geo.gcj02Display NO` as a launch argument.

enum ChinaCoordinates {

    static let defaultsKey = "geo.gcj02Display"

    /// The correction is on unless `geo.gcj02Display` is set to false.
    static var isEnabled: Bool {
        UserDefaults.standard.object(forKey: defaultsKey) as? Bool ?? true
    }

    // MARK: - Where GCJ-02 applies

    private struct Box {
        let minLat, maxLat, minLon, maxLon: Double
        func contains(_ lat: Double, _ lon: Double) -> Bool {
            lat >= minLat && lat <= maxLat && lon >= minLon && lon <= maxLon
        }
    }

    /// Rough mainland outline as boxes (the usual "isInChina" table)
    private static let included: [Box] = [
        Box(minLat: 42.889900, maxLat: 49.220400, minLon: 79.446200, maxLon: 96.330000),
        Box(minLat: 39.374200, maxLat: 54.141500, minLon: 109.687200, maxLon: 135.000200),
        Box(minLat: 29.529700, maxLat: 42.889900, minLon: 73.124600, maxLon: 124.143255),
        Box(minLat: 26.718600, maxLat: 29.529700, minLon: 82.968400, maxLon: 97.035200),
        Box(minLat: 20.414096, maxLat: 29.529700, minLon: 97.025300, maxLon: 124.367395),
        Box(minLat: 17.871542, maxLat: 20.414096, minLon: 107.975793, maxLon: 111.744104),
    ]

    /// Parts of those boxes that are not mainland China
    private static let excluded: [Box] = [
        Box(minLat: 21.785006, maxLat: 25.398623, minLon: 119.921265, maxLon: 122.497559), // Taiwan
        Box(minLat: 20.098800, maxLat: 22.284000, minLon: 101.865200, maxLon: 106.665000), // Laos / Vietnam
        Box(minLat: 20.487800, maxLat: 21.542200, minLon: 106.452500, maxLon: 108.051000), // Vietnam
        Box(minLat: 50.325700, maxLat: 55.817500, minLon: 109.032300, maxLon: 119.127000), // Mongolia / Russia
        Box(minLat: 49.557400, maxLat: 55.817500, minLon: 127.456800, maxLon: 137.022700), // Russia
        Box(minLat: 42.569200, maxLat: 44.892200, minLon: 131.266200, maxLon: 137.022700), // Russia
        Box(minLat: 22.185000, maxLat: 22.217000, minLon: 113.528000, maxLon: 113.560000), // Macau peninsula
        Box(minLat: 22.110000, maxLat: 22.170000, minLon: 113.548000, maxLon: 113.600000), // Taipa, Cotai, Coloane
    ]

    /// Hong Kong, following the Shenzhen River, the middle of Deep Bay and Mirs Bay
    /// west of the Dapeng peninsula (lat, lon). Approximate: a strip of a few hundred
    /// metres along the border (and Tung Ping Chau) can be misjudged.
    private static let hongKong: [(Double, Double)] = [
        (22.400, 113.830), (22.455, 113.905), (22.495, 114.000), (22.510, 114.035),
        (22.515, 114.075), (22.530, 114.115), (22.545, 114.160), (22.545, 114.225),
        (22.565, 114.300), (22.520, 114.400), (22.420, 114.470), (22.130, 114.500),
        (22.130, 113.830),
    ]

    /// True where Apple Maps uses GCJ-02: mainland China, not Hong Kong, Macau or Taiwan.
    static func usesGCJ02(latitude lat: Double, longitude lon: Double) -> Bool {
        guard lat.isFinite, lon.isFinite,
              lat >= 17.8, lat <= 55.9, lon >= 73.0, lon <= 135.1 else { return false }
        guard included.contains(where: { $0.contains(lat, lon) }),
              !excluded.contains(where: { $0.contains(lat, lon) }) else { return false }
        return !inPolygon(lat, lon, hongKong)
    }

    static func usesGCJ02(_ c: CLLocationCoordinate2D) -> Bool {
        usesGCJ02(latitude: c.latitude, longitude: c.longitude)
    }

    private static func inPolygon(_ lat: Double, _ lon: Double, _ poly: [(Double, Double)]) -> Bool {
        var inside = false
        var j = poly.count - 1
        for i in poly.indices {
            let (yi, xi) = poly[i], (yj, xj) = poly[j]
            if (yi > lat) != (yj > lat), lon < (xj - xi) * (lat - yi) / (yj - yi) + xi {
                inside.toggle()
            }
            j = i
        }
        return inside
    }

    // MARK: - Transform

    private static let a = 6378245.0
    private static let ee = 0.00669342162296594323

    /// GCJ-02 minus WGS-84 at a WGS-84 point (degrees)
    private static func delta(_ lat: Double, _ lon: Double) -> (dLat: Double, dLon: Double) {
        let x = lon - 105.0, y = lat - 35.0
        var dLat = -100.0 + 2.0 * x + 3.0 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * sqrt(abs(x))
        dLat += (20.0 * sin(6.0 * x * .pi) + 20.0 * sin(2.0 * x * .pi)) * 2.0 / 3.0
        dLat += (20.0 * sin(y * .pi) + 40.0 * sin(y / 3.0 * .pi)) * 2.0 / 3.0
        dLat += (160.0 * sin(y / 12.0 * .pi) + 320.0 * sin(y * .pi / 30.0)) * 2.0 / 3.0
        var dLon = 300.0 + x + 2.0 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * sqrt(abs(x))
        dLon += (20.0 * sin(6.0 * x * .pi) + 20.0 * sin(2.0 * x * .pi)) * 2.0 / 3.0
        dLon += (20.0 * sin(x * .pi) + 40.0 * sin(x / 3.0 * .pi)) * 2.0 / 3.0
        dLon += (150.0 * sin(x / 12.0 * .pi) + 300.0 * sin(x / 30.0 * .pi)) * 2.0 / 3.0
        let radLat = lat / 180.0 * .pi
        let magic = 1 - ee * sin(radLat) * sin(radLat)
        let sqrtMagic = sqrt(magic)
        dLat = (dLat * 180.0) / ((a * (1 - ee)) / (magic * sqrtMagic) * .pi)
        dLon = (dLon * 180.0) / (a / sqrtMagic * cos(radLat) * .pi)
        return (dLat, dLon)
    }

    /// WGS-84 → GCJ-02 inside mainland China; unchanged elsewhere.
    static func wgs84ToGCJ02(_ c: CLLocationCoordinate2D) -> CLLocationCoordinate2D {
        guard usesGCJ02(c) else { return c }
        let d = delta(c.latitude, c.longitude)
        return CLLocationCoordinate2D(latitude: c.latitude + d.dLat, longitude: c.longitude + d.dLon)
    }

    /// GCJ-02 → WGS-84 (iterated, well under a metre) inside mainland China; unchanged elsewhere.
    static func gcj02ToWGS84(_ c: CLLocationCoordinate2D) -> CLLocationCoordinate2D {
        guard usesGCJ02(c) else { return c }
        var lat = c.latitude, lon = c.longitude
        for _ in 0..<6 {
            let d = delta(lat, lon)
            let errLat = lat + d.dLat - c.latitude, errLon = lon + d.dLon - c.longitude
            lat -= errLat
            lon -= errLon
            if abs(errLat) < 1e-9 && abs(errLon) < 1e-9 { break }
        }
        return CLLocationCoordinate2D(latitude: lat, longitude: lon)
    }

    // MARK: - Display layer

    /// One of our (WGS-84) coordinates, where Apple Maps will draw it.
    static func toMap(_ c: CLLocationCoordinate2D, enabled: Bool = isEnabled) -> CLLocationCoordinate2D {
        enabled ? wgs84ToGCJ02(c) : c
    }

    /// A MapKit (map-space) coordinate, back in WGS-84 for CoreLocation maths.
    static func fromMap(_ c: CLLocationCoordinate2D, enabled: Bool = isEnabled) -> CLLocationCoordinate2D {
        enabled ? gcj02ToWGS84(c) : c
    }

    static func toMap(_ cs: [CLLocationCoordinate2D], enabled: Bool = isEnabled) -> [CLLocationCoordinate2D] {
        enabled ? cs.map(wgs84ToGCJ02) : cs
    }
}

extension CLLocationCoordinate2D {
    /// This WGS-84 coordinate in map space (GCJ-02 in mainland China). Draw sites only.
    var onMap: CLLocationCoordinate2D { ChinaCoordinates.toMap(self) }
    /// This MapKit coordinate back in WGS-84.
    var fromMap: CLLocationCoordinate2D { ChinaCoordinates.fromMap(self) }
}

extension Array where Element == CLLocationCoordinate2D {
    /// A WGS-84 line in map space. Draw sites only.
    var onMap: [CLLocationCoordinate2D] { ChinaCoordinates.toMap(self) }
}
