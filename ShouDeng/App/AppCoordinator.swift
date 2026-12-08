import UIKit
import CoreLocation
import Combine
import WidgetKit
#if canImport(FirebaseCrashlytics)
import FirebaseCrashlytics
#endif

// MARK: - App Coordinator
//
// Central nervous system of the app. Wires together all services
// and algorithms, manages state, and routes events between layers.

final class AppCoordinator: ObservableObject {

    // MARK: - Published State

    @Published var currentUser: User?
    @Published var userRole: UserRole = .protected_
    /// Looked after *and* looks after family: the home shows a switch between the two
    /// sides (AppCoordinator+Roles.swift). `userRole` is only the side on screen.
    @Published var hasBothRoles = UserDefaults.standard.bool(forKey: AppCoordinator.bothRolesKey) {
        didSet { UserDefaults.standard.set(hasBothRoles, forKey: Self.bothRolesKey) }
    }
    /// Rides or drives for work on top of being looked after by family: the home gets a
    /// "Work" side next to "My safety" (AppCoordinator+Roles.swift). A pure rider (home
    /// style Rider) has it too, without the extra side.
    @Published var hasWorkRole = UserDefaults.standard.bool(forKey: AppCoordinator.workRoleKey) {
        didSet { UserDefaults.standard.set(hasWorkRole, forKey: Self.workRoleKey) }
    }
    /// The "Work" side is on screen (only with a separate work side)
    @Published var workSideActive = UserDefaults.standard.bool(forKey: AppCoordinator.workSideKey) {
        didSet { UserDefaults.standard.set(workSideActive, forKey: Self.workSideKey) }
    }
    @Published var protectedPersons: [ProtectedPerson] = []  // Guardian sees these
    /// Bumped after a push says someone's status changed (checked in, got home — a
    /// home arrival is not a check-in, so lastCheckIn alone doesn't change): open
    /// timelines load again
    @Published var personStatusVersion = 0
    @Published var myGuardians: [Guardian] = []               // Protected person sees these
    @Published var activeSOSEvent: SOSEvent? {
        didSet {
            if activeSOSEvent == nil, sosConcealed { sosConcealed = false }
            if activeSOSEvent == nil { sosShownSince = nil }
        }
    }
    /// The direct SOS request didn't get through; it is queued and retried on
    /// reconnect / foreground. Cleared when a flush delivers it.
    @Published var sosDeliveryFailed = false
    /// Server-side state of MY active SOS (who was notified, calls, who acknowledged).
    @Published var ownSOSStatus: SOSStatus?
    /// Guardian side: active SOS per protected person id.
    @Published var guardianSOS: [String: SOSStatus] = [:]
    /// Protected side: show SOSActiveView (never for a silent/duress SOS).
    @Published var isSOSScreenPresented = false
    /// My own path since the SOS started (the SOS map draws it)
    @Published var sosLocalTrail: [CLLocationCoordinate2D] = []
    /// Duress code entered to "end" the SOS: the screen closes, the SOS keeps going
    /// Duress code used at "end SOS": the SOS keeps running but nothing on this phone
    /// shows it. Kept across launches so a restart doesn't bring the SOS screen back.
    // MARK: Rider mode (see AppCoordinator+Rider.swift)
    @Published var crew: Crew?
    @Published var crewAlerts: [CrewAlert] = []
    /// Crew mates on their way somewhere ("on my way" from the next stop)
    @Published var crewDeparts: [CrewDepart] = []
    /// A crew mate's SOS to open (push tap)
    @Published var pendingCrewAlertId: String?
    /// Invite code from a crew QR code / link, waiting to be confirmed
    @Published var pendingCrewCode: String?
    @Published var showBikeReport = false
    /// Family watch back (both roles)
    @Published var watchBack: WatchBackOverview?
    /// Settings → Home screen during the demo (never the real setting); Kai starts on Rider
    @Published var demoHomeStyle: String?
    /// Settings → "Sensitive fall detection" during the demo (never the real setting)
    @Published var demoSensitiveFall: Bool?
    /// Street where the rider's SOS started (lock-screen card, SOS screen)
    @Published var riderSOSAddress: String?
    /// Restored from the real account's storage in init — never in Explore Mode, whose
    /// shifts must not leak into (or come from) the real app
    @Published var riderShift: RiderShift?
    /// Rider onboarding: what the sign-up link / choice asked for (rider, partner code)
    @Published var pendingSignupIntent: SignupIntent?
    /// The rider setup flow (after a rider signs up, or Rider chosen in Settings)
    @Published var showRiderSetup = false
    /// Step the setup opens at (the "Finish setting up" card jumps to one)
    var riderSetupStartStep: RiderSetupStep = .ride
    /// The steps the setup shows: the rider setup, or the sign-up's chosen sides
    var setupSteps: [RiderSetupStep] = RiderSetupStep.riderFlow
    /// From GET /v1/user/me: rider profile (platforms, partner, milestones, Rider Free)
    @Published var riderProfile: RiderProfileInfo?
    /// On-device suggestion card: "Riding for work? Try Rider mode"
    @Published var showRiderSuggestion = false
    /// Explore Mode: the rider setup was gone through once (kept in memory only)
    var demoRiderSetupDone = false
    /// Settings → Rider (in memory only in Explore Mode)
    @Published var riderSettings = RiderSettings()
    /// "I've crashed" (rider home, lock-screen card, shoudeng://rider-crash)
    @Published var showCrashReport = false
    /// A shift template's "Start your shift?" reminder was opened
    @Published var pendingShiftTemplateId: String?
    /// A guardian asked me to turn on automatic trips (RootView shows why and where)
    @Published var autoTripRequest: AutoTripRequestNotice?

    @Published var sosConcealed = UserDefaults.standard.bool(forKey: "sos_concealed") {
        didSet { UserDefaults.standard.set(sosConcealed, forKey: "sos_concealed") }
    }
    /// Guardian side: an SOS push was opened — show its response screen.
    @Published var pendingAlertPersonId: String?
    /// Guardian side: a "got home" push was opened — show that person's page (not the SOS screen).
    @Published var pendingPersonDetailId: String?
    @Published var showFallConfirmation = false
    @Published var fallConfirmationDeadline: Date?
    /// The "Are you OK?" check after a detected fall / distress sound / voice command
    @Published var autoSOSCheck: AutoSOSCheck?
    var autoSOSWork: DispatchWorkItem?
    var autoSOSBackgroundTask: UIBackgroundTaskIdentifier = .invalid
    /// The server holds this fall as pending, so it sends the SOS if this phone can't
    var autoSOSServerArmed = false
    /// The next detected fall is the user's "Test fall detection" (nothing is sent)
    var fallTestArmed = false
    /// Manual SOS waiting out its cancel window (see requestSOS).
    @Published var pendingSOS: PendingSOS?
    @Published var currentRiskScores: [String: BaselineScorer.RiskScore] = [:]
    @Published var currentCoverage: DutyScheduler.DayCoverage?
    @Published var authState: AuthManager.AuthState = .unknown
    @Published var showSignup = false
    @Published var showSetupWizard = false
    /// Signed-in user hasn't agreed to the current "data stored in the US" wording yet
    @Published var needsDataTransferConsent = false
    @Published var signupPhone: String?
    @Published var signupCountry: CountryCode?
    /// Login verified this number but found no account: signup opens at the
    /// profile step and reuses that verification (no second SMS).
    @Published var signupPhoneVerified = false
    /// Sign in with Alipay: sent to Alipay, waiting for the person to come back
    @Published var alipayWaiting = false
    /// The Alipay round trip connects Alipay to this account (Settings) instead of signing in
    var alipayConnecting = false
    /// Last Apple / Alipay problem, shown where the person started it
    @Published var identitySignInError: String?
    /// Settings → Sign-in methods: Alipay was just connected
    @Published var alipayJustConnected = false
    @Published var timeline: [TimelineEntry] = []
    @Published var familyPosts: [FamilyPost] = []
    /// The last family-circle refresh failed (the feed shows cached posts or an error).
    @Published var familyFeedRefreshFailed = false
    /// Last family-feed fetch, for the small diagnostic line under an empty feed
    /// (TestFlight reported an empty circle that we could not reproduce).
    @Published var familyFeedDiagnostic: String?
    private var familyFetchTask: Task<Bool, Never>?
    private var familyDeliveriesInFlight = Set<String>()
    /// Posts the server confirmed, and when (kept through a fetch that started earlier).
    private var familyConfirmedAt: [String: Date] = [:]
    @Published var selectedHotline: SelectedHotline?
    @Published var pendingDeepLink: DeepLinkDestination?
    @Published var showInviteAccept = false
    @Published var pendingInviteCode: String?
    /// Set when an SOS was requested from outside the app UI (lock-screen Live Activity
    /// link, `shoudeng://sos`). The user must confirm before anything is sent so that an
    /// arbitrary web link can never raise an SOS on its own.
    @Published var pendingSOSConfirmation: SOSTriggerMethod?
    /// Set by `shoudeng://checkin`: any web page or app can open that link, so it only
    /// asks — the "I'm OK" goes to the family once the person confirms (a spoofed
    /// reassurance is as bad as a spoofed alarm in a safety app).
    @Published var pendingCheckInConfirmation = false

    // Tracking pause (protected person privacy)
    @Published var isTrackingPaused = false
    /// True while the only connection is carrier satellite data (iOS 26.1+):
    /// only SOS, check-ins and thinned location/heartbeat go out.
    @Published var isOnSatellite = false
    @Published var trackingPauseExpiresAt: Date?
    private var trackingPauseTimer: Timer?
    /// A pause a silent / duress / disguise SOS overrode: sharing runs again (safety
    /// first) but the phone goes on showing the pause until it would have run out — an
    /// overridden pause is a sign someone holding the phone could notice. Not stored,
    /// like the pause itself.
    @Published private(set) var concealedPauseExpiresAt: Date?
    /// What the person's screens show: paused, or an overridden pause still shown
    var showsTrackingPaused: Bool { isTrackingPaused || concealedPauseExpiresAt != nil }

    // MARK: - Infrastructure

    let offlineQueue: OfflineQueue
    let apiClient: APIClient
    /// Explore Mode coordinator: on-device demo data, no real side effects.
    let isDemo: Bool
    /// Preferences store. The demo coordinator gets a throw-away suite so the
    /// real UserDefaults are never touched.
    let defaults: UserDefaults
    let authManager: AuthManager
    /// The demo coordinator gets its own in-memory store (never the real one).
    let localStore: LocalStore

    // MARK: - Services

    let connectivity = ConnectivityMonitor()
    let locationManager = AdaptiveLocationManager()
    /// "Arrived home → tell my family" (home is kept on this phone only)
    lazy var homeArrival = HomeArrivalStore(defaults: defaults)
    /// The second place and the way since leaving a place (home map; this phone only)
    lazy var places = PlacesStore(defaults: defaults)
    /// Safe zones from the server; home (when on) is added to them for monitoring
    var serverSafeZones: [SafeZone] = []
    /// Which country the phone is in (Apple's geocoder), sent with each location report
    let deviceCountry = DeviceCountryResolver()
    let motionService = MotionService()
    let heartbeatService = HeartbeatService()
    let pushService = PushService()
    let escalationEngine = EscalationEngine()
    let baselineScorer = BaselineScorer()
    let dutyScheduler = DutyScheduler()
    let deviceHealthMonitor = DeviceHealthMonitor()
    let crashReporter = CrashReporter.shared
    let liveActivityManager = GuardianActivityManager()
    /// The guardian's lock-screen alert (no activity), started by the server
    lazy var guardianAlertActivities = GuardianAlertActivityManager(apiClient: apiClient)
    let locationService = ReactiveLocationService()
    let distressDetectionService = DistressDetectionService()
    let voiceCommandService = VoiceCommandService()
    let audioCoordinator = AudioSessionCoordinator()
    let keyManager = KeyManager()
    lazy var e2eEncryption = E2ELocationEncryption(keyManager: keyManager)
    let storeKitManager: StoreKitManager
    let locationBatchUploader = LocationBatchUploader()
    let voiceNoteService = VoiceNoteService()
    let bleTrackerService = BLETrackerService.shared
    let tripRecordingService = TripRecordingService()

    // MARK: - Load control (audit 2026-12-05, section F)

    /// One request at a time per list, and not again within `listFreshness`.
    let loadDeduper = InFlightDeduper()
    static let listFreshness: TimeInterval = 10
    /// The timeline and family posts restored at launch, decoded off the main thread
    /// (restoreLocalState). Whatever builds on them waits for it: their fetches and
    /// the widget. Cancelled by a sign-out that comes first.
    var localRestore: Task<Void, Never>?
    /// While the launch restore runs, the timeline and family posts are never written:
    /// the in-memory lists hold only what was added since launch, and writing them
    /// would replace the history on disk (lost if the app is then killed). The merge
    /// writes them; a cancelled restore (sign-out) writes nothing.
    var localRestorePending = false
    /// What a household refresh runs (test hook; default: StoreKitManager).
    lazy var householdRefresh: () async -> Void = { [weak self] in await self?.storeKitManager.refreshHousehold() }
    /// The last sign-in / foreground flush: when, and which queued items it saw.
    var lastLaunchFlush: (at: Date, items: Set<String>)?
    /// Sign-in and becoming active both flush at launch, a moment apart.
    static let launchFlushCoalesce: TimeInterval = 3
    /// What was last sent at login (locale, notification prefs, push token, purchases).
    var syncFingerprints: SyncFingerprints { SyncFingerprints(defaults: defaults) }
    /// Re-sent after this long even if unchanged (in case the server lost it).
    static let syncResendAge: TimeInterval = 7 * 24 * 3600
    /// The push token is re-sent daily: a token the server lost means SOS alerts that
    /// never arrive, which a week is too long to leave.
    static let deviceTokenResendAge: TimeInterval = 24 * 3600
    /// The login burst waits for the foreground when the process started in the
    /// background (significant location change, silent push, background task).
    var foregroundBurstPending = false
    /// Test hook: whether the app is in the background right now.
    var appIsInBackground: () -> Bool = {
        Thread.isMainThread ? UIApplication.shared.applicationState == .background : false
    }
    /// ETag of the last GET /v1/crew and the crew it described.
    var crewETag: (etag: String, crew: Crew?)?
    /// SOS pushes arriving together are answered with one fetch.
    var sosPushFetch: Task<Void, Never>?
    /// Last location report a watched-back guardian sent (lower cadence).
    var lastGuardianLocationReport: (at: Date, latitude: Double, longitude: Double)?
    /// Last heartbeat a guardian nobody watches sent (one per `unwatchedHeartbeatInterval`).
    var lastUnwatchedHeartbeat: Date?
    /// Automatic trips, vehicle exits and places (AppCoordinator+AutoTrips.swift)
    lazy var autoTripEngine: AutoTripEngine = makeAutoTripEngine()

    private var cancellables = Set<AnyCancellable>()

    // Lock-screen card during an SOS (AppCoordinator+LockScreen.swift)
    /// The card speaks to whoever finds the phone
    var sosCardBystander = false
    var sosCardAddress: String?
    /// The SOS went out silently (lock-screen silent SOS): the card stays calm, also
    /// after a relaunch
    var sosCardSilent: Bool {
        get { UserDefaults.standard.bool(forKey: "sos_card_silent") }
        set { UserDefaults.standard.set(newValue, forKey: "sos_card_silent") }
    }
    var bystanderTask: Task<Void, Never>?
    /// Guardian: the SOS on the card, "On my way" already sent, street names by place
    var guardianCardSOSId: String?
    var guardianAckSent = Set<String>()
    var guardianSOSAddresses: [String: String] = [:]

    // MARK: - Init

    /// Everything that differs between the real app and Explore Mode.
    struct Environment {
        var isDemo: Bool
        var baseURL: String
        var sessionConfiguration: URLSessionConfiguration
        var offlineQueue: OfflineQueue
        var defaults: UserDefaults
        /// Hong Kong relay for mainland-China networks; nil = none (Explore Mode, tests).
        var relayBaseURL: String? = nil

        static func live() -> Environment {
            Environment(isDemo: false, baseURL: AppCoordinator.resolveBaseURL(),
                        sessionConfiguration: .default, offlineQueue: OfflineQueue(), defaults: .standard,
                        relayBaseURL: AppCoordinator.resolveRelayURL())
        }
    }

    convenience init() {
        self.init(environment: .live())
    }

    init(environment: Environment) {
        isDemo = environment.isDemo
        localStore = environment.isDemo ? .inMemory() : .shared
        defaults = environment.defaults
        offlineQueue = environment.offlineQueue

        // Register default: lock screen card enabled by default
        defaults.register(defaults: ["lockscreen_card_enabled": !environment.isDemo])

        let config = APIClient.Config(
            baseURL: environment.baseURL,
            relayBaseURL: environment.relayBaseURL
        )
        apiClient = APIClient(config: config, offlineQueue: offlineQueue, sessionConfiguration: environment.sessionConfiguration,
                              defaults: environment.defaults)
        #if DEBUG
        print("[AppCoordinator] API base URL: \(config.baseURL), relay: \(apiClient.route.relay ?? "none")")
        #endif
        authManager = AuthManager(api: apiClient, defaults: environment.defaults, restore: !environment.isDemo)
        if !environment.isDemo, let data = UserDefaults.standard.data(forKey: "rider_shift") {
            riderShift = try? JSONDecoder().decode(RiderShift.self, from: data)
        }
        if !environment.isDemo, let data = UserDefaults.standard.data(forKey: RiderSettings.storageKey),
           let saved = try? JSONDecoder().decode(RiderSettings.self, from: data) {
            riderSettings = saved.sanitized()
        }
        // Unit tests drive StoreKit through SKTestSession; the test host must not start
        // listening to the real App Store first (on a fresh simulator that process then
        // never sees the test configuration's products)
        let hostingUnitTests = ProcessInfo.processInfo.environment["XCTestSessionIdentifier"] != nil
        storeKitManager = StoreKitManager(apiClient: apiClient, observeTransactions: !environment.isDemo && !hostingUnitTests)

        // Wire 401 auto-refresh: when server returns 401, attempt token refresh.
        // In dev bypass mode, suppress logout to avoid wiping local state.
        apiClient.onUnauthorized = { [weak self] in
            guard let self else { return false }
            // Only a signed-in session can be refreshed or ended. A 401 while
            // signing in (or before the keychain is readable) must not run logout,
            // which would throw away the code just sent, a pending Apple/Alipay
            // sign-in, and the onboarding state.
            guard case .loggedIn = await MainActor.run(body: { self.authManager.state }) else { return false }
            do {
                try await self.authManager.refreshToken()
                return true
            } catch {
                // Only log out on a definitive 401/403 from /refresh — never on a
                // timeout / 5xx / 429 (that would discard the session mid-SOS).
                if AuthManager.refreshFailureIsDefinitive(error) {
                    await MainActor.run { self.authManager.logout() }
                }
                return false
            }
        }

        // The access token is refreshed ahead of its expiry (not only after a 401)
        let auth = authManager
        apiClient.beforeRequest = { [weak auth] in auth?.refreshAheadIfDue() }

        // Queued requests belong to the user who made them
        apiClient.currentOwnerId = { [weak self] in
            self?.authManager.currentUserId ?? KeychainHelper.shared.read(.userId)
        }
        apiClient.onQueuedItemsDelivered = { [weak self] items in
            self?.handleQueuedItemsDelivered(items)
        }
        connectivity.onBecameReachable = { [weak self] in
            guard let self, case .loggedIn = self.authState else { return }
            Task { await self.apiClient.flushOfflineQueue() }
        }
        // Items held back by a breaker / backoff go when the hold ends (not in the
        // sample family, nor in the unit-test host, whose stub server is shared)
        apiClient.flushesWhenHoldEnds = !environment.isDemo && !hostingUnitTests
        connectivity.onSatelliteChanged = { [weak self] onSatellite in
            guard let self else { return }
            self.apiClient.satellitePolicy.isOnSatellite = onSatellite
            self.isOnSatellite = onSatellite
        }
        if !environment.isDemo {
            connectivity.start()
        }

        // Sync initial auth state before Combine subscription delivers asynchronously
        authState = authManager.state

        // Explore Mode must not rebind the app-wide safety singletons (dead-man
        // switch, BLE, disguise…) to the demo coordinator, nor watch the network.
        if !environment.isDemo {
            configureSingletons()
        }

        wireServices()
        restoreLocalState()
        // Launched before the first unlock: home is read again once the phone is unlocked
        watchProtectedDataForHomeArrival()
        // An SOS or a sharing pause ended (shift end calls it itself): an arrival held
        // at home goes now
        if !environment.isDemo {
            Publishers.CombineLatest3($activeSOSEvent.map { $0 != nil }, $isTrackingPaused,
                                      $concealedPauseExpiresAt.map { $0 != nil })
                .map { $0 || $1 || $2 }
                .removeDuplicates()
                .dropFirst()
                .filter { !$0 }
                .receive(on: DispatchQueue.main)
                .sink { [weak self] _ in self?.homeArrivalHoldEnded() }
                .store(in: &cancellables)
        }
        observeAuthState()
        observeLanguageChange()
        // Start Live Activity after restoring local state (so we have cached user/guardian data)
        if case .loggedIn = authState,
           defaults.bool(forKey: "lockscreen_card_enabled"),
           currentUser != nil {
            startLiveActivityIfNeeded()
        }
    }

