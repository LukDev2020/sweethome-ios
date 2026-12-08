import Foundation
import CoreLocation
import UIKit
import UserNotifications

// MARK: - Arrived home → tell my family
//
// Region monitoring around home (AdaptiveLocationManager, priority zone) plus the
// regular position reports decide when the person came home (HomeArrivalDetector);
// then the same push as the manual "I arrived" report goes to everyone who looks
// after them, and a quiet notification on this phone says how it went.

extension AppCoordinator {

    /// Server safe zones + home (when the switch is on) → the location manager
    func applyMonitoredZones() {
        var zones = serverSafeZones.filter { $0.id != HomeArrivalStore.zoneId }
        // monitoredRegions is shared by the whole app: the demo coordinator keeps its
        // zones in memory only (it would stop the real home from being watched)
        if isDemo {
            locationManager.updateSafeZones(zones, monitor: false)
            return
        }
        // Launched in the background before the first unlock after a reboot: settings
        // and zones read as empty, and applying that would drop home. The unlock
        // re-applies (homeArrivalDataBecameReadable). Locked after the first unlock is
        // fine: UserDefaults is readable then (no data-protection entitlement).
        guard homeArrivalDataReadable else {
            homeArrival.readBeforeUnlock = true
            return
        }
        // Home is watched only while this account is looked after
        if isProtectedSide, let home = homeArrival.zone { zones.insert(home, at: 0) }
        locationManager.priorityZoneId = HomeArrivalStore.zoneId
        locationManager.updateSafeZones(zones)
    }

    /// UserDefaults can be read: false only before the first unlock after a reboot.
    /// isProtectedDataAvailable alone is false whenever the phone is locked — the usual
    /// state for a region wake-up — so a key every signed-in phone has decides: before
    /// the first unlock UserDefaults reads it as missing.
    private var homeArrivalDataReadable: Bool {
        if UserDefaults.standard.bool(forKey: "onboardingComplete") { return true }
        return !Thread.isMainThread || UIApplication.shared.isProtectedDataAvailable
    }

    /// Once at launch: every unlock checks whether home was read too early
    func watchProtectedDataForHomeArrival() {
        guard !isDemo else { return }
        _ = NotificationCenter.default.addObserver(
            forName: UIApplication.protectedDataDidBecomeAvailableNotification, object: nil, queue: .main
        ) { [weak self] _ in
            self?.homeArrivalDataBecameReadable()
        }
    }

    private func homeArrivalDataBecameReadable() {
        guard homeArrival.readBeforeUnlock else { return }
        homeArrival.readBeforeUnlock = false
        homeArrival.reload()
        if serverSafeZones.isEmpty { serverSafeZones = localStore.loadSafeZones() }
        applyMonitoredZones()
    }

    /// Where the phone is now (for "use my location" and for the starting state):
    /// nil unless at most 2 min old and within 150 m — an old fix can be anywhere
    var currentHomeArrivalFix: CLLocation? {
        // Explore Mode: the persona's place (never this phone's)
        if isDemo { return locationManager.bestAvailableLocation }
        return freshHomeArrivalFix(maxAccuracy: 150)
    }

    /// The newer of the last report and iOS's cached fix, if fresh and good enough
    private func freshHomeArrivalFix(maxAccuracy: Double) -> CLLocation? {
        let reported = ExploreMode.isActive ? nil : locationManager.lastReportedLocation
        let newest = [reported, locationManager.locationManager.location].compactMap { $0 }
            .max { $0.timestamp < $1.timestamp }
        guard let newest, HomeArrivalDetector.isFresh(newest, maxAccuracy: maxAccuracy) else { return nil }
        return newest
    }

    func setHomeArrivalEnabled(_ on: Bool) {
        homeArrival.setEnabled(on, current: currentHomeArrivalFix)
        applyMonitoredZones()
        askWhetherHome()
        backUpHome()
    }

    func setHome(_ home: HomePlace?) {
        // Save with the same home: keep what the detector knows (away or home)
        if home != homeArrival.settings.home {
            let old = homeArrival.settings.home
            homeArrival.setHome(home, current: currentHomeArrivalFix)
            places.homeChanged(from: old, to: home)
            #if DEBUG
            seedSamplePlacesForDebug()
            #endif
        }
        if home == nil { homeArrival.setEnabled(false, current: nil) }
        applyMonitoredZones()
        askWhetherHome()
        backUpHome()
    }

    /// Ask iOS whether the phone is inside the home circle now (the answer comes as
    /// homeRegionState). Needed after the switch goes on or home moves — iOS sends no
    /// exit for a circle the phone is already outside, so the first arrival would not
    /// count — and when a hold ends at home (nothing else wakes the app then).
    /// False when home isn't watched as a region yet.
    @discardableResult
    func askWhetherHome() -> Bool {
        guard !isDemo, homeArrival.isOn else { return false }
        return locationManager.requestRegionState(forZoneId: HomeArrivalStore.zoneId)
    }

    /// iOS's answer to askWhetherHome (and the state it reports by itself)
    func homeRegionState(_ state: CLRegionState) {
        switch state {
        case .inside: homeRegionEntered()
        case .outside: homeRegionLeft()
        case .unknown: break
        @unknown default: break
        }
    }

