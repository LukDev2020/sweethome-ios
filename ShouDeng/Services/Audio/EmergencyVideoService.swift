import Foundation
import AVFoundation
import Combine
import UIKit
import LockedCameraCapture

// MARK: - Emergency video
//
// Video of an incident, recorded two ways:
//  - In the app (any iOS, phone unlocked): EmergencyVideoCaptureView records ~10 s
//    segments; each finished segment is split into ≤480 KB parts, sealed (AES-256-GCM,
//    the recording's own key) and uploaded at once, like emergency audio — what already
//    left the phone survives the phone being taken.
//  - On the lock screen (iOS 18+, phone locked): the Control / Action button / card
//    button runs EmergencyVideoCaptureIntent, which opens the ShouDengCapture
//    extension. It records the same segments into its session folder but can't reach
//    the network or the app's data; after the person unlocks and the app runs,
//    LockedVideoImporter seals those segments into the upload queue and the session
//    folder is removed.
// Same consent as emergency audio (one sheet covers both), same server records
// (kind "video"), same people can play them (owner + guardians allowed to hear /
// see emergency recordings), same 30-day retention.

@MainActor
final class EmergencyVideoService: ObservableObject {

    static let shared = EmergencyVideoService()

    @Published private(set) var isRecording = false
    @Published private(set) var startedAt: Date?
    /// The camera picture is up (the record button works)
    @Published private(set) var cameraReady = false
    @Published var lastError: String?
    /// The in-app camera screen
    @Published var showCapture = false
    /// The camera was asked for before the person agreed: open it once they do
    var openAfterConsent = false

    let recorder = VideoSegmentRecorder()
    private var currentRecordingId: String?
    private var trigger: RecordingTrigger = .manual
    private weak var coordinator: AppCoordinator?
    private var cancellables = Set<AnyCancellable>()
    private var watchTask: Task<Void, Never>?
    private var importing = false
    private var importAgain = false
    private var lastContext: EmergencyVideoContext?
    /// The phone filled up: the recording ended with "phone full" (not "interrupted")
    fileprivate var stoppedForDiskSpace = false

    private var recordingService: EmergencyRecordingService { .shared }

    private init() {}

    // MARK: Setup

