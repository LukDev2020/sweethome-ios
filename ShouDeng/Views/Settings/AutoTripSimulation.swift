#if DEBUG
import SwiftUI
import CoreLocation

// MARK: - Simulator harness for automatic trips (1.1)
//
// `-autoTripSim` (DEBUG only): runs a separate AutoTripEngine on this phone —
// nothing is sent and the account's own engine is untouched. The simulator has
// no motion data, so the activity is scripted: "in a vehicle" from launch for
// `-autoTripSimRide <seconds>` (default 180), then "walking". Drive the
// location with:
//   xcrun simctl privacy <udid> grant location-always com.shoudeng.app
//   xcrun simctl location <udid> run "Freeway Drive"      (then `clear` when walking)
// The screen shows the vehicle mode, the fixes, the exit (named by Apple Maps)
// and the ride the app would upload.

/// "In a vehicle" for `rideSeconds`, then walking
final class ScriptedActivitySource: ActivityHistorySource {
    let started: Date
    let rideSeconds: TimeInterval
    private var liveHandler: ((ActivitySample) -> Void)?

    init(started: Date = Date(), rideSeconds: TimeInterval) {
        self.started = started
        self.rideSeconds = rideSeconds
    }

    var isAvailable: Bool { true }
    var isAuthorized: Bool { true }

    var samples: [ActivitySample] {
        [ActivitySample(start: started.addingTimeInterval(-30), kind: .stationary),
         ActivitySample(start: started, kind: .automotive),
         ActivitySample(start: started.addingTimeInterval(rideSeconds), kind: .walking)]
    }

    func query(from: Date, to: Date, completion: @escaping ([ActivitySample]) -> Void) {
        let list = samples.filter { $0.start <= to }
        DispatchQueue.main.async { completion(list) }
    }

    func startLive(_ handler: @escaping (ActivitySample) -> Void) { liveHandler = handler }
    func stopLive() { liveHandler = nil }
}

/// Location for the harness only (its own CLLocationManager)
final class SimAutoTripLocation: NSObject, AutoTripLocationControl, CLLocationManagerDelegate {
    private let manager = CLLocationManager()
    var onFix: ((CLLocation) -> Void)?
    private(set) var vehicleRide = false
    private(set) var departure: CLLocationCoordinate2D?

    override init() {
        super.init()
        manager.delegate = self
        manager.desiredAccuracy = kCLLocationAccuracyHundredMeters
        manager.requestAlwaysAuthorization()
        manager.startUpdatingLocation()
    }

    func setVehicleRide(_ on: Bool) {
        vehicleRide = on
        manager.desiredAccuracy = on ? kCLLocationAccuracyBestForNavigation : kCLLocationAccuracyHundredMeters
        manager.activityType = on ? .automotiveNavigation : .other
        manager.distanceFilter = on ? 10 : kCLDistanceFilterNone
    }
    func setVisitMonitoring(_ on: Bool) {}
    func setDepartureRegion(center: CLLocationCoordinate2D?) { departure = center }
    func resumeVehicleRide() {}
    var canStartVehicleRide: Bool { true }
    var isSharingPaused: Bool { false }

    func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
        locations.forEach { onFix?($0) }
    }
    func locationManager(_ manager: CLLocationManager, didFailWithError error: Error) {}
}

/// Keeps what would be uploaded (nothing is sent)
final class SimAutoTripServer: AutoTripServer {
    private(set) var rides: [AutoTripUpload] = []
    func upload(_ ride: AutoTripUpload) async throws -> AutoTripUploadResponse {
        await MainActor.run { rides.append(ride) }
        print("[autoTripSim] upload ride \(ride.clientTripId): \(ride.points.count) points, " +
              "\(Int(ride.totalDistanceMeters)) m, exit \(ride.exit.latitude),\(ride.exit.longitude) " +
              "±\(Int(ride.exit.accuracy)) m \(ride.exit.precision.rawValue) \(ride.exit.placeName ?? ride.exit.address ?? "-")")
        return AutoTripUploadResponse(tripId: "auto_sim_\(rides.count)", created: true)
    }
    func upload(visits: [PlaceVisitUpload]) async throws {}
}

struct AutoTripSimulationView: View {
    @StateObject private var model = Model()

    final class Model: ObservableObject {
        let activity: ScriptedActivitySource
        let location = SimAutoTripLocation()
        let server = SimAutoTripServer()
        let engine: AutoTripEngine
        @Published var fixes = 0
        @Published var lastFix: CLLocation?
        @Published var uploads = 0
        @Published var now = Date()
        private var timer: Timer?

        init() {
            let args = ProcessInfo.processInfo.arguments
            let ride = args.firstIndex(of: "-autoTripSimRide").flatMap { i in
                args.indices.contains(i + 1) ? TimeInterval(args[i + 1]) : nil
            } ?? 180
            activity = ScriptedActivitySource(rideSeconds: ride)
            engine = AutoTripEngine(activity: activity, store: AutoTripStore(directory: nil), location: location,
                                    server: server, namer: MapKitPlaceNamer())
            engine.settings = AutoTripSettings(enabled: true, recordPlaces: true, shareWithGuardians: false,
                                               consentVersion: AutoTripSettings.consentCopyVersion)
            location.onFix = { [weak self] fix in
                guard let self else { return }
                self.engine.ingest(fix)
                self.fixes += 1
                self.lastFix = fix
            }
            engine.start()
            timer = Timer.scheduledTimer(withTimeInterval: 5, repeats: true) { [weak self] _ in
                guard let self else { return }
                self.now = Date()
                self.uploads = self.server.rides.count
                // The real app wakes on fixes / visits; here a steady tick is simpler
                self.engine.handleWake(.live)
            }
        }

