import Foundation
import AVFoundation
import AppIntents
import BackgroundTasks
import Combine
import CryptoKit
import Network
import UIKit

// MARK: - Emergency recording
//
// Records the microphone in ~10 s AAC segments. Each finished segment is encrypted on
// the device (AES-256-GCM, a fresh key per recording — EmergencyRecordingStore.swift)
// and uploaded at once, so evidence that already left the phone survives the phone
// being taken. Offline, the sealed chunks wait on disk and go when there is a network
// (also after a relaunch, and in background tasks while the app is closed). The
// server keeps the recording 30 days; the owner and the guardians they allow
// (permission "emergency audio") can play it; the owner deletes it (after Face ID /
// the passcode; never during an SOS).
//
// Started from: the lock-screen card or Control (iOS 18: AudioRecordingIntent, no
// unlock; iOS 17: the card opens the app), Settings → Emergency recording, a Shortcut,
// or automatically with an SOS when "Auto-record during SOS" is on (off by default).
// Needs the person's consent first (recording laws differ by country); the
// microphone permission is asked when they agree, so the lock screen never finds it
// undecided.
//
// What iOS allows: recording keeps running in the background (UIBackgroundModes
// audio) while the card shows it; if the app is killed, recording stops — the chunks
// already written are still uploaded on the next launch. iOS does not let an app
// START the microphone from the background: an SOS raised while the app is in the
// background can't start auto-record (the SOS card then offers Record, and the app
// says so next time it opens). A phone call pauses the recording; it goes on in a new
// segment when the call ends (RecordingSegmentLoop).

/// The recorder's segment loop: rotation every 10 s, pause on an interruption (phone
/// call, Siri), resume after it. A segment that fails to start never ends the recording
/// — it waits for the next chance (the next tick, the interruption ending, the app
/// coming back). Pure state, unit-tested.
struct RecordingSegmentLoop: Equatable {
    enum Phase: Equatable { case idle, recording, interrupted }
    enum Action: Equatable {
        case none
        /// Close the current segment and start the next one
        case rotate
        /// Close the current segment (the microphone was taken away)
        case finishSegment
        /// Try to start a new segment
        case startSegment
    }

    private(set) var phase: Phase = .idle

    mutating func started() { phase = .recording }
    mutating func stopped() { phase = .idle }

    /// The 10 s timer
    mutating func tick() -> Action {
        switch phase {
        case .recording: return .rotate
        case .interrupted: return .startSegment
        case .idle: return .none
        }
    }

    /// A phone call / Siri took the microphone
    mutating func interruptionBegan() -> Action {
        guard phase == .recording else { return .none }
        phase = .interrupted
        return .finishSegment
    }

    /// The interruption ended, or the app came back to the foreground
    mutating func resumeOpportunity() -> Action {
        phase == .interrupted ? .startSegment : .none
    }

    mutating func segmentStarted() {
        if phase != .idle { phase = .recording }
    }

    /// A segment could not start: wait for the next chance, never stop
    mutating func segmentStartFailed() {
        if phase != .idle { phase = .interrupted }
    }
}

@MainActor
final class EmergencyRecordingService: NSObject, ObservableObject {

    static let shared = EmergencyRecordingService()

    static let segmentSeconds: TimeInterval = 10
    /// Server cap: 3 hours of 10 s chunks
    static let maxSegments = 1080
    /// Bump when the consent copy changes: everyone is asked again (v2: covers video)
    static let consentVersion = "v2"
    static let consentDefaultsKey = "emergency_recording_consent_version"
    static let consentLogItem = "consent.emergency_recording"
    static let autoSOSDefaultsKey = "emergency_recording_auto_sos"
    static let retentionDays = 30
    /// An SOS started in the background couldn't auto-record: told once when the app opens
    static let missedAutoRecordKey = "emergency_recording_missed_auto_at"
    /// BGTaskScheduler identifiers (Info.plist BGTaskSchedulerPermittedIdentifiers)
    nonisolated static let uploadProcessingTaskId = "com.shoudeng.recording.upload"
    nonisolated static let uploadRefreshTaskId = "com.shoudeng.recording.upload.refresh"

    // MARK: State

    @Published private(set) var isRecording = false
    @Published private(set) var startedAt: Date?
    @Published private(set) var currentRecordingId: String?
    /// A phone call (or Siri) has the microphone: the recording goes on when it ends
    @Published private(set) var isPaused = false
    /// Chunks recorded but not uploaded yet
    @Published private(set) var pendingChunks = 0
    @Published var lastError: String?
    /// Something asked to record (lock screen on iOS 17, a Shortcut) before the person
    /// agreed: the app shows the consent sheet (EmergencyRecordingConsentHost)
    @Published var consentRequested = false
    /// An SOS started while the app was in the background and auto-record couldn't
    /// start: one line when the app opens (EmergencyRecordingConsentHost)
    @Published var missedAutoRecordNotice = false
    /// Settings: start recording when an SOS starts, stop when it ends. Off by default.
    @Published var autoRecordDuringSOS: Bool {
        didSet { UserDefaults.standard.set(autoRecordDuringSOS, forKey: Self.autoSOSDefaultsKey) }
    }

    var hasConsent: Bool {
        UserDefaults.standard.string(forKey: Self.consentDefaultsKey) == Self.consentVersion
    }

    let queue = RecordingQueue()
    private var uploader: RecordingUploader?
    private weak var coordinator: AppCoordinator?
    private var api: APIClient?