    private func configureSingletons() {
        // Wire silent alarm service
            SilentAlarmService.shared.configure(apiClient: apiClient)
            SilentAlarmService.registerNotificationCategory()

            // Wire BLE tracker service
            bleTrackerService.configure(
                apiClient: apiClient,
                onSOSTrigger: { [weak self] in
                    self?.requestSOS(method: .bluetoothButton)
                },
                onSeparationAlert: { [weak self] tag in
                    self?.addTimelineEntry(type: .guardianAlert, description: String(format: LanguageManager.shared.localized("timeline.bleOut"), tag.name))
                    self?.notifyGuardiansOfSeparation(tagName: tag.name)
                },
                onReunion: { [weak self] tag in
                    self?.addTimelineEntry(type: .enteredSafeZone, description: String(format: LanguageManager.shared.localized("timeline.bleBack"), tag.name))
                }
            )

            // Wire trip recording service
            tripRecordingService.configure(apiClient: apiClient)

            // Wire dead man switch — expiry raises the SOS through triggerSOS
            DeadManSwitchService.shared.configure(apiClient: apiClient, locationManager: locationManager)
            DeadManSwitchService.shared.onTriggerSOS = { [weak self] method in
                self?.triggerSOS(method: method)
            }
            FakeCallService.shared.onTriggerSOS = { [weak self] method in
                self?.triggerSOS(method: method)
            }
            DeadManSwitchService.registerNotificationCategories()

            // Wire disguise mode — pass self as SOS trigger target
            DisguiseModeService.shared.configure(coordinator: self)

            // Emergency audio recording: lock-screen intents, auto-record during SOS, uploads
            MainActor.assumeIsolated {
                EmergencyRecordingService.shared.configure(coordinator: self)
                // Emergency video: in-app camera, lock-screen camera hand-off, uploads
                EmergencyVideoService.shared.configure(coordinator: self)
            }
    }

    // MARK: - Language Change Observer

    private func observeLanguageChange() {
        // Safety timer started / extended / ended: the lock-screen card follows
        NotificationCenter.default.addObserver(
            forName: DeadManSwitchService.didChangeNotification, object: nil, queue: .main
        ) { [weak self] _ in
            self?.refreshLiveActivityTimer()
        }
        NotificationCenter.default.addObserver(
            forName: LanguageManager.languageDidChangeNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            guard let self, !self.isDemo else { return }
            self.syncLocaleToServer()
            // Restart Live Activity so it picks up the new language
            self.liveActivityManager.endAllActivities()
            if defaults.bool(forKey: "lockscreen_card_enabled") {
                self.startLiveActivityIfNeeded()
            }
        }
    }

    // MARK: - Base URL

    static func resolveBaseURL() -> String {
        if let override = Bundle.main.infoDictionary?["API_BASE_URL"] as? String, !override.isEmpty {
            return override
        }
        #if DEBUG
        // Local verification against a stub: launch with `-apiBaseURL http://127.0.0.1:PORT/api`
        if let override = UserDefaults.standard.string(forKey: "apiBaseURL"), !override.isEmpty {
            return override
        }
        #endif
        #if QA_HARNESS
        // QA harness: point to emulator with seed project ID
        return "http://127.0.0.1:5001/sweethome-d1edd/us-central1/api"
        #elseif DEBUG
        return "http://127.0.0.1:5001/sweethome-b4e82/us-central1/api"
        #else
        return "https://us-central1-sweethome-b4e82.cloudfunctions.net/api"
        #endif
    }

    /// Info.plist API_RELAY_URL: the Hong Kong relay (https://api.<domain>, no /api),
    /// used when the primary can't be reached (docs/ops/CHINA-RELAY.md). Empty = off.
    static func resolveRelayURL() -> String? {
        #if DEBUG
        // Local verification: launch with `-apiRelayURL http://127.0.0.1:PORT`
        if let override = UserDefaults.standard.string(forKey: "apiRelayURL"), !override.isEmpty {
            return override
        }
        #endif
        guard let value = Bundle.main.infoDictionary?["API_RELAY_URL"] as? String else { return nil }
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
        // An unexpanded build setting ("$(API_RELAY_URL)") counts as unset
        return trimmed.isEmpty || trimmed.hasPrefix("$(") ? nil : trimmed
    }

    // MARK: - Restore Local State

    private func restoreLocalState() {
        if let user = localStore.loadCurrentUser() {
            currentUser = user
        }
        if let role = localStore.loadUserRole() {
            userRole = role
        }
        myGuardians = localStore.loadGuardians()
        protectedPersons = localStore.loadProtectedPersons()
        activeSOSEvent = localStore.loadActiveSOSEvent()
        // The rider home shows the crew before GET /v1/crew answers
        crew = localStore.loadCrew()
        // The two big ones (up to 200 timeline entries, the family feed with comments)
        // are read now — so a save made meanwhile can't change what is restored — and
        // decoded off the main thread, right after the first frame
        let timelineData = localStore.readTimelineData()
        let postsData = localStore.readFamilyPostsData()
        let store = localStore, demo = isDemo, settings = defaults, myId = currentUser?.id
        localRestorePending = true
        localRestore = Task { @MainActor [weak self] in
            let (entries, posts) = await Task.detached(priority: .userInitiated) {
                (store.decodeTimeline(timelineData),
                 Self.restoredFamilyPosts(store.decodeFamilyPosts(postsData), store: store,
                                          isDemo: demo, defaults: settings, myId: myId))
            }.value
            guard let self, !Task.isCancelled else { return }
            self.applyRestored(timeline: entries, familyPosts: posts)
        }

        // Load safe zones into location manager
        serverSafeZones = localStore.loadSafeZones()
        applyMonitoredZones()
    }

    /// Cached family posts; sends cut short become "not sent", and failed sends
    /// kept by older builds become unsent posts with Retry (once per install).
    /// Any thread (it runs in the background at launch).
    private static func restoredFamilyPosts(_ cached: [FamilyPost], store: LocalStore, isDemo: Bool,
                                            defaults: UserDefaults, myId: String?) -> [FamilyPost] {
        var posts = FamilyFeedSync.interruptedSendsFailed(cached)
        let migratedKey = "familyFeed.legacyUnsentMigrated"
        if !isDemo && !defaults.bool(forKey: migratedKey) {
            posts = FamilyFeedSync.legacyFailedSends(posts, myId: myId) { fileURL in
                guard let data = try? Data(contentsOf: fileURL),
                      let jpeg = FamilyMediaEncoder.jpegForUpload(data) else { return nil }
                let name = "\(UUID().uuidString)_0.jpg"
                store.saveFamilyMedia(jpeg, name: name)
                return name
            }
            defaults.set(true, forKey: migratedKey)
            store.saveFamilyPosts(posts)
        }
        return posts
    }

    /// The decoded launch files. Anything added since launch (an SOS or check-in entry,
    /// a post being written) stays, in front; nothing restored replaces it.
    func applyRestored(timeline restoredTimeline: [TimelineEntry], familyPosts restoredPosts: [FamilyPost]) {
        localRestorePending = false
        // Added since launch (not written yet): merged, then written once
        if !timeline.isEmpty {
            let added = Set(timeline.map(\.id))
            let merged = (timeline + restoredTimeline.filter { !added.contains($0.id) })
                .sorted { $0.timestamp > $1.timestamp }
            timeline = Array(merged.prefix(200))
            persistTimeline()
        } else if !restoredTimeline.isEmpty {
            timeline = restoredTimeline
        }
        if !familyPosts.isEmpty {
            let added = Set(familyPosts.map(\.id))
            familyPosts += restoredPosts.filter { !added.contains($0.id) }
            persistFamilyPosts()
        } else if !restoredPosts.isEmpty {
            familyPosts = restoredPosts
        }
        if !restoredPosts.isEmpty {
            // The lock-screen card started at launch without the latest family post
            if case .loggedIn = authState, liveActivityManager.isRunning { refreshLiveActivityOverview() }
        }
    }

    /// Waits for the launch restore (no-op once done). Call before reading or merging
    /// into `timeline` / `familyPosts` from a fetch.
    /// Sign-out before the restore finished: drop it; nothing restored or added is written.
    func cancelLocalRestore() {
        localRestore?.cancel()
        localRestore = nil
        localRestorePending = false
    }

    func awaitLocalRestore() async {
        let restore = await MainActor.run { self.localRestore }
        await restore?.value
    }

    // MARK: - Auth State Observer

    private func observeAuthState() {
        authManager.$state
            .removeDuplicates()
            .receive(on: DispatchQueue.main)
            .sink { [weak self] state in
                guard let self else { return }
                let previous = self.authState
                // Mirror auth state as a @Published property on the coordinator,
                // since nested ObservableObject changes don't auto-propagate
                // to views that observe the coordinator via @EnvironmentObject.
                self.authState = state
                switch state {
                case .loggedIn(let userId):
                    // Someone else signed in on the screen a failed restore showed:
                    // the earlier account's data (kept for its own return) goes now
                    if Self.signInReplacesUnreadableSession(previous: previous, newUserId: userId,
                                                            storedUserId: self.localStore.loadCurrentUser()?.id) {
                        self.onLogout()
                    }
                    if case .loggedIn = previous {} else {
                        Diag.log(.auth, previous == .loggedOut ? "signedIn" : "sessionRestored",
                                 ["role": self.authManager.lastLoginRole ?? self.userRole.rawValue])
                    }
                    defaults.set(userId, forKey: "currentUserId")
                    // Another account's safe word / duress code must not act for this one
                    if !self.isDemo { KeychainHelper.shared.claimSafetySecrets(for: userId) }
                    self.heartbeatService.userId = userId
                    #if canImport(FirebaseCrashlytics)
                    Crashlytics.crashlytics().setUserID(userId)
                    #endif
                    // Set role from login/signup response immediately
                    if let roleStr = self.authManager.lastLoginRole,
                       let role = UserRole(rawValue: roleStr) {
                        self.userRole = role
                        self.localStore.saveUserRole(role)
                    }
                    self.onLoginComplete(userId: userId)
                case .loggedOut:
                    // Clean up only when a session actually ended — not on every
                    // launch while signed out (that reset onboarding each time)
                    // (or when an earlier session's data is still on the phone)
                    if case .loggedIn = previous { Diag.log(.auth, "signedOut"); self.onLogout() }
                    else if self.localStore.loadCurrentUser() != nil { self.onLogout() }
                case .restoreFailed:
                    // The keychain could not be read: sign-in is shown, but nothing is
                    // cleaned up (no onLogout) — the session is most likely still there
                    // and is read again on the next foreground.
                    Diag.log(.auth, "sessionUnreadable")
                case .unknown:
                    break
                }
            }
            .store(in: &cancellables)
    }

    /// A sign-in after `.restoreFailed` by a different account than the one whose data
    /// is on the phone: clean up as a sign-out would have (pure, for tests).
    static func signInReplacesUnreadableSession(previous: AuthManager.AuthState, newUserId: String,
                                                storedUserId: String?) -> Bool {
        guard previous == .restoreFailed, let storedUserId else { return false }
        return storedUserId != newUserId
    }

    private func onLoginComplete(userId: String) {
        scheduleHeartbeatRefresh()
        // Flush any queued offline requests
        flushQueueAtLaunch()

        // Location + notification permissions are requested only once someone is signed in
        if !isDemo, UserDefaults.standard.bool(forKey: "onboardingComplete") {
            locationManager.start()
            resumeSOSModeIfNeeded()
            pushService.registerForPushNotifications()
            UIApplication.shared.registerForRemoteNotifications()
        }

        // Automatic trips: the engine runs on this phone in any case
        startAutoTripsIfEnabled()

        // Configure location batch uploader for offline → batch mode
        if let userId = currentUser?.id {
            locationBatchUploader.configure(apiClient: apiClient, userId: userId)
        }

        // Check for widget-triggered SOS / check-in
        checkWidgetSOSIntent()
        processPendingWidgetActions()

        // Started in the background (significant location change, silent push,
        // background task): nobody looks at the screen, so the dozen requests that
        // refresh it wait for the foreground. An SOS of mine is still checked.
        if appIsInBackground(), !isDemo {
            foregroundBurstPending = true
            Diag.log(.app, "loginBurstDeferred")
            if activeSOSEvent != nil { Task { await refreshOwnSOSStatus() } }
        } else {
            runForegroundBurst(userId: userId)
        }

        // Guardians who opted in to SOS Critical Alerts get the iOS permission
        // prompt (shown once; later calls just read the current setting).
        // Only after an explicit opt-in (consent card or settings) — a guardian who
        // never saw the choice is not prompted at login.
        if isGuardianSide, defaults.object(forKey: Self.sosCriticalAlertsKey) as? Bool == true {
            pushService.requestCriticalAlertPermission()
        }

        syncWidgetState()

        #if DEBUG
        // Simulator verification hooks (launch arguments)
        if let personId = defaults.string(forKey: "debugOpenSOSAlert") {
            DispatchQueue.main.asyncAfter(deadline: .now() + 2) { [weak self] in
                self?.pendingAlertPersonId = personId
                Task { await self?.fetchGuardianSOS(personId: personId) }
            }
        }
        if defaults.bool(forKey: "debugTriggerSOS") {
            DispatchQueue.main.asyncAfter(deadline: .now() + 2) { [weak self] in self?.triggerSOS(method: .longPress) }
        }
        #endif

        // Apply any pending deep link that arrived before login
        if let pending = pendingDeepLink {
            pendingDeepLink = nil
            applyDeepLink(pending)
        }
    }

    /// What a sign-in (or a launch that restored the session) refreshes for the screen.
    /// Runs at once in the foreground; after a background launch on the first foreground.
    func runForegroundBurst(userId: String) {
        foregroundBurstPending = false
        // Back after hours: the access token has expired. Renew it first — otherwise
        // every request below gets a 401, waits for the same refresh and goes again.
        // (Only this burst waits; SOS and everything else keep their own 401 path.)
        if !isDemo, authManager.accessTokenExpired() {
            let auth = authManager
            Task { @MainActor [weak self] in
                await auth.refreshIfExpired()
                // Signed out or another account while it renewed: not this burst's
                guard let self, auth.currentUserId == userId else { return }
                self.sendForegroundBurst(userId: userId)
            }
            return
        }
        sendForegroundBurst(userId: userId)
    }

    /// How long launch GETs may go out on the relay too (when the primary hasn't
    /// answered for a while: first launch in mainland China, or after the relay's 24 h)
    static let launchHedgeWindow: TimeInterval = 30

    private func sendForegroundBurst(userId: String) {
        if !isDemo { apiClient.hedgeGETs(for: Self.launchHedgeWindow) }
        // Tell the server which language / time zone to use for my pushes,
        // SMS and voice calls, and when my local "on duty" hours are (when changed)
        syncLocaleToServer()

        // Automatic trips: the account's choice (server copy)
        Task { await refreshAutoTripSettings() }

        // Fetch fresh data from server, then restart Live Activity with real data
        // Independent requests run side by side (they used to wait for each other —
        // seven round trips in a row on a slow network). Only the profile has to come
        // first: it says which side(s) this account has.
        // A restored session knows its side(s) from the last launch: the lists start
        // with the profile instead of after it. A fresh sign-in waits for the profile.
        let cachedSides: (guardian: Bool, protected: Bool)? =
            currentUser?.id == userId ? (isGuardianSide, isProtectedSide) : nil
        Task {
            async let consent: Void = syncConsentRecords()
            async let watchBack: Void = fetchWatchBack()
            async let early: Void = self.loadSideLists(guardian: cachedSides?.guardian ?? false,
                                                       protected: cachedSides?.protected ?? false)
            await fetchUserProfile()
            // Signed in (not signed up) through a crew / partner link
            await MainActor.run { self.applyPendingRiderIntent() }
            // Both sides for someone who has both (the side on screen doesn't matter).
            // Only a side the profile added is loaded now (the early ones are running).
            let (guardianSide, protectedSide) = await MainActor.run { (self.isGuardianSide, self.isProtectedSide) }
            async let late: Void = self.loadSideLists(guardian: guardianSide && cachedSides?.guardian != true,
                                                      protected: protectedSide && cachedSides?.protected != true)
            _ = await (consent, watchBack, early, late)
            await MainActor.run {
                if defaults.bool(forKey: "lockscreen_card_enabled") {
                    startLiveActivityIfNeeded()
                }
                // The guardian's lock-screen alert: the server starts it with a push-to-start token
                if !self.isDemo, let uid = self.authManager.currentUserId {
                    if self.isGuardianSide, !self.protectedPersons.isEmpty {
                        self.guardianAlertActivities.activate(account: uid)
                    } else if !self.isGuardianSide {
                        self.guardianAlertActivities.endAll()
                    }
                }
            }
        }

        // Sync subscription status from StoreKit (catches overnight expirations/renewals),
        // and tell the server about subscriptions it hasn't seen (bought on another
        // device, restored, renewed while offline) — at most daily unless they changed.
        // Purchases carry this account's token.
        if !isDemo {
            let storeKit = storeKitManager
            let fingerprints = syncFingerprints
            Task { @MainActor in
                storeKit.setAccount(userId)
                await storeKit.refreshSubscriptionStatus()
                await storeKit.syncEntitlementsWithServerIfDue(fingerprints: fingerprints, account: userId)
            }
        }

        // Sync local notification preferences to server (when changed)
        syncNotificationPrefs()
    }

