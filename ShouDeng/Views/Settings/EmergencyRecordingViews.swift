import SwiftUI
import AVFoundation
import LocalAuthentication
import LockedCameraCapture
import UIKit

// MARK: - Emergency recording screens
//
// Settings → Emergency recording (start / stop, auto-record during SOS, lock-screen
// hint, my recordings), the first-use consent sheet, the recordings list (also a
// guardian's view of someone who lets them hear emergency audio), and the sheet host
// that asks for consent when the lock screen / a Shortcut tried to record first.
// Emergency video shares the consent, the list and the host (EmergencyVideoCaptureView).

private func L(_ key: String) -> String { LanguageManager.shared.localized(key) }

// MARK: Consent

struct EmergencyRecordingConsentView: View {
    /// Asked for emergency video: the camera (and microphone) permission is asked on
    /// agreeing; otherwise the microphone. Asked here, in the app, because the lock-screen
    /// button and the Control can't show a permission prompt.
    var forVideo = false
    /// true: agreed
    let onDone: (Bool) -> Void

    @State private var asking = false

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                HStack {
                    Spacer()
                    Image(systemName: "record.circle")
                        .font(.scaled(size: 36, weight: .light))
                        .foregroundStyle(Color(red: 232/255, green: 163/255, blue: 61/255))
                    Spacer()
                }
                .padding(.top, 24)
                Text(L("rec.consent.title"))
                    .font(.scaled(size: 20, weight: .bold, design: .serif))
                    .frame(maxWidth: .infinity)
                point("building.columns", L("rec.consent.law"))
                point("lock.icloud", L("rec.consent.how"))
                point("video", L("rec.consent.video"))
                point("person.2", L("rec.consent.who"))
                point("trash", L("rec.consent.retention"))
                VStack(spacing: 10) {
                    Button {
                        guard !asking else { return }
                        asking = true
                        EmergencyRecordingService.shared.recordConsent(granted: true)
                        Task {
                            if forVideo {
                                await EmergencyRecordingService.requestCameraAndMicrophone()
                            } else {
                                await EmergencyRecordingService.requestMicrophone()
                            }
                            asking = false
                            onDone(true)
                        }
                    } label: {
                        Text(L("rec.consent.agree"))
                            .font(.scaled(size: 15, weight: .medium))
                            .foregroundStyle(.white)
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 14)
                            .background(Color.inkSolid)
                            .clipShape(RoundedRectangle(cornerRadius: 13))
                    }
                    .accessibilityIdentifier("rec.consent.agree")
                    Button {
                        EmergencyRecordingService.shared.recordConsent(granted: false)
                        onDone(false)
                    } label: {
                        Text(L("rec.consent.notNow"))
                            .font(.scaled(size: 15, weight: .medium))
                            .foregroundStyle(.secondary)
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 12)
                    }
                }
                .padding(.top, 8)
            }
            .padding(.horizontal, 24)
            .padding(.bottom, 16)
        }
        .presentationDetents([.large])
        .interactiveDismissDisabled()
    }

    private func point(_ icon: String, _ text: String) -> some View {
        HStack(alignment: .top, spacing: 12) {
            Image(systemName: icon)
                .font(.scaled(size: 16))
                .foregroundStyle(Color.appInk.opacity(0.6))
                .frame(width: 24)
            Text(text)
                .font(.scaled(size: 14))
                .foregroundStyle(Color.appInk.opacity(0.8))
                .fixedSize(horizontal: false, vertical: true)
        }
    }
}

/// Shows the consent sheet when something asked to record before the person agreed
/// (lock screen on iOS 17, a Shortcut), the emergency video camera, and the one-line
/// notice when auto-record couldn't start in the background. Attached once, at the
/// root; the sheet and the camera are presented from the top-most screen (a request
/// from the lock screen or a Shortcut is not lost because another sheet is open) — but
/// never over the disguise or the Face ID lock (they wait until it is unlocked).
struct EmergencyRecordingConsentHost: ViewModifier {
    @ObservedObject private var service = EmergencyRecordingService.shared
    @ObservedObject private var video = EmergencyVideoService.shared
    @ObservedObject private var disguise = DisguiseModeService.shared
    @ObservedObject private var biometric = BiometricAuthManager.shared
    @State private var modals = PresentedModals()

    /// What the host presented (weak: gone once dismissed)
    final class PresentedModals {
        weak var consent: UIViewController?
        weak var camera: UIViewController?
    }