    /// SOS ended, sharing resumed, shift ended: an arrival held at home goes now
    func homeArrivalHoldEnded() {
        guard homeArrival.isOn, homeArrivalHeldReason == nil else { return }
        if askWhetherHome() { return }
        // Not watched as a region (no fix yet): go by a fresh fix
        guard let home = homeArrival.settings.home, let here = currentHomeArrivalFix,
              here.distance(from: home.location) <= home.radius else { return }
        let now = Date()
        if homeArrival.update({ $0.didArrive(at: now) }) { sendHomeArrival(at: now) }
    }

    // MARK: Backup on the account (a new phone gets home back)

    /// PUT (or DELETE when there is no home) /v1/safe-zone/home. Best effort: the
    /// phone stays the source of truth, and sign-in uploads it again if it's missing.
    ///
    /// Until the server has it, the change is marked unsent (on disk): sign-in sends it
    /// again instead of restoring the account's older copy — a home removed offline
    /// must not come back.
    private func backUpHome() {
        guard !isDemo, currentUser != nil else { return }
        let api = apiClient
        let store = homeArrival
        store.setBackupUnsent(true)
        let settings = store.settings
        Task {
            let ok: Bool
            if let home = settings.home {
                let body = HomeBackupRequest(latitude: home.latitude, longitude: home.longitude,
                                             radius: min(1000, max(HomePlace.minRadius, home.radius)),
                                             enabled: settings.enabled)
                let reply: HomeBackupResponse? = try? await api.put("/v1/safe-zone/home", body: body)
                ok = reply != nil
            } else {
                let reply: SuccessResponse? = try? await api.delete("/v1/safe-zone/home")
                ok = reply != nil
            }
            // Only if nothing changed meanwhile (a newer backup is on its way)
            await MainActor.run { if ok, store.settings == settings { store.setBackupUnsent(false) } }
        }
    }

    /// After sign-in (fetchSafeZones): a phone without a home gets the account's back;
    /// a home the account lacks goes up. An arrival cut short goes again.
    func syncHomeArrivalAfterSignIn() async {
        guard !isDemo else { return }
        await MainActor.run { resendPendingHomeArrival() }
        // A change this phone made never reached the account: send it, don't restore
        if await MainActor.run(body: { homeArrival.backupUnsent }) {
            await MainActor.run { backUpHome() }
            return
        }
        let backup: HomeBackupResponse? = try? await apiClient.get("/v1/safe-zone/home")
        guard let backup else { return }   // offline, or an older server
        await MainActor.run {
            if homeArrival.settings.home == nil, let saved = backup.home {
                let home = HomePlace(latitude: saved.latitude, longitude: saved.longitude,
                                     radius: max(HomePlace.minRadius, saved.radius), label: nil)
                homeArrival.restore(home: home, enabled: saved.enabled, current: currentHomeArrivalFix)
                applyMonitoredZones()
                askWhetherHome()
            } else if backup.home == nil, homeArrival.settings.home != nil {
                backUpHome()
            }
        }
    }

    // MARK: Events

    func homeRegionEntered() {
        guard homeArrival.isOn else { return }
        // Held (paused, SOS, shift…): the detector stays as it is, so the arrival
        // still counts once the hold ends
        if let held = homeArrivalHeldReason { return logHomeArrivalHeld(held) }
        let now = Date()
        if homeArrival.update({ $0.didArrive(at: now) }) { sendHomeArrival(at: now) }
    }

    func homeRegionLeft() {
        guard homeArrival.isOn, let home = homeArrival.settings.home else { return }
        // A good fix from just now says the phone is still home: iOS's exit was
        // positioning noise (Wi-Fi/cell indoors), not leaving
        if HomeArrivalDetector.exitIsSpurious(fix: freshHomeArrivalFix(maxAccuracy: 100), home: home) { return }
        _ = homeArrival.update { $0.didLeave(at: Date()); return false }
    }

    func homeFixReported(_ location: Location) {
        guard homeArrival.isOn, let home = homeArrival.settings.home else { return }
        // A rough fix (cell towers) can't tell home from next door
        guard location.accuracy >= 0, location.accuracy <= 200 else { return }
        let fix = CLLocation(latitude: location.latitude, longitude: location.longitude)
        // Riding or driving past home is not coming home (still counts as away)
        let moving = (location.speed ?? 0) > 2.5
        let held = homeArrivalHeldReason
        if homeArrival.update({ $0.noteFix(fix, home: home, at: location.timestamp,
                                           mayArrive: held == nil, moving: moving) }) {
            sendHomeArrival(at: location.timestamp)
        }
    }

    /// A rider's arrival waits while on shift (working, not home). Ended at home:
    /// tell the family now.
    func homeArrivalShiftEnded() { homeArrivalHoldEnded() }

    // MARK: Sending

    /// Why an arrival is not sent now (nil = send). The arrival is kept, not used up.
    var homeArrivalHeldReason: String? {
        if showsTrackingPaused { return "paused" }
        if activeSOSEvent != nil { return "sos" }
        // Both roles: protections follow the protected side, not the side on screen
        if !isProtectedSide { return "role" }
        if isOnShift { return "shift" }
        if currentUser == nil { return "signedOut" }
        return nil
    }

