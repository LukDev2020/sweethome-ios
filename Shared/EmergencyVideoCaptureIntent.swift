import AppIntents
import Foundation

// MARK: - Emergency video from the lock screen (iOS 18+)
//
// A CameraCaptureIntent: run from the lock-screen Control, the Action button or the
// lock-screen card's Video button, it opens the app's lock-screen camera extension
// (ShouDengCapture) while the phone is locked — no Face ID / passcode — or the app's
// own camera screen when it is unlocked. Compiled into the app, the widget extension
// and the capture extension, as iOS requires for camera capture intents.
//
// The extension can't read the app's data or reach the network, so the app tells it
// what it needs through the intent's app context: whether video may be recorded
// (signed in + the person agreed to emergency recording + camera allowed) and the
// app's language.

/// What the app shares with the lock-screen camera extension (kept small: iOS stores it).
struct EmergencyVideoContext: Codable, Sendable, Equatable {
    /// Signed in and the person agreed to emergency recording
    var ready: Bool
    var cameraAllowed: Bool
    /// The app's language ("en", "zh-Hans", "zh-Hant", "fr", "ja")
    var language: String
}

/// Set by the app at launch; nil in the extensions.
enum EmergencyVideoBridge {
    @MainActor static var openCapture: (() -> Void)?
}

@available(iOS 18.0, *)
struct EmergencyVideoCaptureIntent: CameraCaptureIntent {
    typealias AppContext = EmergencyVideoContext

    static var title: LocalizedStringResource = LocalizedStringResource("intent.video.title", defaultValue: "Emergency video", table: "AppIntents")
    static var description = IntentDescription(LocalizedStringResource("intent.video.description",
        defaultValue: "Opens the camera to record video of what is happening, even when the phone is locked. The video is encrypted and uploaded so only you and guardians you allow can see it.",
        table: "AppIntents"))

    @MainActor
    func perform() async throws -> some IntentResult {
        // In the app (phone unlocked): its own camera screen. In the extension: nothing to do.
        EmergencyVideoBridge.openCapture?()
        return .result()
    }
}