    private var blocked: Bool {
        disguise.isDisguiseActive || (biometric.isEnabled && !biometric.isUnlocked)
    }

    func body(content: Content) -> some View {
        content
            .overlay(alignment: .top) {
                if service.missedAutoRecordNotice, !blocked {
                    missedNotice
                        .transition(.move(edge: .top).combined(with: .opacity))
                }
            }
            // "Open Beaconify" in the lock-screen camera (after Face ID / passcode):
            // pick up what it recorded at once (iOS 18 only — the constant doesn't exist before)
            .modifier(LockedCameraCaptureActivity { video.importLockedCaptures() })
            .onAppear { update() }
            .onChange(of: service.consentRequested) { _, _ in update() }
            .onChange(of: video.showCapture) { _, _ in update() }
            .onChange(of: blocked) { _, _ in update() }
    }

    private var missedNotice: some View {
        Button {
            service.dismissMissedAutoRecordNotice()
        } label: {
            HStack(spacing: 8) {
                Image(systemName: "mic.slash")
                Text(LanguageManager.shared.localized("rec.auto.missed"))
                    .font(.scaled(size: 13, weight: .medium))
                    .multilineTextAlignment(.leading)
                    .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 4)
                Image(systemName: "xmark").font(.scaled(size: 12, weight: .semibold))
            }
            .foregroundStyle(.white)
            .padding(.horizontal, 14)
            .padding(.vertical, 10)
            .background(RoundedRectangle(cornerRadius: 12).fill(Color.black.opacity(0.82)))
            .padding(.horizontal, 12)
            .padding(.top, 4)
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("rec.auto.missed")
    }

    private func update() {
        // Taken back (signed out, account deleted): close what is up
        if !service.consentRequested, let vc = modals.consent, !vc.isBeingDismissed {
            vc.dismiss(animated: true)
        }
        guard !blocked else { return }
        if service.consentRequested {
            guard modals.consent == nil, let top = Self.topViewController() else { return }
            let forVideo = video.openAfterConsent
            let modals = self.modals
            let host = UIHostingController(rootView: EmergencyRecordingConsentView(forVideo: forVideo) { agreed in
                let wantsCamera = EmergencyVideoService.shared.openAfterConsent
                EmergencyVideoService.shared.openAfterConsent = false
                let finish = {
                    EmergencyRecordingService.shared.consentRequested = false
                    if wantsCamera {
                        // The camera was asked for: open it, don't record audio
                        if agreed { EmergencyVideoService.shared.showCapture = true }
                    } else if agreed {
                        Task { await EmergencyRecordingService.shared.start(trigger: .manual) }
                    }
                }
                if let vc = modals.consent { vc.dismiss(animated: true, completion: finish) } else { finish() }
            })
            host.isModalInPresentation = true
            modals.consent = host
            top.present(host, animated: true)
        } else if video.showCapture, modals.camera == nil, let top = Self.topViewController() {
            let host = UIHostingController(rootView: EmergencyVideoCaptureView()
                .onDisappear { EmergencyVideoService.shared.showCapture = false })
            host.modalPresentationStyle = .fullScreen
            modals.camera = host
            top.present(host, animated: true)
        }
    }

    /// The screen on top of everything in the key window (sheets included).
    static func topViewController() -> UIViewController? {
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        let windows = scenes.filter { $0.activationState == .foregroundActive }.flatMap(\.windows)
            + scenes.flatMap(\.windows)
        var top = (windows.first { $0.isKeyWindow } ?? windows.first)?.rootViewController
        while let presented = top?.presentedViewController, !presented.isBeingDismissed {
            top = presented
        }
        return top
    }
}

/// `.onContinueUserActivity(NSUserActivityTypeLockedCameraCapture)` on iOS 18 only.
/// LockedCameraCapture is weak-linked (it doesn't exist on iOS 17) and its header
/// declares the constant without availability, so the compiler doesn't catch an
/// unguarded use: read on iOS 17 it is a null symbol and the app crashes at launch.
private struct LockedCameraCaptureActivity: ViewModifier {
    let action: () -> Void

    func body(content: Content) -> some View {
        if #available(iOS 18.0, *) {
            content.onContinueUserActivity(NSUserActivityTypeLockedCameraCapture) { _ in action() }
        } else {
            content
        }
    }
}

extension View {
    func emergencyRecordingConsentHost() -> some View { modifier(EmergencyRecordingConsentHost()) }
}