    private var recorder: AVAudioRecorder?
    private var segmentSeq = 0
    private var segmentTimer: Timer?
    private var loop = RecordingSegmentLoop()
    private var trigger: RecordingTrigger = .manual
    /// Started by an SOS: ends with it
    private var sosId: String?
    /// The lock-screen card shows the recording (not during a silent / concealed SOS)
    private var onCard = false
    /// The card was put up only for this recording (lock-screen card off in Settings)
    private var cardStartedForRecording = false
    /// The lock screen asked to record while the microphone permission was undecided:
    /// ask as soon as the app is on screen
    private var askMicrophoneWhenActive = false
    /// Auto-record couldn't start for this SOS (app in the background): try again when
    /// the app comes to the foreground while it is still on
    private var autoRecordPendingSOS: String?
    private var cancellables = Set<AnyCancellable>()
    private let pathMonitor = NWPathMonitor()
    private var draining = false
    private var drainAgain = false
    private var retryScheduled = false
    private var retryAttempt = 0
    /// Every seal / queue write of the recorder happens here, in order: the last
    /// segment is always sealed before the recording is marked finished.
    nonisolated let sealQueue = DispatchQueue(label: "com.shoudeng.recording.seal", qos: .userInitiated)

    private override init() {
        autoRecordDuringSOS = UserDefaults.standard.bool(forKey: Self.autoSOSDefaultsKey)
        super.init()
    }

    // MARK: Setup

    /// Called once at launch by AppCoordinator (not for Explore Mode's demo coordinator).
    func configure(coordinator: AppCoordinator) {
        self.coordinator = coordinator
        self.api = coordinator.apiClient
        let auth = coordinator.authManager
        uploader = RecordingUploader(queue: queue, transport: APIRecordingTransport(api: coordinator.apiClient),
                                     currentOwner: { auth.currentUserId })

        // Lock screen (card, Control) → here, in the app's process
        EmergencyRecordingBridge.handler = { [weak self] command in
            guard let self else { return false }
            switch command {
            case .start(let trigger):
                return await self.start(trigger: RecordingTrigger(rawValue: trigger) ?? .lockScreen)
            case .stop:
                self.stop()
                return true
            }
        }

        // Voice SOS / distress detection listen in the background only while an
        // emergency recording runs (UIBackgroundModes audio is for the recording)
        coordinator.audioCoordinator.keepListeningInBackground = {
            MainActor.assumeIsolated { EmergencyRecordingService.shared.isRecording }
        }

        // Auto-record during an SOS (setting off by default)
        coordinator.$activeSOSEvent
            .map { $0.flatMap { $0.isActive ? $0.id : nil } }
            .removeDuplicates()
            .receive(on: DispatchQueue.main)
            .sink { [weak self] id in self?.sosChanged(id) }
            .store(in: &cancellables)
        // Duress code at "end SOS": the SOS goes on hidden, and so does its recording
        coordinator.$sosConcealed
            .removeDuplicates()
            .receive(on: DispatchQueue.main)
            .sink { [weak self] concealed in
                guard let self, concealed else { return }
                self.coordinator?.liveActivityManager.updateRecordOffer(false)
                guard self.isRecording, self.sosId != nil else { return }
                self.onCard = false
                self.coordinator?.showRecordingOnCard(nil)
            }
            .store(in: &cancellables)

        NotificationCenter.default.addObserver(self, selector: #selector(audioInterrupted(_:)),
                                               name: AVAudioSession.interruptionNotification, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(appWillEnterForeground),
                                               name: UIApplication.willEnterForegroundNotification, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(appDidBecomeActive),
                                               name: UIApplication.didBecomeActiveNotification, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(appDidEnterBackground),
                                               name: UIApplication.didEnterBackgroundNotification, object: nil)
        pathMonitor.pathUpdateHandler = { path in
            guard path.status == .satisfied else { return }
            Task { @MainActor in EmergencyRecordingService.shared.requestDrain() }
        }
        pathMonitor.start(queue: DispatchQueue(label: "com.shoudeng.recording.path"))

        // Decrypted playback files left by a crash
        Self.discardPlayback()
        missedAutoRecordNotice = UserDefaults.standard.object(forKey: Self.missedAutoRecordKey) != nil
        // Killed mid-recording last time: close it and send what was written
        let queue = self.queue
        sealQueue.async {
            queue.recoverInterrupted(except: nil)
            Task { @MainActor in EmergencyRecordingService.shared.requestDrain() }
        }
    }

    @objc private func appWillEnterForeground() {
        coordinator?.liveActivityManager.updateRecordingSetupNeeded(nil)
        requestDrain()
    }

    @objc private func appDidBecomeActive() {
        if askMicrophoneWhenActive, hasConsent {
            askMicrophoneWhenActive = false
            Task { _ = await Self.requestMicrophone() }
        }
        // A call ended while the app was away: go on recording
        if isRecording { handle(loop.resumeOpportunity()) }
        // An SOS that couldn't auto-record in the background, still on: record now
        if let id = autoRecordPendingSOS, !isRecording,
           coordinator?.activeSOSEvent?.isActive == true, coordinator?.activeSOSEvent?.id == id {
            autoRecordPendingSOS = nil
            sosChanged(id)
        }
    }

    @objc private func appDidEnterBackground() {
        // A backlog goes on uploading in background tasks while the app is closed
        if queue.pendingChunkCount > 0 { scheduleBackgroundUpload() }
    }

