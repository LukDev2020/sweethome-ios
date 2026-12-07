import ActivityKit
import Foundation

/// Live Activity data model for the **被关怀者 (Protected Person)** role.
/// Shows who is guarding you, your status, and quick-action buttons.
struct ProtectedActivityAttributes: ActivityAttributes {

    public struct ContentState: Codable, Hashable {
        var status: OverallStatus
        var statusText: String

        /// Guardians currently watching
        var guardians: [GuardianInfo]

        /// Last check-in time
        var lastCheckIn: Date?

        /// Home timer (optional)
        var homeTimerDeadline: Date?
        var homeTimerLabel: String?

        /// Emergency call target
        var emergencyPhone: String
        var emergencyLabel: String

        /// Emergency medical info (for lock screen first-responder display)
        var bloodType: String?
        var allergies: [String]
        var conditions: [String]
        var emergencyNote: String?
        var emergencyMedications: [MedInfo]

        /// Latest family-circle post ("Sarah：Home yet?"), shown as "Latest"
        var latestUpdate: String? = nil
        var latestUpdateAt: Date? = nil
        /// Last time "Location" on the card sent a fresh location to the family
        var lastLocationShare: Date? = nil
        /// Settings → Lock screen card (nil: the stored style); a change here redraws the card
        var cardStyle: LockScreenCardStyle? = nil
        /// Rider mode: the card shows the shift, crew and (during SOS) bystander help
        var rider: RiderCardInfo? = nil

        // Emergency features of the card (all optional: older cards decode without them)
        /// When the running countdown started (progress bar); nil: no bar
        var timerStartedAt: Date? = nil
        /// "safety" (safety timer) or "home" (home timer)
        var timerKind: String? = nil
        /// What the server has done for my SOS, shown while `status == .sosActive`
        var sos: SOSCardInfo? = nil
        /// "Silent SOS" was tapped once: a second tap before this sends it
        var silentSOSArmedUntil: Date? = nil
        /// A silent SOS went out from the card (the card itself stays calm)
        var silentSOSSentAt: Date? = nil
        /// Who a bystander can call for the family (first guardian with a number)
        var familyContactName: String? = nil
        var familyContactPhone: String? = nil
        /// Emergency audio recording in progress (elapsed time + stop button). iOS needs a
        /// Live Activity on screen while an AudioRecordingIntent recording runs.
        var recording: RecordingCardInfo? = nil
        /// The lock screen asked to record and the app couldn't (no consent or microphone
        /// permission yet): "Finish setup in Beaconify" until the app is opened
        var recordingSetupNeededAt: Date? = nil
        /// The SOS card offers Record (iOS 18): auto-record couldn't start in the background
        var recordOffered: Bool? = nil
    }

    /// An emergency recording on the card
    struct RecordingCardInfo: Codable, Hashable {
        var startedAt: Date
        /// Chunks recorded but not uploaded yet (offline); nil or 0: all sent
        var pendingChunks: Int? = nil
    }

    /// The person's own SOS on the card. `bystander`: written for whoever finds the
    /// phone (medical info, address, call the emergency number) — straight away after
    /// a fall, else after two minutes without the person opening the app.
    struct SOSCardInfo: Codable, Hashable {
        var startedAt: Date
        var guardiansNotified: Int = 0
        var callsPlaced: Int = 0
        /// The guardian who said "I've got it"
        var acknowledgedByName: String? = nil
        /// Next automatic step ("voice1", "hop2", "share" …) and when
        var nextStep: String? = nil
        var nextStepAt: Date? = nil
        var address: String? = nil
        var bystander: Bool = false
    }

    struct MedInfo: Codable, Hashable {
        var name: String
        var location: String
        var dosage: String
    }

    struct GuardianInfo: Codable, Hashable {
        var name: String
        var initial: String
        var isOnDuty: Bool
        var isOnline: Bool
    }

    enum OverallStatus: String, Codable, Hashable {
        case normal
        case sosActive
        case timerRunning
        case pendingCheckIn
    }

    // Static — set once
    var userName: String
}

/// Rider-mode content of the protected person's lock-screen card.
struct RiderCardInfo: Codable, Hashable {
    var shiftStartedAt: Date?
    /// Planned shift end (the check-in is due 30 min after it)
    var checkDueAt: Date?
    var crewOnShiftNearby: Int
    /// Street to read out during an SOS (looked up when the SOS starts)
    var sosAddress: String?
    /// First crew mate who answered "I'm going"
    var helperName: String?
    var helperDistanceM: Int?
    // Settings → Rider (optional: older cards decode without them)
    /// Buttons after SOS: ok | report | crash | location
    var buttons: [String]? = nil
    var showTimer: Bool? = nil
    var watcherNames: [String]? = nil
    var vehicleSymbol: String? = nil
}