    /// Called once at launch by AppCoordinator (after EmergencyRecordingService).
    func configure(coordinator: AppCoordinator) {
        self.coordinator = coordinator

        // Lock-screen Control / card on an unlocked phone → the app's own camera
        EmergencyVideoBridge.openCapture = { [weak self] in self?.openCapture(trigger: .lockScreen) }

        let queue = recordingService.queue
        recorder.onSegment = { segment in
            // On the recorder's queue: seal and queue the finished segment (its folder is
            // the recording's queue folder), then upload. If that fails the movie file
            // stays (sealed again when the recording ends / next launch) and the person
            // is told; a nearly full phone stops the recording with a message.
            let id = segment.url.deletingLastPathComponent().lastPathComponent
            var saved = true
            do {
                try queue.enqueueVideoSegment(recordingId: id, segment: segment.index,
                                              durationMs: segment.durationMs, file: segment.url)
            } catch {
                saved = false
            }
            let room = RecordingDiskSpace.hasRoom(for: .video, available: RecordingDiskSpace.available(at: queue.root))
            Task { @MainActor in
                let service = EmergencyVideoService.shared
                if !saved {
                    Diag.log(.upload, "video.seal.failed")
                    service.lastError = LanguageManager.shared.localized("rec.error.save")
                }
                if !room, service.isRecording {
                    Diag.log(.app, "video.diskFull")
                    service.stop()
                    service.stoppedForDiskSpace = true
                }
                EmergencyRecordingService.shared.requestDrain()
            }
        }
        recorder.onFinish = { [weak self] error in
            self?.recordingEnded(error)
        }

        // The lock-screen extension's view of the app: consent, sign-in, language
        recordingService.objectWillChange
            .receive(on: DispatchQueue.main)
            .sink { [weak self] _ in self?.updateAppContext() }
            .store(in: &cancellables)
        LanguageManager.shared.$current
            .receive(on: DispatchQueue.main)
            .sink { [weak self] _ in self?.updateAppContext() }
            .store(in: &cancellables)
        // Signed in / out: the extension's "ready", and lock-screen clips waiting for an account
        coordinator.authManager.$state
            .removeDuplicates()
            .receive(on: DispatchQueue.main)
            .sink { [weak self] _ in
                self?.updateAppContext()
                self?.importLockedCaptures()
            }
            .store(in: &cancellables)
        NotificationCenter.default.publisher(for: UIApplication.willEnterForegroundNotification)
            .receive(on: DispatchQueue.main)
            .sink { [weak self] _ in
                self?.updateAppContext()
                self?.importLockedCaptures()
            }
            .store(in: &cancellables)

        if #available(iOS 18.0, *) {
            watchTask = Task { [weak self] in
                for await update in LockedCameraCaptureManager.shared.sessionContentUpdates {
                    if case .removed = update { continue }
                    self?.importLockedCaptures()
                }
            }
        }
        updateAppContext()
        importLockedCaptures()
    }

    private var signedInOwner: String? {
        guard let coordinator, !coordinator.isDemo else { return nil }
        return coordinator.authManager.currentUserId
    }

    // MARK: Lock-screen extension context

    /// Tells the lock-screen extension whether it may record and in which language.
    func updateAppContext() {
        guard #available(iOS 18.0, *) else { return }
        let owner = signedInOwner
        let context = EmergencyVideoContext(
            ready: owner != nil && recordingService.hasConsent,
            cameraAllowed: VideoSegmentRecorder.cameraAllowed,
            language: LanguageManager.shared.current.rawValue,
            // Written into each lock-screen clip: imported only into this account
            ownerTag: owner.map(EmergencyVideoContext.ownerTag(for:)))
        guard context != lastContext else { return }
        lastContext = context
        Task.detached { try? await EmergencyVideoCaptureIntent.updateAppContext(context) }
    }

    // MARK: In-app camera

    /// Opens the camera screen (after the consent sheet if the person hasn't agreed yet).
    func openCapture(trigger: RecordingTrigger = .manual) {
        guard !ExploreMode.blocks("camera") else { return }
        self.trigger = trigger
        if recordingService.hasConsent {
            showCapture = true
        } else {
            openAfterConsent = true
            recordingService.consentRequested = true
        }
    }

    /// The camera screen appeared: ask for the camera (and microphone) if needed and
    /// start the picture. False (with `lastError`) if it can't.
    func prepareCamera() async -> Bool {
        lastError = nil
        guard signedInOwner != nil else {
            lastError = LanguageManager.shared.localized("rec.error.signedOut")
            return false
        }
        guard await EmergencyRecordingService.requestCaptureAccess(.video) else {
            lastError = LanguageManager.shared.localized("video.error.camera")
            updateAppContext()
            return false
        }
        _ = await EmergencyRecordingService.requestCaptureAccess(.audio) // without it: video only
        updateAppContext()
        // The camera records sound too, and needs the microphone to itself
        if recordingService.isRecording { recordingService.stop() }
        do {
            try await recorder.prepare()
            cameraReady = true
            return true
        } catch {
            lastError = LanguageManager.shared.localized("video.error.start")
            return false
        }
    }

    /// Starts recording (the camera screen is up).
    @discardableResult
    func start() -> Bool {
        if isRecording { return true }
        guard cameraReady, let owner = signedInOwner, recordingService.hasConsent else {
            lastError = LanguageManager.shared.localized("video.error.start")
            return false
        }
        guard RecordingDiskSpace.hasRoom(for: .video, available: RecordingDiskSpace.available()) else {
            lastError = LanguageManager.shared.localized("rec.error.diskFull")
            Diag.log(.app, "video.start.diskFull")
            return false
        }
        stoppedForDiskSpace = false
        if recordingService.isRecording { recordingService.stop() }

        let now = Date()
        let manifest = RecordingManifest(id: UUID().uuidString, ownerId: owner, startedAt: now,
                                         trigger: trigger, sosId: nil, kind: .video)
        do {
            try recordingService.queue.begin(manifest)
        } catch {
            lastError = LanguageManager.shared.localized("video.error.start")
            return false
        }
        currentRecordingId = manifest.id
        recorder.start(in: recordingService.queue.folder(manifest.id))
        isRecording = true
        startedAt = now
        lastError = nil
        UIApplication.shared.isIdleTimerDisabled = true
        // Registers the recording (and its key) right away
        recordingService.requestDrain()
        return true
    }

    /// Stops; the last segment is sealed and queued, then the recording is marked finished.
    func stop() {
        guard isRecording else { return }
        recorder.stop()
    }

    /// The camera screen went away.
    func closeCamera() {
        recorder.shutdown()
        cameraReady = false
        trigger = .manual
    }

    private func recordingEnded(_ error: Error?) {
        // Segments that didn't seal are tried again, then the recording is finished
        // (in order with the recorder's last segment)
        if let id = currentRecordingId { recordingService.finishQueued(id) }
        currentRecordingId = nil
        isRecording = false
        startedAt = nil
        UIApplication.shared.isIdleTimerDisabled = false
        if stoppedForDiskSpace {
            lastError = LanguageManager.shared.localized("rec.error.diskFull")
        } else if error != nil {
            lastError = LanguageManager.shared.localized("video.error.interrupted")
        }
        stoppedForDiskSpace = false
    }

    /// The account was deleted: lock-screen clips not yet imported go too, and the
    /// lock-screen camera may no longer record for it.
    func accountWasDeleted() {
        stop()
        lastContext = nil
        updateAppContext()
        guard #available(iOS 18.0, *) else { return }
        let urls = LockedCameraCaptureManager.shared.sessionContentURLs
        Task {
            for url in urls { try? await LockedCameraCaptureManager.shared.invalidateSessionContent(at: url) }
        }
        try? FileManager.default.removeItem(at: LockedVideoImporter.defaultMarkers)
    }

    // MARK: Lock-screen captures

    /// Moves what the lock-screen camera recorded into the upload queue, then removes
    /// the extension's copy. Needs a signed-in account (else it waits).
    func importLockedCaptures() {
        guard #available(iOS 18.0, *) else { return }
        guard let owner = signedInOwner else { return }
        if importing { importAgain = true; return }
        importing = true
        let queue = recordingService.queue
        let urls = LockedCameraCaptureManager.shared.sessionContentURLs
        Task {
            var imported = 0
            for url in urls {
                let result = await Task.detached(priority: .userInitiated) {
                    LockedVideoImporter(queue: queue).importSession(at: url, owner: owner)
                }.value
                imported += result.segments
                if result.complete {
                    try? await LockedCameraCaptureManager.shared.invalidateSessionContent(at: url)
                }
            }
            if imported > 0 { self.recordingService.requestDrain() }
            self.importing = false
            if self.importAgain {
                self.importAgain = false
                self.importLockedCaptures()
            }
        }
    }
}