    // MARK: Consent and permissions

    /// The consent sheet's answer (logged with ConsentLogger, like other disclosures).
    func recordConsent(granted: Bool) {
        let userId = coordinator?.authManager.currentUserId
            ?? UserDefaults.standard.string(forKey: "currentUserId") ?? "unknown"
        ConsentLogger.shared.log(userId: userId, item: Self.consentLogItem, copyVersion: Self.consentVersion,
                                 action: granted ? "granted" : "denied")
        if granted {
            UserDefaults.standard.set(Self.consentVersion, forKey: Self.consentDefaultsKey)
        } else {
            UserDefaults.standard.removeObject(forKey: Self.consentDefaultsKey)
            autoRecordDuringSOS = false
        }
        objectWillChange.send()
    }

    /// The person withdraws consent: recording stops and nothing starts automatically.
    func withdrawConsent() {
        stop()
        recordConsent(granted: false)
    }

    /// Asks for the microphone now, while the person is in the app: the lock-screen
    /// button and the Control can't ask (iOS shows no permission prompt there).
    @discardableResult
    static func requestMicrophone() async -> Bool {
        switch AVAudioApplication.shared.recordPermission {
        case .granted: return true
        case .denied: return false
        default:
            guard UIApplication.shared.applicationState == .active else { return false }
            return await AVAudioApplication.requestRecordPermission()
        }
    }

    /// Camera and microphone for emergency video (asked when the person agrees, adds the
    /// Video button, or opens the camera). True if the camera is allowed.
    @discardableResult
    static func requestCameraAndMicrophone() async -> Bool {
        let camera = await requestCaptureAccess(.video)
        _ = await requestCaptureAccess(.audio)
        await MainActor.run { EmergencyVideoService.shared.updateAppContext() }
        return camera
    }

    static func requestCaptureAccess(_ type: AVMediaType) async -> Bool {
        switch AVCaptureDevice.authorizationStatus(for: type) {
        case .authorized: return true
        case .notDetermined:
            guard await MainActor.run(body: { UIApplication.shared.applicationState == .active }) else { return false }
            return await AVCaptureDevice.requestAccess(for: type)
        default: return false
        }
    }

    // MARK: Start / stop

    /// Starts recording. False (with `lastError`) if it can't: no consent yet (the
    /// consent sheet is requested), microphone not allowed, phone full, signed out, demo.
    @discardableResult
    func start(trigger: RecordingTrigger, sosId: String? = nil, showOnCard: Bool = true) async -> Bool {
        if isRecording { return true }
        guard !ExploreMode.blocks("microphone") else { return false }
        guard let coordinator, !coordinator.isDemo, let owner = coordinator.authManager.currentUserId else {
            lastError = LanguageManager.shared.localized("rec.error.signedOut")
            return false
        }
        guard hasConsent else {
            consentRequested = true
            notReady(trigger, reason: "consent")
            return false
        }
        guard await microphoneAllowed() else {
            lastError = LanguageManager.shared.localized("rec.error.microphone")
            notReady(trigger, reason: "microphone")
            return false
        }
        guard RecordingDiskSpace.hasRoom(for: .audio, available: RecordingDiskSpace.available()) else {
            lastError = LanguageManager.shared.localized("rec.error.diskFull")
            Diag.log(.app, "rec.start.diskFull")
            return false
        }
        guard activateSession() else {
            lastError = LanguageManager.shared.localized("rec.error.start")
            return false
        }

        let now = Date()
        let manifest = RecordingManifest(id: UUID().uuidString, ownerId: owner, startedAt: now, trigger: trigger, sosId: sosId)
        do {
            try queue.begin(manifest)
        } catch {
            lastError = LanguageManager.shared.localized("rec.error.start")
            return false
        }
        currentRecordingId = manifest.id
        segmentSeq = 0
        self.trigger = trigger
        self.sosId = sosId
        do {
            try startSegment()
        } catch {
            queue.remove(manifest.id)
            currentRecordingId = nil
            lastError = LanguageManager.shared.localized("rec.error.start")
            return false
        }
        loop.started()
        isRecording = true
        isPaused = false
        startedAt = now
        lastError = nil
        if sosId != nil { autoRecordPendingSOS = nil }
        segmentTimer = Timer.scheduledTimer(withTimeInterval: Self.segmentSeconds, repeats: true) { _ in
            Task { @MainActor in EmergencyRecordingService.shared.tick() }
        }
        onCard = showOnCard
        coordinator.liveActivityManager.updateRecordingSetupNeeded(nil)
        coordinator.liveActivityManager.updateRecordOffer(false)
        if showOnCard {
            cardStartedForRecording = !coordinator.liveActivityManager.hasProtectedActivity
            coordinator.showRecordingOnCard(.init(startedAt: now, pendingChunks: nil))
        }
        requestDrain()
        return true
    }

    /// The lock screen asked and the app couldn't record: the card says "finish setup
    /// in Beaconify" (the intent also fails with that message), and the microphone is
    /// asked for as soon as the app is opened.
    private func notReady(_ trigger: RecordingTrigger, reason: String) {
        Diag.log(.permission, "rec.start.notReady", ["reason": reason, "trigger": trigger.rawValue])
        guard trigger == .lockScreen || trigger == .shortcut,
              UIApplication.shared.applicationState != .active else { return }
        if reason == "microphone", AVAudioApplication.shared.recordPermission == .undetermined {
            askMicrophoneWhenActive = true
        }
        coordinator?.liveActivityManager.updateRecordingSetupNeeded(Date())
    }