    /// Flush the offline queue — once for sign-in and becoming active a moment apart
    /// (a cold launch does both): the second is skipped when it would only find what
    /// the first one already took (nothing queued since).
    func flushQueueAtLaunch(now: Date = Date()) {
        let items = Set(offlineQueue.peekAll().map(\.id))
        if let last = lastLaunchFlush, now.timeIntervalSince(last.at) < Self.launchFlushCoalesce,
           now >= last.at, items.isSubset(of: last.items) {
            return
        }
        lastLaunchFlush = (now, items)
        let api = apiClient
        Task { await api.flushOfflineQueue() }
    }

    /// The lists of one or both sides, side by side.
    private func loadSideLists(guardian: Bool, protected: Bool) async {
        await withTaskGroup(of: Void.self) { group in
            if guardian {
                group.addTask { await self.fetchProtectedPersons() }
            }
            if protected {
                group.addTask { await self.fetchGuardians() }
                group.addTask { await self.fetchSafeZones() }
                group.addTask { await self.refreshOwnSOSStatus() }
            }
        }
    }

    private func onLogout() {
        // The previous account's cached timeline / posts must not come back after this
        cancelLocalRestore()
        // The next account's sign-in flushes its own items
        lastLaunchFlush = nil
        cancelHeartbeatRefresh()
        ActivityMonitor.shared.reset()
        hasBothRoles = false
        hasWorkRole = false
        workSideActive = false
        if !isDemo {
            liveActivityManager.endAllActivities()
            guardianAlertActivities.endAll()
        }
        if !isDemo {
            // The next person to sign in on this phone agrees for themselves
            UserDefaults.standard.removeObject(forKey: "terms_accepted_version")
            UserDefaults.standard.removeObject(forKey: "guardian_duty_version")
        }
        if !isDemo {
            let storeKit = storeKitManager
            Task { @MainActor in storeKit.setAccount(nil) }
        }
        currentUser = nil
        protectedPersons = []
        myGuardians = []
        activeSOSEvent = nil
        timeline = []
        familyPosts = []
        familyFeedRefreshFailed = false
        selectedHotline = nil
        showSignup = false
        signupPhone = nil
        signupCountry = nil
        signupPhoneVerified = false
        showInviteAccept = false
        pendingInviteCode = nil
        pendingCheckInConfirmation = false
        isTrackingPaused = false
        trackingPauseExpiresAt = nil
        concealedPauseExpiresAt = nil
        trackingPauseTimer?.invalidate()
        trackingPauseTimer = nil
        locationManager.isTrackingPaused = false
        audioCoordinator.stopAll()
        keyManager.clearPeerKeys()
        locationBatchUploader.stop()
        locationBatchUploader.clearAll()
        if !isDemo {
            // Home and its arrivals are this account's: the next one starts without them
            serverSafeZones = []
            homeArrival.reset()
            places.reset()
            applyMonitoredZones()
            // Nobody is signed in: no background location, no trip for the next account
            locationManager.stop()
            autoTripsSignOut()
            let trips = tripRecordingService
            Task { @MainActor in trips.resetForSignOut() }
        }
        homeTimerForWidget = nil
        localStore.clearAll()
        // The medical card is PII: the next user on this phone must not inherit it
        MedicalCardCache.clear()
        // Preserve SOS-critical requests across logout — they must reach the server.
        // They are tagged with their owner and only replay when that user signs in again.
        offlineQueue.retainOnly { ($0.isSOS || $0.duringSOS == true) && $0.ownerId != nil }
        sosRetryTask?.cancel()
        sosRetryTask = nil
        guardianSOS = [:]
        ownSOSStatus = nil
        pendingAlertPersonId = nil
        pendingPersonDetailId = nil
        sosDeliveryFailed = false
        if !isDemo {
            WidgetDataStore.clear()
            WidgetCenter.shared.reloadAllTimelines()
        }

        // Clear all user-specific UserDefaults
        let userKeys = [
            "onboardingComplete",
            "selected_hotline",
            "medical_card_cache",
            "custom_emergency_contacts",
            "local_emergency_contacts_v2",
            "notif_sos_alerts",
            "notif_checkin_reminder",
            "notif_checkin_overdue",
            "notif_family_feed",
            Self.notifDeviceOfflineKey,
            Self.notifInactivityKey,
            CheckInReminder.enabledKey,
            CheckInReminder.minutesKey,
            "login_failed_attempts",
            "login_lockout_until",
            "signup_failed_attempts",
            "signup_lockout_until",
            "setupWizardComplete",
            "distress_detection_enabled",
            "voice_command_enabled",
            // Holds family names and cities
            "world_clock_settings_v2",
        ]
        for key in userKeys {
            defaults.removeObject(forKey: key)
        }
        CheckInReminder.cancel()   // signed out: no daily check-in reminder
        if !isDemo { Task { @MainActor in WorldClockSettings.shared.load() } }
        // The next account sends its own locale, prefs, token and purchases
        syncFingerprints.clearAll()
        foregroundBurstPending = false
        crewETag = nil
        // Rider state is this account's: the next one isn't on this shift, in this crew,
        // or using these SOS cancel-window choices
        crew = nil
        crewAlerts = []
        riderShift = nil
        riderSettings = RiderSettings()
        riderProfile = nil
        if !isDemo {
            UserDefaults.standard.removeObject(forKey: "rider_shift")
            UserDefaults.standard.removeObject(forKey: RiderSettings.storageKey)
            Task { @MainActor in SafetyCheckService.shared.resetForSignOut() }
        }
        sosPushFetch?.cancel()
        sosPushFetch = nil
        lastGuardianLocationReport = nil
        lastUnwatchedHeartbeat = nil
        defaults.removeObject(forKey: Self.watchedBackKey)
        defaults.removeObject(forKey: Self.watchedBackAtKey)
        // The next account starts without this one's backoff / open breaker
        apiClient.resetResilienceState()
        let deduper = loadDeduper
        Task { @MainActor in deduper.reset() }
    }

    // MARK: - Scene Lifecycle (driven by ShouDengApp scenePhase)

    func sceneDidBecomeActive() {
        // The saved session couldn't be read at launch: read it again now
        authManager.retryRestoreIfNeeded()
        // Back from the Alipay app without its "back to the app" link: check once
        if alipayWaiting { Task { await finishAlipaySignIn(quiet: true) } }
        guard case .loggedIn = authState else { return }
        // The access token is close to expiry: renew it now, not after a 401
        authManager.refreshAheadIfDue()
        // Launched in the background earlier: the screen's data now
        if foregroundBurstPending, !isDemo, let userId = authManager.currentUserId {
            runForegroundBurst(userId: userId)
        }
        // Signed in only: a heartbeat without a session got a 401, which signed the
        // person out again in the middle of logging in. (It is marked in flight, so
        // the flush below doesn't send it a second time.)
        heartbeatService.appDidBecomeActive()
        // Permissions changed in iOS Settings while away (logged only when changed)
        if !isDemo { PushService.logNotificationPermission() }
        // An SOS a guardian closed while we were away: drop the stale local copy
        if activeSOSEvent != nil, !isDemo { Task { await refreshOwnSOSStatus() } }
        // The person is here: the lock-screen card is theirs again (not the bystander's)
        personReturnedDuringSOS()
        // A guardian coming back after hours sees current place, battery and status
        // (and not someone who has since removed them)
        if isGuardianSide, !isDemo { Task { await fetchProtectedPersons() } }
        // Fall detection runs while the app is open, for the person being protected —
        // also while they look at the family side (matches NSMotionUsageDescription)
        if isProtectedSide {
            motionService.startForegroundMonitoring()
        }
        // Automatic trips: permissions may have changed in Settings; catch up
        startAutoTripsIfEnabled()
        autoTripsWake(.foreground)
        // Flush queued requests (SOS, check-ins, locations) now that we're in front
        flushQueueAtLaunch()
        // Watch back: requests answered / guardians I watch, while we were away
        Task { await fetchWatchBack() }
        // A fall check that ran out while we were suspended: send now
        resumeAutoSOSCheckIfOverdue()
        // Long cycling stretches on several days: suggest Rider mode (on-device only)
        evaluateRiderSuggestion()
        // The SOS widget/intent may have fired while we were suspended
        checkWidgetSOSIntent()
        processPendingWidgetActions()
    }

    /// Check-in / "I arrived" tapped on a widget or the Live Activity.
    func processPendingWidgetActions() {
        guard !isDemo else { return }
        // Silent SOS / fake call from the lock screen: before the sign-in check, which
        // can lag behind a background launch
        processLockScreenEmergencyActions()
        guard case .loggedIn = authState else { return }
        for action in WidgetDataStore.takePendingActions() {
            switch action {
            case .checkIn:
                performCheckIn()
            case .arrived:
                arrivedFromLockScreen()
            case .shareLocation:
                // A fresh fix goes to the family through the normal location report
                locationManager.requestSingleLocation()
                liveActivityManager.updateProtectedLocationShared()
            case .extendTimer:
                extendCountdownFromLockScreen()
            case .acknowledgeSOS:
                acknowledgeSOSFromLockScreen()
            case .armSilentSOS, .silentSOS, .fakeCall:
                break // handled above
            }
        }
    }

    func sceneWillResignActive() {
        MainActor.assumeIsolated { DisguiseModeService.shared.rearmIfEnabled() }
        motionService.stopForegroundMonitoring()
        // Automatic trips: ask iOS for a background catch-up later
        scheduleAutoTripCatchUp()
        scheduleHeartbeatRefresh()
        // Auto-start Live Activity when user leaves the app (if enabled)
        startLiveActivityOnBackground()
        // During an SOS: bystander card if the person doesn't come back within two minutes
        if !isDemo { scheduleBystanderCard() }
    }

    // MARK: - Widget SOS Intent

    /// Check if the SOS widget triggered an intent while the app was closed.
    private func checkWidgetSOSIntent() {
        guard !isDemo else { return }
        guard let defaults = UserDefaults(suiteName: WidgetDataStore.appGroupId) else { return }
        guard defaults.bool(forKey: "widget_sos_pending") else { return }

        // Clear the flag immediately to prevent re-triggering
        defaults.set(false, forKey: "widget_sos_pending")

        // Only honor if the intent was within the last 60 seconds
        let timestamp = defaults.double(forKey: "widget_sos_timestamp")
        let age = Date().timeIntervalSince1970 - timestamp
        guard age < 60, age > 0 else { return }

        #if DEBUG
        print("[AppCoordinator] Widget SOS intent detected — starting SOS countdown")
        #endif
        requestSOS(method: .widgetTap)
    }

    // MARK: - Deep Link Handling

    func handleDeepLink(_ url: URL) {
        // Handle custom scheme actions (shoudeng://sos, shoudeng://checkin, etc.)
        if url.scheme == "shoudeng" {
            switch url.host {
            case "watch":
                // Lock-screen alert: "I'll contact them" / "They're safe" for one person
                if authManager.isLoggedIn { MainActor.assumeIsolated { _ = handleWatchLink(url) } }
                return
            case "sos":
                // Never trigger directly from a URL — ask the user first.
                if case .loggedIn = authState, isProtectedSide {
                    // The question must not open under a ringing fake call
                    FakeCallService.shared.yieldToSOS()
                    pendingSOSConfirmation = .widgetTap
                }
                return
            case "checkin":
                // Never send from a URL — ask the user first (like shoudeng://sos)
                if authManager.isLoggedIn { pendingCheckInConfirmation = true }
                return
            case "share-location":
                shareCurrentLocation()
                return
            case "crew":
                // shoudeng://crew/join?code=ABC123 (crew QR code)
                let code = URLComponents(url: url, resolvingAgainstBaseURL: false)?
                    .queryItems?.first(where: { $0.name == "code" })?.value ?? ""
                if let code = DeepLinkRouter.normalizedCrewCode(code) { handleDeepLinkDestination(.crew(code: code)) }
                return
            case "auth":
                // shoudeng://auth/alipay?state=… — Alipay's page sends the person back
                if url.path == "/alipay" { Task { await finishAlipaySignIn(quiet: false) } }
                return
            case "record":
                // Lock-screen card "Record" on iOS 17 (iOS 18 records without opening the app)
                if authManager.isLoggedIn {
                    Task { @MainActor in await EmergencyRecordingService.shared.start(trigger: .lockScreen) }
                }
                return
            case "video":
                // Lock-screen card "Video" on iOS 17 (iOS 18 opens the lock-screen camera)
                if authManager.isLoggedIn {
                    Task { @MainActor in EmergencyVideoService.shared.openCapture(trigger: .lockScreen) }
                }
                return
            case "rider-report":
                showBikeReport = true
                return
            case "rider-crash":
                // Lock-screen card "Crash" button
                showCrashReport = true
                return
            case "call-family":
                // Lock-screen card "Call family": the first guardian with a number
                if let phone = familyContactForCard?.phone,
                   let url = URL(string: "tel:\(phone.filter { $0.isNumber || $0 == "+" })") {
                    Task { @MainActor in ExternalURL.open(url) }
                }
                return
            case "call-emergency":
                // Lock-screen card during an SOS: the call still needs the user's tap
                if let url = URL(string: "tel:\(localEmergencyNumber)") {
                    Task { @MainActor in ExternalURL.open(url) }
                }
                return
            default:
                break
            }
        }
        guard let destination = DeepLinkRouter.parse(url: url) else { return }
        handleDeepLinkDestination(destination)
    }

    func handleUserActivity(_ activity: NSUserActivity) {
        guard let destination = DeepLinkRouter.parse(userActivity: activity) else { return }
        handleDeepLinkDestination(destination)
    }

    private func handleDeepLinkDestination(_ destination: DeepLinkDestination) {
        switch authManager.state {
        case .loggedIn:
            applyDeepLink(destination)
        default:
            // Rider links choose Rider at sign-up; the crew code waits for the setup
            switch destination {
            case .crew(let code):
                pendingSignupIntent = SignupIntent(rider: true, partnerCode: pendingSignupIntent?.partnerCode)
                pendingCrewCode = code
            case .riderStart(let partner):
                pendingSignupIntent = SignupIntent(rider: true, partnerCode: partner)
            default:
                // Store for after login
                pendingDeepLink = destination
            }
        }
    }

    private func applyDeepLink(_ destination: DeepLinkDestination) {
        switch destination {
        case .invite(let code):
            presentInviteAccept(code: code)
        case .crew(let code):
            handleCrewLink(code: code)
        case .riderStart(let partner):
            handleRiderStartLink(partnerCode: partner)
        case .evidence:
            // Evidence links are handled by the web view; no in-app routing needed
            break
        case .sosEvent:
            // Navigate to SOS detail — triggers on guardian tab
            break
        }
    }

    // MARK: - Fetch User Profile

    func fetchUserProfile() async {
        do {
            let profile: UserProfileResponse = try await apiClient.get("/v1/user/me")
            let user = User(
                id: profile.id,
                displayName: profile.displayName,
                role: UserRole(rawValue: profile.role) ?? .protected_,
                avatarInitial: profile.avatarInitial,
                email: profile.email,
                timeZone: TimeZone(identifier: profile.timeZone) ?? .current,
                countryCode: profile.countryCode,
                cityName: profile.cityName,
                createdAt: profile.createdAt
            )
            await MainActor.run {
                // The server has another time zone (set on another phone): send ours again
                if !self.isDemo, profile.timeZone != TimeZone.current.identifier {
                    self.syncFingerprints.forget("locale")
                    self.syncLocaleToServer()
                }
                self.currentUser = user
                self.userRole = user.role
                self.applyServerRiderFields(profile)
                if let both = profile.bothRoles { self.hasBothRoles = both }
                // Rides for work (set on another phone); older accounts: a rider home
                if let work = profile.workRole {
                    self.hasWorkRole = work
                } else if profile.homeStyle == HomeStyle.rider.rawValue {
                    self.hasWorkRole = true
                }
                self.localStore.saveCurrentUser(user)
                self.localStore.saveUserRole(user.role)
                self.needsDataTransferConsent = !self.isDemo
                    && profile.dataTransferConsentVersion != DataTransferConsent.version
            }
        } catch {
            #if DEBUG
            print("[Coordinator] Failed to fetch profile: \(error)")
            #endif
            // No logout here: the refresh handler already ends the session on a
            // definitive answer from /refresh. A 401 left over after a refresh that
            // timed out (bad network) must keep the person signed in.
        }
    }

    /// Number to call when nobody else can be reached.
    /// One source of truth: RegionalEmergencyInfo (ambulance first). The country is the
    /// one the phone was last located in, else the one picked in the consulate screen,
    /// else the profile country, else the device region (see `emergencyCountryCode`).
    var localEmergencyNumber: String {
        RegionalEmergencyInfo.forCountry(emergencyCountryCode).primaryNumber
    }

    /// Danger from a person (threats, being followed): police, where that differs
    /// from the ambulance number (China: 110, not 120)
    var localPoliceNumber: String {
        RegionalEmergencyInfo.forCountry(emergencyCountryCode).policeNumber
    }

    /// The country whose emergency numbers apply: where the phone was last located
    /// (DeviceCountryResolver, from the location reports), else the hotline the person
    /// picked, else their profile country, else the phone's region.
    var emergencyCountryCode: String {
        Self.emergencyCountry(located: deviceCountry.answer?.countryCode,
                              picked: selectedHotline?.countryCode,
                              profile: currentUser?.countryCode,
                              region: Locale.current.region?.identifier)
    }

    /// The emergency number comes from where the phone is, not from a setting: no
    /// "Abroad?" hint is needed next to it.
    var emergencyNumberIsFromLocation: Bool {
        DeviceCountryResolver.normalized(deviceCountry.answer?.countryCode) != nil
    }

    /// " Abroad? Call the local number (112 works in many countries)." when the number
    /// isn't from the current location, else "".
    var emergencyAbroadHint: String {
        emergencyNumberIsFromLocation ? "" : " " + LanguageManager.shared.localized("sos.abroadHint")
    }

    static func emergencyCountry(located: String?, picked: String?, profile: String?, region: String?) -> String {
        if let located = DeviceCountryResolver.normalized(located) { return located }
        for code in [picked, profile, region] {
            if let code, !code.isEmpty { return code }
        }
        return ""
    }

    // MARK: - Explore Mode personas

    /// Become a member of the demo family (no token, nothing stored for real).
    /// Fetches go through DemoURLProtocol like a normal login.
    func beginDemoPersona(userId: String, role: UserRole, location: CLLocationCoordinate2D? = nil) {
        guard isDemo else { return }
        // The demo never reads the real GPS: show the persona where they live
        locationService.currentLocation = location
        locationService.lastUpdateTime = location == nil ? nil : Date()
        locationManager.demoLocation = location.map { CLLocation(latitude: $0.latitude, longitude: $0.longitude) }
        // The sample family (Sarah guards Mom and Dad) is on the Family plan; on the
        // free plan the guardian home showed "2 / 1 — plan limit reached".
        let storeKit = storeKitManager
        Task { @MainActor in storeKit.purchasedPlanId = "family" }
        isSOSScreenPresented = false
        pendingAlertPersonId = nil
        pendingPersonDetailId = nil
        activeSOSEvent = nil
        ownSOSStatus = nil
        guardianSOS = [:]
        protectedPersons = []
        myGuardians = []
        timeline = []
        familyPosts = []
        userRole = role
        authManager.startDemoSession(userId: userId, role: role.rawValue)
    }

