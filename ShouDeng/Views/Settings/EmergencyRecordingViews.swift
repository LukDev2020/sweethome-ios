import SwiftUI
import AVFoundation

// MARK: - Emergency recording screens
//
// Settings → Emergency recording (start / stop, auto-record during SOS, lock-screen
// hint, my recordings), the first-use consent sheet, the recordings list (also a
// guardian's view of someone who lets them hear emergency audio), and the sheet host
// that asks for consent when the lock screen / a Shortcut tried to record first.

private func L(_ key: String) -> String { LanguageManager.shared.localized(key) }

// MARK: Consent

struct EmergencyRecordingConsentView: View {
    /// true: agreed
    let onDone: (Bool) -> Void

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
                point("person.2", L("rec.consent.who"))
                point("trash", L("rec.consent.retention"))
                VStack(spacing: 10) {
                    Button {
                        EmergencyRecordingService.shared.recordConsent(granted: true)
                        onDone(true)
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
/// (lock screen on iOS 17, a Shortcut). Attached once, at the root.
struct EmergencyRecordingConsentHost: ViewModifier {
    @ObservedObject private var service = EmergencyRecordingService.shared

    func body(content: Content) -> some View {
        content.sheet(isPresented: $service.consentRequested) {
            EmergencyRecordingConsentView { agreed in
                service.consentRequested = false
                if agreed { Task { await service.start(trigger: .manual) } }
            }
        }
    }
}

extension View {
    func emergencyRecordingConsentHost() -> some View { modifier(EmergencyRecordingConsentHost()) }
}

// MARK: Settings

struct EmergencyRecordingSettingsView: View {
    @EnvironmentObject var coordinator: AppCoordinator
    @ObservedObject private var langManager = LanguageManager.shared
    @ObservedObject private var service = EmergencyRecordingService.shared
    @Environment(\.dismiss) private var dismiss

    @State private var showConsent = false
    /// What to do once the person agrees
    @State private var afterConsent: (() -> Void)?

    private let safe = Color(red: 63/255, green: 143/255, blue: 110/255)
    private let alert = Color(red: 196/255, green: 69/255, blue: 60/255)

    var body: some View {
        NavigationStack {
            List {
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
                            }
                        }
                    )) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(L("rec.auto.title")).font(.scaled(size: 15))
                            Text(L("rec.auto.desc")).font(.scaled(size: 12)).foregroundStyle(.secondary)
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
            .navigationTitle(L("rec.title"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button(L("common.close")) { dismiss() }
                }
            }
            .sheet(isPresented: $showConsent) {
                EmergencyRecordingConsentView { agreed in
                    showConsent = false
                    if agreed { afterConsent?() }
                    afterConsent = nil
                }
            }
        }
    }

    private var lockScreenHintKey: String {
        if #available(iOS 18.0, *) { return "rec.lockscreen.body18" }
        return "rec.lockscreen.body17"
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
                            Text(L("rec.recording"))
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
        .alert(L("rec.delete.confirm.title"), isPresented: Binding(
            get: { pendingDelete != nil }, set: { if !$0 { pendingDelete = nil } }
        )) {
            Button(L("rec.delete"), role: .destructive) {
                if let rec = pendingDelete { Task { await delete(rec) } }
                pendingDelete = nil
            }
            Button(L("settings.action.cancel"), role: .cancel) { pendingDelete = nil }
        } message: {
            Text(L("rec.delete.confirm.message"))
        }
    }

    private func row(_ rec: EmergencyRecordingSummary) -> some View {
        HStack(spacing: 12) {
            Button {
                Task { await player.toggle(rec.id) }
            } label: {
                Group {
                    if player.loadingId == rec.id {
                        ProgressView()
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
        return "\(length) · \(how)\(still)"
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
        } catch {
            player.error = L("rec.delete.error")
        }
    }
}

// MARK: Player

/// Plays a recording: downloads and decrypts its chunks to a temporary folder, then
/// plays them in order. The decrypted files are removed when playback stops.
@MainActor
final class RecordingPlayerModel: ObservableObject {
    @Published private(set) var playingId: String?
    @Published private(set) var loadingId: String?
    @Published var error: String?

    private var player: AVQueuePlayer?
    private var endObserver: NSObjectProtocol?

    func toggle(_ id: String) async {
        if playingId == id { stop(); return }
        stop()
        loadingId = id
        error = nil
        defer { loadingId = nil }
        do {
            let files = try await EmergencyRecordingService.shared.preparePlayback(id)
            guard !files.isEmpty else {
                error = L("rec.play.error")
                return
            }
            let session = AVAudioSession.sharedInstance()
            // While recording the session already plays and records: leave it
            if !EmergencyRecordingService.shared.isRecording {
                try? session.setCategory(.playback, mode: .spokenAudio)
                try? session.setActive(true)
            }
            let items = files.map { AVPlayerItem(url: $0) }
            let queuePlayer = AVQueuePlayer(items: items)
            if let last = items.last {
                endObserver = NotificationCenter.default.addObserver(
                    forName: AVPlayerItem.didPlayToEndTimeNotification, object: last, queue: .main
                ) { [weak self] _ in
                    Task { @MainActor in self?.stop() }
                }
            }
            player = queuePlayer
            playingId = id
            queuePlayer.play()
        } catch {
            self.error = L("rec.play.error")
        }
    }

    func stop() {
        player?.pause()
        player = nil
        if let endObserver { NotificationCenter.default.removeObserver(endObserver) }
        endObserver = nil
        playingId = nil
        EmergencyRecordingService.discardPlayback()
    }
}