    /// Stops recording; the last segment is sealed and queued before the recording is
    /// marked finished (same serial queue: it is never left behind).
    func stop() {
        guard isRecording, let id = currentRecordingId else { return }
        segmentTimer?.invalidate()
        segmentTimer = nil
        loop.stopped()
        if let r = recorder { finishSegment(r, seq: segmentSeq, recordingId: id) }
        recorder = nil
        finishQueued(id)
        isRecording = false
        isPaused = false
        startedAt = nil
        currentRecordingId = nil
        sosId = nil
        if onCard {
            coordinator?.showRecordingOnCard(nil)
            if cardStartedForRecording,
               coordinator?.userRole != .protected_ || !UserDefaults.standard.bool(forKey: "lockscreen_card_enabled") {
                coordinator?.liveActivityManager.endProtectedActivity()
            }
        }
        onCard = false
        cardStartedForRecording = false
        // Leave the session to voice SOS / distress detection if they use it
        if coordinator?.audioCoordinator.activeService == AudioSessionCoordinator.ActiveService.none {
            try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        }
        // Stopped while the app is in the background: the listeners stop too (they only
        // listened in the background because the recording kept the app running)
        if UIApplication.shared.applicationState == .background {
            coordinator?.audioCoordinator.suspend(.background)
        }
    }

    /// After the recorder's last segment: seal anything left behind, then mark the
    /// recording finished and upload (in order, on `sealQueue`).
    func finishQueued(_ id: String) {
        let queue = self.queue
        sealQueue.async {
            let failed = queue.sealLeftovers(id)
            queue.markFinished(id, at: Date())
            Task { @MainActor in
                if failed > 0 { EmergencyRecordingService.shared.reportSaveFailure(id) }
                EmergencyRecordingService.shared.requestDrain()
            }
        }
    }

    private func sosChanged(_ id: String?) {
        if let id {
            guard autoRecordDuringSOS, hasConsent, !isRecording, let coordinator else {
                // Record stays one tap away on the SOS card (iOS 18)
                if hasConsent, !isRecording { coordinator?.liveActivityManager.updateRecordOffer(true) }
                return
            }
            let silent = coordinator.sosConcealed || coordinator.sosCardSilent
                || coordinator.activeSOSEvent?.triggerMethod.isSilent == true
            let inBackground = UIApplication.shared.applicationState == .background
            Task {
                let started = await self.start(trigger: .sos, sosId: id, showOnCard: !silent)
                if !started, inBackground || UIApplication.shared.applicationState != .active {
                    self.autoRecordMissedInBackground(sosId: id, silent: silent)
                }
            }
        } else {
            autoRecordPendingSOS = nil
            coordinator?.liveActivityManager.updateRecordOffer(false)
            if isRecording, sosId != nil || trigger == .sos { stop() }
        }
    }

    /// iOS doesn't let an app start the microphone from the background: say so (a
    /// diagnostic now, one line next time the app opens), offer Record on the SOS card,
    /// and try again when the app comes to the foreground.
    private func autoRecordMissedInBackground(sosId: String, silent: Bool) {
        Diag.log(.sos, "rec.auto.backgroundStartFailed")
        UserDefaults.standard.set(Date(), forKey: Self.missedAutoRecordKey)
        missedAutoRecordNotice = true
        autoRecordPendingSOS = sosId
        lastError = nil
        if !silent { coordinator?.liveActivityManager.updateRecordOffer(true) }
    }

    func dismissMissedAutoRecordNotice() {
        UserDefaults.standard.removeObject(forKey: Self.missedAutoRecordKey)
        missedAutoRecordNotice = false
    }

    // MARK: Microphone

    private func microphoneAllowed() async -> Bool {
        // Asking needs the app on screen (never from the lock screen)
        await Self.requestMicrophone()
    }

    private func activateSession() -> Bool {
        let session = AVAudioSession.sharedInstance()
        do {
            // Voice SOS / distress detection may already hold the microphone with .record:
            // keep their category rather than cutting them off
            if session.category != .record && session.category != .playAndRecord {
                try session.setCategory(.playAndRecord, mode: .default,
                                        options: [.mixWithOthers, .defaultToSpeaker, .allowBluetoothHFP])
            }
            try session.setActive(true)
            return true
        } catch {
            return false
        }
    }

    private static let recorderSettings: [String: Any] = [
        AVFormatIDKey: kAudioFormatMPEG4AAC,
        AVSampleRateKey: 22_050,
        AVNumberOfChannelsKey: 1,
        AVEncoderBitRateKey: 32_000,
        AVEncoderAudioQualityKey: AVAudioQuality.medium.rawValue,
    ]

    private func startSegment() throws {
        guard let id = currentRecordingId else { return }
        let r = try AVAudioRecorder(url: queue.segmentURL(recordingId: id, seq: segmentSeq), settings: Self.recorderSettings)
        guard r.prepareToRecord(), r.record() else {
            r.stop()
            try? FileManager.default.removeItem(at: r.url)
            throw RecordingUploadError.permanent
        }
        recorder = r
    }

    /// Every 10 s
    private func tick() {
        guard isRecording else { return }
        handle(loop.tick())
    }

