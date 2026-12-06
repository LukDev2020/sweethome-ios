import AppIntents
import Foundation

// MARK: - Lock-screen card buttons
//
// "Check in" and "Location" on the Live Activity act without opening the app: as
// LiveActivityIntents compiled into the app as well as the widget, they run in the
// app's process (launched in the background if needed). The action is queued first,
// so it is never lost: if the app can't send it yet (not signed in, offline), it goes
// out the next time the app opens. SOS is different on purpose — it opens the app to
// the confirmation and the 5-second cancel countdown.

/// Set by the app at launch; nil inside the widget extension.
enum LiveActivityActionBridge {
    @MainActor static var handler: (() -> Void)?
}

@available(iOS 17.0, *)
struct LockScreenCheckInIntent: LiveActivityIntent {
    static var title: LocalizedStringResource = "Check in"
    static var isDiscoverable: Bool = false

    func perform() async throws -> some IntentResult {
        WidgetDataStore.enqueuePendingAction(.checkIn)
        await MainActor.run { LiveActivityActionBridge.handler?() }
        return .result()
    }
}

@available(iOS 17.0, *)
struct LockScreenShareLocationIntent: LiveActivityIntent {
    static var title: LocalizedStringResource = "Send my location"
    static var isDiscoverable: Bool = false

    func perform() async throws -> some IntentResult {
        WidgetDataStore.enqueuePendingAction(.shareLocation)
        await MainActor.run { LiveActivityActionBridge.handler?() }
        return .result()
    }
}

/// "Silent SOS": the first tap asks for a second one (5 s), the second sends an SOS
/// with nothing on this phone's screen — for someone who can't be seen calling for help.
@available(iOS 17.0, *)
struct LockScreenSilentSOSIntent: LiveActivityIntent {
    static var title: LocalizedStringResource = "Silent SOS"
    static var isDiscoverable: Bool = false

    func perform() async throws -> some IntentResult {
        WidgetDataStore.enqueuePendingAction(WidgetDataStore.silentSOSTap() ? .silentSOS : .armSilentSOS)
        await MainActor.run { LiveActivityActionBridge.handler?() }
        return .result()
    }
}

/// "Fake call": an incoming-call screen after the delay set in Settings → Fake call.
@available(iOS 17.0, *)
struct LockScreenFakeCallIntent: LiveActivityIntent {
    static var title: LocalizedStringResource = "Fake call"
    static var isDiscoverable: Bool = false

    func perform() async throws -> some IntentResult {
        WidgetDataStore.enqueuePendingAction(.fakeCall)
        await MainActor.run { LiveActivityActionBridge.handler?() }
        return .result()
    }
}

/// Countdown "+15 min" (safety timer or home timer, whichever is on the card).
@available(iOS 17.0, *)
struct LockScreenExtendTimerIntent: LiveActivityIntent {
    static var title: LocalizedStringResource = "Add 15 minutes"
    static var isDiscoverable: Bool = false

    func perform() async throws -> some IntentResult {
        WidgetDataStore.enqueuePendingAction(.extendTimer)
        await MainActor.run { LiveActivityActionBridge.handler?() }
        return .result()
    }
}

/// Countdown "I'm here": ends the countdown and checks in.
@available(iOS 17.0, *)
struct LockScreenArrivedIntent: LiveActivityIntent {
    static var title: LocalizedStringResource = "I've arrived"
    static var isDiscoverable: Bool = false

    func perform() async throws -> some IntentResult {
        WidgetDataStore.enqueuePendingAction(.arrived)
        await MainActor.run { LiveActivityActionBridge.handler?() }
        return .result()
    }
}

/// Guardian card during an SOS: "On my way" — acknowledges the SOS (stops the
/// automatic calls, tells the person and the other guardians).
@available(iOS 17.0, *)
struct LockScreenAcknowledgeSOSIntent: LiveActivityIntent {
    static var title: LocalizedStringResource = "On my way"
    static var isDiscoverable: Bool = false

    func perform() async throws -> some IntentResult {
        WidgetDataStore.enqueuePendingAction(.acknowledgeSOS)
        await MainActor.run { LiveActivityActionBridge.handler?() }
        return .result()
    }
}

// MARK: - Emergency audio recording
//
// iOS 18+: "Record" on the card (and the Control) is an AudioRecordingIntent, so the
// app may start the microphone from the lock screen without the phone being unlocked.
// iOS requires a Live Activity on screen for as long as such a recording runs: the
// app puts the recording (elapsed time + Stop) on the protected card. On iOS 17 the
// card's button opens the app instead (shoudeng://record — needs Face ID / passcode).
// Like the other card buttons these intents are compiled into the app as well as the
// widget, so they run in the app's process.

/// Set by the app at launch; nil inside the widget extension.
enum EmergencyRecordingBridge {
    enum Command { case start(trigger: String), stop }
    @MainActor static var handler: (@MainActor (Command) async -> Bool)?

    /// False if the app could not start (no consent yet, microphone not allowed, signed out)
    @MainActor static func run(_ command: Command) async -> Bool {
        await handler?(command) ?? false
    }
}

/// The app couldn't record (no consent yet, microphone not allowed, signed out): the
/// system shows this message instead of the button silently doing nothing. The card
/// also says "Finish setup in Beaconify" until the app is opened.
enum EmergencyRecordingIntentError: Error, CustomLocalizedStringResourceConvertible {
    case notReady

    var localizedStringResource: LocalizedStringResource {
        LocalizedStringResource("intent.record.notReady",
                                defaultValue: "Emergency recording couldn't start. Open Beaconify to finish setting it up.",
                                table: "AppIntents")
    }
}

@available(iOS 18.0, *)
struct LockScreenRecordIntent: AudioRecordingIntent, LiveActivityIntent {
    static var title: LocalizedStringResource = LocalizedStringResource("intent.record.title", defaultValue: "Start emergency recording", table: "AppIntents")
    static var isDiscoverable: Bool = false

    func perform() async throws -> some IntentResult {
        guard await EmergencyRecordingBridge.run(.start(trigger: "lockScreen")) else {
            throw EmergencyRecordingIntentError.notReady
        }
        return .result()
    }
}

/// "Stop" on the card while recording (stopping needs no microphone: iOS 17 too).
@available(iOS 17.0, *)
struct LockScreenStopRecordingIntent: LiveActivityIntent {
    static var title: LocalizedStringResource = LocalizedStringResource("intent.recordStop.title", defaultValue: "Stop emergency recording", table: "AppIntents")
    static var isDiscoverable: Bool = false

    func perform() async throws -> some IntentResult {
        _ = await EmergencyRecordingBridge.run(.stop)
        return .result()
    }
}