        var phase: String {
            let t = now.timeIntervalSince(activity.started)
            return t < activity.rideSeconds ? "automotive (\(Int(activity.rideSeconds - t)) s left)" : "walking"
        }

        func processNow() { engine.handleWake(.live) }
    }

    var body: some View {
        NavigationStack {
            List {
                Section("Script") {
                    LabeledContent("Activity", value: model.phase)
                    LabeledContent("Vehicle mode", value: model.engine.isInVehicle ? "on (GPS)" : "off")
                    LabeledContent("Fixes", value: "\(model.fixes)")
                    if let f = model.lastFix {
                        LabeledContent("Last fix", value: String(format: "%.5f, %.5f ±%.0f m", f.coordinate.latitude,
                                                                 f.coordinate.longitude, f.horizontalAccuracy))
                    }
                    LabeledContent("Rides uploaded (kept here)", value: "\(model.uploads)")
                    Button("Process now") { model.processNow() }
                }
                Section("Where I got out") {
                    if let exit = model.engine.lastExit {
                        VehicleExitCardContent(exit: exit, resolvedName: nil)
                        if let ride = model.server.rides.last {
                            LabeledContent("Points", value: "\(ride.points.count)")
                            LabeledContent("Distance", value: "\(Int(ride.totalDistanceMeters)) m")
                            LabeledContent("Segments", value: ride.segments.map(\.transportMode).joined(separator: " → "))
                        }
                    } else {
                        Text("No exit yet").foregroundStyle(.secondary)
                    }
                }
            }
            .navigationTitle("Auto trip sim")
            .accessibilityIdentifier("autotrip.sim")
        }
    }
}

// MARK: - `-dropoff-gallery`: every drop-off state with sample data

struct DropOffGallery: View {
    // Toronto: Union Station area
    private let here = CLLocationCoordinate2D(latitude: 43.6452, longitude: -79.3806)

    private func exit(_ minutesAgo: Double, lat: Double = 43.6475, lng: Double = -79.3830,
                      precision: ExitPrecision = .precise, accuracy: Double = 12, parked: Bool = false,
                      own: Bool = false, name: String? = "311 Bay St") -> VehicleExit {
        VehicleExit(tripId: UUID().uuidString, latitude: lat, longitude: lng, accuracy: accuracy,
                    time: Date().addingTimeInterval(-minutesAgo * 60), precision: precision, confidence: .high,
                    address: name, placeName: nil, parked: parked, likelyOwnVehicle: own)
    }

    private func ride(_ hoursAgo: Double, minutes: Double, km: Double, exit: VehicleExit, from: String?) -> TripSummary {
        let iso = ISO8601DateFormatter()
        let start = Date().addingTimeInterval(-hoursAgo * 3600)
        return TripSummary(id: UUID().uuidString, userId: "me", status: "completed",
                           startTime: iso.string(from: start), endTime: iso.string(from: start.addingTimeInterval(minutes * 60)),
                           totalDistanceMeters: km * 1000, pointCount: 40, durationSeconds: minutes * 60,
                           primaryTransportMode: "driving", source: "auto", exit: exit,
                           start: from.map { RideEndpoint(latitude: 43.70, longitude: -79.40, accuracy: 10, address: $0) })
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                label("Home · fresh, walkable")
                VehicleExitCardContent(exit: exit(4, own: true), onParked: { _ in }, onTrips: {}, style: .card, here: here)
                    .modifier(DropOffCardFrame())
                label("Home · parked, 3 h ago")
                VehicleExitCardContent(exit: exit(180, parked: true), onParked: { _ in }, onTrips: {}, style: .card, here: here)
                    .modifier(DropOffCardFrame())
                label("Home · rough fix")
                VehicleExitCardContent(exit: exit(25, precision: .coarse, accuracy: 350, name: "Front St W"),
                                       onParked: { _ in }, onTrips: {}, style: .card, here: here)
                    .modifier(DropOffCardFrame())
                label("Guardian")
                VehicleExitCardContent(exit: exit(12, lat: 43.6629, lng: -79.3957, name: "Queen's Park"),
                                       style: .card, here: here, personName: "Mom")
                    .modifier(DropOffCardFrame())
                label("Rides list")
                VStack(spacing: 0) {
                    RideRouteRow(trip: ride(1, minutes: 23, km: 12.4, exit: exit(37), from: "Home"))
                    Divider()
                    RideRouteRow(trip: ride(5, minutes: 9, km: 3.1, exit: exit(290, parked: true, name: "Eaton Centre P2"), from: nil))
                }
                .padding(.horizontal, 14)
                .background(Color(.secondarySystemGroupedBackground), in: RoundedRectangle(cornerRadius: 14))
                label("Ride detail card (on the map)")
                VehicleExitCardContent(exit: exit(37), onParked: { _ in }, isLatest: false)
                    .padding(14)
                    .background(.ultraThinMaterial, in: RoundedRectangle(cornerRadius: 14))
            }
            .padding(16)
        }
        .background(Color(.systemGroupedBackground).ignoresSafeArea())
    }

    private func label(_ s: String) -> some View {
        Text(s).font(.caption.weight(.semibold)).foregroundStyle(.secondary).textCase(.uppercase)
    }
}
#endif
