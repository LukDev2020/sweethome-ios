import UIKit
import UserNotifications
import CoreLocation
import FirebaseCore
import FirebaseAuth
#if canImport(FirebaseCrashlytics)
import FirebaseCrashlytics
#endif

class AppDelegate: NSObject, UIApplicationDelegate {

    let appCoordinator = AppCoordinator()

    /// True once `FirebaseApp.configure()` ran — `Auth.auth()` traps before that.
    private(set) static var firebaseConfigured = false

    func application(
        _ application: UIApplication,
        didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
    ) -> Bool {

        // Initialize Firebase (only if GoogleService-Info.plist has real values)
        if Self.hasValidFirebaseConfig() {
            FirebaseApp.configure()
            Self.firebaseConfigured = true

            #if DEBUG
            // Local end-to-end testing against the Firebase emulators: launch with
            // `-authEmulatorHost 127.0.0.1:9099 -apiBaseURL http://127.0.0.1:5001/<demo-project>/us-central1/api`.
            // Phone sign-in then uses the Auth emulator (codes come from its REST API).
            if let host = UserDefaults.standard.string(forKey: "authEmulatorHost"),
               let colon = host.lastIndex(of: ":"), let port = Int(host[host.index(after: colon)...]) {
                Auth.auth().useEmulator(withHost: String(host[..<colon]), port: port)
                Auth.auth().settings?.isAppVerificationDisabledForTesting = true
            }
            #endif

            #if canImport(FirebaseCrashlytics)
            // Enable Crashlytics (disable debug collection in DEBUG to avoid noise)
            #if DEBUG
            Crashlytics.crashlytics().setCrashlyticsCollectionEnabled(false)
            #else
            Crashlytics.crashlytics().setCrashlyticsCollectionEnabled(true)
            #endif
            #endif

            #if DEBUG
            print("[Firebase] Configured for project: \(FirebaseApp.app()?.options.projectID ?? "unknown")")
            #endif
        }

        DiagnosticLog.shared.log(.app, "launch", Self.launchFields(launchOptions))

        // Lock-screen card buttons (check in, location) run here, without opening the app
        let coordinator = appCoordinator
        LiveActivityActionBridge.handler = { coordinator.processPendingWidgetActions() }
        // Siri / Shortcuts / Action Button: SOS, start and end a rider shift
        AppIntentBridge.coordinator = coordinator
        #if DEBUG
        if let kind = UserDefaults.standard.string(forKey: "la-preview") {
            coordinator.liveActivityManager.startPreview(kind)
        }
        #endif

        // Old default card colours → the calm default (once); redraw a card already up
        if LockScreenCardStyle.migrateToCalmDefaultIfNeeded() {
            appCoordinator.liveActivityManager.restyle()
        }

        // Register background tasks (must happen before didFinishLaunching returns)
        DeadManSwitchService.registerBGTask()
        AppCoordinator.registerAutoTripBackgroundTask(appCoordinator)
        AppCoordinator.registerHeartbeatBackgroundTask(appCoordinator)
        EmergencyRecordingService.registerBackgroundUpload()
        // A running dead-man countdown survives app kill: reconnect it (and fire
        // the SOS if it expired while the app was dead)
        DeadManSwitchService.shared.restoreIfNeeded()

        // Install the crash reporter after FirebaseApp.configure(): it records a line
        // and then chains to Crashlytics' exception and signal handlers (never replaces them)
        appCoordinator.crashReporter.install()
        appCoordinator.crashReporter.uploadPendingCrashes(using: appCoordinator.apiClient)

        // Defer all permission-requiring services until after onboarding
        if UserDefaults.standard.bool(forKey: "onboardingComplete") {
            startServices(application)
        }

        // Check if launched from significant location change
        // Report the fix iOS woke us for. Never a made-up position: a 0,0 heartbeat
        // would put the person in the Atlantic on the family's map.
        if launchOptions?[.location] != nil, let fix = CLLocationManager().location,
           CLLocationCoordinate2DIsValid(fix.coordinate), fix.horizontalAccuracy >= 0 {
            appCoordinator.heartbeatService.significantLocationChanged(
                location: Location(
                    latitude: fix.coordinate.latitude, longitude: fix.coordinate.longitude,
                    accuracy: fix.horizontalAccuracy,
                    altitude: fix.verticalAccuracy >= 0 ? fix.altitude : nil,
                    speed: fix.speed >= 0 ? fix.speed : nil, timestamp: fix.timestamp,
                    address: nil, isInSafeZone: nil, safeZoneName: nil
                )
            )
        } else if launchOptions?[.location] != nil {
            // No usable fix yet: still a sign of life, just without a position
            appCoordinator.heartbeatService.recordBeat(source: .significantLocation)
        }
        // Relaunched by a location event (significant change, visit, departure fence):
        // automatic trips catch up from the activity history
        if launchOptions?[.location] != nil {
            appCoordinator.autoTripsWake(.relaunch)
        }

        return true
    }

    func startServices(_ application: UIApplication) {
        #if DEBUG
        if ProcessInfo.processInfo.arguments.contains("-screenshot") { return }
        #endif
        // Push permission is requested after login (AppCoordinator.onLoginComplete),
        // not on the login screen or over Explore Mode.
        appCoordinator.heartbeatService.start()
        // Location (and its permission prompt) starts after login — see
        // AppCoordinator.onLoginComplete — never on the login screen.
        if case .loggedIn = appCoordinator.authState {
            appCoordinator.locationManager.start()
            appCoordinator.resumeSOSModeIfNeeded()
            appCoordinator.startAutoTripsIfEnabled()
        }
        appCoordinator.deviceHealthMonitor.beginMonitoring()
    }