    private func handle(_ action: RecordingSegmentLoop.Action) {
        guard isRecording, let id = currentRecordingId else { return }
        switch action {
        case .none:
            return
        case .rotate:
            // Close the segment (it is sealed and uploaded) and go on in a new one
            if let old = recorder {
                finishSegment(old, seq: segmentSeq, recordingId: id)
                recorder = nil
                segmentSeq += 1
            }
            resumeSegment()
        case .finishSegment:
            if let old = recorder {
                finishSegment(old, seq: segmentSeq, recordingId: id)
                recorder = nil
                segmentSeq += 1
            }
            isPaused = true
            lastError = LanguageManager.shared.localized("rec.status.paused")
            Diag.log(.app, "rec.interrupted")
        case .startSegment:
            resumeSegment()
        }
        if onCard { coordinator?.showRecordingOnCard(.init(startedAt: startedAt ?? Date(), pendingChunks: pendingChunks)) }
    }

    /// Starts the next segment; if the microphone isn't back yet, waits (never stops).
    private func resumeSegment() {
        guard segmentSeq < Self.maxSegments else {
            stop()
            return
        }
        guard RecordingDiskSpace.hasRoom(for: .audio, available: RecordingDiskSpace.available()) else {
            Diag.log(.app, "rec.diskFull")
            stop()
            lastError = LanguageManager.shared.localized("rec.error.diskFull")
            return
        }
        do {
            guard activateSession() else { throw RecordingUploadError.transient }
            try startSegment()
            loop.segmentStarted()
            if isPaused {
                isPaused = false
                lastError = nil
                Diag.log(.app, "rec.resumed")
            }
        } catch {
            // Another app or a call has the microphone: try again on the next tick, when
            // the interruption ends or when the app comes back
            loop.segmentStartFailed()
            isPaused = true
            lastError = LanguageManager.shared.localized("rec.status.paused")
        }
    }

    private func finishSegment(_ r: AVAudioRecorder, seq: Int, recordingId: String) {
        let ms = Int((r.currentTime * 1000).rounded())
        let url = r.url
        r.stop() // closes the file
        let queue = self.queue
        sealQueue.async {
            do {
                try queue.enqueueSegment(recordingId: recordingId, seq: seq, durationMs: ms, file: url)
                Task { @MainActor in EmergencyRecordingService.shared.requestDrain() }
            } catch {
                // The plaintext stays: sealed again at stop / next launch
                Task { @MainActor in EmergencyRecordingService.shared.reportSaveFailure(recordingId) }
            }
        }
    }

    /// A segment could not be sealed / written (it stays on disk to be retried).
    func reportSaveFailure(_ recordingId: String) {
        Diag.log(.upload, "rec.seal.failed")
        lastError = LanguageManager.shared.localized("rec.error.save")
    }

    @objc private func audioInterrupted(_ note: Notification) {
        guard isRecording,
              let raw = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
              let type = AVAudioSession.InterruptionType(rawValue: raw) else { return }
        switch type {
        case .began:
            // A phone call or Siri: close the segment (what was recorded is kept)
            handle(loop.interruptionBegan())
        case .ended:
            handle(loop.resumeOpportunity())
        @unknown default:
            break
        }
    }

    /// The server refused the recording that is still running (deleted on another
    /// phone, another account): go on in a new recording, the current segment with it.
    private func rollOver(from oldId: String) {
        guard isRecording, currentRecordingId == oldId,
              let owner = coordinator?.authManager.currentUserId else { return }
        let manifest = RecordingManifest(id: UUID().uuidString, ownerId: owner, startedAt: Date(),
                                         trigger: trigger, sosId: sosId)
        do { try queue.begin(manifest) } catch { return }
        Diag.log(.upload, "rec.rolledOver")
        var nextSeq = 0
        if let r = recorder {
            let ms = Int((r.currentTime * 1000).rounded())
            let from = r.url
            r.stop()
            recorder = nil
            let to = queue.segmentURL(recordingId: manifest.id, seq: 0)
            if (try? FileManager.default.moveItem(at: from, to: to)) != nil {
                let queue = self.queue
                let newId = manifest.id
                sealQueue.async { try? queue.enqueueSegment(recordingId: newId, seq: 0, durationMs: ms, file: to) }
                nextSeq = 1
            }
        }
        finishQueued(oldId)
        currentRecordingId = manifest.id
        segmentSeq = nextSeq
        if loop.phase == .recording { resumeSegment() }
    }

    // MARK: Upload

    /// Sends queued chunks (one drain at a time; a request during one runs it again).
    func requestDrain() {
        guard let uploader else { return }
        if draining { drainAgain = true; return }
        draining = true
        let app = UIApplication.shared
        var task: UIBackgroundTaskIdentifier = .invalid
        task = app.beginBackgroundTask(withName: "emergency-recording-upload") {
            app.endBackgroundTask(task)
            task = .invalid
        }
        Task { @MainActor in
            let result = await uploader.drain()
            self.drained(result)
            self.draining = false
            if task != .invalid { app.endBackgroundTask(task) }
            if self.drainAgain {
                self.drainAgain = false
                self.requestDrain()
            }
        }
    }

    private func drained(_ result: RecordingUploader.Result) {
        pendingChunks = result.remaining
        if let id = currentRecordingId, result.rejected.contains(id) { rollOver(from: id) }
        if isRecording, onCard, let started = startedAt {
            coordinator?.showRecordingOnCard(.init(startedAt: started, pendingChunks: result.remaining))
        }
        guard result.remaining > 0 else {
            retryAttempt = 0
            return
        }
        if result.failedTransiently {
            // Offline, server trouble, rate limit: again after a jittered, growing wait
            // (or the server's Retry-After) — also when nothing went up this time
            let wait = RecordingRetryPolicy.delay(attempt: retryAttempt, retryAfter: result.retryAfter)
            retryAttempt += 1
            scheduleRetry(after: wait)
        } else {
            retryAttempt = 0
        }
        if UIApplication.shared.applicationState == .background { scheduleBackgroundUpload() }
    }