/// Deleting a recording needs the phone's owner: Face ID / Touch ID / the passcode.
/// A phone without a passcode can't check that: the person types a word instead.
enum RecordingDeleteCheck {
    enum Outcome: Equatable { case passed, failed, noPasscode }

    static func authenticate(reason: String) async -> Outcome {
        let context = LAContext()
        var error: NSError?
        guard context.canEvaluatePolicy(.deviceOwnerAuthentication, error: &error) else {
            return .noPasscode
        }
        do {
            return try await context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason) ? .passed : .failed
        } catch {
            return .failed
        }
    }

    /// The typed confirmation (no passcode): the word, any case, spaces around ignored.
    static func matches(typed: String, word: String) -> Bool {
        let a = typed.trimmingCharacters(in: .whitespacesAndNewlines)
        return !a.isEmpty && a.compare(word, options: [.caseInsensitive, .widthInsensitive]) == .orderedSame
    }
}

// MARK: Settings

struct EmergencyRecordingSettingsView: View {
    /// One-tap audio and one-tap video are separate pages (Settings has a row for each)
    enum Kind { case audio, video }
    var kind: Kind = .audio

    @EnvironmentObject var coordinator: AppCoordinator
    @ObservedObject private var langManager = LanguageManager.shared
    @ObservedObject private var service = EmergencyRecordingService.shared
    @Environment(\.dismiss) private var dismiss

    @State private var showConsent = false
    /// What to do once the person agrees
    @State private var afterConsent: (() -> Void)?
    /// The emergency video camera (presented from here: this screen is itself a sheet)
    @State private var showVideo = false
    @State private var videoAfterConsent = false

    private let safe = Color(red: 63/255, green: 143/255, blue: 110/255)
    private let alert = Color(red: 196/255, green: 69/255, blue: 60/255)

    var body: some View {
        NavigationStack {
            List {
                if kind == .audio {
                Section {
                    recordButton
                    if let error = service.lastError {
                        Text(error).font(.scaled(size: 13)).foregroundStyle(alert)
                    }
                    if service.pendingChunks > 0 {
                        Label(String(format: L("rec.status.pending"), service.pendingChunks), systemImage: "icloud.slash")
                            .font(.scaled(size: 13))
                            .foregroundStyle(.secondary)
                    }
                } footer: {
                    Text(L("rec.status.uploading"))
                }

                Section {
                    Toggle(isOn: Binding(
                        get: { service.autoRecordDuringSOS && service.hasConsent },
                        set: { on in
                            if on && !service.hasConsent {
                                askConsent { service.autoRecordDuringSOS = true }
                            } else {
                                service.autoRecordDuringSOS = on
                                // Asked now: an SOS can't show a permission prompt
                                if on { Task { await EmergencyRecordingService.requestMicrophone() } }
                            }
                        }
                    )) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(L("rec.auto.title")).font(.scaled(size: 15))
                            // Honest: iOS can't start the microphone from the background
                            Text(L("rec.auto.desc2")).font(.scaled(size: 12)).foregroundStyle(.secondary)
                        }
                    }
                    .tint(safe)
                    .accessibilityIdentifier("rec.autoSOS")
                }

                Section(L("rec.lockscreen.title")) {
                    Text(L(lockScreenHintKey))
                        .font(.scaled(size: 13))
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
                }

                if kind == .video {
                Section {
                    Button {
                        guard !ExploreMode.blocks("camera") else { return }
                        if service.hasConsent { showVideo = true } else { videoAfterConsent = true; showConsent = true }
                    } label: {
                        HStack(spacing: 12) {
                            Image(systemName: "video.circle")
                                .font(.scaled(size: 28))
                                .foregroundStyle(alert)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(L("video.start"))
                                    .font(.scaled(size: 16, weight: .semibold))
                                    .foregroundStyle(Color.appInk)
                                Text(L("video.subtitle"))
                                    .font(.scaled(size: 12))
                                    .foregroundStyle(.secondary)
                            }
                            Spacer()
                        }
                        .padding(.vertical, 6)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("video.open")
                    Text(L(videoLockScreenHintKey))
                        .font(.scaled(size: 13))
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                } header: {
                    Text(L("video.title"))
                }
                }

                Section {
                    NavigationLink {
                        EmergencyRecordingListView(personId: nil, personName: nil)
                            .environmentObject(coordinator)
                    } label: {
                        Label(L("rec.list.mine"), systemImage: "waveform")
                    }
                } footer: {
                    Text(L("rec.list.retention"))
                }

                if service.hasConsent {
                    Section {
                        Button(role: .destructive) {
                            service.withdrawConsent()
                        } label: {
                            Text(L("rec.consent.withdraw"))
                        }
                    }
                }
            }
            .navigationTitle(L(kind == .video ? "video.title" : "rec.title"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button(L("common.close")) { dismiss() }
                }
            }
            .sheet(isPresented: $showConsent, onDismiss: {
                // The camera after the consent sheet has gone (one presentation at a time)
                if videoAfterConsent, service.hasConsent { showVideo = true }
                videoAfterConsent = false
            }) {
                EmergencyRecordingConsentView(forVideo: videoAfterConsent) { agreed in
                    showConsent = false
                    if agreed { afterConsent?() }
                    afterConsent = nil
                }
            }
            .fullScreenCover(isPresented: $showVideo) {
                EmergencyVideoCaptureView()
            }
        }
    }

    private var lockScreenHintKey: String {
        if #available(iOS 18.0, *) { return "rec.lockscreen.body18" }
        return "rec.lockscreen.body17"
    }

    private var videoLockScreenHintKey: String {
        if #available(iOS 18.0, *) { return "video.lockscreen.body18" }
        return "video.lockscreen.body17"
    }

    private var recordButton: some View {
        Button {
            if service.isRecording {
                service.stop()
            } else if service.hasConsent {
                Task { await service.start(trigger: .manual) }
            } else {
                askConsent { Task { await service.start(trigger: .manual) } }
            }
        } label: {
            HStack(spacing: 12) {
                Image(systemName: service.isRecording ? "stop.circle.fill" : "record.circle")
                    .font(.scaled(size: 28))
                    .foregroundStyle(alert)
                VStack(alignment: .leading, spacing: 2) {
                    Text(L(service.isRecording ? "rec.stop" : "rec.start"))
                        .font(.scaled(size: 16, weight: .semibold))
                        .foregroundStyle(Color.appInk)
                    if service.isRecording, let started = service.startedAt {
                        HStack(spacing: 4) {
                            Text(L(service.isPaused ? "rec.paused" : "rec.recording"))
                            Text(started, style: .timer).monospacedDigit()
                        }
                        .font(.scaled(size: 13))
                        .foregroundStyle(alert)
                    }
                }
                Spacer()
            }
            .padding(.vertical, 6)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("rec.toggle")
    }

    private func askConsent(then action: @escaping () -> Void) {
        afterConsent = action
        showConsent = true
    }
}