    // MARK: - Push Token

    func application(
        _ application: UIApplication,
        didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data
    ) {
        // Forward APNs token to Firebase Auth (required for phone auth on real devices)
        if Self.firebaseConfigured {
            Auth.auth().setAPNSToken(deviceToken, type: .unknown)
        }
        appCoordinator.registerDeviceToken(deviceToken)
    }

    func application(
        _ application: UIApplication,
        didFailToRegisterForRemoteNotificationsWithError error: Error
    ) {
        #if DEBUG
        print("[AppDelegate] Push registration failed: \(error)")
        #endif
        Diag.log(.push, "registerFailed", ["error": DiagnosticLog.describe(error)])
    }

    /// Version, iOS, and why iOS started us (a background wake explains a quiet log)
    private static func launchFields(_ options: [UIApplication.LaunchOptionsKey: Any]?) -> [String: String] {
        let info = Bundle.main.infoDictionary
        var fields = [
            "version": info?["CFBundleShortVersionString"] as? String ?? "?",
            "build": info?["CFBundleVersion"] as? String ?? "?",
            "ios": UIDevice.current.systemVersion,
            "state": UIApplication.shared.applicationState == .background ? "background" : "foreground",
        ]
        if options?[.location] != nil { fields["wake"] = "significantChange" }
        else if options?[.bluetoothCentrals] != nil { fields["wake"] = "bluetooth" }
        else if options?[.remoteNotification] != nil { fields["wake"] = "push" }
        return fields
    }

    // URL, universal-link and activation events are delivered to the SwiftUI scene,
    // not to this delegate — see ShouDengApp (.onOpenURL / .onContinueUserActivity /
    // scenePhase → AppLifecycleRouter).

    // MARK: - Silent Push (Background Fetch)

    func application(
        _ application: UIApplication,
        didReceiveRemoteNotification userInfo: [AnyHashable: Any],
        fetchCompletionHandler completionHandler: @escaping (UIBackgroundFetchResult) -> Void
    ) {
        // Let Firebase Auth handle silent push for phone verification
        if Self.firebaseConfigured, Auth.auth().canHandleNotification(userInfo) {
            completionHandler(.noData)
            return
        }

        // Silent push received (heartbeat_wake and the rest): a heartbeat with the latest
        // activity, finished before iOS suspends us again
        let heartbeatCoordinator = appCoordinator
        let heartbeatTask = application.beginBackgroundTask(withName: "heartbeat.wake")
        Task { @MainActor in
            await heartbeatCoordinator.handleHeartbeatWake()
            if heartbeatTask != .invalid { application.endBackgroundTask(heartbeatTask) }
        }
        // Watch back changed / the server's heartbeat check woke me: who watches me now
        appCoordinator.pushService.noteWatchStatePush(userInfo)
        // Another guardian took the "no activity" alert: end its lock-screen card here too
        if let personId = GuardianAlertPush.acknowledgedPersonId(fromPush: userInfo) {
            GuardianAlertActivityHooks.end(personId)
        }

        // Silent-alarm check-in window opened on the server: show the "I'm safe" prompt
        if (userInfo["action"] as? String) == "silent_alarm_checkin" {
            SilentAlarmService.shared.handleCheckInPush()
        }
        // A guardian asks "Are you safe?": fetch it so the banner is there when I open the app
        if (userInfo["action"] as? String) == "safety_check_request" {
            let info = userInfo
            Task { @MainActor in SafetyCheckService.shared.handlePush(info, opened: false) }
        }
        // A guardian closed my SOS: drop the local copy so the next press is sent
        if (userInfo["action"] as? String) == "sos_resolved" {
            appCoordinator.pushService.onOwnSOSResolved?()
        }
        // SOS news (the push wakes the app): bring the lock-screen card up to date —
        // the guardian's card shows the SOS, the person's card who is handling it
        if let action = userInfo["action"] as? String,
           ["sos_alert", "sos_acknowledged", "sos_resolved_by_person"].contains(action) {
            let coordinator = appCoordinator
            let task = application.beginBackgroundTask(withName: "sos.card")
            Task { @MainActor in
                // One fetch for pushes arriving together (AppCoordinator.sosPushReceived)
                await coordinator.sosPushReceived()
                if task != .invalid { application.endBackgroundTask(task) }
            }
        }

        // Perform background sensor burst
        appCoordinator.motionService.performBackgroundBurst { result in
            switch result {
            case .prolongedStillness:
                #if DEBUG
                print("[AppDelegate] Background burst: prolonged stillness detected")
                #endif
            case .normal, .unavailable:
                break
            }
            completionHandler(.newData)
        }
    }

    // MARK: - Firebase Config Check

    private static func hasValidFirebaseConfig() -> Bool {
        guard let path = Bundle.main.path(forResource: "GoogleService-Info", ofType: "plist"),
              let dict = NSDictionary(contentsOfFile: path),
              let apiKey = dict["API_KEY"] as? String else {
            return false
        }
        // Placeholder values start with "YOUR_"
        return !apiKey.hasPrefix("YOUR_")
    }
}
