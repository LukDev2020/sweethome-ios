import Foundation
import AVFoundation
import AppIntents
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
// (also after a relaunch). The server keeps the recording 30 days; the owner and the
// guardians they allow (permission "emergency audio") can play it; the owner deletes it.
//
// Started from: the lock-screen card or Control (iOS 18: AudioRecordingIntent, no
// unlock; iOS 17: the card opens the app), Settings → Emergency recording, a Shortcut,
// or automatically with an SOS when "Auto-record during SOS" is on (off by default).
// Needs the person's consent first (recording laws differ by country).
//
// What iOS allows: recording keeps running in the background (UIBackgroundModes
// audio) while the card shows it; if the app is killed, recording stops — the chunks
// already written are still uploaded on the next launch.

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

    // MARK: State

    @Published private(set) var isRecording = false
    @Published private(set) var startedAt: Date?
    @Published private(set) var currentRecordingId: String?
    /// Chunks recorded but not uploaded yet
    @Published private(set) var pendingChunks = 0
    @Published var lastError: String?
    /// Something asked to record (lock screen on iOS 17, a Shortcut) before the person
    /// agreed: the app shows the consent sheet (EmergencyRecordingConsentHost)
    @Published var consentRequested = false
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
    private var trigger: RecordingTrigger = .manual
    /// Started by an SOS: ends with it
    private var sosId: String?
    /// The lock-screen card shows the recording (not during a silent / concealed SOS)
    private var onCard = false
    /// The card was put up only for this recording (lock-screen card off in Settings)
    private var cardStartedForRecording = false
    private var cancellables = Set<AnyCancellable>()
    private let pathMonitor = NWPathMonitor()
    private var draining = false
    private var drainAgain = false
    private var retryScheduled = false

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
                guard let self, concealed, self.isRecording, self.sosId != nil else { return }
                self.onCard = false
                self.coordinator?.showRecordingOnCard(nil)
            }
            .store(in: &cancellables)

        NotificationCenter.default.addObserver(self, selector: #selector(audioInterrupted(_:)),
                                               name: AVAudioSession.interruptionNotification, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(appWillEnterForeground),
                                               name: UIApplication.willEnterForegroundNotification, object: nil)
        pathMonitor.pathUpdateHandler = { path in
            guard path.status == .satisfied else { return }
            Task { @MainActor in EmergencyRecordingService.shared.requestDrain() }
        }
        pathMonitor.start(queue: DispatchQueue(label: "com.shoudeng.recording.path"))

        // Killed mid-recording last time: close it and send what was written
        queue.recoverInterrupted(except: nil)
        requestDrain()
    }

    @objc private func appWillEnterForeground() {
        requestDrain()
    }

    // MARK: Consent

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

    // MARK: Start / stop

    /// Starts recording. False (with `lastError`) if it can't: no consent yet (the
    /// consent sheet is requested), microphone not allowed, signed out, demo.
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
            return false
        }
        guard await microphoneAllowed() else {
            lastError = LanguageManager.shared.localized("rec.error.microphone")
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
        isRecording = true
        startedAt = now
        lastError = nil
        segmentTimer = Timer.scheduledTimer(withTimeInterval: Self.segmentSeconds, repeats: true) { _ in
            Task { @MainActor in EmergencyRecordingService.shared.rotateSegment() }
        }
        onCard = showOnCard
        if showOnCard {
            cardStartedForRecording = !coordinator.liveActivityManager.isRunning
            coordinator.showRecordingOnCard(.init(startedAt: now, pendingChunks: nil))
        }
        requestDrain()
        return true
    }

    /// Stops recording; the last segment is sealed and queued before the recording is
    /// marked finished (so it is never left behind).
    func stop() {
        guard isRecording, let id = currentRecordingId else { return }
        segmentTimer?.invalidate()
        segmentTimer = nil
        if let r = recorder { finishSegment(r, seq: segmentSeq, recordingId: id, sync: true) }
        recorder = nil
        queue.markFinished(id, at: Date())
        isRecording = false
        startedAt = nil
        currentRecordingId = nil
        sosId = nil
        if onCard {
            coordinator?.showRecordingOnCard(nil)
            if cardStartedForRecording, !UserDefaults.standard.bool(forKey: "lockscreen_card_enabled") {
                coordinator?.liveActivityManager.endActivity()
            }
        }
        onCard = false
        cardStartedForRecording = false
        // Leave the session to voice SOS / distress detection if they use it
        if coordinator?.audioCoordinator.activeService == AudioSessionCoordinator.ActiveService.none {
            try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        }
        requestDrain()
    }

    private func sosChanged(_ id: String?) {
        if let id {
            guard autoRecordDuringSOS, hasConsent, !isRecording, let coordinator else { return }
            let silent = coordinator.sosConcealed || coordinator.sosCardSilent
                || coordinator.activeSOSEvent?.triggerMethod.isSilent == true
            Task { await self.start(trigger: .sos, sosId: id, showOnCard: !silent) }
        } else if isRecording, sosId != nil || trigger == .sos {
            stop()
        }
    }

    // MARK: Microphone

    private func microphoneAllowed() async -> Bool {
        switch AVAudioApplication.shared.recordPermission {
        case .granted: return true
        case .denied: return false
        default:
            // Asking needs the app on screen (never from the lock screen)
            guard UIApplication.shared.applicationState == .active else { return false }
            return await AVAudioApplication.requestRecordPermission()
        }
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
        guard r.prepareToRecord(), r.record() else { throw RecordingUploadError.permanent }
        recorder = r
    }

    /// Every 10 s: close the segment (it is sealed and uploaded) and go on in a new one.
    private func rotateSegment() {
        guard isRecording, let id = currentRecordingId, let old = recorder else { return }
        let seq = segmentSeq
        segmentSeq += 1
        finishSegment(old, seq: seq, recordingId: id, sync: false)
        recorder = nil
        guard segmentSeq < Self.maxSegments else {
            stop()
            return
        }
        do {
            try startSegment()
        } catch {
            // The microphone went away (another app took it): end cleanly
            lastError = LanguageManager.shared.localized("rec.error.interrupted")
            stop()
        }
        if onCard { coordinator?.showRecordingOnCard(.init(startedAt: startedAt ?? Date(), pendingChunks: pendingChunks)) }
    }

    private func finishSegment(_ r: AVAudioRecorder, seq: Int, recordingId: String, sync: Bool) {
        let ms = Int((r.currentTime * 1000).rounded())
        let url = r.url
        r.stop() // closes the file
        let queue = self.queue
        if sync {
            try? queue.enqueueSegment(recordingId: recordingId, seq: seq, durationMs: ms, file: url)
            pendingChunks = queue.pendingChunkCount
        } else {
            Task.detached(priority: .userInitiated) {
                try? queue.enqueueSegment(recordingId: recordingId, seq: seq, durationMs: ms, file: url)
                await MainActor.run { EmergencyRecordingService.shared.requestDrain() }
            }
        }
    }

    @objc private func audioInterrupted(_ note: Notification) {
        guard isRecording,
              let raw = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
              let type = AVAudioSession.InterruptionType(rawValue: raw), type == .ended else { return }
        // A phone call or Siri paused the recorder: carry on in the same segment
        if activateSession() { recorder?.record() }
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
            self.pendingChunks = result.remaining
            if self.isRecording, self.onCard, let started = self.startedAt {
                self.coordinator?.showRecordingOnCard(.init(startedAt: started, pendingChunks: result.remaining))
            }
            self.draining = false
            if task != .invalid { app.endBackgroundTask(task) }
            if self.drainAgain {
                self.drainAgain = false
                self.requestDrain()
            } else if result.uploaded > 0, result.remaining > 0, !self.retryScheduled {
                // Stopped part-way after progress (a long backlog — e.g. a lock-screen
                // video sent after unlocking — ran into the rate limit): go on shortly
                self.retryScheduled = true
                DispatchQueue.main.asyncAfter(deadline: .now() + 20) {
                    self.retryScheduled = false
                    self.requestDrain()
                }
            }
        }
    }

    // MARK: Server: list, play, delete

    func list(personId: String? = nil) async throws -> [EmergencyRecordingSummary] {
        guard let api else { throw APIError.unknown }
        let path = personId.map { "/v1/recordings?personId=\($0)" } ?? "/v1/recordings"
        let response: EmergencyRecordingListResponse = try await api.get(path)
        return response.recordings
    }

    func delete(_ recordingId: String) async throws {
        guard let api else { throw APIError.unknown }
        if recordingId == currentRecordingId { stop() }
        let _: EmergencyRecordingAck = try await api.delete("/v1/recordings/\(recordingId)")
        queue.remove(recordingId)
    }

    /// Downloads and decrypts every chunk into a temporary folder (deleted by
    /// `discardPlayback`); returns the playable files in order. Audio: one file per
    /// chunk. Video: one movie per segment, its parts joined (RecordingReassembly).
    func preparePlayback(_ recordingId: String) async throws -> [URL] {
        guard let api else { throw APIError.unknown }
        let playback: EmergencyRecordingPlayback = try await api.get("/v1/recordings/\(recordingId)/playback")
        guard let keyData = Data(base64Encoded: playback.key), keyData.count == 32 else { throw APIError.unknown }
        let key = SymmetricKey(data: keyData)
        let kind = RecordingKind(rawValue: playback.kind ?? "") ?? .audio
        let dir = Self.playbackFolder(recordingId)
        try? FileManager.default.removeItem(at: dir)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        var files: [URL] = []
        let groups = RecordingReassembly.files(playback.chunks, kind: kind, seq: \.seq, segment: { $0.segment ?? $0.seq })
        for group in groups {
            var sealed: [(seq: Int, sealed: Data)] = []
            for chunk in group {
                guard let url = URL(string: chunk.url) else { break }
                let (data, response) = try await URLSession.shared.data(from: url)
                guard (response as? HTTPURLResponse)?.statusCode == 200 else { break }
                if let expected = chunk.sha256, EmergencyRecordingCrypto.sha256Hex(data) != expected { break }
                sealed.append((chunk.seq, data))
            }
            // A part that didn't come or doesn't open: the whole file is skipped
            guard sealed.count == group.count,
                  let plain = try? RecordingReassembly.open(sealed, key: key, recordingId: recordingId) else { continue }
            let first = group[0]
            let file = dir.appendingPathComponent(kind == .video
                ? String(format: "%06d.mov", first.segment ?? first.seq)
                : String(format: "%06d.m4a", first.seq))
            try plain.write(to: file, options: [.atomic, .completeFileProtection])
            files.append(file)
        }
        return files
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
}

