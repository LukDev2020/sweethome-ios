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
        // re-applies (homeArrivalDataBecameReadable).
        guard homeArrivalDataReadable else {
            homeArrival.readBeforeUnlock = true
            return
        }
        // Home is watched only while this account is looked after
        if isProtectedSide, let home = homeArrival.zone { zones.insert(home, at: 0) }
        locationManager.priorityZoneId = HomeArrivalStore.zoneId
        locationManager.updateSafeZones(zones)
    }

    /// UserDefaults can be read (false only before the first unlock after a reboot)
    private var homeArrivalDataReadable: Bool {
        !Thread.isMainThread || UIApplication.shared.isProtectedDataAvailable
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
        backUpHome()
    }

    func setHome(_ home: HomePlace?) {
        homeArrival.setHome(home, current: currentHomeArrivalFix)
        if home == nil { homeArrival.setEnabled(false, current: nil) }
        applyMonitoredZones()
        backUpHome()
    }

    // MARK: Backup on the account (a new phone gets home back)

    /// PUT (or DELETE when there is no home) /v1/safe-zone/home. Best effort: the
    /// phone stays the source of truth, and sign-in uploads it again if it's missing.
    private func backUpHome() {
        guard !isDemo, currentUser != nil else { return }
        let api = apiClient
        guard let home = homeArrival.settings.home else {
            Task { let _: SuccessResponse? = try? await api.delete("/v1/safe-zone/home") }
            return
        }
        let body = HomeBackupRequest(latitude: home.latitude, longitude: home.longitude,
                                     radius: min(1000, max(HomePlace.minRadius, home.radius)),
                                     enabled: homeArrival.settings.enabled)
        Task { let _: HomeBackupResponse? = try? await api.put("/v1/safe-zone/home", body: body) }
    }

    /// After sign-in (fetchSafeZones): a phone without a home gets the account's back;
    /// a home the account lacks goes up. An arrival cut short goes again.
    func syncHomeArrivalAfterSignIn() async {
        guard !isDemo else { return }
        await MainActor.run { resendPendingHomeArrival() }
        let backup: HomeBackupResponse? = try? await apiClient.get("/v1/safe-zone/home")
        guard let backup else { return }   // offline, or an older server
        await MainActor.run {
            if homeArrival.settings.home == nil, let saved = backup.home {
                let home = HomePlace(latitude: saved.latitude, longitude: saved.longitude,
                                     radius: max(HomePlace.minRadius, saved.radius), label: nil)
                homeArrival.restore(home: home, enabled: saved.enabled, current: currentHomeArrivalFix)
                applyMonitoredZones()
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
    func homeArrivalShiftEnded() {
        guard homeArrival.isOn, let home = homeArrival.settings.home, homeArrivalHeldReason == nil,
              let here = currentHomeArrivalFix, here.distance(from: home.location) <= home.radius else { return }
        let now = Date()
        if homeArrival.update({ $0.didArrive(at: now) }) { sendHomeArrival(at: now) }
    }

    // MARK: Sending

    /// Why an arrival is not sent now (nil = send). The arrival is kept, not used up.
    var homeArrivalHeldReason: String? {
        if isTrackingPaused { return "paused" }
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
        let api = apiClient
        let body = arrival.request(placeName: LanguageManager.shared.localized("homeArrival.zoneName"))
        Task {
            do {
                let response: ArrivalReportResponse = try await api.post("/v1/arrival-report", body: body)
                await MainActor.run {
                    self.homeArrivalDelivered(arrival, response: response)
                    endTask()
                }
            } catch {
                await MainActor.run {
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
        // Already there from an earlier try: that one told the person
        if response.duplicate == true { return }
        // An older server sends no count: assume it went
        let told = (response.notified ?? 1) > 0
        postHomeArrivalNotice(arrival, bodyKey: told ? "homeArrival.notice.body" : "homeArrival.notice.nobody.body")
    }

    /// An arrival whose request was cut short (the app was suspended mid-send): it goes
    /// to the queue now, quietly — the moment has passed
    func resendPendingHomeArrival() {
        guard !isDemo, currentUser != nil, let arrival = homeArrival.pending else { return }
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
