import AVFoundation
import SwiftUI
import UIKit

// MARK: - Emergency video recorder
//
// Compiled into the app (in-app camera, EmergencyVideoService) and the lock-screen
// camera extension (ShouDengCapture), so both record the same way: back camera +
// microphone into ~10 s movie segments (HEVC at a modest bit rate where the phone
// allows it), each segment its own file in the folder given to `start(in:)`. A finished segment is handed
// to `onSegment` at once: the app seals it and uploads it while the next one records;
// the extension just leaves it in its session folder for the app to pick up after
// unlocking. Movie fragments are written every second, so a segment cut off (the
// phone locked, the extension killed) still plays up to the last fragment.
//
// iOS can't switch movie files without a short gap (a fraction of a second between
// segments). Nothing here touches the network or the app's data.

enum EmergencyVideoLimits {
    static let segmentSeconds: Double = 10
    /// 30 minutes, then recording stops on its own
    static let maxSegments = 180
    /// Target video bit rate when the phone lets us set one (~2 MB per 10 s segment)
    static let videoBitRate = 1_500_000
    static func segmentFileName(_ index: Int) -> String { String(format: "%06d.mov", index) }
    static func segmentIndex(fileName: String) -> Int? {
        guard fileName.hasSuffix(".mov") else { return nil }
        return Int(fileName.dropLast(4))
    }
}

final class VideoSegmentRecorder: NSObject, AVCaptureFileOutputRecordingDelegate, @unchecked Sendable {

    struct Segment {
        let index: Int
        let url: URL
        let durationMs: Int
    }

    enum RecorderError: Error {
        case cameraNotAllowed, noCamera, cannotConfigure, notRunning
    }

    let session = AVCaptureSession()
    /// Where the current recording's segments go
    private(set) var directory: URL?
    /// A finished segment (called on the recorder's queue)
    var onSegment: ((Segment) -> Void)?
    /// Recording ended: stopped, hit the 30-minute cap, or interrupted (main queue)
    var onFinish: ((Error?) -> Void)?

    private let output = AVCaptureMovieFileOutput()
    private let queue = DispatchQueue(label: "com.shoudeng.video.recorder")
    private var configured = false
    private var recording = false
    private var stopping = false
    private var index = 0
    private var segmentStartedAt: Date?

    override init() {
        super.init()
    }

    static var cameraAllowed: Bool { AVCaptureDevice.authorizationStatus(for: .video) == .authorized }
    static var microphoneAllowed: Bool { AVCaptureDevice.authorizationStatus(for: .audio) == .authorized }

    // MARK: Setup