    /// Demo: show the persona's own SOS again when switching back to their phone.
    func adoptDemoOwnSOS(_ status: SOSStatus) {
        guard isDemo, activeSOSEvent == nil else { return }
        activeSOSEvent = SOSEvent(
            id: status.sosEventId, protectedPersonId: status.protectedPersonId,
            triggeredAt: status.triggeredAt ?? Date(), triggerMethod: .longPress, location: nil,
            batteryLevel: status.batteryLevel, escalationState: status.escalationState,
            resolvedAt: nil, resolvedBy: nil, resolution: nil, clientSOSId: nil)
        ownSOSStatus = status
    }

    // MARK: - Locale / time zone

    struct LocaleUpdateRequest: Encodable {
        let locale: String
        let timeZone: String
    }

    /// Sent when the language or time zone changed (or a week went by), not every launch.
    func syncLocaleToServer() {
        guard case .loggedIn(let account) = authState else { return }
        let body = LocaleUpdateRequest(
            locale: LanguageManager.shared.current.rawValue,
            timeZone: TimeZone.current.identifier
        )
        let fingerprint = [body.locale, body.timeZone]
        let fingerprints = syncFingerprints
        guard !fingerprints.isCurrent("locale", account: account, payload: fingerprint, maxAge: Self.syncResendAge) else { return }
        Task {
            do {
                let _: SuccessResponse = try await apiClient.put("/v1/user/me", body: body)
                fingerprints.record("locale", account: account, payload: fingerprint)
            } catch {
                #if DEBUG
                print("[Coordinator] locale sync failed: \(error)")
                #endif
            }
        }
    }

    // MARK: - Safe Zones

    func fetchSafeZones() async {
        do {
            let response: [SafeZoneResponse] = try await apiClient.get("/v1/safe-zones")
            let zones = response.map {
                SafeZone(id: $0.id, name: $0.name, latitude: $0.latitude, longitude: $0.longitude,
                         radius: $0.radius, isAutoSuggested: $0.isAutoSuggested, visitFrequency: 0, typicalHours: nil)
            }
            await MainActor.run {
                self.localStore.saveSafeZones(zones)
                self.serverSafeZones = zones
                self.applyMonitoredZones()
            }
        } catch {
            #if DEBUG
            print("[Coordinator] safe zone fetch failed: \(error)")
            #endif
        }
        // Home backup on the account (a new phone gets it back), and an arrival cut short
        await syncHomeArrivalAfterSignIn()
    }

    // MARK: - Data Transfer Consent

    func recordDataTransferConsent() async throws {
        let _: SuccessResponse = try await apiClient.post(
            "/v1/user/consent",
            body: ["type": "cross_border_transfer", "version": DataTransferConsent.version]
        )
        await MainActor.run { needsDataTransferConsent = false }
    }

    // MARK: - Consent records → server

    private struct ConsentUpload: Encodable {
        struct Entry: Encodable {
            let item: String
            let copyVersion: String
            let action: String
            let at: Date
            let appVersion: String
            let locale: String
            let deviceId: String
        }
        let records: [Entry]
    }

    /// Sends consent taps logged on this phone (first-launch screens, Terms, feature
    /// disclosures, guardian duties) to the account, 100 at a time. Kept for retry.
    func syncConsentRecords() async {
        guard !isDemo, case .loggedIn = authState else { return }
        ConsentLogger.shared.flush()
        let pending = ConsentLogger.shared.pendingUpload()
        guard !pending.records.isEmpty else { return }
        var sent = pending.total - pending.records.count
        for chunk in stride(from: 0, to: pending.records.count, by: 100).map({ Array(pending.records[$0..<min($0 + 100, pending.records.count)]) }) {
            let body = ConsentUpload(records: chunk.map {
                .init(item: $0.item, copyVersion: $0.copyVersion, action: $0.action, at: $0.timestamp,
                      appVersion: $0.appVersion, locale: $0.locale, deviceId: $0.deviceId)
            })
            do {
                let _: SuccessResponse = try await apiClient.post("/v1/user/consent", body: body)
                sent += chunk.count
                ConsentLogger.shared.markUploaded(upTo: sent)
            } catch {
                #if DEBUG
                print("[Consent] upload failed, will retry: \(error)")
                #endif
                return
            }
        }
    }

    // MARK: - Member Timeline

    /// Recent events of someone I guard (their own timeline, not mine).
    func fetchTimeline(of personId: String, limit: Int = 10) async -> [TimelineEntry] {
        let id = personId.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? personId
        do {
            let response: TimelineResponse = try await apiClient.get("/v1/timeline?personId=\(id)&limit=\(limit)")
            return response.entries
        } catch {
            return []
        }
    }

    /// Everyone who looks after `personId` (me included) and their duty hours.
    func fetchGuardianCircle(personId: String) async -> [Guardian] {
        let id = personId.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? personId
        do {
            let guardians: [Guardian] = try await apiClient.get("/v1/guardian/circle?personId=\(id)")
            return guardians
        } catch {
            #if DEBUG
            print("[Coordinator] Failed to fetch guardian circle: \(error)")
            #endif
            return []
        }
    }

    // MARK: - Data Export

    /// Everything the server holds about this account, saved as a JSON file to keep or share.
    func exportMyData() async throws -> URL {
        let raw: RawResponse = try await apiClient.post("/v1/user/export", body: EmptyBody())
        let day = ISO8601DateFormatter.string(from: Date(), timeZone: .current, formatOptions: [.withFullDate])
        let url = FileManager.default.temporaryDirectory
            .appendingPathComponent("Beaconify-data-\(day).json")
        try raw.data.write(to: url, options: [.atomic, .completeFileProtection])
        return url
    }

    // MARK: - Switch Role

    func switchRole(to newRole: UserRole) async throws {
        let _: [String: Bool] = try await apiClient.put(
            "/v1/user/me",
            body: ["role": newRole.rawValue]
        )
        await MainActor.run {
            self.userRole = newRole
            self.currentUser?.role = newRole
            if let user = self.currentUser {
                self.localStore.saveCurrentUser(user)
            }
            self.localStore.saveUserRole(newRole)
            self.homeSideChanged()
        }
    }

    // MARK: - Fetch Data

    /// The people I look after. Calls at the same time share one request, and a list
    /// loaded less than `listFreshness` ago is not loaded again — unless `force`
    /// (pull to refresh, after a change, an SOS push).
    func fetchProtectedPersons(force: Bool = false) async {
        await loadDeduper.run("protectedPersons", freshness: Self.listFreshness,
                              notBefore: force ? Date() : nil) { [weak self] in
            await self?.loadProtectedPersons(force: force)
        }
    }

    /// GET /v1/payment/subscription after a list load: the persons and guardians loads
    /// (both, for someone on both sides) share one request within `listFreshness`.
    /// Not awaited by the loads — the screen's next request doesn't wait for it.
    func refreshHouseholdAfterLinks(force: Bool) {
        let deduper = loadDeduper, refresh = householdRefresh
        Task { @MainActor in
            await deduper.run("household", freshness: Self.listFreshness,
                              notBefore: force ? Date() : nil) {
                await refresh()
            }
        }
    }

    /// The protected home's lists, side by side (three round trips at once, not in a row).
    func loadProtectedHome() async {
        async let guardians: Void = fetchGuardians()
        async let posts: Bool = fetchFamilyPosts()
        async let timeline: Void = fetchTimeline()
        _ = await (guardians, posts, timeline)
    }

    /// The guardian home's lists, side by side.
    func loadGuardianHome() async {
        async let persons: Void = fetchProtectedPersons()
        async let posts: Bool = fetchFamilyPosts()
        _ = await (persons, posts)
    }

    private func loadProtectedPersons(force: Bool = false) async {
        do {
            let lossy: LossyArray<ProtectedPersonStatusResponse> = try await apiClient.get("/v1/guardian/protected-persons")
            let persons = lossy.elements
            let mapped = persons.map { p in
                ProtectedPerson(
                    id: p.personId,
                    user: User(
                        id: p.personId,
                        displayName: p.displayName,
                        role: .protected_,
                        avatarInitial: AvatarInitial.make(for: p.displayName),
                        phone: p.phone,
                        timeZone: p.timeZoneId.flatMap { TimeZone(identifier: $0) } ?? .current,
                        countryCode: p.countryCode ?? "",
                        cityName: p.cityName ?? p.locationAddress ?? "",
                        createdAt: Date()
                    ),
                    guardians: [],
                    protectionLayers: p.protectionLayers,
                    lastCheckIn: p.lastCheckIn,
                    lastKnownLocation: p.latitude.flatMap { lat in
                        p.longitude.flatMap { lng in
                            p.locationTimestamp.map { ts in
                                Location(
                                    latitude: lat, longitude: lng,
                                    accuracy: p.locationAccuracy ?? 0,
                                    altitude: nil, speed: nil,
                                    timestamp: ts,
                                    address: p.locationAddress
                                )
                            }
                        }
                    },
                    batteryLevel: p.batteryLevel,
                    batteryState: p.batteryState,
                    lastPhoneActivity: p.lastPhoneActivity,
                    status: p.status,
                    activeSOS: p.activeSOS,
                    watch: p.watch
                )
            }
            await MainActor.run {
                self.guardianSOS = Dictionary(
                    persons.compactMap { p in p.activeSOS.map { (p.personId, $0) } },
                    uniquingKeysWith: { a, _ in a }
                )
                self.protectedPersons = mapped
                // Someone took it or there was activity: the lock-screen alert can go
                for p in mapped where p.watch != nil && p.watch?.longInactive != true {
                    GuardianAlertActivityHooks.end(p.id)
                }
                self.localStore.saveProtectedPersons(mapped)
                self.syncWidgetState()
                self.refreshGuardianSOSCard()
            }
            // Links decide the household plan (a family member may pay for everyone)
            refreshHouseholdAfterLinks(force: force)
        } catch {
            #if DEBUG
            print("[Coordinator] Failed to fetch protected persons: \(error)")
            #endif
        }
    }

    /// My guardians (shared request and freshness window as `fetchProtectedPersons`).
    func fetchGuardians(force: Bool = false) async {
        await loadDeduper.run("guardians", freshness: Self.listFreshness,
                              notBefore: force ? Date() : nil) { [weak self] in
            await self?.loadGuardians(force: force)
        }
    }

    private func loadGuardians(force: Bool = false) async {
        do {
            let guardians: [Guardian] = try await apiClient.get("/v1/protected/guardians")
            await MainActor.run {
                self.myGuardians = guardians
                self.localStore.saveGuardians(guardians)
                self.syncWidgetState()
            }
            refreshHouseholdAfterLinks(force: force)
        } catch {
            #if DEBUG
            print("[Coordinator] Failed to fetch guardians: \(error)")
            #endif
        }
    }

    // MARK: - Selected Hotline

    func loadSelectedHotline() {
        // Try local cache first
        if let data = defaults.data(forKey: "selected_hotline"),
           let hotline = try? JSONDecoder().decode(SelectedHotline.self, from: data) {
            selectedHotline = hotline
        }
        // Then try server
        Task {
            do {
                let hotline: SelectedHotline? = try await apiClient.get("/v1/consulate/selected/me")
                if let hotline {
                    await MainActor.run {
                        self.selectedHotline = hotline
                        self.cacheSelectedHotline(hotline)
                    }
                }
            } catch {
                #if DEBUG
                print("[Coordinator] Failed to fetch selected hotline: \(error)")
                #endif
            }
        }
    }

    func saveSelectedHotline(_ hotline: SelectedHotline) {
        selectedHotline = hotline
        cacheSelectedHotline(hotline)
        Task {
            do {
                let _: SuccessResponse = try await apiClient.put(
                    "/v1/consulate/selected",
                    body: SelectedHotlineRequest(
                        countryCode: hotline.countryCode,
                        countryName: hotline.countryName,
                        flag: hotline.flag,
                        emergency: hotline.emergency,
                        embassy: hotline.embassy,
                        selectedPhone: hotline.selectedPhone,
                        selectedLabel: hotline.selectedLabel
                    )
                )
            } catch {
                #if DEBUG
                print("[Coordinator] Failed to save selected hotline to server: \(error)")
                #endif
            }
        }
    }

    func removeSelectedHotline() {
        selectedHotline = nil
        defaults.removeObject(forKey: "selected_hotline")
        Task {
            do {
                let _: SuccessResponse = try await apiClient.delete("/v1/consulate/selected")
            } catch {
                #if DEBUG
                print("[Coordinator] Failed to delete selected hotline from server: \(error)")
                #endif
            }
        }
    }

    private func cacheSelectedHotline(_ hotline: SelectedHotline) {
        if let data = try? JSONEncoder().encode(hotline) {
            defaults.set(data, forKey: "selected_hotline")
        }
    }

    // MARK: - Service Wiring

    private func wireServices() {
        #if DEBUG
        if ProcessInfo.processInfo.arguments.contains("-screenshot") { return }
        #endif

        // Location → Heartbeat + Server + Reactive SwiftUI bridge + Trip recording
        locationManager.onLocationReport = { [weak self] location in
            self?.heartbeatService.recordBeat(source: .significantLocation, location: location)
            self?.homeFixReported(location)
            self?.placeFixReported(location)
            self?.handleLocationUpdate(location)
        }
        // A first or different country: the last report goes again with it, so the
        // server learns it now (travel advisories) instead of at the next move. Same
        // fix (BigQuery dedupes the row by its hash); never while tracking is paused.
        deviceCountry.onCountryChanged = { [weak self] _ in
            guard let self, !self.isTrackingPaused, self.currentUser != nil, let fix = self.lastReportedFix,
                  DeviceCountryResolver.answerNear(self.deviceCountry.answer, latitude: fix.latitude, longitude: fix.longitude)
            else { return }
            self.handleLocationUpdate(fix)
        }
        // Trip recording gets every GPS fix while it runs (not only the
        // de-duplicated reports above, which can be ten minutes apart)
        locationManager.onTripLocation = { [weak self] fix in
            self?.tripRecordingService.addPoint(fix)
        }
        tripRecordingService.$isRecording
            .removeDuplicates()
            .receive(on: DispatchQueue.main)
            .sink { [weak self] recording in
                guard let self, !self.isDemo else { return }
                self.locationManager.setTripRecording(recording)
            }
            .store(in: &cancellables)
        // Bind reactive service AFTER setting the callback — it preserves the chain
        locationService.bind(to: locationManager)
        // Automatic trips: visits, every fix, the departure fence
        configureAutoTrips()

        // Location → Safe zone events
        // Home (到家自动告诉家人) has its own entry ("got home") — not a safe-zone one
        locationManager.onSafeZoneEnter = { [weak self] zone in
            if zone.id == HomeArrivalStore.zoneId { self?.homeRegionEntered(); return }
            self?.addTimelineEntry(type: .enteredSafeZone, description: String(format: LanguageManager.shared.localized("timeline.zoneEnter"), zone.name))
        }

        locationManager.onSafeZoneRegionExit = { [weak self] zone in
            if zone.id == HomeArrivalStore.zoneId { self?.homeRegionLeft() }
        }

        locationManager.onSafeZoneState = { [weak self] zone, state in
            if zone.id == HomeArrivalStore.zoneId { self?.homeRegionState(state) }
        }

        locationManager.onSafeZoneExit = { [weak self] zone in
            if zone.id == HomeArrivalStore.zoneId { return }
            self?.addTimelineEntry(type: .leftSafeZone, description: String(format: LanguageManager.shared.localized("timeline.zoneLeave"), zone.name))
        }

        // Location → Auto-discover safe zones
        locationManager.onDwellPointDiscovered = { dwellPoint in
            #if DEBUG
            print("[Coordinator] Discovered dwell point: \(dwellPoint.suggestedName ?? "常去地点") at (\(dwellPoint.latitude), \(dwellPoint.longitude))")
            #endif
        }

        // Motion → Fall detection (thresholds from the person's settings); not in 1.0
        if SafetyFeatures.fallDetection {
            applyFallProfile()
            motionService.onFallCandidate = { [weak self] metrics in
                self?.handleFallCandidate(metrics)
            }
        }

        // Motion → Activity type → Location manager
        motionService.onActivityChange = { [weak self] activity in
            guard let self else { return }
            let type: Location.ActivityType
            if activity.stationary { type = .stationary }
            else if activity.walking { type = .walking }
            else if activity.running { type = .running }
            else if activity.automotive { type = .driving }
            else if activity.cycling { type = .cycling }
            else { type = .unknown }
            self.locationManager.detectedActivityType = type
        }

        // Audio → Distress detection → SOS with countdown
        audioCoordinator.distressService = distressDetectionService
        audioCoordinator.voiceService = voiceCommandService

        distressDetectionService.onDistressDetected = { [weak self] label, confidence in
            #if DEBUG
            print("[Coordinator] Distress sound: \(label) (\(Int(confidence * 100))%)")
            #endif
            self?.handleDistressDetected()
        }

        // Voice → SOS command
        voiceCommandService.onSOSCommand = { [weak self] phrase in
            #if DEBUG
            print("[Coordinator] Voice SOS command: \"\(phrase)\"")
            #endif
            self?.handleVoiceSOSCommand(phrase: phrase)
        }

        // Restore audio service preferences
        audioCoordinator.distressDetectionEnabled = SafetyFeatures.distressSound && defaults.bool(forKey: "distress_detection_enabled")
        audioCoordinator.voiceCommandEnabled = defaults.bool(forKey: "voice_command_enabled")

        // Heartbeat → Server reporting
        heartbeatService.onHeartbeat = { [weak self] signal in
            self?.reportHeartbeatToServer(signal)
        }

        // Push → SOS handling
        pushService.onSOSTakenOver = { [weak self] sosId in
            self?.handleSOSTakenOver(sosId: sosId)
        }

        pushService.onCheckInFromNotification = { [weak self] in
            self?.performCheckIn()
        }

        pushService.onOwnSOSResolved = { [weak self] in
            Task { @MainActor in await self?.refreshOwnSOSStatus() }
        }
        pushService.onCancelPendingSOS = { [weak self] in
            self?.cancelPendingSOS()
        }
        pushService.onWatchStateMayHaveChanged = { [weak self] in
            guard let self, !self.isDemo, case .loggedIn = self.authState else { return }
            Task { await self.fetchWatchBack(force: true) }
        }
        pushService.onShiftStillOk = { [weak self] in self?.confirmStillOk() }
        pushService.onShiftTemplate = { [weak self] id in self?.pendingShiftTemplateId = id }
        pushService.onAutoTripRequest = { [weak self] name in
            guard SafetyFeatures.autoTrips, self?.autoTripEngine.settings.enabled != true else { return }
            self?.autoTripRequest = AutoTripRequestNotice(guardianName: name)
        }
        pushService.onOpenCrewAlert = { [weak self] sosId in
            guard let self else { return }
            self.pendingCrewAlertId = sosId
            Task { await self.refreshCrewAlerts(force: true) }
        }
        pushService.onOpenSOSAlert = { [weak self] personId, _ in
            guard let self else { return }
            self.pendingAlertPersonId = personId
            Task { await self.fetchGuardianSOS(personId: personId) }
        }
        // "Got home": that person's page on the family side, with their latest status
        pushService.onOpenPerson = { [weak self] personId in
            guard let self, self.isGuardianSide else { return }
            if self.userRole != .guardian { self.switchHome(to: .family) }
            self.pendingPersonDetailId = personId
            Task { await self.fetchProtectedPersons(force: true) }
        }
        // Phone offline / no activity / shared trip news (guardian); "Are you OK?" (the person)
        pushService.onWatchPush = { [weak self] info, present in
            guard let self, self.isGuardianSide else { return }
            MainActor.assumeIsolated { self.handleWatchPush(info, present: present) }
        }
        // Ends one person's lock-screen alert card (also the demo's, which is local)
        GuardianAlertActivityHooks.endAlert = { [weak self] id in self?.guardianAlertActivities.endAlert(protectedId: id) }
        // Before the session goes: the DELETE of the alert tokens still carries it
        authManager.willSignOut = { [weak self] in
            guard let self, !self.isDemo else { return }
            self.guardianAlertActivities.endAll()
        }
        pushService.onInactivityCheck = { [weak self] in
            guard let self, self.isProtectedSide else { return }
            MainActor.assumeIsolated { WatchAlertCenter.shared.askingIfOK = true }
        }
        pushService.onWatchAction = { [weak self] actionId, info, done in
            guard let self else { done(); return }
            Task { @MainActor in
                defer { done() }
                if actionId == PushService.actionImOK {
                    await self.answerInactivityCheck()
                    return
                }
                guard let personId = info["protectedId"] as? String, !personId.isEmpty else { return }
                let kind = WatchAlertCenter.kind(ofPush: PushService.pushType(info)) ?? .inactivity
                await self.acknowledgeWatch(personId: personId, kind: kind,
                                            action: actionId == PushService.actionSafe ? .safe : .contacting)
            }
        }
        pushService.onPersonStatusPush = { [weak self] in
            guard let self, self.isGuardianSide else { return }
            Task {
                await self.fetchProtectedPersons(force: true)
                await MainActor.run { self.personStatusVersion += 1 }
            }
        }

        // Escalation → Notifications
        escalationEngine.onSendNotification = { [weak self] request in
            self?.sendNotification(request)
        }

        escalationEngine.onEscalationFrozen = { [weak self] session, guardianId in
            self?.addTimelineEntry(
                type: .sosResolved,
                description: LanguageManager.shared.localized("timeline.guardianTookOver")
            )
            _ = session
            _ = guardianId
        }

        // Voice call → server API
        escalationEngine.onInitiateVoiceCall = { [weak self] guardianId, sosEventId in
            self?.initiateVoiceCall(guardianId: guardianId, sosEventId: sosEventId)
        }
    }

