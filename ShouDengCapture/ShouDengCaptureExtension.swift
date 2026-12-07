import ExtensionKit
import Foundation
import LockedCameraCapture
import SwiftUI

// MARK: - Lock-screen camera (LockedCameraCapture extension, iOS 18+)
//
// Opened over the lock screen — no Face ID / passcode — by the "Emergency video"
// Control, the Action button or the lock-screen card's Video button
// (EmergencyVideoCaptureIntent). Records video into its session folder with the same
// recorder as the app (Shared/EmergencyVideoRecorder.swift). It has no network and
// can't see the app's data: the app picks the segments up after the person unlocks,
// encrypts them and uploads them (LockedVideoImporter in the app).

@main
struct ShouDengCaptureExtension: LockedCameraCaptureExtension {
    var body: some LockedCameraCaptureExtensionScene {
        LockedCameraCaptureUIScene { session in
            EmergencyCaptureView(session: session)
        }
    }
}