    private func scheduleRetry(after wait: TimeInterval) {
        guard !retryScheduled else { return }
        retryScheduled = true
        DispatchQueue.main.asyncAfter(deadline: .now() + wait) {
            self.retryScheduled = false
            self.requestDrain()
        }
    }

    // MARK: Background upload (BGTaskScheduler)

    /// Registered at launch (AppDelegate): a backlog left when the app went away keeps
    /// draining in background tasks (a processing task with network, and app refresh).
    nonisolated static func registerBackgroundUpload() {
        for id in [uploadProcessingTaskId, uploadRefreshTaskId] {
            BGTaskScheduler.shared.register(forTaskWithIdentifier: id, using: nil) { task in
                DispatchQueue.main.async {
                    MainActor.assumeIsolated { EmergencyRecordingService.shared.runBackgroundUpload(task) }
                }
            }
        }
    }

    func scheduleBackgroundUpload() {
        let processing = BGProcessingTaskRequest(identifier: Self.uploadProcessingTaskId)
        processing.requiresNetworkConnectivity = true
        processing.requiresExternalPower = false
        processing.earliestBeginDate = Date().addingTimeInterval(60)
        try? BGTaskScheduler.shared.submit(processing)
        let refresh = BGAppRefreshTaskRequest(identifier: Self.uploadRefreshTaskId)
        refresh.earliestBeginDate = Date().addingTimeInterval(5 * 60)
        try? BGTaskScheduler.shared.submit(refresh)
    }

    private func runBackgroundUpload(_ task: BGTask) {
        guard let uploader else { task.setTaskCompleted(success: false); return }
        let work = Task { @MainActor in
            var last = RecordingUploader.Result()
            // Drain until done, a transient failure, or iOS ends the task
            repeat {
                last = await uploader.drain()
                self.pendingChunks = last.remaining
            } while !Task.isCancelled && last.remaining > 0 && last.uploaded > 0 && !last.failedTransiently
            if last.remaining > 0 { self.scheduleBackgroundUpload() }
            task.setTaskCompleted(success: last.remaining == 0)
        }
        task.expirationHandler = {
            work.cancel()
            DispatchQueue.main.async { MainActor.assumeIsolated { EmergencyRecordingService.shared.scheduleBackgroundUpload() } }
        }
    }

    // MARK: Account

    /// The account was deleted on the server: nothing of it stays on this phone — the
    /// upload queue (and keys), lock-screen video not yet imported, the extension's
    /// permission to record.
    func accountWasDeleted() {
        stop()
        consentRequested = false
        let queue = self.queue
        sealQueue.async { queue.removeAll() }
        Self.discardPlayback()
        EmergencyVideoService.shared.accountWasDeleted()
    }

    // MARK: Playback audio session

    private var savedSession: (category: AVAudioSession.Category, mode: AVAudioSession.Mode,
                               options: AVAudioSession.CategoryOptions)?

    /// Playback needs the .playback category (sound with the silent switch on), which
    /// cuts the microphone off: voice SOS / distress detection pause, and the previous
    /// session comes back in `endPlaybackSession`. Nothing changes while recording.
    func beginPlaybackSession(mode: AVAudioSession.Mode) {
        guard !isRecording else { return }
        let session = AVAudioSession.sharedInstance()
        if savedSession == nil { savedSession = (session.category, session.mode, session.categoryOptions) }
        coordinator?.audioCoordinator.suspend(.playback)
        try? session.setCategory(.playback, mode: mode)
        try? session.setActive(true)
    }

    func endPlaybackSession() {
        guard let saved = savedSession else { return }
        savedSession = nil
        let session = AVAudioSession.sharedInstance()
        if !isRecording {
            try? session.setCategory(saved.category, mode: saved.mode, options: saved.options)
            if coordinator?.audioCoordinator.isListeningWanted != true {
                try? session.setActive(false, options: .notifyOthersOnDeactivation)
            }
        }
        coordinator?.audioCoordinator.resume(.playback)
    }

    // MARK: Server: list, play, delete

    func list(personId: String? = nil) async throws -> [EmergencyRecordingSummary] {
        guard let api else { throw APIError.unknown }
        let path = personId.map { "/v1/recordings?personId=\($0)" } ?? "/v1/recordings"
        let response: EmergencyRecordingListResponse = try await api.get(path)
        return response.recordings
    }

    /// The owner deletes a recording (the screen asked for Face ID / the passcode
    /// first). The server refuses (409) while an SOS is on; it hides the recording at
    /// once and erases it 24 h later, telling the guardians who could hear it.
    func delete(_ recordingId: String) async throws {
        guard let api else { throw APIError.unknown }
        let _: EmergencyRecordingAck = try await api.delete("/v1/recordings/\(recordingId)")
        if recordingId == currentRecordingId { stop() }
        let queue = self.queue
        sealQueue.async { queue.remove(recordingId) }
    }

    struct PlaybackFiles {
        /// Playable files in order
        var files: [URL]
        /// Parts that couldn't be fetched or opened (their file is left out)
        var missing: Int
    }