extension EmergencyRecordingSummary {
    var isVideo: Bool { kind == RecordingKind.video.rawValue }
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
    }

    private struct FinishBody: Encodable {
        let endedAt: Date
    }

    /// 403 / 404 / 409 / other 4xx: never going to work (deleted on another phone, not
    /// ours, rejected). Everything else (offline, 5xx, 429, signed out): later.
    static func classify(_ error: Error) -> RecordingUploadError {
        guard let e = error as? APIError else { return .transient }
        switch e {
        case .forbidden, .notFound, .conflict, .validation: return .permanent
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

    func upload(recordingId: String, kind: RecordingKind, seq: Int, segment: Int, durationMs: Int, data: Data) async throws {
        let video = kind == .video
        do {
            let _: EmergencyRecordingAck = try await api.post("/v1/recordings/\(recordingId)/chunks", body: ChunkBody(
                seq: seq, durationMs: durationMs, data: data.base64EncodedString(),
                sha256: EmergencyRecordingCrypto.sha256Hex(data),
                kind: video ? kind.rawValue : nil, segment: video ? segment : nil))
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
    /// the card is put up if it isn't already.
    func showRecordingOnCard(_ info: ProtectedActivityAttributes.RecordingCardInfo?) {
        guard !isDemo else { return }
        if info != nil, !liveActivityManager.isRunning, userRole == .protected_ {
            startLiveActivityIfNeeded()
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
