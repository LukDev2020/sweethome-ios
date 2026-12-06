import SwiftUI
import AVKit

// MARK: - In-app emergency video camera
//
// Full screen: the camera picture, elapsed time, one big record / stop button.
// Recording starts as soon as the camera is ready (it was opened to record). Each
// 10 s segment is encrypted and uploaded while the next one records. Closing the
// screen (or leaving the app — iOS stops the camera in the background) ends the
// recording; what was recorded is kept and uploaded.

private func L(_ key: String) -> String { LanguageManager.shared.localized(key) }

struct EmergencyVideoCaptureView: View {
    @ObservedObject private var service = EmergencyVideoService.shared
    @ObservedObject private var recordings = EmergencyRecordingService.shared
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var scenePhase
    @State private var preparing = true

    private let red = Color(red: 0.86, green: 0.2, blue: 0.18)

    var body: some View {
        ZStack {
            Color.black.ignoresSafeArea()
            if service.cameraReady {
                CameraPreview(session: service.recorder.session)
                    .ignoresSafeArea()
            } else if preparing {
                ProgressView().tint(.white)
            }

            VStack(spacing: 0) {
                topBar
                Spacer()
                if let error = service.lastError {
                    Text(error)
                        .font(.scaled(size: 14, weight: .medium))
                        .foregroundStyle(.white)
                        .multilineTextAlignment(.center)
                        .padding(12)
                        .background(RoundedRectangle(cornerRadius: 12).fill(.black.opacity(0.6)))
                        .padding(.horizontal, 24)
                        .padding(.bottom, 16)
                }
                bottomBar
            }
        }
        .statusBarHidden()
        .task {
            preparing = true
            if await service.prepareCamera() { service.start() }
            preparing = false
        }
        .onDisappear { service.closeCamera() }
        .onChange(of: scenePhase) { _, phase in
            if phase == .background { service.stop() }
        }
        .accessibilityIdentifier("video.capture")
    }

    private var topBar: some View {
        HStack(spacing: 10) {
            Button {
                service.stop()
                dismiss()
            } label: {
                Image(systemName: "xmark")
                    .font(.system(size: 17, weight: .semibold))
                    .foregroundStyle(.white)
                    .frame(width: 40, height: 40)
                    .background(Circle().fill(.black.opacity(0.45)))
            }
            .accessibilityLabel(L("common.close"))
            Spacer()
            if service.isRecording, let started = service.startedAt {
                HStack(spacing: 6) {
                    Circle().fill(red).frame(width: 9, height: 9)
                    Text(started, style: .timer)
                        .font(.system(size: 17, weight: .semibold).monospacedDigit())
                        .foregroundStyle(.white)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 7)
                .background(Capsule().fill(.black.opacity(0.45)))
            }
            Spacer()
            Color.clear.frame(width: 40, height: 40)
        }
        .padding(.horizontal, 16)
        .padding(.top, 8)
    }

    private var bottomBar: some View {
        VStack(spacing: 14) {
            Button {
                if service.isRecording { service.stop() } else { service.start() }
            } label: {
                ZStack {
                    Circle().stroke(.white, lineWidth: 5).frame(width: 84, height: 84)
                    if service.isRecording {
                        RoundedRectangle(cornerRadius: 8).fill(red).frame(width: 34, height: 34)
                    } else {
                        Circle().fill(red).frame(width: 68, height: 68)
                    }
                }
            }
            .disabled(!service.cameraReady)
            .accessibilityLabel(L(service.isRecording ? "video.stop" : "video.start"))
            .accessibilityIdentifier("video.toggle")

            Text(L(service.isRecording ? "video.capture.uploading" : "video.capture.note"))
                .font(.scaled(size: 13))
                .foregroundStyle(.white.opacity(0.9))
                .multilineTextAlignment(.center)
                .padding(.horizontal, 28)
            if recordings.pendingChunks > 0 {
                Label(String(format: L("rec.status.pending"), recordings.pendingChunks), systemImage: "icloud.slash")
                    .font(.scaled(size: 12))
                    .foregroundStyle(.white.opacity(0.75))
            }
        }
        .padding(.vertical, 20)
        .frame(maxWidth: .infinity)
        .background(LinearGradient(colors: [.clear, .black.opacity(0.6)], startPoint: .top, endPoint: .bottom)
            .ignoresSafeArea())
    }
}

// MARK: - Video playback

/// Plays an emergency video: downloads and decrypts its segments to a temporary
/// folder (removed when closed) and plays them in order, starting as soon as the first
/// segment is ready. Segments that couldn't be fetched are reported, not skipped silently.
struct EmergencyVideoPlayerView: View {
    let recordingId: String

    @Environment(\.dismiss) private var dismiss
    @State private var player: AVQueuePlayer?
    @State private var failed = false
    @State private var missing = 0
    @State private var loading: Task<Void, Never>?

    var body: some View {
        NavigationStack {
            ZStack {
                Color.black.ignoresSafeArea()
                if let player {
                    VideoPlayer(player: player).ignoresSafeArea(edges: .bottom)
                } else if failed {
                    Text(L("rec.play.error")).foregroundStyle(.white)
                } else {
                    ProgressView().tint(.white)
                }
                if missing > 0 {
                    VStack {
                        Text(String(format: L("rec.play.missing"), missing))
                            .font(.scaled(size: 13, weight: .medium))
                            .foregroundStyle(.white)
                            .padding(.horizontal, 12)
                            .padding(.vertical, 6)
                            .background(Capsule().fill(.black.opacity(0.6)))
                            .padding(.top, 8)
                        Spacer()
                    }
                }
            }
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button(L("common.close")) { dismiss() }
                }
            }
            .toolbarBackground(.black, for: .navigationBar)
            .toolbarColorScheme(.dark, for: .navigationBar)
        }
        .onAppear {
            guard loading == nil else { return }
            loading = Task { await load() }
        }
        .onDisappear {
            loading?.cancel()
            loading = nil
            player?.pause()
            player?.removeAllItems()
            player = nil
            EmergencyRecordingService.discardPlayback()
            EmergencyRecordingService.shared.endPlaybackSession()
        }
    }

    @MainActor
    private func load() async {
        EmergencyRecordingService.shared.beginPlaybackSession(mode: .moviePlayback)
        let queue = AVQueuePlayer()
        do {
            let result = try await EmergencyRecordingService.shared.preparePlayback(recordingId) { url in
                // The queue ran dry waiting for this segment (slow link): go on with it
                let ranDry = queue.currentItem == nil
                queue.insert(AVPlayerItem(url: url), after: nil)
                if player == nil {
                    player = queue
                    queue.play()
                } else if ranDry {
                    queue.play()
                }
            }
            missing = result.missing
            if result.files.isEmpty { failed = true }
        } catch {
            if player == nil { failed = true }
        }
    }
}