    /// Downloads and decrypts the chunks into a temporary folder (deleted by
    /// `discardPlayback`); returns the playable files in order. Audio: one file per
    /// chunk. Video: one movie per segment, its parts joined (RecordingReassembly). A
    /// link that expired (or was refused) is fetched again with a fresh /playback; a
    /// file that still can't be had is counted in `missing`, never silently skipped.
    /// `onFile`: called as each file is ready, so playback can start with the first.
    func preparePlayback(_ recordingId: String, onFile: (@MainActor (URL) -> Void)? = nil) async throws -> PlaybackFiles {
        guard let api else { throw APIError.unknown }
        var playback: EmergencyRecordingPlayback = try await api.get("/v1/recordings/\(recordingId)/playback")
        guard let keyData = Data(base64Encoded: playback.key), keyData.count == 32 else { throw APIError.unknown }
        let key = SymmetricKey(data: keyData)
        let kind = RecordingKind(rawValue: playback.kind ?? "") ?? .audio
        let dir = Self.playbackFolder(recordingId)
        try? FileManager.default.removeItem(at: dir)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        var files: [URL] = []
        let split = RecordingReassembly.split(playback.chunks, kind: kind, seq: \.seq,
                                             segment: { $0.segment ?? $0.seq }, parts: \.parts)
        var missing = split.incomplete
        var refetched = false

        /// One sealed chunk; a refused / expired link is renewed once for the whole playback
        func fetch(_ chunk: EmergencyRecordingPlayback.Chunk) async -> Data? {
            for attempt in 0..<3 {
                let current = playback.chunks.first { $0.seq == chunk.seq } ?? chunk
                guard let url = URL(string: current.url) else { return nil }
                do {
                    let (data, response) = try await URLSession.shared.data(from: url)
                    let status = (response as? HTTPURLResponse)?.statusCode ?? 0
                    if status == 200 {
                        if let expected = current.sha256, EmergencyRecordingCrypto.sha256Hex(data) != expected { return nil }
                        return data
                    }
                    // 400 / 401 / 403: the signed link expired — get fresh links
                    if (400..<500).contains(status), !refetched {
                        refetched = true
                        if let fresh: EmergencyRecordingPlayback = try? await api.get("/v1/recordings/\(recordingId)/playback") {
                            playback = fresh
                            continue
                        }
                    }
                    if (400..<500).contains(status) { return nil }
                } catch {
                    if Task.isCancelled { return nil }
                }
                try? await Task.sleep(nanoseconds: UInt64(attempt + 1) * 500_000_000)
            }
            return nil
        }

        for group in split.complete {
            if Task.isCancelled { break }
            var sealed: [(seq: Int, sealed: Data)] = []
            for chunk in group {
                guard let data = await fetch(chunk) else { break }
                sealed.append((chunk.seq, data))
            }
            guard sealed.count == group.count,
                  let plain = try? RecordingReassembly.open(sealed, key: key, recordingId: recordingId) else {
                missing += 1
                continue
            }
            let first = group[0]
            let file = dir.appendingPathComponent(kind == .video
                ? String(format: "%06d.mov", first.segment ?? first.seq)
                : String(format: "%06d.m4a", first.seq))
            try plain.write(to: file, options: [.atomic, .completeFileProtection])
            files.append(file)
            onFile?(file)
        }
        return PlaybackFiles(files: files, missing: missing)
    }

    static func playbackFolder(_ recordingId: String) -> URL {
        FileManager.default.temporaryDirectory.appendingPathComponent("rec-playback/\(recordingId)", isDirectory: true)
    }

    static func discardPlayback() {
        try? FileManager.default.removeItem(at: FileManager.default.temporaryDirectory.appendingPathComponent("rec-playback"))
    }
}

// MARK: - Server models

struct EmergencyRecordingSummary: Decodable, Identifiable, Equatable {
    let id: String
    let ownerId: String
    /// "audio" | "video" (servers before video: absent → audio)
    let kind: String?
    let status: String
    let trigger: String
    let sosId: String?
    let startedAt: Date?
    let endedAt: Date?
    let chunkCount: Int
    let durationMs: Int
    let bytes: Int
    let expireAt: Date?
    /// Owner's list only: guardians who played it (servers before the access log: absent)
    var playedBy: [PlayedBy]? = nil

    struct PlayedBy: Decodable, Equatable {
        let name: String?
        let count: Int
        let lastAt: Date?
    }
}

extension EmergencyRecordingSummary {
    var isVideo: Bool { kind == RecordingKind.video.rawValue }

    /// "Played by Sarah, 2 times · Mom, 1 time" (nil: nobody but the owner)
    func playedByLine(_ L: (String) -> String) -> String? {
        guard let playedBy, !playedBy.isEmpty else { return nil }
        return playedBy.map { p in
            let name = (p.name?.isEmpty == false ? p.name : nil) ?? L("rec.played.someone")
            return String(format: L(p.count == 1 ? "rec.played.once" : "rec.played.times"), name, p.count)
        }.joined(separator: " · ")
    }
}

struct EmergencyRecordingListResponse: Decodable {
    let recordings: [EmergencyRecordingSummary]
}

struct EmergencyRecordingPlayback: Decodable {
    struct Chunk: Decodable {
        let seq: Int
        /// Video: the movie segment this part belongs to (audio: absent or = seq)
        let segment: Int?
        let durationMs: Int
        let sha256: String?
        let url: String
        /// Video: how many parts the segment has (older servers / parts: absent)
        var parts: Int? = nil
    }
    let key: String
    let kind: String?
    let chunks: [Chunk]
}

