import WidgetKit
import SwiftUI
import AppIntents

// MARK: - Emergency recording Control (iOS 18+)
//
// For the lock screen's control slots, Control Center and the Action Button: starts an
// emergency audio recording without unlocking (LockScreenRecordIntent is an
// AudioRecordingIntent and runs in the app's process). The recording then shows on the
// lock-screen card with its elapsed time and a Stop button. Tapping it while a recording
// runs changes nothing.

@available(iOS 18.0, *)
struct EmergencyRecordControl: ControlWidget {
    static let kind = "com.shoudeng.app.EmergencyRecordControl"

    var body: some ControlWidgetConfiguration {
        StaticControlConfiguration(kind: Self.kind) {
            ControlWidgetButton(action: LockScreenRecordIntent()) {
                Label(WidgetDataStore.localized("la.rec.active"), systemImage: "record.circle")
            }
        }
        // The widget extension has no string tables: the app's language via WidgetDataStore
        .displayName(LocalizedStringResource(String.LocalizationValue(WidgetDataStore.localized("la.rec.control"))))
        .description(LocalizedStringResource(String.LocalizationValue(WidgetDataStore.localized("la.rec.control.desc"))))
    }
}
