import Foundation
import CoreLocation

// MARK: - Home map: second place and the way since leaving (PlaceTrail.swift)

extension AppCoordinator {

    /// Home (from the home-arrival setting, on or off), the second place, the next stop
    var mapPlaces: [PlaceRef: HomePlace] {
        PlacesStore.places(home: homeArrival.settings.home, second: places.second, next: places.next)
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

    func setNextStop(_ stop: NextStop?) {
        places.setNext(stop, home: homeArrival.settings.home)
    }

    /// "Go and record": the next stop becomes this place, a trip is recorded towards it,
    /// and (when chosen) the family / the crew are told where and when. Explore Mode
    /// records nothing and sends nothing: only the stop is set.
    /// Returns false when the trip could not be started (the stop is still set).
    @discardableResult
    func startTrip(to stop: NextStop, mode: PlacesRouteMode, eta: Date?, tellFamily: Bool, tellCrew: Bool) async -> Bool {
        setNextStop(stop)
        guard !isDemo else { return true }
        let plan = TripStartBody(
            destination: .init(name: stop.name, address: stop.address, latitude: stop.latitude, longitude: stop.longitude),
            eta: eta.map { ISO8601DateFormatter().string(from: $0) },
            mode: mode.rawValue,
            shareWithGuardians: tellFamily,
            shareWithCrew: tellCrew && isOnShift)
        do {
            try await tripRecordingService.startRecording(plan: plan)
        } catch {
            #if DEBUG
            print("[Places] trip start failed:", error)
            #endif
            return false
        }
        places.setNextTrip(tripRecordingService.currentTripId)
        return tripRecordingService.isRecording
    }

    /// Inside the next stop: tell the server once, so a shared trip says "arrived"
    private func nextStopReached(_ stop: NextStop) {
        guard !isDemo, let tripId = stop.tripId, !tripId.hasPrefix("local-") else { return }
        Task {
            do {
                let _: EmptyBody = try await apiClient.post("/v1/trip/\(tripId)/arrived", body: EmptyBody())
            } catch {
                #if DEBUG
                print("[Places] arrived failed:", error)
                #endif
            }
        }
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
        let home = homeArrival.settings.home
        if let reached = places.checkNextStop(fix, at: location.timestamp, home: home) { nextStopReached(reached) }
        places.noteFix(fix, at: location.timestamp, home: home)
    }
}
