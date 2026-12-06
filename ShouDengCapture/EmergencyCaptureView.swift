import AVFoundation
import LockedCameraCapture
import SwiftUI

// MARK: - Lock-screen emergency video
//
// Starts recording as soon as the camera is ready (it was opened to record): one big
// stop / record button, the elapsed time, and what happens to the video. Leaving the
// camera (side button, swipe away) stops the recording; what was recorded stays in the
// session folder for the app.

/// The extension's own strings, in the app's language (from the intent's app context)
/// or else the phone's.
enum CaptureText {
    static func get(_ key: String, _ language: String?) -> String {
        let lang = language ?? Bundle.main.preferredLocalizations.first ?? "en"
        if let path = Bundle.main.path(forResource: lang, ofType: "lproj"), let bundle = Bundle(path: path) {
            let text = bundle.localizedString(forKey: key, value: nil, table: nil)
            if text != key { return text }
        }
        return Bundle.main.localizedString(forKey: key, value: nil, table: nil)
    }
}

@MainActor
final class EmergencyCaptureModel: ObservableObject {
    enum Phase: Equatable {
        case loading
        /// Can't record here: the app must be opened first (the text key says why)
        case needsApp(String)
        case ready
        case recording
        case saved
        case failed
    }

    @Published var phase: Phase = .loading
    @Published var startedAt: Date?
    @Published var language: String?
    @Published var savedCount = 0
    /// The account the app says it records for (written into each clip)
    private var ownerTag: String?

    let recorder = VideoSegmentRecorder()
    let session: LockedCameraCaptureSession
    private var current: (folder: URL, manifest: LockedCaptureManifest)?

    init(session: LockedCameraCaptureSession) {
        self.session = session
        recorder.onFinish = { [weak self] _ in self?.finished() }
    }

    func text(_ key: String) -> String { CaptureText.get(key, language) }

    func load() async {
        // What the app last told us: signed in + agreed to emergency recording, camera
        // allowed, its language
        let context = (try? await EmergencyVideoCaptureIntent.appContext) ?? nil
        language = context?.language
        ownerTag = context?.ownerTag
        guard let context, context.ready else { phase = .needsApp("capture.setup"); return }
        guard context.cameraAllowed, VideoSegmentRecorder.cameraAllowed else { phase = .needsApp("capture.camera"); return }
        do {
            try await recorder.prepare()
            phase = .ready
            start()
        } catch {
            phase = .failed
        }
    }

    func start() {
        guard phase == .ready || phase == .saved else { return }
        let id = UUID().uuidString
        let folder = session.sessionContentURL.appendingPathComponent(id, isDirectory: true)
        let manifest = LockedCaptureManifest(id: id, startedAt: Date(), endedAt: nil, ownerTag: ownerTag)
        do {
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            try manifest.write(to: folder)
        } catch {
            phase = .failed
            return
        }
        current = (folder, manifest)
        recorder.start(in: folder)
        startedAt = manifest.startedAt
        phase = .recording
    }

    func stop() {
        guard phase == .recording else { return }
        recorder.stop()
    }

    /// Leaving the camera: stop and note the end time right away (the extension may
    /// not get another chance).
    func leave() {
        guard phase == .recording else { return }
        writeEnd()
        recorder.shutdown()
    }

    private func finished() {
        writeEnd()
        startedAt = nil
        if phase == .recording {
            savedCount += 1
            phase = .saved
        }
    }

    private func writeEnd() {
        guard var c = current else { return }
        c.manifest.endedAt = Date()
        try? c.manifest.write(to: c.folder)
        current = c
    }

    func openApp() {
        Task {
            try? await session.openApplication(for: NSUserActivity(activityType: NSUserActivityTypeLockedCameraCapture))
        }
    }
}

struct EmergencyCaptureView: View {
    @StateObject private var model: EmergencyCaptureModel
    @Environment(\.scenePhase) private var scenePhase

    private let red = Color(red: 0.86, green: 0.2, blue: 0.18)

    init(session: LockedCameraCaptureSession) {
        _model = StateObject(wrappedValue: EmergencyCaptureModel(session: session))
    }

    var body: some View {
        ZStack {
            Color.black.ignoresSafeArea()
            if model.phase == .ready || model.phase == .recording || model.phase == .saved {
                CameraPreview(session: model.recorder.session).ignoresSafeArea()
            }
            VStack(spacing: 0) {
                header
                Spacer()
                content
            }
        }
        .task { await model.load() }
        .onChange(of: scenePhase) { _, phase in
            if phase == .background { model.leave() }
        }
        .onDisappear { model.leave() }
    }

    private var header: some View {
        HStack(spacing: 8) {
            if model.phase == .recording { Circle().fill(red).frame(width: 10, height: 10) }
            Text(model.text("capture.title"))
                .font(.system(size: 17, weight: .semibold))
                .foregroundStyle(.white)
            if model.phase == .recording, let started = model.startedAt {
                Text(started, style: .timer)
                    .font(.system(size: 17, weight: .semibold).monospacedDigit())
                    .foregroundStyle(.white)
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
        .background(Capsule().fill(.black.opacity(0.5)))
        .padding(.top, 12)
    }

    @ViewBuilder
    private var content: some View {
        switch model.phase {
        case .loading:
            ProgressView().tint(.white).padding(.bottom, 80)
        case .needsApp(let key):
            message(model.text(key), showOpen: true)
        case .failed:
            message(model.text("capture.failed"), showOpen: true)
        case .ready, .recording, .saved:
            VStack(spacing: 14) {
                recordButton
                Text(model.text(model.phase == .saved ? "capture.saved" : "capture.note"))
                    .font(.system(size: 14))
                    .foregroundStyle(.white.opacity(0.92))
                    .multilineTextAlignment(.center)
                    .padding(.horizontal, 28)
                if model.phase == .saved {
                    openButton
                }
            }
            .padding(.vertical, 24)
            .frame(maxWidth: .infinity)
            .background(LinearGradient(colors: [.clear, .black.opacity(0.65)], startPoint: .top, endPoint: .bottom)
                .ignoresSafeArea())
        }
    }

    private var recordButton: some View {
        Button {
            if model.phase == .recording { model.stop() } else { model.start() }
        } label: {
            ZStack {
                Circle().stroke(.white, lineWidth: 5).frame(width: 88, height: 88)
                if model.phase == .recording {
                    RoundedRectangle(cornerRadius: 8).fill(red).frame(width: 36, height: 36)
                } else {
                    Circle().fill(red).frame(width: 72, height: 72)
                }
            }
        }
        .accessibilityLabel(model.text(model.phase == .recording ? "capture.stop" : "capture.start"))
    }

    private var openButton: some View {
        Button { model.openApp() } label: {
            Text(model.text("capture.open"))
                .font(.system(size: 15, weight: .semibold))
                .foregroundStyle(.black)
                .padding(.horizontal, 22)
                .padding(.vertical, 11)
                .background(Capsule().fill(.white))
        }
    }

    private func message(_ text: String, showOpen: Bool) -> some View {
        VStack(spacing: 16) {
            Image(systemName: "video.slash")
                .font(.system(size: 34))
                .foregroundStyle(.white.opacity(0.8))
            Text(text)
                .font(.system(size: 15))
                .foregroundStyle(.white)
                .multilineTextAlignment(.center)
                .padding(.horizontal, 32)
            if showOpen { openButton }
        }
        .padding(.bottom, 80)
    }
}
