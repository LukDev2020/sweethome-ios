import Foundation
import CoreLocation
import BackgroundTasks

// MARK: - Automatic trips: wiring (1.1)
//
// Only the person themself turns this on (Settings → Trips & places); a guardian
// can only ask. The engine runs whenever the account has it on — whichever home
// side is on screen. Design: docs/design/1.1-auto-trip-dropoff.md.

extension AppCoordinator {

    static let autoTripCatchUpTaskId = "com.shoudeng.autotrip.catchup"

    func makeAutoTripEngine() -> AutoTripEngine {
        let engine = AutoTripEngine(
            activity: CoreMotionActivitySource(),
            store: AutoTripStore(directory: isDemo ? nil : AutoTripStore.defaultDirectory()),
            location: isDemo ? nil : locationManager,
            server: isDemo ? nil : APIAutoTripServer(api: apiClient),
            namer: isDemo ? nil : MapKitPlaceNamer())
        return engine
    }

    /// Called from wireServices (after the location callbacks are set)
    func configureAutoTrips() {
        guard SafetyFeatures.autoTrips else { return }
        let engine = autoTripEngine
        var settings = AutoTripSettings.load(from: defaults)
        if isDemo, defaults.data(forKey: AutoTripSettings.defaultsKey) == nil {
            // The demo person has it on, so the card and history can be shown
            settings = AutoTripSettings(enabled: true, recordPlaces: true, shareWithGuardians: true,
                                        consentVersion: AutoTripSettings.consentCopyVersion)
            settings.save(to: defaults)
        }
        engine.settings = settings
        engine.isSuppressed = { [weak self] in
            guard let self else { return true }
            return self.tripRecordingService.isRecording || self.isOnShift
        }
        let defaults = self.defaults
        engine.exitNotificationsEnabled = { defaults.bool(forKey: AutoTripSettings.exitNotifyKey) }
        engine.safeZoneAt = { [weak self] coordinate in
            guard let zone = self?.locationManager.safeZone(at: coordinate) else { return nil }
            return (zone.id, zone.name)
        }
        guard !isDemo else { return }

        locationManager.onAnyFix = { [weak engine] fix in engine?.ingest(fix) }
        locationManager.onVisit = { [weak engine] visit in
            let departure = visit.departureDate == .distantFuture ? nil : visit.departureDate
            guard visit.arrivalDate != .distantPast else { return }
            engine?.handleVisit(arrival: visit.arrivalDate, departure: departure,
                                coordinate: visit.coordinate, accuracy: visit.horizontalAccuracy)
        }
        locationManager.onLocationUpdatesPaused = { [weak engine] in engine?.handleWake(.paused) }
        locationManager.onDepartureRegionExit = { [weak engine] in engine?.handleWake(.departure) }
    }

    /// Signed in (or back from the background): run if the account has it on
    func startAutoTripsIfEnabled() {
        guard SafetyFeatures.autoTrips, !isDemo, case .loggedIn = authState else { return }
        if autoTripEngine.settings.enabled, autoTripPermissionsGranted {
            autoTripEngine.start()
        } else {
            autoTripEngine.stop(forget: false)
        }
    }

    /// Location "Always" + precise, Motion & Fitness
    var autoTripPermissionsGranted: Bool {
        let cl = CLLocationManager()
        return cl.authorizationStatus == .authorizedAlways && cl.accuracyAuthorization == .fullAccuracy
            && CoreMotionActivitySource().isAuthorized
    }

    func autoTripsWake(_ reason: AutoTripEngine.WakeReason) {
        guard SafetyFeatures.autoTrips, !isDemo, autoTripEngine.isRunning else { return }
        autoTripEngine.handleWake(reason)
    }

    /// The server copy wins (another phone, a reinstall)
    func refreshAutoTripSettings() async {
        guard SafetyFeatures.autoTrips, case .loggedIn = authState else { return }
        guard let server: AutoTripSettings = try? await apiClient.get("/v1/trip/auto/settings") else { return }
        await MainActor.run {
            server.save(to: defaults)
            autoTripEngine.settings = server
            startAutoTripsIfEnabled()
        }
        if server.enabled, !isDemo {
            let exit: LastExitResponse? = try? await apiClient.get("/v1/trip/last-exit")
            await MainActor.run { autoTripEngine.adoptServerExit(exit?.exit) }
        }
    }

    /// Saves the person's choice (server first; the demo keeps it in its own defaults)
    @discardableResult
    func saveAutoTripSettings(_ settings: AutoTripSettings) async -> Bool {
        var settings = settings
        if !isDemo {
            let body = AutoTripSettingsRequest(enabled: settings.enabled, recordPlaces: settings.recordPlaces,
                                               shareWithGuardians: settings.shareWithGuardians,
                                               consentVersion: settings.consentVersion)
            guard let saved: AutoTripSettings = try? await apiClient.put("/v1/trip/auto/settings", body: body) else {
                return false
            }
            settings = saved
        }
        let final = settings
        await MainActor.run {
            let settings = final
            settings.save(to: defaults)
            autoTripEngine.settings = settings
            if isDemo { return }
            startAutoTripsIfEnabled()
            if settings.enabled { locationManager.setVisitMonitoring(settings.recordPlaces) }
        }
        return true
    }

