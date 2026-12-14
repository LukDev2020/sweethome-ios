import Foundation
import UIKit

// MARK: - Heartbeat Service
//
// Collects passive "alive" signals from the device and reports to server.
// These signals feed into the BaselineScorer's phone inactivity factor.
//
// Signal sources:
//   1. App foreground events (applicationDidBecomeActive)
//   2. Significant location change wake-ups
//   3. Silent push wake-ups (server's heartbeat_wake after ~2 h of silence) and the
//      background refresh task com.shoudeng.heartbeat (AppCoordinator+Activity)
//   4. Push notification receipts (user interacted with notification)
//   5. Geofence region events
//   6. Watch sync events
//
// On iOS, we can't monitor screen-on/screen-off directly.
// But the aggregate of these signals lets us infer "phone is active"
// vs "phone has been sitting untouched for hours."
//
// The phone being alive is not the person doing something: each heartbeat also
// carries when the person last did something (steps, motion, app use; see
// ActivityMonitor), as `lastActiveAt` + `activitySource` (HeartbeatActivityBody).

final class HeartbeatService {

    // MARK: - Configuration

    struct Config {
        /// App / push / background heartbeats: at most this many in any hour (don't flood the server)
        var maxHeartbeatsPerHour: Int = 12
        /// App / push / background heartbeats: at least this long apart
        var minIntervalBetweenBeats: TimeInterval = 60
        /// Heartbeats that come with a location report: at most one per 10 minutes,
        /// counted apart from the others. (A ride reports every minute; sharing one
        /// hourly quota used it up in ~12 minutes and then sent nothing for ~48, which
        /// raised a false "device offline". docs/design/inactivity-alert.md §1)
        var locationMinInterval: TimeInterval = 10 * 60
        var batteryReportThreshold: Double = 0.05  // Report when battery changes by > 5%
    }

    // MARK: - Properties

    private let config: Config
    private let now: () -> Date
    private var throttle: HeartbeatThrottle
    private var lastBatteryLevel: Double?
    private var resignObserver: NSObjectProtocol?

    /// The signed-in account. Empty until the session is restored; a beat asked for
    /// before then (the app opening) is held and sent once there is an account.
    var userId: String = "" {
        didSet {
            guard !userId.isEmpty, let held = heldSource else { return }
            heldSource = nil
            recordBeat(source: held)
        }
    }
    /// The beat asked for while there was no account yet (the server refuses a beat
    /// without one, and sending it would also use up the throttle slot)
    private var heldSource: HeartbeatSource?
    var onHeartbeat: ((HeartbeatSignal) -> Void)?
    /// Where "the person used the app" is noted (nil in tests)
    var activityMonitor: ActivityMonitor?

    init(config: Config = Config(), now: @escaping () -> Date = Date.init,
         activityMonitor: ActivityMonitor? = .shared) {
        self.config = config
        self.now = now
        self.activityMonitor = activityMonitor
        self.throttle = HeartbeatThrottle(locationMinInterval: config.locationMinInterval,
                                          otherMinInterval: config.minIntervalBetweenBeats,
                                          otherMaxPerHour: config.maxHeartbeatsPerHour)
    }

    // MARK: - Start

    func start() {
        // Enable battery monitoring
        UIDevice.current.isBatteryMonitoringEnabled = true

        // Leaving the app: the person was using it until now
        if resignObserver == nil {
            resignObserver = NotificationCenter.default.addObserver(
                forName: UIApplication.willResignActiveNotification, object: nil, queue: .main
            ) { [weak self] _ in self?.activityMonitor?.noteAppUse() }
        }

        // Record initial state (not "app use": this also runs on a background launch)
        recordBeat(source: .appForeground)
    }

    func stop() {
        if let resignObserver { NotificationCenter.default.removeObserver(resignObserver) }
        resignObserver = nil
        UIDevice.current.isBatteryMonitoringEnabled = false
    }

    // MARK: - Record Heartbeat

    /// Call this from various parts of the app when "something happened"
    func recordBeat(source: HeartbeatSource, location: Location? = nil) {
        guard let signal = makeBeat(source: source, location: location) else { return }
        onHeartbeat?(signal)
    }

    /// The heartbeat to send now, or nil when the throttle holds it back (the slot is
    /// taken when one is returned). For callers that send it themselves and need the
    /// result (the background refresh task). Main thread.
    func makeBeat(source: HeartbeatSource, location: Location? = nil) -> HeartbeatSignal? {
        guard !userId.isEmpty else {
            if heldSource == nil { heldSource = source }
            return nil
        }
        let now = self.now()
        guard throttle.allow(source, at: now) else { return nil }

        // Gather current device state
        let batteryLevel = Double(UIDevice.current.batteryLevel)
        let batteryState: BatteryState
        switch UIDevice.current.batteryState {
        case .charging: batteryState = .charging
        case .full: batteryState = .full
        case .unplugged: batteryState = .unplugged
        default: batteryState = .unknown
        }

        lastBatteryLevel = batteryLevel
        return HeartbeatSignal(
            userId: userId,
            timestamp: now,
            source: source,
            batteryLevel: batteryLevel >= 0 ? batteryLevel : nil,
            batteryState: batteryLevel >= 0 ? batteryState : nil,
            location: location
        )
    }