// MARK: List

/// `personId` nil: my own recordings (play, delete). Otherwise someone I look after
/// who lets me hear their emergency audio (play only).
struct EmergencyRecordingListView: View {
    let personId: String?
    let personName: String?

    @ObservedObject private var langManager = LanguageManager.shared
    @StateObject private var player = RecordingPlayerModel()
    @State private var recordings: [EmergencyRecordingSummary] = []
    @State private var phase: Phase = .loading
    @State private var pendingDelete: EmergencyRecordingSummary?
    /// No passcode on this phone: the person types a word to delete
    @State private var typedDelete: EmergencyRecordingSummary?
    @State private var typedWord = ""
    /// A video being watched (full screen)
    @State private var watching: EmergencyRecordingSummary?

    enum Phase { case loading, loaded, forbidden, failed }

    private var isMine: Bool { personId == nil }

    var body: some View {
        List {
            switch phase {
            case .loading:
                HStack { Spacer(); ProgressView(); Spacer() }
            case .forbidden:
                Text(L("rec.list.forbidden")).foregroundStyle(.secondary)
            case .failed:
                Text(L("rec.list.error")).foregroundStyle(.secondary)
            case .loaded where recordings.isEmpty:
                Text(L("rec.list.empty")).foregroundStyle(.secondary)
            case .loaded:
                Section {
                    ForEach(recordings) { rec in
                        row(rec)
                            .swipeActions {
                                if isMine {
                                    Button(role: .destructive) { pendingDelete = rec } label: {
                                        Label(L("rec.delete"), systemImage: "trash")
                                    }
                                }
                            }
                    }
                } footer: {
                    Text(L("rec.list.retention"))
                }
            }
            if let error = player.error {
                Text(error).font(.scaled(size: 13)).foregroundStyle(.red)
            }
        }
        .navigationTitle(isMine ? L("rec.list.mine") : String(format: L("rec.list.person"), personName ?? ""))
        .navigationBarTitleDisplayMode(.inline)
        .task { await load() }
        .refreshable { await load() }
        .onDisappear { player.stop() }
        .fullScreenCover(item: $watching) { rec in
            EmergencyVideoPlayerView(recordingId: rec.id)
        }
        .alert(L("rec.delete.confirm.title"), isPresented: Binding(
            get: { pendingDelete != nil }, set: { if !$0 { pendingDelete = nil } }
        )) {
            Button(L("rec.delete"), role: .destructive) {
                if let rec = pendingDelete { Task { await authenticateAndDelete(rec) } }
                pendingDelete = nil
            }
            Button(L("settings.action.cancel"), role: .cancel) { pendingDelete = nil }
        } message: {
            Text(L("rec.delete.confirm.message2"))
        }
        .alert(L("rec.delete.type.title"), isPresented: Binding(
            get: { typedDelete != nil }, set: { if !$0 { typedDelete = nil; typedWord = "" } }
        )) {
            TextField(L("rec.delete.type.word"), text: $typedWord)
                .textInputAutocapitalization(.characters)
                .autocorrectionDisabled()
            Button(L("rec.delete"), role: .destructive) {
                let rec = typedDelete
                let ok = RecordingDeleteCheck.matches(typed: typedWord, word: L("rec.delete.type.word"))
                typedDelete = nil
                typedWord = ""
                if let rec, ok { Task { await delete(rec) } } else { player.error = L("rec.delete.type.wrong") }
            }
            Button(L("settings.action.cancel"), role: .cancel) { typedDelete = nil; typedWord = "" }
        } message: {
            Text(String(format: L("rec.delete.type.message"), L("rec.delete.type.word")))
        }
    }