    /// Turn off. `deleteAll`: also erase every automatic trip and place (server + phone).
    @discardableResult
    func disableAutoTrips(deleteAll: Bool) async -> Bool {
        var s = autoTripEngine.settings
        s.enabled = false
        guard await saveAutoTripSettings(s) else { return false }
        if deleteAll, !isDemo {
            let _: [String: Int]? = try? await apiClient.delete("/v1/trip/auto/all")
        }
        await MainActor.run { autoTripEngine.stop(forget: deleteAll) }
        return true
    }

    func autoTripsSignOut() {
        guard SafetyFeatures.autoTrips, !isDemo else { return }
        autoTripEngine.stop(forget: true)
        defaults.removeObject(forKey: AutoTripSettings.defaultsKey)
        autoTripEngine.settings = AutoTripSettings()
    }

    // MARK: - Reading (person and guardians)

    /// Newest exit for someone (nil = me). 403 / nothing: nil.
    func fetchLastExit(of userId: String? = nil) async -> VehicleExit? {
        let path = userId.map { "/v1/trip/last-exit?userId=\($0)" } ?? "/v1/trip/last-exit"
        let response: LastExitResponse? = try? await apiClient.get(path)
        return response?.exit
    }

    /// Whether someone shares automatic trips with me (guardian side)
    func fetchAutoTripsShared(by personId: String) async -> Bool {
        let r: AutoTripSharedResponse? = try? await apiClient.get("/v1/trip/auto/settings?userId=\(personId)")
        return r?.shared ?? false
    }

    func fetchPlaceVisits(of userId: String?, from: Date, to: Date) async -> [PlaceVisit]? {
        let iso = ISO8601DateFormatter()
        var path = "/v1/places/visits?from=\(iso.string(from: from))&to=\(iso.string(from: to))"
        if let userId { path += "&userId=\(userId)" }
        let r: PlaceVisitsResponse? = try? await apiClient.get(path.replacingOccurrences(of: "+", with: "%2B"))
        return r?.visits
    }

    /// "This is where I parked"
    func setExitParked(_ exit: VehicleExit, parked: Bool) async {
        await MainActor.run { autoTripEngine.markParked(exit.id, parked: parked) }
        guard !isDemo, let tripId = exit.tripId, !tripId.isEmpty else { return }
        let _: SuccessResponse? = try? await apiClient.put("/v1/trip/\(tripId)/exit", body: ExitUpdateBody(parked: parked))
    }

    func updatePlaceVisit(_ id: String, hidden: Bool? = nil, placeName: String? = nil) async -> Bool {
        guard !isDemo else { return true }
        let r: SuccessResponse? = try? await apiClient.put("/v1/places/visits/\(id)",
                                                          body: VisitUpdateBody(hidden: hidden, placeName: placeName))
        return r != nil
    }

    func deletePlaceVisit(_ id: String) async -> Bool {
        guard !isDemo else { return true }
        let r: SuccessResponse? = try? await apiClient.delete("/v1/places/visits/\(id)")
        return r != nil
    }

    func deleteTrip(_ tripId: String) async -> Bool {
        guard !isDemo else { return true }
        let r: SuccessResponse? = try? await apiClient.delete("/v1/trip/\(tripId)")
        if r != nil {
            await MainActor.run {
                autoTripEngine.store.update { $0.recentExits.removeAll { $0.tripId == tripId } }
            }
        }
        return r != nil
    }

    enum AutoTripRequestResult { case sent, alreadyAsked, failed }

    /// A guardian asks the person to turn automatic trips on (only they can)
    func requestAutoTrips(from personId: String) async -> AutoTripRequestResult {
        do {
            let _: [String: Bool] = try await apiClient.post("/v1/trip/auto/request", body: ["personId": personId])
            return .sent
        } catch APIError.rateLimited {
            return .alreadyAsked
        } catch {
            return .failed
        }
    }

    // MARK: - Background refresh

    /// Registered at launch (BGTaskScheduler requires it before launch finishes)
    static func registerAutoTripBackgroundTask(_ coordinator: AppCoordinator) {
        guard SafetyFeatures.autoTrips else { return }
        BGTaskScheduler.shared.register(forTaskWithIdentifier: autoTripCatchUpTaskId, using: nil) { [weak coordinator] task in
            guard let coordinator, let refresh = task as? BGAppRefreshTask else { task.setTaskCompleted(success: false); return }
            coordinator.scheduleAutoTripCatchUp()
            refresh.expirationHandler = { refresh.setTaskCompleted(success: false) }
            DispatchQueue.main.async {
                guard coordinator.autoTripEngine.isRunning else { refresh.setTaskCompleted(success: true); return }
                coordinator.autoTripEngine.handleWake(.background) { refresh.setTaskCompleted(success: true) }
            }
        }
    }

    func scheduleAutoTripCatchUp() {
        guard SafetyFeatures.autoTrips, !isDemo, autoTripEngine.settings.enabled else { return }
        let request = BGAppRefreshTaskRequest(identifier: Self.autoTripCatchUpTaskId)
        request.earliestBeginDate = Date().addingTimeInterval(30 * 60)
        try? BGTaskScheduler.shared.submit(request)
    }
}
