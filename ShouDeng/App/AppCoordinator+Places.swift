import Foundation
import CoreLocation

// MARK: - Home map: second place and the way since leaving (PlaceTrail.swift)

extension AppCoordinator {

    /// Home (from the home-arrival setting, on or off) and the second place
    var mapPlaces: [PlaceRef: HomePlace] {
        PlacesStore.places(home: homeArrival.settings.home, second: places.second)
    }

    /// Where the phone is, for the map's words and directions. Explore Mode: where the
    /// way ends (the persona's position never moves).
    var placesHere: CLLocation? {
        if isDemo, let last = places.trail?.points.last { return last.location }
        return currentHomeArrivalFix ?? locationManager.bestAvailableLocation
    }

    func setSecondPlace(_ place: SecondPlace?) {
        places.setSecond(place, home: homeArrival.settings.home)
    }

    #if DEBUG
    /// Launch argument `-placesSampleTrail` in Explore Mode: a pick-up point ~1.5 km
    /// north-east of home and the way walked there and back towards home, left 35 min
    /// ago. Explore positions are the persona's, so the simulator can't walk one.
    func seedSamplePlacesForDebug(now: Date = Date()) {
        guard isDemo, ProcessInfo.processInfo.arguments.contains("-placesSampleTrail"),
              let home = homeArrival.settings.home else { return }
        func at(_ north: Double, _ east: Double) -> CLLocationCoordinate2D {
            CLLocationCoordinate2D(latitude: home.latitude + north / 111_000,
                                   longitude: home.longitude + east / (111_000 * cos(home.latitude * .pi / 180)))
        }
        let pickup = at(1100, 1050)
        let second = SecondPlace(place: HomePlace(latitude: pickup.latitude, longitude: pickup.longitude), kind: .pickup, name: nil)
        let legs: [(Double, Double)] = [(0, 0), (260, 40), (420, 300), (610, 360), (700, 620), (930, 700), (1020, 900),
                                        (1240, 1180), (1480, 1300), (1600, 1520)]
        let leftAt = now.addingTimeInterval(-35 * 60)
        let points = legs.enumerated().map { i, p in
            TrailPoint(at(p.0, p.1), at: leftAt.addingTimeInterval(Double(i) * 210))
        }
        var recorder = PlaceTrailRecorder()
        recorder.lastPlace = .home
        recorder.trail = DepartureTrail(from: .home, leftAt: leftAt, points: points)
        places.replaceForDebug(second: second, recorder: recorder)
    }
    #endif

    /// Every position report: extends the way since the last place. Only on the looked-
    /// after side, never while sharing is paused, and only fixes good enough to draw.
    func placeFixReported(_ location: Location) {
        guard isProtectedSide, !isTrackingPaused else { return }
        guard location.accuracy >= 0, location.accuracy <= 100 else { return }
        let fix = CLLocation(latitude: location.latitude, longitude: location.longitude)
        places.noteFix(fix, at: location.timestamp, home: homeArrival.settings.home)
    }
}