    // MARK: - Live Activity

    /// Called when app goes to background — starts Live Activity if user has it enabled.
    func startLiveActivityOnBackground() {
        guard !isDemo else { return }
        guard case .loggedIn = authState else { return }
        guard defaults.bool(forKey: "lockscreen_card_enabled") else { return }
        if !liveActivityManager.isRunning {
            startLiveActivityIfNeeded()
        } else {
            refreshLiveActivityOverview()
        }
    }

    /// Latest family-circle post for the protected person's card ("Sarah: Home yet?").
    private var latestFamilyUpdate: (text: String, at: Date)? {
        guard let post = familyPosts.filter({ !$0.isUnsent }).max(by: { $0.createdAt < $1.createdAt }) else { return nil }
        let body = post.text.isEmpty ? "📷" : post.text
        return ("\(post.authorName)：\(body)", post.createdAt)
    }

    /// Keeps a running card current each time the app goes to the background.
    private func refreshLiveActivityOverview() {
        guard !isDemo else { return }
        if userRole == .protected_ {
            let latest = latestFamilyUpdate
            liveActivityManager.updateProtectedOverview(
                guardians: protectedActivityGuardians,
                lastCheckIn: WidgetDataStore.read().lastCheckInDate,
                latestUpdate: latest?.text,
                latestUpdateAt: latest?.at
            )
            liveActivityManager.updateFamilyContact(name: familyContactForCard?.name, phone: familyContactForCard?.phone)
            refreshLiveActivityTimer()
        } else {
            let priority = protectedPersons
                .sorted { Self.statusPriority($0.status) > Self.statusPriority($1.status) }
                .first
            liveActivityManager.updateGuardianPersons(
                guardianActivityPersons,
                priorityName: priority?.user.displayName ?? "",
                priorityPhone: priority?.user.phone ?? ""
            )
        }
    }

    private var protectedActivityGuardians: [ProtectedActivityAttributes.GuardianInfo] {
        myGuardians.map { g in
            ProtectedActivityAttributes.GuardianInfo(
                name: g.user.displayName,
                initial: g.user.avatarInitial,
                isOnDuty: g.isOnDuty,
                isOnline: g.isOnDuty // approximate: on-duty ≈ online
            )
        }
    }

    private var guardianActivityPersons: [GuardianActivityAttributes.PersonInfo] {
        protectedPersons.map { pp in
            GuardianActivityAttributes.PersonInfo(
                id: pp.id,
                displayName: pp.user.displayName,
                initial: pp.user.avatarInitial,
                status: Self.mapPersonStatus(pp.status),
                cityName: pp.user.cityName,
                lastCheckIn: pp.lastCheckIn,
                batteryLevel: pp.batteryLevel
            )
        }
    }

    /// In the demo this puts a sample card on the lock screen built only from the demo
    /// family (no real medical card or check-in), so the card and its style can be tried;
    /// it ends with the demo.
    func startLiveActivityIfNeeded() {
        let emergencyPhone = localEmergencyNumber

        if userRole == .protected_ {
            // Protected Person: show who is guarding you
            let guardianInfos = myGuardians.map { g in
                ProtectedActivityAttributes.GuardianInfo(
                    name: g.user.displayName,
                    initial: g.user.avatarInitial,
                    isOnDuty: g.isOnDuty,
                    isOnline: g.isOnDuty // approximate: on-duty ≈ online
                )
            }
            // Load emergency medical info from cache (the real person's — not in the demo)
            let cachedCard = isDemo ? nil : MedicalCardCache.load()
            let medInfos: [ProtectedActivityAttributes.MedInfo] = (cachedCard?.emergencyMedications ?? []).map {
                ProtectedActivityAttributes.MedInfo(name: $0.name, location: $0.storageLocation, dosage: $0.dosage)
            }

            let latest = latestFamilyUpdate
            liveActivityManager.startProtectedActivity(
                userName: currentUser?.displayName ?? "",
                guardians: guardianInfos,
                lastCheckIn: isDemo ? timeline.first(where: { $0.type == .checkIn })?.timestamp
                                    : WidgetDataStore.read().lastCheckInDate,
                latestUpdate: latest?.text,
                latestUpdateAt: latest?.at,
                emergencyPhone: emergencyPhone,
                emergencyLabel: localEmergencyNumber,
                bloodType: cachedCard?.bloodType,
                allergies: cachedCard?.allergies ?? [],
                conditions: cachedCard?.conditions ?? [],
                emergencyNote: cachedCard?.emergencyNote,
                emergencyMedications: medInfos,
                familyContactName: isDemo ? nil : familyContactForCard?.name,
                familyContactPhone: isDemo ? nil : familyContactForCard?.phone,
                demo: isDemo
            )
            liveActivityManager.updateRider(riderCardInfo)
            refreshLiveActivityTimer()
            // Card (re)started in the middle of an SOS: show it
            if !isDemo, let sos = activeSOSEvent, sos.isActive, isSOSVisiblyActive {
                liveActivityManager.triggerSOS(localEmergencyNumber: emergencyPhone, startedAt: sosDisplayStart ?? sos.triggeredAt,
                                               bystander: sosCardBystander)
                updateOwnSOSCard()
            }
        } else {
            // Guardian: show each protected person's status
            let personInfos = protectedPersons.map { pp in
                GuardianActivityAttributes.PersonInfo(
                    id: pp.id,
                    displayName: pp.user.displayName,
                    initial: pp.user.avatarInitial,
                    status: Self.mapPersonStatus(pp.status),
                    cityName: pp.user.cityName,
                    lastCheckIn: pp.lastCheckIn,
                    batteryLevel: pp.batteryLevel
                )
            }
            let priority = protectedPersons
                .sorted { Self.statusPriority($0.status) > Self.statusPriority($1.status) }
                .first
            // "Call Mom" dials Mom — it used to dial the local emergency number
            liveActivityManager.startGuardianActivity(
                guardianName: currentUser?.displayName ?? "",
                persons: personInfos,
                priorityPersonName: priority?.user.displayName ?? "",
                priorityPersonPhone: priority?.user.phone ?? "",
                demo: isDemo
            )
            refreshGuardianSOSCard()
        }
    }

    private static func mapPersonStatus(_ status: SafetyStatus) -> GuardianActivityAttributes.PersonStatus {
        switch status {
        case .normal, .pendingCheckIn: return .normal
        case .overdue: return .overdue
        case .alert: return .alert
        case .unreachable: return .unreachable
        }
    }

    private static func statusPriority(_ status: SafetyStatus) -> Int {
        switch status {
        case .alert: return 3
        case .overdue: return 2
        case .unreachable: return 1
        case .normal, .pendingCheckIn: return 0
        }
    }

    // MARK: - SOS Cancel Window

    struct PendingSOS: Equatable {
        let method: SOSTriggerMethod
        let deadline: Date
        let duration: Int
    }

    private var pendingSOSWork: DispatchWorkItem?
    private var pendingSOSBackgroundTask: UIBackgroundTaskIdentifier = .invalid

    /// Seconds the user gets to cancel before guardians are alerted.
    /// 0 = send immediately: a duress SOS must stay silent and instant, and
    /// fall / voice / distress-sound / safety-timer SOS already had their own
    /// confirmation countdown before reaching here.
    static func sosCancelWindow(for method: SOSTriggerMethod) -> Int {
        switch method {
        case .longPress, .widgetTap, .bluetoothButton, .watchQuickAction:
            return 5
        case .duressPassword, .fallDetection, .voiceWakeWord, .audioDistress, .voiceCommand, .deadManSwitch, .crashReport,
             .lockScreenSilent, .disguiseReveal, .fakeCall:
            return 0
        }
    }

    /// Entry point for user-initiated SOS. Starts a short cancel countdown
    /// (accidental presses, pocket triggers) and sends the SOS when it ends.
    func requestSOS(method: SOSTriggerMethod = .longPress) {
        // The app's own fake-call screen sits above everything: never above an SOS
        if !method.isSilent { FakeCallService.shared.yieldToSOS() }
        // An SOS already running and on screen: show it instead of silently ignoring
        // the press. One running HIDDEN (duress "end", silent, duress) is not revealed
        // as it is: the press gets the normal countdown and then looks like a brand-new
        // SOS (triggerSOS → revealHiddenSOSAsNew), still the same SOS on the server.
        if activeSOSEvent != nil, method.isSilent || !isSOSHidden {
            if deferPressIfLocalSOSMayBeStale(silent: method.isSilent, method: method, reissue: { [weak self] in
                self?.requestSOS(method: method)
            }) { return }
            if !method.isSilent { isSOSScreenPresented = true }
            return
        }
        guard pendingSOS == nil else { return }
        // Riders choose theirs (Settings → Rider); never under 3 s for a screen hold
        let seconds = (isRiderMode ? riderSettings.cancelWindow(for: method) : nil) ?? Self.sosCancelWindow(for: method)
        guard seconds > 0 else {
            triggerSOS(method: method)
            return
        }

        pendingSOS = PendingSOS(method: method, deadline: Date().addingTimeInterval(TimeInterval(seconds)), duration: seconds)
        Diag.log(.sos, "countdown", ["method": method.rawValue, "seconds": "\(seconds)"])
        UINotificationFeedbackGenerator().notificationOccurred(.warning)

        // Keep the countdown alive if the app is backgrounded (BLE button, widget).
        pendingSOSBackgroundTask = UIApplication.shared.beginBackgroundTask { [weak self] in
            // Out of background time: send now rather than lose the SOS.
            self?.sendPendingSOSNow()
        }
        if UIApplication.shared.applicationState != .active {
            pushService.firePendingSOSNotice(seconds: seconds)
        }

        let work = DispatchWorkItem { [weak self] in self?.sendPendingSOSNow() }
        pendingSOSWork = work
        DispatchQueue.main.asyncAfter(deadline: .now() + .seconds(seconds), execute: work)
    }

    /// Countdown finished, or the user tapped "Send now".
    func sendPendingSOSNow() {
        guard let pending = pendingSOS else { return }
        clearPendingSOS()
        triggerSOS(method: pending.method)
    }

    /// User cancelled within the window: nothing is sent to guardians.
    /// One tap on purpose, no Face ID / code (unlike ending a sent SOS, SOSEndPolicy):
    /// nothing has reached anyone yet, the window is for pocket presses and slips,
    /// and it is only a few seconds long.
    func cancelPendingSOS() {
        guard let pending = pendingSOS else { return }
        clearPendingSOS()
        Diag.log(.sos, "cancelledInCountdown", ["method": pending.method.rawValue])
        addTimelineEntry(type: .sosResolved, description: LanguageManager.shared.localized("timeline.sosCancelledInWindow"))
    }

    private func clearPendingSOS() {
        pendingSOSWork?.cancel()
        pendingSOSWork = nil
        pendingSOS = nil
        pushService.removePendingSOSNotice()
        if pendingSOSBackgroundTask != .invalid {
            UIApplication.shared.endBackgroundTask(pendingSOSBackgroundTask)
            pendingSOSBackgroundTask = .invalid
        }
    }

    // MARK: - SOS Trigger

    /// Sends the SOS immediately. User-facing triggers should call requestSOS
    /// so they get the cancel window; only duress and already-confirmed
    /// automatic triggers come here directly.
    func triggerSOS(method: SOSTriggerMethod = .longPress) {
        triggerSOS(method: method, clientSOSId: nil)
    }

    /// `silent`: nothing on this phone's screen or lock-screen card (like a duress SOS),
    /// for an SOS that isn't a duress code — the lock-screen silent SOS.
    func triggerSOS(method: SOSTriggerMethod, clientSOSId: String?, silent: Bool = false) {
        let isSilent = silent || method.isSilent
        // Already in an SOS: don't create a second local event (unless the local
        // copy turns out to be over — then the press is sent as a new SOS)
        if let existing = activeSOSEvent, existing.isActive {
            Diag.log(.sos, "pressDuringSOS", ["method": method.rawValue, "sos": Self.shortId(existing.id)])
            // A visible press during a hidden SOS looks like a new SOS from now on
            if !isSilent, isSOSHidden { revealHiddenSOSAsNew(method: method) }
            _ = deferPressIfLocalSOSMayBeStale(silent: isSilent, method: method) { [weak self] in
                self?.triggerSOS(method: method, clientSOSId: clientSOSId, silent: silent)
            }
            return
        }
        // authManager is the source of truth: currentUser can still be nil after a
        // locked background relaunch (BLE button, widget, dead-man switch).
        guard let userId = authManager.currentUserId ?? currentUser?.id, !userId.isEmpty else {
            #if DEBUG
            print("[AppCoordinator] Cannot trigger SOS: not signed in")
            #endif
            Diag.log(.sos, "notSent", ["reason": "signedOut", "method": method.rawValue])
            return
        }
        UIDevice.current.isBatteryMonitoringEnabled = true
        let rawBattery = UIDevice.current.batteryLevel
        let battery: Double? = rawBattery >= 0 ? Double(rawBattery) : nil
        // A fall check passes its id on, so the server joins this SOS with its own fallback
        let localId = clientSOSId ?? UUID().uuidString
        let now = Date()
        let sosEvent = SOSEvent(
            id: localId,
            protectedPersonId: userId,
            triggeredAt: now,
            triggerMethod: method,
            location: nil,
            batteryLevel: battery,
            escalationState: .initiated,
            resolvedAt: nil,
            resolvedBy: nil,
            resolution: nil,
            clientSOSId: localId
        )

        activeSOSEvent = sosEvent
        ownSOSStatus = nil
        sosConcealed = false
        sosShownSince = nil
        sosLocalTrail = locationManager.bestAvailableLocation.map { [$0.coordinate] } ?? []
        if !isSilent { isSOSScreenPresented = true }
        sosCardSilent = isSilent
        localStore.saveActiveSOSEvent(sosEvent)
        syncWidgetState()

        // If tracking was paused, auto-resume — safety overrides privacy. A silent /
        // duress / disguise SOS does it without a trace on this phone.
        // (A visible SOS after a silent one also ends the pause still shown.)
        if isSilent {
            if isTrackingPaused { resumeTrackingQuietly() }
        } else if showsTrackingPaused {
            resumeTracking()
        }

        // Switch location to SOS mode (no location pill for a silent / duress SOS)
        if !isDemo { locationManager.enterSOSMode(hidden: isSilent) }

        // Lock-screen card shows SOS — but a duress / disguise SOS must stay invisible and silent
        // (The demo's rider card — Kai's phone — shows its SOS state too)
        if !isSilent && (!isDemo || isRiderMode) {
            showSOSOnCard(method: method, startedAt: now)
        }
        if isRiderMode { updateRiderCardForSOS() }

        // Not for a silent / duress SOS: the timeline is on screen too
        if !isSilent {
            addTimelineEntry(type: .sosTriggered, description: String(format: LanguageManager.shared.localized("timeline.sosTriggered"),
                                                                             LanguageManager.shared.localized("sos.method.\(method.rawValue)")))
        }

        Diag.log(.sos, "triggered", [
            "method": method.rawValue, "silent": isSilent ? "yes" : "no", "sos": Self.shortId(localId),
            "fix": locationManager.bestAvailableLocation == nil ? "none" : "yes",
            "battery": battery.map { "\(Int($0 * 100))%" } ?? "?",
            "app": UIApplication.shared.applicationState == .active ? "foreground" : "background",
        ])

        #if BETA
        // TestFlight: simulate escalation — skip the real API call and acknowledge —
        // unless the tester turned on real SOS in Settings (BuildChannel).
        if BuildChannel.shared.simulatesSOS {
            Diag.log(.sos, "simulated", ["sos": Self.shortId(localId)])
            DispatchQueue.main.asyncAfter(deadline: .now() + 2) { [weak self] in
                self?.activeSOSEvent?.escalationState = .frozen // what the server sets on acknowledge
                self?.addTimelineEntry(type: .sosResolved, description: LanguageManager.shared.localized("timeline.sosBetaSim"))
            }
            return
        }
        #endif
        // Persist to the offline queue FIRST, then try right away with a short
        // timeout; if that fails the queue retries on reconnect / foreground.
        sosDeliveryFailed = false
        // The freshest fix there is (lastReportedLocation alone can be hours old in safe mode)
        let sosLocation = locationManager.bestAvailableLocation
        var triggerRequest = SOSTriggerRequest(
            protectedPersonId: userId,
            triggerMethod: method,
            latitude: sosLocation?.coordinate.latitude,
            longitude: sosLocation?.coordinate.longitude,
            batteryLevel: battery,
            clientSOSId: localId,
            clientTriggeredAt: now
        )
        // From the phone (works offline); the server falls back to its own copy
        triggerRequest.lastVehicleExit = Self.vehicleExitForSOS(engine: autoTripEngine, isDemo: isDemo, at: now)
        // Every silent path (lock screen, duress, disguise, fake call): the server keeps
        // it off the person's own timeline and sends their phone no banner about it
        if isSilent { triggerRequest.silent = true }
        let api = apiClient
        // Keep the app running until the request is out: a fall, duress code, voice
        // command or safety timer may fire while the app is in the background
        let backgroundTask = UIApplication.shared.beginBackgroundTask(withName: "sos.trigger")
        Task { @MainActor [weak self] in
            defer {
                if backgroundTask != .invalid { UIApplication.shared.endBackgroundTask(backgroundTask) }
            }
            let response: SOSTriggerResponse? = await api.postSOS("/v1/sos/trigger", body: triggerRequest)
            guard let self else { return }
            if let response {
                Diag.log(.sos, "sent", ["sos": Self.shortId(localId), "server": Self.shortId(response.sosEventId),
                                        "secs": "\(Int(Date().timeIntervalSince(now)))"])
                self.applyServerSOSId(response.sosEventId, forClientId: localId)
                await self.refreshOwnSOSStatus()
            } else {
                Diag.log(.sos, "sendFailed", ["sos": Self.shortId(localId), "next": "retryQueue",
                                              "secs": "\(Int(Date().timeIntervalSince(now)))"])
                if self.activeSOSEvent?.clientSOSId == localId {
                    self.sosDeliveryFailed = true
                }
                self.startSOSRetryLoop()
            }
        }
    }