// MARK: - Lock-screen capture import

/// Reads one lock-screen camera session folder (<session>/<recording id>/manifest.json
/// + 000000.mov …) into the recording queue. A recording still being written (no end
/// time and a file changed in the last minute) is left for the next time.
///
/// - A clip recorded for another account (its manifest's owner tag isn't the signed-in
///   account's) is held, never imported into this one; it waits for its own account.
/// - A recording imported completely gets a marker (in the app's own storage) and its
///   folder is removed from the session, so importing again never uploads it twice
///   (its queue folder is gone once uploaded, so the queue can't tell).
struct LockedVideoImporter {
    struct Result: Equatable {
        /// Segments queued
        var segments = 0
        /// Everything in the folder is in the queue: the folder can go
        var complete = true
        /// Recordings held back because they belong to another account
        var otherAccount = 0
    }

    let queue: RecordingQueue
    /// A recording with no end time counts as over once nothing changed for this long
    var settleSeconds: TimeInterval = 60
    /// "Already imported" markers, one empty file per recording id
    var markers: URL = LockedVideoImporter.defaultMarkers
    /// Markers older than this are forgotten (the session is long gone by then)
    var markerLifetime: TimeInterval = 60 * 24 * 60 * 60

    static var defaultMarkers: URL {
        FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("EmergencyRecordingImports", isDirectory: true)
    }