    // MARK: - App Lifecycle Hooks

    /// Call from AppDelegate.applicationDidBecomeActive
    func appDidBecomeActive() {
        activityMonitor?.noteAppUse()
        recordBeat(source: .appForeground)
    }

    /// Call from AppDelegate.didReceiveRemoteNotification (silent push)
    func silentPushReceived() {
        recordBeat(source: .silentPush)
    }

    /// Call when a visible push notification was interacted with
    func pushReceiptRecorded() {
        activityMonitor?.noteAppUse()
        recordBeat(source: .pushReceipt)
    }

    /// Call from significant location change callback
    func significantLocationChanged(location: Location) {
        recordBeat(source: .significantLocation, location: location)
    }

    /// Call from geofence enter/exit
    func regionEventOccurred(location: Location) {
        recordBeat(source: .regionEvent, location: location)
    }

    /// Call when Watch sends data via WatchConnectivity
    func watchSyncReceived() {
        recordBeat(source: .watchSync)
    }

    // MARK: - Battery Alert

    /// Check if battery is critically low and dropping
    func checkBatteryAlert() -> BatteryAlert? {
        let level = Double(UIDevice.current.batteryLevel)
        guard level >= 0 else { return nil }

        let state = UIDevice.current.batteryState

        if level < 0.05 && state == .unplugged {
            return BatteryAlert(
                level: level,
                isCharging: false,
                estimatedMinutesRemaining: estimateRemainingMinutes(level: level),
                message: String(format: "电量仅%.0f%%，即将关机", level * 100)
            )
        } else if level < 0.15 && state == .unplugged {
            return BatteryAlert(
                level: level,
                isCharging: false,
                estimatedMinutesRemaining: estimateRemainingMinutes(level: level),
                message: String(format: "电量%.0f%%", level * 100)
            )
        }

        return nil
    }

    struct BatteryAlert {
        let level: Double
        let isCharging: Bool
        let estimatedMinutesRemaining: Int?
        let message: String
    }

    /// Rough battery life estimate based on current level
    /// In production, use historical drain rate for this user
    private func estimateRemainingMinutes(level: Double) -> Int? {
        // Very rough: assume ~10 hours from 100% to 0% with normal use
        let totalMinutes = 600.0
        return Int(level * totalMinutes)
    }
}

// MARK: - Throttle

/// How often heartbeats may go. Two separate budgets:
/// - location-driven (`.significantLocation`, i.e. every location report): one per
///   `locationMinInterval`, so a ride never uses up the other budget;
/// - everything else (app, pushes, background wakes): `otherMinInterval` apart and at
///   most `otherMaxPerHour` in any rolling hour.
/// A clock moved backwards forgets the past beats instead of blocking.
struct HeartbeatThrottle {
    enum Kind: Equatable { case location, other }

    static func kind(of source: HeartbeatSource) -> Kind {
        source == .significantLocation ? .location : .other
    }

    var locationMinInterval: TimeInterval = 10 * 60
    var otherMinInterval: TimeInterval = 60
    var otherMaxPerHour: Int = 12

    private(set) var lastLocationBeat: Date?
    /// "Other" beats in the last hour, oldest first
    private(set) var otherBeats: [Date] = []

    /// Whether a beat from `source` may go at `now`; if so it is counted.
    mutating func allow(_ source: HeartbeatSource, at now: Date) -> Bool {
        switch Self.kind(of: source) {
        case .location:
            if let last = lastLocationBeat, now >= last, now.timeIntervalSince(last) < locationMinInterval {
                return false
            }
            lastLocationBeat = now
            return true
        case .other:
            otherBeats.removeAll { $0 > now || now.timeIntervalSince($0) >= 3600 }
            if let last = otherBeats.last, now.timeIntervalSince(last) < otherMinInterval { return false }
            if otherBeats.count >= otherMaxPerHour { return false }
            otherBeats.append(now)
            return true
        }
    }
}

// MARK: - Request body with activity

/// POST /v1/heartbeat body: the usual fields plus, when known, when the person last
/// did something (docs/design/inactivity-next-stop-api.md §1). Both are optional;
/// older servers ignore them. Dates follow the API client's encoder (ISO-8601).
struct HeartbeatActivityBody: Encodable {
    let request: HeartbeatRequest
    let lastActiveAt: Date?
    let activitySource: String?

    init(_ request: HeartbeatRequest, activity: ActivityStamp?) {
        self.request = request
        self.lastActiveAt = activity?.at
        self.activitySource = activity?.source.rawValue
    }

    private enum CodingKeys: String, CodingKey { case lastActiveAt, activitySource }

    func encode(to encoder: Encoder) throws {
        try request.encode(to: encoder)
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encodeIfPresent(lastActiveAt, forKey: .lastActiveAt)
        try container.encodeIfPresent(activitySource, forKey: .activitySource)
    }
}