    /// Sets up the camera (and the microphone if allowed) and starts the preview.
    func prepare() async throws {
        guard Self.cameraAllowed else { throw RecorderError.cameraNotAllowed }
        try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Void, Error>) in
            queue.async {
                do {
                    try self.configureIfNeeded()
                    if !self.session.isRunning { self.session.startRunning() }
                    cont.resume()
                } catch {
                    cont.resume(throwing: error)
                }
            }
        }
    }

    private func configureIfNeeded() throws {
        guard !configured else { return }
        guard let camera = AVCaptureDevice.default(.builtInWideAngleCamera, for: .video, position: .back)
                ?? AVCaptureDevice.default(for: .video) else { throw RecorderError.noCamera }
        session.beginConfiguration()
        defer { session.commitConfiguration() }
        session.sessionPreset = session.canSetSessionPreset(.hd1280x720) ? .hd1280x720 : .high

        guard let videoInput = try? AVCaptureDeviceInput(device: camera), session.canAddInput(videoInput) else {
            throw RecorderError.cannotConfigure
        }
        session.addInput(videoInput)
        // Without the microphone the video is still worth having
        if Self.microphoneAllowed, let mic = AVCaptureDevice.default(for: .audio),
           let audioInput = try? AVCaptureDeviceInput(device: mic), session.canAddInput(audioInput) {
            session.addInput(audioInput)
        }
        guard session.canAddOutput(output) else { throw RecorderError.cannotConfigure }
        session.addOutput(output)
        output.movieFragmentInterval = CMTime(seconds: 1, preferredTimescale: 600)
        output.maxRecordedDuration = CMTime(seconds: EmergencyVideoLimits.segmentSeconds, preferredTimescale: 600)

        if let connection = output.connection(with: .video) {
            if connection.isVideoRotationAngleSupported(90) { connection.videoRotationAngle = 90 }
            if connection.isVideoStabilizationSupported { connection.preferredVideoStabilizationMode = .standard }
            var settings: [String: Any] = [:]
            if output.availableVideoCodecTypes.contains(.hevc) { settings[AVVideoCodecKey] = AVVideoCodecType.hevc }
            if output.supportedOutputSettingsKeys(for: connection).contains(AVVideoCompressionPropertiesKey) {
                settings[AVVideoCompressionPropertiesKey] = [AVVideoAverageBitRateKey: EmergencyVideoLimits.videoBitRate]
            }
            if !settings.isEmpty { output.setOutputSettings(settings, for: connection) }
        }
        configured = true
    }

    // MARK: Record

    /// Starts recording segment 0 into `directory` (the camera must be prepared).
    func start(in directory: URL) {
        queue.async {
            guard !self.recording else { return }
            guard self.session.isRunning else {
                DispatchQueue.main.async { self.onFinish?(RecorderError.notRunning) }
                return
            }
            try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            self.directory = directory
            self.recording = true
            self.stopping = false
            self.index = 0
            self.startSegment()
        }
    }

    /// Stops; the segment being recorded is closed and handed over like the others.
    func stop() {
        queue.async {
            guard self.recording else { return }
            self.stopping = true
            if self.output.isRecording { self.output.stopRecording() } else { self.finish(nil) }
        }
    }

    /// Stops recording and the camera.
    func shutdown() {
        stop()
        queue.async { if self.session.isRunning { self.session.stopRunning() } }
    }

    private func startSegment() {
        guard let directory else { return }
        let url = directory.appendingPathComponent(EmergencyVideoLimits.segmentFileName(index))
        try? FileManager.default.removeItem(at: url)
        segmentStartedAt = Date()
        output.startRecording(to: url, recordingDelegate: self)
    }

    private func finish(_ error: Error?) {
        recording = false
        stopping = false
        DispatchQueue.main.async { self.onFinish?(error) }
    }

    // MARK: AVCaptureFileOutputRecordingDelegate

    func fileOutput(_ output: AVCaptureFileOutput, didStartRecordingTo fileURL: URL, from connections: [AVCaptureConnection]) {
        queue.async { self.segmentStartedAt = Date() }
    }

    func fileOutput(_ output: AVCaptureFileOutput, didFinishRecordingTo outputFileURL: URL,
                    from connections: [AVCaptureConnection], error: Error?) {
        queue.async {
            let finished = self.index
            let ms = Int((Date().timeIntervalSince(self.segmentStartedAt ?? Date()) * 1000).rounded())
            // Reaching maxRecordedDuration "fails" with the file complete
            let complete = error == nil
                || ((error as NSError?)?.userInfo[AVErrorRecordingSuccessfullyFinishedKey] as? Bool) == true
            let size = (try? FileManager.default.attributesOfItem(atPath: outputFileURL.path)[.size] as? Int) ?? 0

            // Go on in the next file first (the gap stays short), then hand this one over
            let carryOn = self.recording && !self.stopping && complete && self.session.isRunning
                && finished + 1 < EmergencyVideoLimits.maxSegments
            if carryOn {
                self.index = finished + 1
                self.startSegment()
            }
            // Even an interrupted file is kept: it plays up to its last fragment
            if size > 0 {
                self.onSegment?(Segment(index: finished, url: outputFileURL, durationMs: ms))
            }
            if !carryOn { self.finish(complete || size > 0 ? nil : error) }
        }
    }
}

// MARK: - Preview

/// The camera picture behind the record button.
struct CameraPreview: UIViewRepresentable {
    let session: AVCaptureSession

    final class PreviewView: UIView {
        override class var layerClass: AnyClass { AVCaptureVideoPreviewLayer.self }
        var previewLayer: AVCaptureVideoPreviewLayer { layer as! AVCaptureVideoPreviewLayer }
    }

    func makeUIView(context: Context) -> PreviewView {
        let view = PreviewView()
        view.backgroundColor = .black
        view.previewLayer.session = session
        view.previewLayer.videoGravity = .resizeAspectFill
        return view
    }

    func updateUIView(_ uiView: PreviewView, context: Context) {}
}

// MARK: - Lock-screen capture hand-off

/// What the lock-screen camera extension writes next to its segments
/// (<session content>/<recording id>/manifest.json); the app reads it after unlocking
/// (LockedVideoImporter) and queues the segments for upload.
struct LockedCaptureManifest: Codable, Equatable {
    static let fileName = "manifest.json"

    let id: String
    let startedAt: Date
    var endedAt: Date?
    /// The account it was recorded for (EmergencyVideoContext.ownerTag; nil: older extension)
    var ownerTag: String? = nil

    static let encoder: JSONEncoder = {
        let e = JSONEncoder()
        e.dateEncodingStrategy = .iso8601
        return e
    }()
    static let decoder: JSONDecoder = {
        let d = JSONDecoder()
        d.dateDecodingStrategy = .iso8601
        return d
    }()

    func write(to folder: URL) throws {
        try Self.encoder.encode(self).write(to: folder.appendingPathComponent(Self.fileName), options: .atomic)
    }

    static func read(from folder: URL) -> LockedCaptureManifest? {
        guard let data = try? Data(contentsOf: folder.appendingPathComponent(fileName)) else { return nil }
        return try? decoder.decode(LockedCaptureManifest.self, from: data)
    }
}