struct EmergencyRecordingAck: Decodable {}

// MARK: - Transport (APIClient)

struct APIRecordingTransport: RecordingTransport {
    let api: APIClient

    private struct StartBody: Encodable {
        let recordingId: String
        let key: String
        let startedAt: Date
        let trigger: String
        let sosId: String?
        let kind: String
    }

    private struct ChunkBody: Encodable {
        let seq: Int
        let durationMs: Int
        let data: String
        let sha256: String
        /// Video only (nil is left out of the JSON: audio requests look as before)
        let kind: String?
        let segment: Int?
        /// Video: how many parts the segment has (playback checks the segment is whole)
        let parts: Int?
    }

    private struct FinishBody: Encodable {
        let endedAt: Date
    }

    /// 403 / 404 / 409 / other 4xx: never going to work (deleted on another phone, not
    /// ours, rejected). 429: later, after the server's Retry-After. Everything else
    /// (offline, 5xx, signed out): later.
    static func classify(_ error: Error) -> RecordingUploadError {
        if let coded = error as? APIServerError {
            if coded.status == 429 { return .rateLimited(retryAfter: coded.details["retryAfter"].flatMap(TimeInterval.init)) }
            if coded.status == 408 { return .transient }
            return (400..<500).contains(coded.status) ? .permanent : .transient
        }
        guard let e = error as? APIError else { return .transient }
        switch e {
        case .forbidden, .notFound, .conflict, .validation: return .permanent
        case .rateLimited: return .rateLimited(retryAfter: nil)
        case .serverError(let code) where code == 408: return .transient
        case .serverError(let code) where (400..<500).contains(code): return .permanent
        default: return .transient
        }
    }

    func register(_ manifest: RecordingManifest, key: Data) async throws {
        do {
            let _: EmergencyRecordingAck = try await api.post("/v1/recordings", body: StartBody(
                recordingId: manifest.id, key: key.base64EncodedString(), startedAt: manifest.startedAt,
                trigger: manifest.trigger.rawValue, sosId: manifest.sosId, kind: manifest.kind.rawValue))
        } catch {
            throw Self.classify(error)
        }
    }

    func upload(recordingId: String, kind: RecordingKind, seq: Int, segment: Int, parts: Int?, durationMs: Int, data: Data) async throws {
        let video = kind == .video
        do {
            // Reporting the error code: a 429 says when to come back (Retry-After)
            let _: EmergencyRecordingAck = try await api.postReportingCode("/v1/recordings/\(recordingId)/chunks", body: ChunkBody(
                seq: seq, durationMs: durationMs, data: data.base64EncodedString(),
                sha256: EmergencyRecordingCrypto.sha256Hex(data),
                kind: video ? kind.rawValue : nil, segment: video ? segment : nil, parts: video ? parts : nil))
        } catch {
            throw Self.classify(error)
        }
    }

    func finish(recordingId: String, endedAt: Date) async throws {
        do {
            let _: EmergencyRecordingAck = try await api.post("/v1/recordings/\(recordingId)/finish",
                                                               body: FinishBody(endedAt: endedAt))
        } catch {
            throw Self.classify(error)
        }
    }
}

// MARK: - Lock-screen card

extension AppCoordinator {
    /// The recording on the protected lock-screen card (nil: off). iOS stops a
    /// recording started by an AudioRecordingIntent if no Live Activity shows it, so
    /// the card is put up if it isn't already — for every role: a guardian (or anyone
    /// without the protected card) gets a small recording-only card next to theirs.
    func showRecordingOnCard(_ info: ProtectedActivityAttributes.RecordingCardInfo?) {
        guard !isDemo else { return }
        if let info, !liveActivityManager.hasProtectedActivity {
            if userRole == .protected_, !liveActivityManager.isRunning {
                startLiveActivityIfNeeded()
            }
            if !liveActivityManager.hasProtectedActivity {
                liveActivityManager.startRecordingActivity(userName: currentUser?.displayName ?? "",
                                                           emergencyPhone: localEmergencyNumber,
                                                           recording: info)
            }
        }
        liveActivityManager.updateRecording(info)
    }
}

// MARK: - Shortcut / Siri

/// "Start emergency recording" (Shortcuts, Siri). Opens the app: the no-unlock way is
/// the lock-screen card's Record button or the Control (iOS 18).
@available(iOS 17.0, *)
struct StartEmergencyRecordingIntent: AppIntent {
    static var title = LocalizedStringResource("intent.record.title", defaultValue: "Start emergency recording", table: "AppIntents")
    static var description = IntentDescription(LocalizedStringResource("intent.record.description",
        defaultValue: "Records audio, encrypts it and uploads it as it records. Only you and guardians you allow can listen.",
        table: "AppIntents"))
    static var openAppWhenRun: Bool = true

    @MainActor
    func perform() async throws -> some IntentResult & ProvidesDialog {
        let started = await EmergencyRecordingService.shared.start(trigger: .shortcut)
        return .result(dialog: IntentDialog(started
            ? LocalizedStringResource("intent.record.started", defaultValue: "Recording. It is encrypted and uploaded as it records.", table: "AppIntents")
            : LocalizedStringResource("intent.record.notStarted", defaultValue: "Open Beaconify to turn on emergency recording first.", table: "AppIntents")))
    }
}