    // MARK: - SOS retry

    /// Seconds between resends of a queued SOS: quick at first, then once a minute
    static let sosRetryDelays: [UInt64] = [5, 10, 20, 40, 60]
    /// Stop resending on our own after this long (the queue still sends on
    /// reconnect / foreground / login after that)
    static let sosRetryWindow: TimeInterval = 30 * 60
    private var sosRetryTask: Task<Void, Never>?

    /// A queued SOS trigger is resent with backoff until the server has it.
    /// The offline queue alone only flushes when the network comes back or the app
    /// comes to the front — not when the server errored or timed out on a network
    /// iOS still calls reachable, and a silent (duress) SOS has no screen to retry from.
    func startSOSRetryLoop() {
        guard !isDemo, sosRetryTask == nil, hasQueuedSOSTrigger else { return }
        let started = Date()
        sosRetryTask = Task { @MainActor [weak self] in
            defer { self?.sosRetryTask = nil }
            var attempt = 0
            defer {
                if self?.hasQueuedSOSTrigger == true {
                    Diag.log(.sos, "retryStopped", ["attempts": "\(attempt)", "next": "reconnectOrForeground"])
                }
            }
            while !Task.isCancelled, Date().timeIntervalSince(started) < Self.sosRetryWindow {
                let delay = Self.sosRetryDelays[min(attempt, Self.sosRetryDelays.count - 1)]
                attempt += 1
                try? await Task.sleep(nanoseconds: delay * 1_000_000_000)
                guard let self, self.hasQueuedSOSTrigger else { return }
                guard case .loggedIn = self.authState else { continue }
                Diag.log(.sos, "retry", ["attempt": "\(attempt)"])
                let bg = UIApplication.shared.beginBackgroundTask(withName: "sos.retry")
                // SOS and safety items only (the SOS trail's location reports included):
                // ordinary heartbeats and locations wait for a normal flush (their
                // backoff), they don't ride along every few seconds
                await self.apiClient.flushOfflineQueue(scope: .criticalOnly)
                if bg != .invalid { UIApplication.shared.endBackgroundTask(bg) }
            }
        }
    }

    /// The server answered for a queued/direct SOS trigger: adopt its id so
    /// resolve and status polling address the real event.
    /// Device ids of SOS the person cancelled; a server answer that arrives later
    /// for one of them is closed straight away.
    private var cancelledSOSClientIds = Set<String>()
    /// How each of those was ended (the late resolve reports it like the first one)
    private var cancelledSOSEndMethods: [String: SOSEndMethod] = [:]

    private func applyServerSOSId(_ serverId: String, forClientId clientId: String?) {
        if let clientId, cancelledSOSClientIds.contains(clientId), activeSOSEvent?.clientSOSId != clientId {
            // Cancelled while the trigger was on its way: close the one the server opened
            if let userId = authManager.currentUserId {
                apiClient.postQueued("/v1/sos/resolve", body: Self.lateResolveRequest(
                    serverId: serverId, userId: userId, endedVia: cancelledSOSEndMethods[clientId]))
            }
            return
        }
        guard var event = activeSOSEvent, event.clientSOSId == clientId || clientId == nil else { return }
        event.id = serverId
        activeSOSEvent = event
        localStore.saveActiveSOSEvent(event)
    }

    private func handleQueuedItemsDelivered(_ items: [OfflineQueue.Item]) {
        guard items.contains(where: { $0.path == "/v1/sos/trigger" }) else { return }
        Diag.log(.sos, "sentFromQueue", ["count": "\(items.filter { $0.path == "/v1/sos/trigger" }.count)"])
        sosDeliveryFailed = false
        Task { await refreshOwnSOSStatus() }
    }

    /// The server has the current SOS: it answered the trigger (its id replaced
    /// ours), reported a status, or moved it past "initiated". Until then the SOS
    /// screen offers texting the guardians directly (SOSTextFallback).
    var sosReachedServer: Bool {
        guard let event = activeSOSEvent else { return false }
        return ownSOSStatus != nil || event.id != event.clientSOSId || event.escalationState != .initiated
    }

    private var hasQueuedSOSTrigger: Bool {
        offlineQueue.peekAll().contains { $0.path == "/v1/sos/trigger" }
    }

    /// The server deleted the account: sign out and leave nothing of it on this
    /// phone (keychain secrets survive a plain sign-out on purpose; not this).
    func accountWasDeleted(diagnostics: DiagnosticLog = .shared) {
        guard !isDemo else { authManager.logout(); return }
        // Emergency recordings waiting to upload, lock-screen clips not yet imported
        MainActor.assumeIsolated { EmergencyRecordingService.shared.accountWasDeleted() }
        authManager.logout()
        KeychainHelper.shared.wipeForDeletedAccount()
        // The deleted account's app events (masked, but still its history) go too
        diagnostics.clear()
    }

    /// The running home timer, for the widgets (set by HomeTimerView)
    private(set) var homeTimerForWidget: (deadline: Date, label: String)?
    /// When this app first saw the running home timer (the card's progress bar)
    private(set) var homeTimerStartedAt: Date?

    func setHomeTimerForWidget(deadline: Date?, label: String?) {
        let new = deadline.map { (deadline: $0, label: label ?? "") }
        guard new?.deadline != homeTimerForWidget?.deadline || new?.label != homeTimerForWidget?.label else { return }
        if new == nil { homeTimerStartedAt = nil } else if homeTimerForWidget == nil { homeTimerStartedAt = Date() }
        homeTimerForWidget = new
        syncWidgetState()
        refreshLiveActivityTimer()
    }

    /// After a relaunch in the middle of an SOS (iOS ended the app in the
    /// background): keep live location at SOS rate so the family's map follows.
    func resumeSOSModeIfNeeded() {
        guard !isDemo, let sos = activeSOSEvent, sos.isActive else { return }
        locationManager.enterSOSMode(hidden: isSOSHidden)
        // Relaunched with the trigger still queued: keep resending it
        startSOSRetryLoop()
    }

    /// Same as the server's join window (services/sosTrigger.ts): an SOS this old
    /// no longer absorbs a new press.
    static let sosJoinWindow: TimeInterval = 30 * 60
    private var sosStalenessCheckRunning = false

    /// A press while a local SOS exists. If that copy is over a minute old it may
    /// already be over (a guardian closed it while the app was away) or finished in
    /// all but name, so ask the server before swallowing the press. Returns true
    /// when the check takes the press over: it shows the running SOS, or clears the
    /// stale copy and re-issues the press as a new SOS.
    private func deferPressIfLocalSOSMayBeStale(silent: Bool, method: SOSTriggerMethod,
                                                reissue: @escaping () -> Void) -> Bool {
        guard !isDemo, let local = activeSOSEvent, Date().timeIntervalSince(local.triggeredAt) > 60 else { return false }
        if sosStalenessCheckRunning { return true }
        sosStalenessCheckRunning = true
        Task { @MainActor [weak self] in
            guard let self else { return }
            await self.refreshOwnSOSStatus()
            self.sosStalenessCheckRunning = false
            if let still = self.activeSOSEvent {
                let finished: Set<EscalationState> = [.exhausted, .hop3_exhausted, .no_guardians]
                guard finished.contains(still.escalationState)
                        || Date().timeIntervalSince(still.triggeredAt) > Self.sosJoinWindow else {
                    // Never the hidden SOS as it was: a new-looking one (revealHiddenSOSAsNew)
                    if !silent { self.presentRunningSOS(method: method) }
                    return
                }
                self.clearEndedSOSLocally()
            }
            reissue()
        }
        return true
    }

    /// Local cleanup for an SOS that already ended on the server (no API calls).
    private func clearEndedSOSLocally() {
        guard activeSOSEvent != nil else { return }
        activeSOSEvent = nil
        ownSOSStatus = nil
        sosDeliveryFailed = false
        isSOSScreenPresented = false
        localStore.saveActiveSOSEvent(nil)
        syncWidgetState()
        resetSOSCardState()
        if !isDemo {
            locationManager.exitSOSMode()
            liveActivityManager.cancelSOS()
        }
    }

    /// The SOS is over: forget the lock-screen card's SOS details.
    func resetSOSCardState() {
        bystanderTask?.cancel()
        bystanderTask = nil
        sosCardBystander = false
        sosCardAddress = nil
        sosCardSilent = false
    }

    /// Protected person: what the server has actually done for my SOS.
    func refreshOwnSOSStatus() async {
        guard activeSOSEvent != nil else { return }
        do {
            let response: ActiveSOSResponse = try await apiClient.get("/v1/sos/active")
            await MainActor.run {
                self.ownSOSStatus = response.sos
                if response.sos == nil, !self.hasQueuedSOSTrigger,
                   let local = self.activeSOSEvent, Date().timeIntervalSince(local.triggeredAt) > 60 {
                    // The server has no active SOS for me (a guardian resolved it, or it
                    // ended while the app was closed), nothing is waiting to be sent, and
                    // it isn't one just sent: drop the stale local copy, which otherwise
                    // blocked every new SOS.
                    Diag.log(.sos, "endedOnServer", ["sos": Self.shortId(local.id)])
                    self.clearEndedSOSLocally()
                    return
                }
                if let sos = response.sos {
                    if self.isRiderMode { self.liveActivityManager.updateRider(self.riderCardWithAddress) }
                    defer { self.updateOwnSOSCard() }
                    self.sosDeliveryFailed = false
                    if self.activeSOSEvent?.id != sos.sosEventId {
                        self.applyServerSOSId(sos.sosEventId, forClientId: nil)
                    }
                    if self.activeSOSEvent?.escalationState != sos.escalationState {
                        Diag.log(.sos, "escalation", ["state": sos.escalationState.rawValue,
                                                     "server": Self.shortId(sos.sosEventId)])
                    }
                    self.activeSOSEvent?.escalationState = sos.escalationState
                }
            }
        } catch {
            #if DEBUG
            print("[Coordinator] SOS status fetch failed: \(error)")
            #endif
            Diag.log(.sos, "statusFailed", ["error": DiagnosticLog.describe(error)])
        }
    }

    // MARK: - SOS push wake

    /// An SOS push woke the app: one fetch for however many SOS pushes arrive together
    /// (alert, acknowledged, resolved…), after a short random pause so a family's
    /// phones don't all ask in the same instant. Not a stale list: fetched after the push.
    @MainActor
    func sosPushReceived() async {
        if sosPushFetch == nil {
            sosPushFetch = Task { @MainActor [weak self] in
                try? await Task.sleep(nanoseconds: PollInterval.nanoseconds(Double.random(in: Self.sosPushSpread)))
                guard let self, !Task.isCancelled else { return }
                // Pushes from here on get a fetch of their own (this one may be too early for them)
                self.sosPushFetch = nil
                if self.isGuardianSide { await self.fetchProtectedPersons(force: true) }
                if self.isProtectedSide { await self.refreshOwnSOSStatus() }
            }
        }
        await sosPushFetch?.value
    }

    static let sosPushSpread: ClosedRange<Double> = 0.3...1.5

    // MARK: - Guardian: active SOS of a protected person

    func fetchGuardianSOS(personId: String) async {
        do {
            let response: ActiveSOSResponse = try await apiClient.get("/v1/guardian/sos/active?personId=\(personId)")
            await MainActor.run {
                if let sos = response.sos {
                    self.guardianSOS[personId] = sos
                } else {
                    self.guardianSOS.removeValue(forKey: personId)
                }
                self.refreshGuardianSOSCard()
            }
        } catch {
            #if DEBUG
            print("[Coordinator] guardian SOS fetch failed: \(error)")
            #endif
        }
    }

    /// "I've got it": stops the automatic pushes / SMS / calls and tells the
    /// rest of the family. Does NOT close the SOS.
    @discardableResult
    func acknowledgeSOS(sosEventId: String) async throws -> SOSAcknowledgeResponse {
        let response: SOSAcknowledgeResponse = try await apiClient.post(
            "/v1/sos/acknowledge", body: SOSAcknowledgeRequest(sosEventId: sosEventId)
        )
        await MainActor.run { escalationEngine.freeze(by: response.acknowledgedBy) }
        if let personId = guardianSOS.first(where: { $0.value.sosEventId == sosEventId })?.key {
            await fetchGuardianSOS(personId: personId)
        }
        return response
    }

    /// "She's safe": closes the SOS for everyone.
    func resolveSOSAsGuardian(sosEventId: String, personId: String) async throws {
        let _: SuccessResponse = try await apiClient.post(
            "/v1/sos/resolve",
            body: SOSResolveRequest(sosEventId: sosEventId, resolvedBy: currentUser?.id ?? "", resolution: .guardianConfirmedSafe)
        )
        await MainActor.run {
            self.guardianSOS.removeValue(forKey: personId)
            if let idx = self.protectedPersons.firstIndex(where: { $0.id == personId }) {
                self.protectedPersons[idx].activeSOS = nil
                if self.protectedPersons[idx].status == .alert { self.protectedPersons[idx].status = .normal }
            }
        }
    }

    // MARK: - BLE Tag Separation Alert

    private func notifyGuardiansOfSeparation(tagName: String) {
        guard currentUser != nil else { return }
        let location = locationManager.lastReportedLocation
        apiClient.postQueued("/v1/device/ble-separation", body: BLESeparationRequest(
            tagName: tagName,
            latitude: location?.coordinate.latitude,
            longitude: location?.coordinate.longitude
        )) { _ in }
    }

    /// "Send" in the check-in confirmation that `shoudeng://checkin` asked for
    func confirmPendingCheckIn() {
        guard pendingCheckInConfirmation else { return }
        pendingCheckInConfirmation = false
        performCheckIn()
    }

    func confirmPendingSOS() {
        guard let method = pendingSOSConfirmation else { return }
        pendingSOSConfirmation = nil
        triggerSOS(method: method)
    }

    /// "Send this route to my family" during an SOS (POST /v1/sos/route).
    /// `mapCoordinate` is the MapKit result as-is (map space, see SOSRouteRequest).
    func shareSOSRoute(name: String, mapCoordinate: CLLocationCoordinate2D, mode: String) async -> Bool {
        if isDemo { return true }   // the sample family: nothing leaves the phone
        do {
            let _: SuccessResponse = try await apiClient.post("/v1/sos/route", body: SOSRouteRequest(
                name: name, mapCoordinate: mapCoordinate, mode: mode))
            return true
        } catch {
            #if DEBUG
            print("[Coordinator] share route failed: \(error)")
            #endif
            return false
        }
    }

    /// Duress code at "end SOS": looks ended to whoever is watching (the SOS screen
    /// shows "SOS ended" like a real end and closes the same way, the lock screen goes
    /// back to normal), but the SOS goes on: the family keeps getting the live location
    /// and the server is told (endedVia=duress) — it keeps escalating and sends the
    /// guardians a "possible coercion" alert.
    func concealSOS() {
        guard let sos = activeSOSEvent else { return }
        Diag.log(.sos, "cancelled", ["sos": Self.shortId(sos.id),
                                     "after": "\(Int(Date().timeIntervalSince(sos.triggeredAt)))s"])
        sosConcealed = true
        sosShownSince = nil
        bystanderTask?.cancel()
        // Exactly what a real end leaves on screen: no path on the map, no location pill
        // (location keeps going at SOS rate for the family), nothing on the lock screen
        sosLocalTrail = []
        if !isDemo {
            liveActivityManager.cancelSOS()
            locationManager.setSOSIndicatorHidden(true)
        }
        syncWidgetState()
        // Same entry as a real end, so the timeline gives nothing away
        addTimelineEntry(type: .sosResolved, description: LanguageManager.shared.localized("timeline.sosCancelled"))
        if !isDemo {
            let userId = authManager.currentUserId ?? currentUser?.id ?? "unknown"
            apiClient.postQueued("/v1/sos/resolve", body: SOSResolveRequest(
                sosEventId: sos.id, resolvedBy: userId, resolution: .protectedCancelled, endedVia: SOSEndMethod.duress.rawValue))
        }
    }

    /// Ends a sent SOS for real. Only after the owner check (EndSOSSheet → SOSEndPolicy);
    /// `endedVia` is how they proved it was them.
    func cancelSOS(endedVia: SOSEndMethod? = nil) {
        guard let sos = activeSOSEvent else { return }
        Diag.log(.sos, "cancelled", ["sos": Self.shortId(sos.id),
                                     "after": "\(Int(Date().timeIntervalSince(sos.triggeredAt)))s"])
        sosConcealed = false
        sosLocalTrail = []
        let userId = authManager.currentUserId ?? currentUser?.id ?? "unknown"
        escalationEngine.resolve(by: userId, resolution: .protectedCancelled)
        activeSOSEvent = nil
        ownSOSStatus = nil
        sosDeliveryFailed = false
        localStore.saveActiveSOSEvent(nil)
        syncWidgetState()
        resetSOSCardState()
        if !isDemo {
            locationManager.exitSOSMode()
            // Restore lock screen to normal
            liveActivityManager.cancelSOS()
        }

        addTimelineEntry(type: .sosResolved, description: LanguageManager.shared.localized("timeline.sosCancelled"))

        // If the trigger is still queued, drop it so it isn't sent after the cancel.
        // The resolve below goes out regardless: a queued item may already be in
        // flight (or timed out after the server took it), and the server maps the
        // device id to its SOS; if it never arrived, the resolve is a harmless 404.
        if let clientId = sos.clientSOSId {
            cancelledSOSClientIds.insert(clientId)
            if let endedVia { cancelledSOSEndMethods[clientId] = endedVia }
            _ = offlineQueue.removeItems { item in
                item.path == "/v1/sos/trigger"
                    && item.body.flatMap { String(data: $0, encoding: .utf8) }?.contains(clientId) == true
            }
        }

        apiClient.postQueued("/v1/sos/resolve", body: SOSResolveRequest(
            sosEventId: sos.id,
            resolvedBy: userId,
            resolution: .protectedCancelled,
            endedVia: endedVia?.rawValue
        ))
    }

    // MARK: - Check-In

    /// Share current location via system share sheet (triggered from Lock Screen card)
    /// "Send my location to guardians": a fresh fix goes to the family (same as the
    /// lock-screen card's Location button) and shows in the timeline.
    func sendLocationToGuardians() {
        if !isDemo {
            locationManager.requestSingleLocation()
            liveActivityManager.updateProtectedLocationShared()
        }
        addTimelineEntry(type: .checkIn, description: LanguageManager.shared.localized("home.locationSent"))
    }

