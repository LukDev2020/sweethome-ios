import Foundation
import CoreLocation
import UIKit
import UserNotifications

// MARK: - Arrived home → tell my family
//
// Region monitoring around home (AdaptiveLocationManager, priority zone) plus the
// regular position reports decide when the person came home (HomeArrivalDetector);
// then the same push as the manual "I arrived" report goes to everyone who looks
// after them, and a quiet notification on this phone says it went.

extension AppCoordinator {

    /// Server safe zones + home (when the switch is on) → the location manager
    func applyMonitoredZones() {
        var zones = serverSafeZones.filter { $0.id != HomeArrivalStore.zoneId }
        // monitoredRegions is shared by the whole app: the demo coordinator never
        // changes the real regions (it would stop the real home from being watched)
        if isDemo {
            if !zones.isEmpty { locationManager.updateSafeZones(zones) }
            return
        }
        if let home = homeArrival.zone { zones.insert(home, at: 0) }
        locationManager.priorityZoneId = HomeArrivalStore.zoneId
        locationManager.updateSafeZones(zones)
    }

    /// Where the phone is now (for "use my location" and for the starting state)
    var currentHomeArrivalFix: CLLocation? {
        locationManager.lastReportedLocation ?? CLLocationManager().location
    }

    func setHomeArrivalEnabled(_ on: Bool) {
        homeArrival.setEnabled(on, current: currentHomeArrivalFix)
        applyMonitoredZones()
    }

    func setHome(_ home: HomePlace?) {
        homeArrival.setHome(home, current: currentHomeArrivalFix)
        if home == nil { homeArrival.setEnabled(false, current: nil) }
        applyMonitoredZones()
    }

    // MARK: Events

    func homeRegionEntered() {
        guard homeArrival.isOn else { return }
        if homeArrival.update({ $0.didArrive(at: Date()) }) { sendHomeArrival() }
    }

    func homeRegionLeft() {
        guard homeArrival.isOn else { return }
        _ = homeArrival.update { $0.didLeave(at: Date()); return false }
    }

    func homeFixReported(_ location: Location) {
        guard homeArrival.isOn, let home = homeArrival.settings.home else { return }
        // A rough fix (cell towers) can't tell home from next door
        guard location.accuracy >= 0, location.accuracy <= 200 else { return }
        let fix = CLLocation(latitude: location.latitude, longitude: location.longitude)
        if homeArrival.update({ $0.noteFix(fix, home: home, at: Date()) }) { sendHomeArrival() }
    }

    // MARK: Sending

    /// Why an arrival is not sent now (nil = send)
    var homeArrivalHeldReason: String? {
        if isTrackingPaused { return "paused" }
        if activeSOSEvent != nil { return "sos" }
        if userRole != .protected_ { return "role" }
        if currentUser == nil { return "signedOut" }
        return nil
    }

    func sendHomeArrival() {
        guard homeArrivalHeldReason == nil else {
            #if DEBUG
            print("[HomeArrival] held: \(homeArrivalHeldReason ?? "")")
            #endif
            return
        }
        let lang = LanguageManager.shared
        let now = Date()
        homeArrival.noteSent(at: now)
        addTimelineEntry(type: .arrivalReport, description: lang.localized("homeArrival.timeline"))
        guard !isDemo else { return }

        // Region events wake the app in the background for a few seconds: ask for a
        // little more so the request goes out (it is on disk first and retried anyway)
        let app = UIApplication.shared
        var task = UIBackgroundTaskIdentifier.invalid
        task = app.beginBackgroundTask(withName: "home-arrival") {
            if task != .invalid { app.endBackgroundTask(task); task = .invalid }
        }
        let fix = locationManager.lastReportedLocation
        apiClient.postQueued("/v1/arrival-report", body: ArrivalReportRequest(
            latitude: fix?.coordinate.latitude,
            longitude: fix?.coordinate.longitude,
            placeName: lang.localized("homeArrival.zoneName"),
            kind: "home"
        ), onResult: { _ in
            DispatchQueue.main.async {
                if task != .invalid { app.endBackgroundTask(task); task = .invalid }
            }
        })
        postHomeArrivalNotice()
    }

    /// "You're home — your family was told" (quiet: no sound, doesn't light the screen)
    private func postHomeArrivalNotice() {
        let lang = LanguageManager.shared
        let content = UNMutableNotificationContent()
        content.title = lang.localized("homeArrival.notice.title")
        content.body = lang.localized("homeArrival.notice.body")
        content.interruptionLevel = .passive
        let request = UNNotificationRequest(identifier: "home-arrival-\(Int(Date().timeIntervalSince1970))",
                                            content: content, trigger: nil)
        UNUserNotificationCenter.current().add(request)
    }
}