    /// Only the phone's owner deletes evidence: Face ID / Touch ID / passcode first.
    private func authenticateAndDelete(_ rec: EmergencyRecordingSummary) async {
        switch await RecordingDeleteCheck.authenticate(reason: L("rec.delete.auth.reason")) {
        case .passed: await delete(rec)
        case .noPasscode: typedDelete = rec
        case .failed: break
        }
    }

    private func row(_ rec: EmergencyRecordingSummary) -> some View {
        HStack(spacing: 12) {
            Button {
                if rec.isVideo {
                    player.stop()
                    watching = rec
                } else {
                    Task { await player.toggle(rec.id) }
                }
            } label: {
                Group {
                    if player.loadingId == rec.id {
                        ProgressView()
                    } else if rec.isVideo {
                        Image(systemName: "play.rectangle.fill")
                            .font(.scaled(size: 24))
                    } else {
                        Image(systemName: player.playingId == rec.id ? "stop.circle.fill" : "play.circle.fill")
                            .font(.scaled(size: 28))
                    }
                }
                .frame(width: 32, height: 32)
            }
            .buttonStyle(.plain)
            .disabled(rec.chunkCount == 0)
            .accessibilityLabel(L(player.playingId == rec.id ? "rec.stopPlayback" : "rec.play"))

            VStack(alignment: .leading, spacing: 2) {
                if let started = rec.startedAt {
                    Text(started.formatted(.dateTime.locale(Locale(identifier: langManager.current.rawValue))
                        .month(.abbreviated).day().hour().minute()))
                        .font(.scaled(size: 15, weight: .medium))
                }
                Text(detail(rec))
                    .font(.scaled(size: 12))
                    .foregroundStyle(.secondary)
                // The owner sees who played it (guardians allowed to hear it)
                if isMine, let played = rec.playedByLine(L) {
                    Label(played, systemImage: "ear")
                        .font(.scaled(size: 12))
                        .foregroundStyle(.secondary)
                }
            }
            Spacer()
        }
        .padding(.vertical, 2)
    }

    private func detail(_ rec: EmergencyRecordingSummary) -> String {
        let f = DateComponentsFormatter()
        f.allowedUnits = rec.durationMs >= 3_600_000 ? [.hour, .minute, .second] : [.minute, .second]
        f.zeroFormattingBehavior = .pad
        var calendar = Calendar.current
        calendar.locale = Locale(identifier: langManager.current.rawValue)
        f.calendar = calendar
        let length = f.string(from: TimeInterval(rec.durationMs) / 1000) ?? ""
        let how = L("rec.row.trigger.\(RecordingTrigger(rawValue: rec.trigger)?.rawValue ?? "manual")")
        let still = rec.status == "recording" ? " · " + L("rec.row.recording") : ""
        let what = rec.isVideo ? L("rec.row.video") + " · " : ""
        return "\(what)\(length) · \(how)\(still)"
    }