    /// The view controller to present system sheets from: the top of the app's own
    /// window.
    static func topViewController() -> UIViewController? {
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        let window = scenes.flatMap(\.windows).first { $0.isKeyWindow } ?? scenes.flatMap(\.windows).first
        var top = window?.rootViewController
        while let presented = top?.presentedViewController { top = presented }
        return top
    }

    func shareCurrentLocation() {
        guard let loc = locationManager.bestAvailableLocation else { return }
        let lat = loc.coordinate.latitude
        let lng = loc.coordinate.longitude
        let name = currentUser?.displayName ?? LanguageManager.shared.localized("share.myLocation")
        let query = name.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? ""
        let mapURL = "https://maps.apple.com/?ll=\(lat),\(lng)&q=\(query)"
        let items: [Any] = [mapURL]
        let ac = UIActivityViewController(activityItems: items, applicationActivities: nil)
        Self.topViewController()?.present(ac, animated: true)
    }

    func performCheckIn(note: String? = nil) {
        guard let userId = currentUser?.id, !userId.isEmpty else { return }

        let checkIn = CheckInEvent.create(userId: userId, location: nil)

        addTimelineEntry(type: .checkIn, description: note ?? LanguageManager.shared.localized("timeline.checkIn"))
        syncWidgetState()
        // The lock-screen card shows the new time (tapping "OK" there looked like it did nothing)
        liveActivityManager.updateProtectedCheckIn()

        let checkinLocation = locationManager.lastReportedLocation
        apiClient.postQueued("/v1/checkin", body: CheckInRequest(
            userId: userId,
            latitude: checkinLocation?.coordinate.latitude,
            longitude: checkinLocation?.coordinate.longitude,
            note: note
        ))
        _ = checkIn
    }

    // MARK: - Tracking Pause

    static let maxPauseDurationHours: Double = 4

    private struct TrackingPauseRequest: Encodable {
        let userId: String
        let paused: Bool
        var expiresAt: String?
    }

    func pauseTracking() {
        concealedPauseExpiresAt = nil
        let expiry = Date().addingTimeInterval(Self.maxPauseDurationHours * 3600)
        isTrackingPaused = true
        trackingPauseExpiresAt = expiry
        locationManager.isTrackingPaused = true

        addTimelineEntry(type: .trackingPaused, description: LanguageManager.shared.localized("timeline.paused"))

        // Notify server so guardians see paused status
        if let userId = currentUser?.id {
            apiClient.postQueued("/v1/location/pause", body: TrackingPauseRequest(userId: userId, paused: true, expiresAt: ISO8601DateFormatter().string(from: expiry)))
        }

        // Auto-resume timer
        trackingPauseTimer?.invalidate()
        trackingPauseTimer = Timer.scheduledTimer(withTimeInterval: Self.maxPauseDurationHours * 3600, repeats: false) { [weak self] _ in
            DispatchQueue.main.async {
                self?.resumeTracking()
            }
        }
    }

    func resumeTracking() {
        // The person resuming an overridden pause themselves: it looks like any resume
        concealedPauseExpiresAt = nil
        restartSharing()
        addTimelineEntry(type: .trackingResumed, description: LanguageManager.shared.localized("timeline.resumed"))
    }

    /// Sharing runs again (guardians see the person, the server's pause ends) while the
    /// phone shows the pause as before: no "resumed" timeline entry, banner unchanged.
    /// When the pause would have run out, `concealedPauseRanOut` writes the entry the
    /// pause's own timer would have written.
    func resumeTrackingQuietly() {
        let shownUntil = trackingPauseExpiresAt ?? Date().addingTimeInterval(Self.maxPauseDurationHours * 3600)
        restartSharing()
        concealedPauseExpiresAt = shownUntil
        trackingPauseTimer = Timer.scheduledTimer(withTimeInterval: max(1, shownUntil.timeIntervalSinceNow), repeats: false) { [weak self] _ in
            DispatchQueue.main.async { self?.concealedPauseRanOut() }
        }
    }

    func concealedPauseRanOut() {
        guard concealedPauseExpiresAt != nil else { return }
        concealedPauseExpiresAt = nil
        trackingPauseTimer?.invalidate()
        trackingPauseTimer = nil
        addTimelineEntry(type: .trackingResumed, description: LanguageManager.shared.localized("timeline.resumed"))
    }

    private func restartSharing() {
        isTrackingPaused = false
        trackingPauseExpiresAt = nil
        locationManager.isTrackingPaused = false
        trackingPauseTimer?.invalidate()
        trackingPauseTimer = nil

        // Notify server
        if let userId = currentUser?.id {
            apiClient.postQueued("/v1/location/pause", body: TrackingPauseRequest(userId: userId, paused: false))
        }

        // Send a fresh location immediately
        locationManager.requestSingleLocation()
    }

    var trackingPauseRemainingMinutes: Int {
        guard let expiry = trackingPauseExpiresAt ?? concealedPauseExpiresAt else { return 0 }
        return max(0, Int(expiry.timeIntervalSinceNow / 60))
    }

    // MARK: - Event Handlers

    /// The last fix handed to handleLocationUpdate (resent once when the phone's country is first known / changes)
    private var lastReportedFix: Location?

    private func handleLocationUpdate(_ location: Location) {
        lastReportedFix = location
        if activeSOSEvent != nil {
            let point = CLLocationCoordinate2D(latitude: location.latitude, longitude: location.longitude)
            if let last = sosLocalTrail.last,
               CLLocation(latitude: last.latitude, longitude: last.longitude)
                .distance(from: CLLocation(latitude: point.latitude, longitude: point.longitude)) < 5 {
            } else {
                sosLocalTrail.append(point)
                if sosLocalTrail.count > 500 { sosLocalTrail.removeFirst(sosLocalTrail.count - 500) }
            }
        }
        // Build E2E encrypted payload for each guardian who has a public key
        var encryptedPayload: E2ELocationEncryption.EncryptedPayload?
        if let firstGuardian = myGuardians.first,
           let peerKeyData = keyManager.getPeerPublicKey(userId: firstGuardian.id) {
            let payload = E2ELocationEncryption.LocationPayload(
                latitude: location.latitude,
                longitude: location.longitude,
                accuracy: location.accuracy,
                altitude: location.altitude,
                speed: location.speed,
                timestamp: location.timestamp,
                activityType: location.activityType?.rawValue
            )
            encryptedPayload = try? e2eEncryption.encrypt(
                location: payload,
                forRecipientPublicKey: peerKeyData
            )
        }

        // A guardian's place is only sent when someone sees it (watch back), and then rarely
        let audience = telemetryAudience
        guard Self.shouldSendLocation(audience: audience, last: lastGuardianLocationReport,
                                      latitude: location.latitude, longitude: location.longitude) else { return }
        if audience == .reduced {
            lastGuardianLocationReport = (Date(), location.latitude, location.longitude)
        }

        // During an SOS every report is part of the trail: never held back, merged or expired
        apiClient.postQueued("/v1/location/report", body: LocationReportRequest(
            userId: currentUser?.id ?? "",
            latitude: location.latitude,
            longitude: location.longitude,
            accuracy: location.accuracy,
            altitude: location.altitude,
            speed: location.speed,
            timestamp: location.timestamp,
            isInSafeZone: location.isInSafeZone,
            safeZoneName: location.safeZoneName,
            activityType: location.activityType?.rawValue,
            encryptedPayload: encryptedPayload,
            countryCode: deviceCountry.countryCode(latitude: location.latitude, longitude: location.longitude)
        ), duringSOS: activeSOSEvent != nil, onResult: nil)

        // Live Activity is updated via startLiveActivityIfNeeded / sync calls
    }

    private func handleFallCandidate(_ metrics: FallDetector.FallMetrics) {
        let isTest = fallTestArmed
        fallTestArmed = false
        // Already in an SOS: nothing to ask
        if activeSOSEvent != nil, !isTest {
            motionService.resolveFall(dismissed: false)
            return
        }
        beginAutoSOSCheck(reason: .fall, metrics: metrics, isTest: isTest)
    }

    private func handleDistressDetected() {
        guard SafetyFeatures.distressSound else { return }
        beginAutoSOSCheck(reason: .distressSound)
    }

    private func handleVoiceSOSCommand(phrase: String) {
        beginAutoSOSCheck(reason: .voiceCommand)
    }

    /// Guardian tapped "I've got it" on the SOS push: tell the server (which stops
    /// the calls and notifies the others), not just the local engine.
    func handleSOSTakenOver(sosId: String) {
        let bgTask = UIApplication.shared.beginBackgroundTask(withName: "sos-acknowledge")
        Task {
            do {
                try await acknowledgeSOS(sosEventId: sosId)
            } catch {
                #if DEBUG
                print("[Coordinator] acknowledge from push failed: \(error)")
                #endif
                // Keep the acknowledgement: replay when back online
                apiClient.postQueued("/v1/sos/acknowledge", body: SOSAcknowledgeRequest(sosEventId: sosId))
            }
            await MainActor.run { UIApplication.shared.endBackgroundTask(bgTask) }
        }
    }

    // MARK: - Own telemetry: who sees it

    /// Whether someone watches this account (it has a guardian of its own, or someone
    /// it looks after watches it back), from GET /v1/watch-back; and when that was read.
    static let watchedBackKey = "telemetry.watchedBack"
    static let watchedBackAtKey = "telemetry.watchedBack.at"
    /// A stored "nobody watches me" is believed this long, then counts as unknown
    /// (a link made on the other phone must not leave me silent for long).
    static let unwatchedFlagMaxAge: TimeInterval = 4 * 3600

    /// Whose eyes my heartbeats and location reports serve.
    enum TelemetryAudience: Equatable {
        /// Family looks after me (or I'm on a rider shift / in an SOS): every report.
        case full
        /// A guardian who is watched (a guardian of their own, or watched back) — or
        /// not known yet: their family sees my place — sent at a lower cadence — and the
        /// server's 30-minute heartbeat check covers me, so heartbeats go as before.
        case reduced
        /// A guardian nobody watches (known from GET /v1/watch-back, a few hours at
        /// most): no location; a heartbeat now and then (`unwatchedHeartbeatInterval`),
        /// so a stale flag can't make the 30-minute check raise a false "missing" alert.
        case none
    }

    var telemetryAudience: TelemetryAudience {
        Self.telemetryAudience(protectedSide: isProtectedSide, workRole: hasWorkRole,
                               inSOS: activeSOSEvent != nil,
                               watchedBack: Self.storedWatchedFlag(defaults),
                               demo: isDemo)
    }

    /// Someone watches this account: it has a guardian of its own (whatever its role),
    /// or a person it looks after watches it back.
    static func isWatched(_ overview: WatchBackOverview) -> Bool {
        !overview.guardians.isEmpty || overview.people.contains { $0.state == "active" }
    }

    static func storeWatchedFlag(_ watched: Bool, in defaults: UserDefaults, now: Date = Date()) {
        defaults.set(watched, forKey: watchedBackKey)
        defaults.set(now.timeIntervalSince1970, forKey: watchedBackAtKey)
    }

    /// The stored flag; a "not watched" older than `unwatchedFlagMaxAge` (or of unknown
    /// age) reads as nil — not known.
    static func storedWatchedFlag(_ defaults: UserDefaults, now: Date = Date()) -> Bool? {
        guard let watched = defaults.object(forKey: watchedBackKey) as? Bool else { return nil }
        if watched { return true }
        let at = defaults.double(forKey: watchedBackAtKey)
        guard at > 0, now.timeIntervalSince1970 - at < unwatchedFlagMaxAge, now.timeIntervalSince1970 >= at else { return nil }
        return false
    }

    /// - Parameter watchedBack: nil = not known yet (treated as watched: never silence
    ///   someone whose heartbeats a family member's alert depends on).
    static func telemetryAudience(protectedSide: Bool, workRole: Bool, inSOS: Bool, watchedBack: Bool?,
                                  demo: Bool = false) -> TelemetryAudience {
        if demo || protectedSide || workRole || inSOS { return .full }
        return watchedBack == false ? .none : .reduced
    }

    /// Reduced cadence for location: when moved 500 m or after 15 min (about what
    /// significant-change monitoring gives).
    static let reducedLocationInterval: TimeInterval = 15 * 60
    static let reducedLocationDistance: CLLocationDistance = 500
    /// Heartbeats of a guardian nobody watches: at most this often — well inside the
    /// server's 30-minute "missing" threshold, should the flag be wrong.
    static let unwatchedHeartbeatInterval: TimeInterval = 15 * 60

    /// - Parameter lastSent: when the last heartbeat went out under `.none`.
    static func shouldSendHeartbeat(audience: TelemetryAudience, lastSent: Date? = nil, now: Date = Date()) -> Bool {
        switch audience {
        case .full, .reduced: return true
        case .none:
            guard let lastSent else { return true }
            let since = now.timeIntervalSince(lastSent)
            return since >= unwatchedHeartbeatInterval || since < 0
        }
    }

    static func shouldSendLocation(audience: TelemetryAudience,
                                   last: (at: Date, latitude: Double, longitude: Double)?,
                                   latitude: Double, longitude: Double, now: Date = Date()) -> Bool {
        switch audience {
        case .full: return true
        case .none: return false
        case .reduced:
            guard let last else { return true }
            if now.timeIntervalSince(last.at) >= reducedLocationInterval { return true }
            let moved = CLLocation(latitude: last.latitude, longitude: last.longitude)
                .distance(from: CLLocation(latitude: latitude, longitude: longitude))
            return moved >= reducedLocationDistance
        }
    }

    private func reportHeartbeatToServer(_ signal: HeartbeatSignal) {
        // With the latest activity time (AppCoordinator+Activity.swift)
        sendHeartbeat(signal)
    }

    private func initiateVoiceCall(guardianId: String, sosEventId: String) {
        apiClient.postQueued("/v1/voice-call", body: VoiceCallRequest(
            guardianId: guardianId,
            sosEventId: sosEventId,
            protectedPersonName: currentUser?.displayName ?? LanguageManager.shared.localized("push.protectedFallback"),
            locationDescription: nil
        ))
    }

    private func sendNotification(_ request: NotificationRequest) {
        if request.priority == .critical {
            pushService.fireCriticalSOSAlert(
                protectedPersonName: currentUser?.displayName ?? LanguageManager.shared.localized("push.protectedFallback"),
                locationDescription: request.body,
                sosEventId: request.data["sos_id"] ?? ""
            )
        }
    }

    // MARK: - Device Token

    func registerDeviceToken(_ token: Data) {
        pushService.didRegisterForRemoteNotifications(withDeviceToken: token)
        // Never the token itself
        Diag.log(.push, "registered", ["bytes": "\(token.count)"])

        let tokenString = token.map { String(format: "%02x", $0) }.joined()
        // Sign-out unregisters it (DELETE /v1/device/token)
        authManager.pushDeviceToken = tokenString
        let environment: String = {
            #if DEBUG
            return "development"
            #else
            return "production"
            #endif
        }()
        // iOS hands the token over on every launch: send it only when it (or the
        // account) changed, or a day went by. Sign-out clears the record.
        let account = authManager.currentUserId ?? ""
        let fingerprint = [tokenString, environment]
        let fingerprints = syncFingerprints
        if !account.isEmpty,
           fingerprints.isCurrent("deviceToken", account: account, payload: fingerprint, maxAge: Self.deviceTokenResendAge) {
            return
        }
        apiClient.postQueued("/v1/device/token", body: DeviceTokenRequest(
            token: tokenString, platform: "ios", environment: environment
        )) { delivered in
            if delivered, !account.isEmpty { fingerprints.record("deviceToken", account: account, payload: fingerprint) }
        }
    }

    // MARK: - Timeline

    func fetchTimeline() async {
        do {
            let response: TimelineResponse = try await apiClient.get("/v1/timeline")
            // Merged with the local entries: those must be restored first
            await awaitLocalRestore()
            await MainActor.run {
                // Merge server entries with local-only entries
                let serverIds = Set(response.entries.map(\.id))
                let localOnly = timeline.filter { !serverIds.contains($0.id) }
                // The phone notes an SOS the moment it starts and the server records it
                // too: show it once (the phone's entry, which is in the app's language).
                var merged = response.entries.filter { server in
                    !(Self.serverRecordsToo(server.type) && localOnly.contains {
                        $0.type == server.type && abs($0.timestamp.timeIntervalSince(server.timestamp)) < 120
                    })
                }
                merged.append(contentsOf: localOnly)
                merged.sort { $0.timestamp > $1.timestamp }
                self.timeline = Array(merged.prefix(200))
                self.persistTimeline()
            }
        } catch {
            #if DEBUG
            print("[Coordinator] Failed to fetch timeline: \(error)")
            #endif
            // Keep local timeline on failure
        }
    }

    private static func serverRecordsToo(_ type: TimelineEntryType) -> Bool {
        type == .sosTriggered || type == .sosResolved
    }

    func addTimelineEntry(type: TimelineEntryType, description: String) {
        let entry = TimelineEntry(
            id: UUID().uuidString,
            timestamp: Date(),
            type: type,
            description: description,
            detail: nil
        )
        timeline.insert(entry, at: 0)

        // Keep last 200 entries in memory
        if timeline.count > 200 {
            timeline = Array(timeline.prefix(200))
        }
        persistTimeline()
    }

    /// Writes the timeline — not while the launch restore runs (`localRestorePending`).
    func persistTimeline() {
        guard !localRestorePending else { return }
        localStore.saveTimeline(timeline)
    }

    // MARK: - Family Feed

    /// Refreshes the family circle. Concurrent calls share one request. Returns
    /// whether it reached the server; `familyFeedRefreshFailed` mirrors the last result.
    @MainActor
    @discardableResult
    func fetchFamilyPosts() async -> Bool {
        if let running = familyFetchTask { return await running.value }
        let task = Task { @MainActor [weak self] () -> Bool in
            guard let self else { return false }
            return await self.performFamilyFetch()
        }
        familyFetchTask = task
        let ok = await task.value
        familyFetchTask = nil
        return ok
    }

    @MainActor
    private func performFamilyFetch() async -> Bool {
        let startedAt = Date()
        do {
            let lossy: LossyArray<FamilyPost> = try await apiClient.get("/v1/family/posts")
            // Merged with the unsent posts on the phone: those must be restored first
            await localRestore?.value
            #if DEBUG
            if lossy.droppedCount > 0 { print("[Coordinator] Skipped \(lossy.droppedCount) unreadable family posts") }
            #endif
            let keep = Set(familyConfirmedAt.filter { $0.value >= startedAt }.keys)
            familyConfirmedAt = familyConfirmedAt.filter { $0.value >= startedAt }
            // Only publish what changed: every @Published write redraws every view that
            // observes the coordinator, and the feed refreshes every 30 s
            let merged = FamilyFeedSync.merge(server: lossy.elements, local: familyPosts, keep: keep)
            if merged != familyPosts {
                familyPosts = merged
                persistFamilyPosts()
            }
            if familyFeedRefreshFailed { familyFeedRefreshFailed = false }
            #if BETA || DEBUG
            familyFeedDiagnostic = "OK · \(lossy.elements.count) received · \(lossy.droppedCount) unreadable · \(Self.shortTime(Date()))"
            #endif
            // The server is reachable: try the posts that didn't go out earlier
            Task { @MainActor [weak self] in await self?.retryUnsentFamilyPosts(automatic: true) }
            return true
        } catch {
            #if DEBUG
            print("[Coordinator] Failed to fetch family posts: \(error)")
            #endif
            // Keep what we have; the feed says it couldn't refresh
            if !familyFeedRefreshFailed { familyFeedRefreshFailed = true }
            #if BETA || DEBUG
            familyFeedDiagnostic = "\(Self.diagnosticName(error)) · \(Self.shortTime(Date()))"
            #endif
            return false
        }
    }