    func wasImported(_ id: String) -> Bool {
        FileManager.default.fileExists(atPath: markers.appendingPathComponent(id).path)
    }

    private func markImported(_ id: String) {
        try? FileManager.default.createDirectory(at: markers, withIntermediateDirectories: true)
        FileManager.default.createFile(atPath: markers.appendingPathComponent(id).path, contents: Data())
    }

    private func pruneMarkers(now: Date) {
        let fm = FileManager.default
        let files = (try? fm.contentsOfDirectory(at: markers, includingPropertiesForKeys: [.creationDateKey])) ?? []
        for file in files {
            let created = (try? file.resourceValues(forKeys: [.creationDateKey]).creationDate) ?? now
            if now.timeIntervalSince(created) > markerLifetime { try? fm.removeItem(at: file) }
        }
    }

    func importSession(at sessionURL: URL, owner: String, now: Date = Date()) -> Result {
        var result = Result()
        let fm = FileManager.default
        pruneMarkers(now: now)
        let ownerTag = EmergencyVideoContext.ownerTag(for: owner)
        let folders = (try? fm.contentsOfDirectory(at: sessionURL, includingPropertiesForKeys: [.isDirectoryKey])) ?? []
        for folder in folders.sorted(by: { $0.lastPathComponent < $1.lastPathComponent }) {
            guard let manifest = LockedCaptureManifest.read(from: folder) else { continue }
            let id = manifest.id
            if wasImported(id) {
                // Imported before (the folder couldn't be removed then): never again
                try? fm.removeItem(at: folder)
                continue
            }
            // Recorded while another account was signed in: not this account's evidence
            if let tag = manifest.ownerTag, tag != ownerTag {
                result.otherAccount += 1
                result.complete = false
                continue
            }
            let files = ((try? fm.contentsOfDirectory(at: folder, includingPropertiesForKeys: [.contentModificationDateKey])) ?? [])
                .compactMap { url -> (index: Int, url: URL)? in
                    EmergencyVideoLimits.segmentIndex(fileName: url.lastPathComponent).map { ($0, url) }
                }
                .sorted { $0.index < $1.index }
            let lastChange = files.compactMap {
                try? $0.url.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate
            }.max() ?? manifest.startedAt
            if manifest.endedAt == nil, now.timeIntervalSince(lastChange) < settleSeconds {
                result.complete = false
                continue
            }
            do {
                if !queue.has(id) {
                    try queue.begin(RecordingManifest(id: id, ownerId: owner, startedAt: manifest.startedAt,
                                                      trigger: .lockScreen, sosId: nil, kind: .video))
                }
                let ended = manifest.endedAt ?? lastChange
                for (n, file) in files.enumerated() {
                    try queue.enqueueVideoSegment(recordingId: id, segment: file.index,
                                                  durationMs: Self.durationMs(of: n, count: files.count,
                                                                              startedAt: manifest.startedAt, endedAt: ended),
                                                  file: file.url, deleteSource: false)
                    result.segments += 1
                }
                queue.markFinished(id, at: ended)
                markImported(id)
                try? fm.removeItem(at: folder)
            } catch {
                result.complete = false
            }
        }
        return result
    }

    /// Full segments are 10 s; the last one is what's left until the end time.
    static func durationMs(of index: Int, count: Int, startedAt: Date, endedAt: Date) -> Int {
        let full = Int(EmergencyVideoLimits.segmentSeconds * 1000)
        guard index == count - 1 else { return full }
        let total = Int((endedAt.timeIntervalSince(startedAt) * 1000).rounded())
        return min(full, max(0, total - index * full))
    }
}