    private func load() async {
        do {
            recordings = try await EmergencyRecordingService.shared.list(personId: personId)
            phase = .loaded
        } catch APIError.forbidden {
            phase = .forbidden
        } catch {
            phase = recordings.isEmpty ? .failed : .loaded
        }
    }

    private func delete(_ rec: EmergencyRecordingSummary) async {
        if player.playingId == rec.id { player.stop() }
        do {
            try await EmergencyRecordingService.shared.delete(rec.id)
            recordings.removeAll { $0.id == rec.id }
        } catch APIError.notFound {
            recordings.removeAll { $0.id == rec.id }
        } catch APIError.conflict {
            // An SOS is on: its evidence can't be deleted until it ends
            player.error = L("rec.delete.duringSOS")
        } catch {
            player.error = L("rec.delete.error")
        }
    }
}

// MARK: Player

/// Plays a recording: downloads and decrypts its chunks to a temporary folder and
/// plays them in order, starting with the first one as soon as it is ready. Each
/// decrypted file is removed once played, and the folder when playback stops. Parts
/// that couldn't be fetched are reported ("2 parts missing"), never silently skipped.
@MainActor
final class RecordingPlayerModel: ObservableObject {
    @Published private(set) var playingId: String?
    @Published private(set) var loadingId: String?
    @Published var error: String?

    private var player: AVQueuePlayer?
    private var endObserver: NSObjectProtocol?
    private var preparing: Task<EmergencyRecordingService.PlaybackFiles, Error>?
    private var stillLoading = false
    private var ownItems = Set<ObjectIdentifier>()

    func toggle(_ id: String) async {
        if playingId == id || loadingId == id { stop(); return }
        stop()
        loadingId = id
        error = nil
        let queuePlayer = AVQueuePlayer()
        player = queuePlayer
        EmergencyRecordingService.shared.beginPlaybackSession(mode: .spokenAudio)
        endObserver = NotificationCenter.default.addObserver(
            forName: AVPlayerItem.didPlayToEndTimeNotification, object: nil, queue: .main
        ) { [weak self] note in
            let item = note.object as? AVPlayerItem
            Task { @MainActor in self?.itemEnded(item) }
        }
        stillLoading = true
        let task = Task { @MainActor [weak self] in
            try await EmergencyRecordingService.shared.preparePlayback(id) { url in
                guard let self, self.player === queuePlayer else { return }
                let item = AVPlayerItem(url: url)
                self.ownItems.insert(ObjectIdentifier(item))
                // The queue ran dry waiting for this chunk (slow link): go on with it
                let ranDry = queuePlayer.currentItem == nil
                queuePlayer.insert(item, after: nil)
                if self.playingId == nil {
                    self.playingId = id
                    self.loadingId = nil
                }
                if ranDry { queuePlayer.play() }
            }
        }
        preparing = task
        do {
            let result = try await task.value
            guard player === queuePlayer else { return }
            stillLoading = false
            loadingId = nil
            if result.files.isEmpty {
                error = L("rec.play.error")
                stop()
                return
            }
            if result.missing > 0 { error = String(format: L("rec.play.missing"), result.missing) }
            if queuePlayer.items().isEmpty { stop() }
        } catch {
            guard player === queuePlayer else { return }
            self.error = L("rec.play.error")
            stop()
        }
    }

    private func itemEnded(_ item: AVPlayerItem?) {
        guard let player, let item, ownItems.contains(ObjectIdentifier(item)) else { return }
        ownItems.remove(ObjectIdentifier(item))
        // Played: its decrypted file goes now
        if let url = (item.asset as? AVURLAsset)?.url { try? FileManager.default.removeItem(at: url) }
        let left = player.items().filter { $0 !== item }
        if left.isEmpty, !stillLoading { stop() }
    }

    func stop() {
        preparing?.cancel()
        preparing = nil
        stillLoading = false
        let hadPlayer = player != nil
        player?.pause()
        player?.removeAllItems()
        player = nil
        ownItems.removeAll()
        if let endObserver { NotificationCenter.default.removeObserver(endObserver) }
        endObserver = nil
        playingId = nil
        loadingId = nil
        EmergencyRecordingService.discardPlayback()
        if hadPlayer { EmergencyRecordingService.shared.endPlaybackSession() }
    }
}