    private static func shortTime(_ date: Date) -> String {
        let f = DateFormatter(); f.dateFormat = "HH:mm:ss"; return f.string(from: date)
    }

    /// Error kind only — never message bodies or tokens.
    private static func diagnosticName(_ error: Error) -> String {
        guard let api = error as? APIError else { return String(describing: type(of: error)) }
        switch api {
        case .unauthorized: return "401 unauthorized"
        case .forbidden: return "403 forbidden"
        case .notFound: return "404 not found"
        case .serverError(let code): return "\(code) server error"
        case .rateLimited: return "429 rate limited"
        case .networkError(let e): return "network: \((e as NSError).code)"
        case .decoding: return "decoding error"
        default: return String(describing: api)
        }
    }

    /// Adds a post to the feed as "sending" and returns its id (nil if there is
    /// nothing to send). Photos are downsized and kept on this phone until uploaded.
    /// Then `sendFamilyPost(id:)`; if that fails the post stays here as "not sent"
    /// with Retry, and is retried after the next successful refresh.
    @MainActor
    func queueFamilyPost(text: String, images: [Data]) async -> String? {
        let id = UUID().uuidString
        let store = localStore
        let names: [String] = await Task.detached(priority: .userInitiated) {
            images.enumerated().compactMap { index, data in
                guard let jpeg = FamilyMediaEncoder.jpegForUpload(data) else { return nil }
                let name = "\(id)_\(index).jpg"
                store.saveFamilyMedia(jpeg, name: name)
                return name
            }
        }.value
        guard !text.isEmpty || !names.isEmpty else { return nil }

        let location = locationManager.bestAvailableLocation
        let post = FamilyPost(
            id: id,
            authorId: currentUser?.id ?? "",
            authorName: currentUser?.displayName ?? "",
            authorInitial: currentUser?.avatarInitial ?? "?",
            authorAvatarPath: currentUser?.avatarLocalPath,
            text: text,
            mediaURLs: [],
            createdAt: Date(),
            comments: [],
            commentCount: 0,
            latitude: location?.coordinate.latitude,
            longitude: location?.coordinate.longitude,
            locationName: currentUser?.cityName,
            delivery: FamilyPostDelivery(state: .sending, attempts: 0, pendingImages: names)
        )
        familyPosts.insert(post, at: 0)
        persistFamilyPosts()
        return id
    }

    /// Sends a queued post (also Retry from the "not sent" row), then refreshes.
    @MainActor
    func sendFamilyPost(id: String) async {
        if await deliverFamilyPost(id: id) {
            await fetchFamilyPosts()
        }
    }

    /// Deletes a post that never reached the server (nothing to tell the server).
    @MainActor
    func deleteUnsentFamilyPost(id: String) {
        guard !familyDeliveriesInFlight.contains(id) else { return }
        removeUnsentFamilyPost(id: id)
    }

    @MainActor
    private func removeUnsentFamilyPost(id: String) {
        guard let index = familyPosts.firstIndex(where: { $0.id == id }),
              let delivery = familyPosts[index].delivery else { return }
        delivery.pendingImages.forEach { localStore.deleteFamilyMedia(name: $0) }
        familyPosts.remove(at: index)
        persistFamilyPosts()
    }

    @MainActor
    func retryUnsentFamilyPosts(automatic: Bool) async {
        let due = familyPosts.filter { post in
            guard let d = post.delivery, d.state == .failed else { return false }
            return !automatic || d.attempts < FamilyFeedSync.maxAutomaticAttempts
        }
        // Oldest first, so they keep their order on the server
        for post in due.reversed() {
            guard await deliverFamilyPost(id: post.id) else { break }
        }
    }

    /// Uploads the post's remaining photos, then creates it under its own id (so a
    /// retry after a lost response can't duplicate it). Returns true once it's on the server.
    @MainActor
    @discardableResult
    func deliverFamilyPost(id: String) async -> Bool {
        guard !familyDeliveriesInFlight.contains(id),
              let start = familyPosts.firstIndex(where: { $0.id == id }),
              familyPosts[start].delivery != nil else { return false }
        familyDeliveriesInFlight.insert(id)
        defer { familyDeliveriesInFlight.remove(id) }

        func update(_ change: (inout FamilyPost) -> Void) {
            guard let i = familyPosts.firstIndex(where: { $0.id == id }) else { return }
            change(&familyPosts[i])
            persistFamilyPosts()
        }
        func fail() -> Bool {
            update { $0.delivery?.state = .failed }
            return false
        }

        update {
            $0.delivery?.state = .sending
            $0.delivery?.attempts += 1
        }

        // Photos first; each one uploaded is moved from the phone to the post
        for name in familyPosts[start].delivery?.pendingImages ?? [] {
            guard let data = localStore.loadFamilyMedia(name: name) else {
                update { $0.delivery?.pendingImages.removeAll { $0 == name } }
                continue
            }
            do {
                let url = try await uploadMedia(data: data, mimeType: "image/jpeg")
                update {
                    $0.mediaURLs.append(url)
                    $0.delivery?.pendingImages.removeAll { $0 == name }
                }
                localStore.deleteFamilyMedia(name: name)
            } catch {
                #if DEBUG
                print("[Coordinator] Family photo upload failed: \(error)")
                #endif
                return fail()
            }
        }

        guard let post = familyPosts.first(where: { $0.id == id }), post.delivery != nil else { return false }
        let media = FamilyFeedSync.remoteMediaURLs(post.mediaURLs)
        guard !post.text.isEmpty || !media.isEmpty else {
            // Nothing left to send (photos gone from the phone and no text)
            removeUnsentFamilyPost(id: id)
            return false
        }
        do {
            let response: CreatePostResponse = try await apiClient.post(
                "/v1/family/posts",
                body: CreatePostRequest(text: post.text, mediaURLs: media, latitude: post.latitude,
                                        longitude: post.longitude, locationName: post.locationName,
                                        clientPostId: post.id)
            )
            update {
                $0.id = response.postId
                $0.mediaURLs = media
                $0.delivery = nil
            }
            familyConfirmedAt[response.postId] = Date()
            return true
        } catch {
            #if DEBUG
            print("[Coordinator] Family post not sent: \(error)")
            #endif
            return fail()
        }
    }

    /// Returns false when the reply didn't reach the server (the caller keeps the text).
    @MainActor
    func addComment(postId: String, text: String) async -> Bool {
        do {
            let response: AddCommentResponse = try await apiClient.post(
                "/v1/family/posts/\(postId)/comments",
                body: AddCommentRequest(text: text)
            )
            let comment = FamilyComment(
                id: response.commentId,
                authorId: currentUser?.id ?? "",
                authorName: currentUser?.displayName ?? "",
                authorInitial: currentUser?.avatarInitial ?? "?",
                authorAvatarPath: currentUser?.avatarLocalPath,
                text: text,
                createdAt: Date()
            )
            if let idx = familyPosts.firstIndex(where: { $0.id == postId }) {
                familyPosts[idx].comments.append(comment)
                familyPosts[idx].commentCount += 1
            }
            persistFamilyPosts()
            return true
        } catch {
            #if DEBUG
            print("[Coordinator] Failed to add comment: \(error)")
            #endif
            return false
        }
    }

    /// Not while the launch restore runs (`localRestorePending`): the merge writes it.
    func persistFamilyPosts() {
        guard !localRestorePending else { return }
        localStore.saveFamilyPosts(familyPosts)
    }

    /// Uploads one (already downsized) photo; returns its https URL.
    func uploadMedia(data: Data, mimeType: String) async throws -> String {
        let base64 = data.base64EncodedString()
        let response: MediaUploadResponse = try await apiClient.post(
            "/v1/family/upload",
            body: ["data": base64, "mimeType": mimeType]
        )
        guard let url = FamilyFeedSync.remoteMediaURLs([response.url]).first else {
            throw APIError.validation("upload returned no usable URL")
        }
        return url
    }

    // MARK: - Notification Preferences

    static let sosCriticalAlertsKey = "notif_sos_critical"

    /// Guardian's in-app choice for SOS Critical Alerts (default on, matching
    /// the server default for guardians linked before this setting existed).
    static var sosCriticalAlertsEnabled: Bool {
        UserDefaults.standard.object(forKey: sosCriticalAlertsKey) as? Bool ?? true
    }

    /// Records the guardian's choice, syncs it to the server (which decides
    /// critical vs time-sensitive for SOS pushes) and, when enabled, asks iOS
    /// for Critical Alerts permission.
    func setSOSCriticalAlerts(enabled: Bool) {
        defaults.set(enabled, forKey: Self.sosCriticalAlertsKey)
        syncNotificationPrefs()
        if enabled {
            pushService.requestCriticalAlertPermission()
        }
    }

    /// Sent when a preference changed (or a week went by), not every launch.
    func syncNotificationPrefs() {
        let prefs = NotificationPrefsRequest(
            sosAlerts: true,   // SOS can't be muted (the server ignores it anyway)
            sosCriticalAlerts: defaults.object(forKey: Self.sosCriticalAlertsKey) as? Bool ?? true,
            checkinReminder: defaults.object(forKey: "notif_checkin_reminder") as? Bool ?? true,
            checkinOverdue: defaults.object(forKey: "notif_checkin_overdue") as? Bool ?? true,
            familyFeed: defaults.object(forKey: "notif_family_feed") as? Bool ?? true,
            advisoryAlerts: defaults.object(forKey: TravelAdvisoryStore.alertsPrefKey) as? Bool ?? true,
            deviceOffline: defaults.object(forKey: Self.notifDeviceOfflineKey) as? Bool ?? true,
            inactivity: defaults.object(forKey: Self.notifInactivityKey) as? Bool ?? true
        )
        let account = authManager.currentUserId ?? ""
        let fingerprint = [prefs.sosCriticalAlerts, prefs.checkinReminder, prefs.checkinOverdue, prefs.familyFeed, prefs.advisoryAlerts,
                           prefs.deviceOffline, prefs.inactivity]
            .map { $0 ? "1" : "0" }
        let fingerprints = syncFingerprints
        if !account.isEmpty,
           fingerprints.isCurrent("notifPrefs", account: account, payload: fingerprint, maxAge: Self.syncResendAge) {
            return
        }
        Task {
            do {
                let _: SuccessResponse = try await apiClient.put(
                    "/v1/user/notification-preferences",
                    body: prefs
                )
                if !account.isEmpty { fingerprints.record("notifPrefs", account: account, payload: fingerprint) }
            } catch {
                #if DEBUG
                print("[Coordinator] Failed to sync notification prefs: \(error)")
                #endif
            }
        }
    }

    // MARK: - Guardian Management

    // MARK: - Invites

    /// Open the invite confirmation sheet (RootView presents it). Used by invite
    /// links, the family circle, Settings and the setup wizard.
    func presentInviteAccept(code: String? = nil) {
        pendingInviteCode = code.flatMap(DeepLinkRouter.normalizedInviteCode)
        showInviteAccept = true
    }

    /// - Parameter inviterRole: what I become once the invite is accepted
    ///   (`.protected_`: the other person guards me; `.guardian`: I guard them).
    func createInviteCode(inviterRole: UserRole) async throws -> CreateInviteResponse {
        let response: CreateInviteResponse = try await apiClient.post(
            "/v1/invite/create",
            body: CreateInviteRequest(inviterRole: inviterRole)
        )
        return response
    }

    func previewInvite(code: String) async throws -> InvitePreviewResponse {
        let encoded = code.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? code
        return try await apiClient.getReportingCode("/v1/invite/preview?code=\(encoded)")
    }

    /// Accept an invite; the invite decides who guards whom. Afterwards the
    /// profile (the server may have moved my home view) and family are refreshed.
    func acceptInvite(code: String, criticalAlertConsent: Bool?) async throws -> AcceptInviteResponse {
        let response: AcceptInviteResponse = try await apiClient.postReportingCode(
            "/v1/invite/accept",
            body: AcceptInviteRequest(code: code, criticalAlertConsent: criticalAlertConsent)
        )
        let iAmGuardian = response.acceptorRole.map { $0 == UserRole.guardian.rawValue }
            ?? (response.guardianId == authManager.currentUserId)
        await MainActor.run {
            if iAmGuardian, let consent = criticalAlertConsent {
                setSOSCriticalAlerts(enabled: consent)
            }
        }
        await fetchUserProfile()
        if iAmGuardian {
            await fetchProtectedPersons(force: true)
        } else {
            await fetchGuardians(force: true)
        }
        return response
    }

    func updateGuardianPermissions(guardianId: String, permissions: GuardianPermissions) async throws {
        let _: SuccessResponse = try await apiClient.put(
            "/v1/protected/guardians/\(guardianId)/permissions",
            body: UpdatePermissionsRequest(
                canSeeLocation: permissions.canSeeLocation,
                canSeeBattery: permissions.canSeeBattery,
                canSeeHealth: permissions.canSeeHealth,
                canSeePhoneActivity: permissions.canSeePhoneActivity,
                canHearEmergencyAudio: permissions.canHearEmergencyAudio
            )
        )
    }

    func removeGuardian(guardianId: String) async throws {
        let _: SuccessResponse = try await apiClient.delete("/v1/protected/guardians/\(guardianId)")
        await MainActor.run {
            myGuardians.removeAll { $0.id == guardianId }
            localStore.saveGuardians(myGuardians)
        }
    }

    // MARK: - Emergency Contacts

    func fetchEmergencyContacts() async -> [LocalEmergencyContact] {
        do {
            let contacts: [LocalEmergencyContact] = try await apiClient.get("/v1/emergency-contacts")
            return contacts
        } catch {
            #if DEBUG
            print("[Coordinator] Failed to fetch emergency contacts: \(error)")
            #endif
            return []
        }
    }

    func saveEmergencyContacts(_ contacts: [LocalEmergencyContact]) async {
        do {
            let _: SuccessResponse = try await apiClient.put(
                "/v1/emergency-contacts",
                body: contacts
            )
        } catch {
            #if DEBUG
            print("[Coordinator] Failed to save emergency contacts: \(error)")
            #endif
        }
    }

    // MARK: - Subscription

    func fetchSubscription() async {
        await storeKitManager.refreshSubscriptionStatus()
        await storeKitManager.refreshHousehold()
    }

    // MARK: - Risk Score Refresh

    func refreshRiskScores() {
        for person in protectedPersons {
            let score = baselineScorer.computeRiskScore(
                personId: person.id,
                lastCheckIn: person.lastCheckIn,
                lastHeartbeat: person.lastPhoneActivity,
                currentLocation: person.lastKnownLocation,
                batteryLevel: person.batteryLevel,
                batteryState: person.batteryState,
                regionRiskLevel: 0.3,
                timeZone: person.user.timeZone
            )
            currentRiskScores[person.id] = score
        }
    }

    // MARK: - Duty Coverage Refresh

    func refreshDutyCoverage() {
        guard let firstPerson = protectedPersons.first else { return }
        currentCoverage = dutyScheduler.buildDayCoverage(
            protectedPerson: firstPerson,
            guardians: firstPerson.guardians
        )
    }

    // MARK: - Widget Sync (debounced, background)

    private var widgetSyncTask: Task<Void, Never>?

    func syncWidgetState() {
        guard !isDemo else { return }
        // Debounce: cancel any pending sync and schedule a new one after 0.3s
        widgetSyncTask?.cancel()
        widgetSyncTask = Task { @MainActor in
            try? await Task.sleep(nanoseconds: 300_000_000) // 0.3s debounce
            // The last check-in comes from the timeline restored at launch
            await localRestore?.value
            guard !Task.isCancelled else { return }

            // Capture data on main actor
            let persons = protectedPersons.map { p in
                WidgetProtectedPerson(
                    id: p.id,
                    displayName: p.user.displayName,
                    initial: p.user.avatarInitial,
                    status: p.status.rawValue,
                    lastCheckIn: p.lastCheckIn,
                    batteryLevel: p.batteryLevel,
                    homeTimerDeadline: nil
                )
            }
            let isLoggedIn: Bool = { if case .loggedIn = authState { return true }; return false }()
            let role = userRole.rawValue
            let userName = currentUser?.displayName
            let guardianCount = myGuardians.count
            let lastCheckIn = timeline.first(where: { $0.type == .checkIn })?.timestamp
            let sosActive = isSOSVisiblyActive
            let sosTriggeredAt = sosActive ? sosDisplayStart : nil
            let emergencyPhone: String? = localEmergencyNumber
            let timer = homeTimerForWidget.flatMap { $0.deadline > Date().addingTimeInterval(-12 * 3600) ? $0 : nil }

            // Move encoding + widget reload to background
            Task.detached(priority: .utility) {
                let emergencyMeds: [WidgetMedication] = {
                    guard let card = MedicalCardCache.load() else { return [] }
                    return card.emergencyMedications.map {
                        WidgetMedication(id: $0.id, name: $0.name, location: $0.storageLocation, dosage: $0.dosage)
                    }
                }()

                let state = WidgetState(
                    isLoggedIn: isLoggedIn,
                    userRole: role,
                    userName: userName,
                    guardianCount: guardianCount,
                    lastCheckInDate: lastCheckIn,
                    sosActive: sosActive,
                    sosTriggeredAt: sosTriggeredAt,
                    homeTimerActive: timer != nil,
                    homeTimerDeadline: timer?.deadline,
                    homeTimerLabel: timer?.label,
                    protectedPersons: persons,
                    emergencyMedications: emergencyMeds,
                    emergencyPhone: emergencyPhone,
                    updatedAt: Date()
                )

                WidgetDataStore.write(state)
                WidgetCenter.shared.reloadAllTimelines()
            }
        }
    }

    // MARK: - Shared Coders (Fix 5: reuse instead of allocating new ones)

    static let sharedEncoder: JSONEncoder = {
        let e = JSONEncoder()
        e.dateEncodingStrategy = .iso8601
        return e
    }()

    static let sharedDecoder: JSONDecoder = {
        let d = JSONDecoder()
        d.dateDecodingStrategy = .custom { decoder in
            let container = try decoder.singleValueContainer()
            let string = try container.decode(String.self)
            if let date = ISODates.parse(string) { return date }
            throw DecodingError.dataCorruptedError(in: container, debugDescription: "Invalid date: \(string)")
        }
        return d
    }()

}

// MARK: - SOS: the last vehicle exit (1.1)

extension AppCoordinator {
    /// What the SOS carries about the last time the person got out of a vehicle:
    /// only when the feature is built in, never in the demo, and only what the engine
    /// allows (switch on, shared with guardians, under 12 hours old).
    static func vehicleExitForSOS(engine: AutoTripEngine, isDemo: Bool, at now: Date) -> SOSVehicleExit? {
        guard SafetyFeatures.autoTrips, !isDemo, let exit = engine.exitForSOS(at: now) else { return nil }
        return SOSVehicleExit(exit)
    }
}

extension AppCoordinator {
    /// First 8 characters of an SOS id: enough for support to find it in the server log
    static func shortId(_ id: String) -> String { String(id.prefix(8)) }
}