    private func logHomeArrivalHeld(_ reason: String) {
        #if DEBUG
        print("[HomeArrival] held: \(reason)")
        #endif
    }

    func sendHomeArrival(at date: Date) {
        let lang = LanguageManager.shared
        addTimelineEntry(type: .arrivalReport, description: lang.localized("homeArrival.timeline"))
        guard !isDemo else {
            // The demo's own server (DemoStore) notes it on the family's side too
            homeArrival.noteSent(at: date)
            let body = PendingHomeArrival(arrivedAt: date).request(placeName: lang.localized("homeArrival.zoneName"))
            Task { let _: ArrivalReportResponse? = try? await apiClient.post("/v1/arrival-report", body: body) }
            return
        }
        let arrival = PendingHomeArrival(arrivedAt: date)
        homeArrival.setPending(arrival)
        deliverHomeArrival(arrival)
    }

    /// Sent straight away to read who was told; on failure it goes to the offline
    /// queue (on disk, retried) with the same clientId, so the family is told once.
    private func deliverHomeArrival(_ arrival: PendingHomeArrival) {
        // Region events wake the app in the background for a few seconds: ask for a
        // little more so the request goes out
        let app = UIApplication.shared
        var task = UIBackgroundTaskIdentifier.invalid
        let endTask = {
            if task != .invalid { app.endBackgroundTask(task); task = .invalid }
        }
        task = app.beginBackgroundTask(withName: "home-arrival") { endTask() }
        // While this send runs, a sign-in resync must not queue a second copy
        homeArrival.inFlight.insert(arrival.clientId)
        let api = apiClient
        let body = arrival.request(placeName: LanguageManager.shared.localized("homeArrival.zoneName"))
        Task {
            do {
                let response: ArrivalReportResponse = try await api.post("/v1/arrival-report", body: body)
                await MainActor.run {
                    self.homeArrival.inFlight.remove(arrival.clientId)
                    self.homeArrivalDelivered(arrival, response: response)
                    endTask()
                }
            } catch {
                await MainActor.run {
                    self.homeArrival.inFlight.remove(arrival.clientId)
                    // The queue owns it now (it survives the app being closed)
                    if self.homeArrival.pending == arrival { self.homeArrival.setPending(nil) }
                    api.postQueued("/v1/arrival-report", body: body, onResult: { delivered in
                        DispatchQueue.main.async {
                            // Delivered on the retry: the answer isn't read here, so the
                            // words go by the family this phone knows of
                            if delivered { self.homeArrival.noteSent(at: arrival.arrivedAt) }
                            let told = self.myGuardians.isEmpty ? "homeArrival.notice.nobody.body" : "homeArrival.notice.body"
                            self.postHomeArrivalNotice(arrival, bodyKey: delivered ? told : "homeArrival.notice.queued")
                            endTask()
                        }
                    })
                }
            }
        }
    }

    private func homeArrivalDelivered(_ arrival: PendingHomeArrival, response: ArrivalReportResponse) {
        if homeArrival.pending == arrival { homeArrival.setPending(nil) }
        // Held by the server (sharing paused there, or too late to be news): nobody told
        if response.skipped != nil { return }
        homeArrival.noteSent(at: arrival.arrivedAt)
        // A duplicate is a copy of this same arrival (sent once by the server); the
        // person is told here either way. An older server sends no count: assume it went
        let told = (response.notified ?? 1) > 0
        postHomeArrivalNotice(arrival, bodyKey: told ? "homeArrival.notice.body" : "homeArrival.notice.nobody.body")
    }

    /// An arrival whose request was cut short (the app was suspended mid-send): it goes
    /// to the queue now, quietly — the moment has passed
    func resendPendingHomeArrival() {
        guard !isDemo, currentUser != nil, let arrival = homeArrival.pending,
              !homeArrival.inFlight.contains(arrival.clientId) else { return }
        homeArrival.setPending(nil)
        let arrivedAt = arrival.arrivedAt
        apiClient.postQueued("/v1/arrival-report",
                             body: arrival.request(placeName: LanguageManager.shared.localized("homeArrival.zoneName")),
                             onResult: { [weak self] delivered in
            guard delivered else { return }
            DispatchQueue.main.async { self?.homeArrival.noteSent(at: arrivedAt) }
        })
    }

    /// "You're home — your family was told" (quiet: no sound, doesn't light the screen).
    /// One per arrival: a later notice for it replaces the earlier one.
    private func postHomeArrivalNotice(_ arrival: PendingHomeArrival, bodyKey: String) {
        let lang = LanguageManager.shared
        let content = UNMutableNotificationContent()
        content.title = lang.localized("homeArrival.notice.title")
        content.body = lang.localized(bodyKey)
        content.interruptionLevel = .passive
        let request = UNNotificationRequest(identifier: "home-arrival-\(arrival.clientId)",
                                            content: content, trigger: nil)
        UNUserNotificationCenter.current().add(request)
    }
}
