import WidgetKit
import SwiftUI
import AppIntents

// MARK: - Emergency video Control (iOS 18+)
//
// For the lock screen's control slots, Control Center and the Action Button: opens the
// app's lock-screen camera (ShouDengCapture) over the lock screen, without unlocking,
// to record video of what is happening. On an unlocked phone it opens the app's own
// camera screen. The video is encrypted and uploaded by the app (after unlocking, for
// what the lock-screen camera recorded).

@available(iOS 18.0, *)
struct EmergencyVideoControl: ControlWidget {
    static let kind = "com.shoudeng.app.EmergencyVideoControl"

    var body: some ControlWidgetConfiguration {
        StaticControlConfiguration(kind: Self.kind) {
            ControlWidgetButton(action: EmergencyVideoCaptureIntent()) {
                Label(WidgetDataStore.localized("la.video.control"), systemImage: "video.circle")
            }
        }
        // The widget extension has no string tables: the app's language via WidgetDataStore
        .displayName(LocalizedStringResource(String.LocalizationValue(WidgetDataStore.localized("la.video.control"))))
        .description(LocalizedStringResource(String.LocalizationValue(WidgetDataStore.localized("la.video.control.desc"))))
    }
}
