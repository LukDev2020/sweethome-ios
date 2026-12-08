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
        locationManager.onLocationUpdatesPaused = { [weak engine] in engine?.locationUpdatesPaused() }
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
        // The demo keeps the person's choice in its own defaults
        guard SafetyFeatures.autoTrips, !isDemo, case .loggedIn = authState else { return }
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
    /// `false`: the person is told and can try again. A "delete everything" the server
    /// did not confirm is never reported as done, and then nothing is wiped or turned off.
    @discardableResult
    func disableAutoTrips(deleteAll: Bool) async -> Bool {
        var s = autoTripEngine.settings
        s.enabled = false
        let off = s
        return await Self.turnOffAutoTrips(
            deleteAll: deleteAll, engine: autoTripEngine,
            eraseServerCopy: isDemo ? nil : { [weak self] in await self?.deleteAllAutoTripsOnServer() ?? false },
            saveOff: { [weak self] in await self?.saveAutoTripSettings(off) ?? false },
            restartIfStillOn: { [weak self] in self?.startAutoTripsIfEnabled() })
    }

    /// The order that keeps "turn off and delete everything" honest (tested on its own).
    /// `eraseServerCopy == nil`: the demo (nothing on a server).
    static func turnOffAutoTrips(deleteAll: Bool, engine: AutoTripEngine,
                                 eraseServerCopy: (() async -> Bool)?,
                                 saveOff: () async -> Bool,
                                 restartIfStillOn: @escaping () -> Void) async -> Bool {
        let erasesServer = deleteAll && eraseServerCopy != nil
        if deleteAll, let eraseServerCopy {
            // Nothing new may be sent while the server copy is erased
            await MainActor.run { engine.stop(forget: false) }
            await engine.waitForUploads()
            guard await eraseServerCopy() else {
                // Still on, still on the phone: the same button works again
                await MainActor.run { restartIfStillOn() }
                return false
            }
            // Erased on the server: the phone copy goes too, whatever happens next
            await MainActor.run { engine.stop(forget: true) }
        }
        guard await saveOff() else {
            // The server didn't take "off": it keeps recording, as the switch still shows
            if erasesServer { await MainActor.run { restartIfStillOn() } }
            return false
        }
        await MainActor.run { engine.stop(forget: deleteAll) }
        return true
    }

    /// DELETE /v1/trip/auto/all, confirmed by the server
    func deleteAllAutoTripsOnServer() async -> Bool {
        do {
            let _: [String: Int] = try await apiClient.delete("/v1/trip/auto/all")
            return true
        } catch {
            Diag.log(.upload, "autoTripDeleteAllFailed", ["error": DiagnosticLog.describe(error)])
            return false
        }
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
            // Off the home card, out of the next SOS, and no more departure fence around it
            await MainActor.run { autoTripEngine.removeExits(tripId: tripId) }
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

// MARK: - Day report (PDF / GPX)

extension AppCoordinator {

    enum DayExportFormat { case pdf, gpx }

    /// `/v1/trip/list?source=auto&from=…&to=…[&userId=…]`
    static func dayListPath(window: DateInterval, userId: String?) -> String {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        let allowed = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "-._:"))
        func q(_ s: String) -> String { s.addingPercentEncoding(withAllowedCharacters: allowed) ?? s }
        var path = "/v1/trip/list?source=auto&from=\(q(f.string(from: window.start)))&to=\(q(f.string(from: window.end)))"
        if let userId { path += "&userId=\(q(userId))" }
        return path
    }

    /// The trip's span meets [from, to): one still running (no end) counts up to now
    static func overlaps(start: Date, end: Date?, from: Date, to: Date, now: Date = Date()) -> Bool {
        let stop = max(start, end ?? now)
        return start < to && (stop > from || (stop == start && start >= from))
    }

    /// One day's automatic rides, exits and places for someone (nil = me), as a file to share.
    /// Guardians get only what the person shares with them (the server checks).
    /// `day` is the date picked on the phone; the report covers that date where the
    /// person was (the zone of their rides or places that day, else the phone's), so
    /// the window it is cut from and the times printed on it are in the same zone.
    func exportAutoTripDay(_ day: Date, of userId: String?, personName: String, format: DayExportFormat) async -> URL? {
        let iso = ISO8601DateFormatter()
        let isoFrac = ISO8601DateFormatter()
        isoFrac.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        func date(_ s: String?) -> Date? { s.flatMap { isoFrac.date(from: $0) ?? iso.date(from: $0) } }

        // Which zone: where the person was around that date (any zone's version of it)
        guard let anyZone = TripReportPDF.dayWindowAnyZone(day) else { return nil }
        // Only that stretch is asked for: the list is capped, and a busy month used to
        // push the day's rides out of it (the server counts a trip that overlaps it)
        let path = Self.dayListPath(window: anyZone, userId: userId)
        let list: TripListResponse? = try? await apiClient.get(path)
        let middle = anyZone.start.addingTimeInterval(anyZone.duration / 2)
        var fixes: [(time: Date, latitude: Double, longitude: Double)] = (list?.trips ?? []).compactMap { t in
            guard let start = date(t.startTime), anyZone.contains(start) else { return nil }
            if let p = t.start { return (start, p.latitude, p.longitude) }
            if let e = t.exit { return (e.time, e.latitude, e.longitude) }
            return nil
        }
        if fixes.isEmpty {
            fixes = (await fetchPlaceVisits(of: userId, from: anyZone.start, to: anyZone.end) ?? [])
                .map { ($0.arrivalTime, $0.latitude, $0.longitude) }
        }
        // The person's zone as the server has it; else looked up from where they were
        var zone = TimeZone.current
        if let serverZone = list?.trips.lazy.compactMap(\.zone).first {
            zone = serverZone
        } else if let here = TripReportPDF.nearest(fixes, to: middle),
           let placeZone = await TripReportPDF.placeTimeZone(latitude: here.latitude, longitude: here.longitude) {
            zone = placeZone
        }
        guard let window = TripReportPDF.dayWindow(day, zone: zone) else { return nil }
        let from = window.start, to = window.end

        // A ride across midnight belongs to both days (overlap, as the server lists)
        let dayTrips = (list?.trips ?? []).filter { t in
            guard let start = date(t.startTime) else { return false }
            return Self.overlaps(start: start, end: t.exit?.time ?? date(t.endTime), from: from, to: to)
        }.sorted { (date($0.startTime) ?? .distantPast) < (date($1.startTime) ?? .distantPast) }

        var rides: [TripReportInput.DayRide] = []
        for t in dayTrips {
            let detail: TripDetailResponse? = try? await apiClient.get("/v1/trip/\(t.id)")
            let start = date(t.startTime) ?? from
            rides.append(.init(start: start, end: t.exit?.time ?? date(t.endTime) ?? start,
                               distanceMeters: t.totalDistanceMeters, exit: t.exit, points: detail?.points ?? []))
        }
        let visits = (await fetchPlaceVisits(of: userId, from: from, to: to) ?? []).filter { !$0.hidden || userId == nil }

        switch format {
        case .gpx:
            let name = LanguageManager.shared.localized("trip.gpx.ride")
            let tf = DateFormatter()
            tf.locale = Locale(identifier: "en_US_POSIX")
            tf.timeZone = zone
            tf.dateFormat = "HH:mm"
            let gpx = TripGPX.buildDay(rides: rides.map { ("\(name) \(tf.string(from: $0.start))", $0.points, $0.exit) },
                                       visits: visits)
            let df = DateFormatter()
            df.locale = Locale(identifier: "en_US_POSIX")
            df.timeZone = zone
            df.dateFormat = "yyyy-MM-dd"
            let url = FileManager.default.temporaryDirectory.appendingPathComponent("rides-\(df.string(from: from)).gpx")
            return (try? gpx.write(to: url, atomically: true, encoding: .utf8)) == nil ? nil : url
        case .pdf:
            var input = TripReportInput(personName: personName, points: rides.flatMap(\.points))
            input.kind = .day
            input.rides = rides
            input.visits = visits
            input.timeZone = zone
            input.dayWindow = window
            if userId != nil { input.exportedBy = currentUser?.displayName }
            let data = await TripReportPDF.render(input)
            return try? TripReportPDF.write(data, input: input)
        }
    }
}
