import Foundation
import UIKit
import BackgroundTasks

// MARK: - "The person did something": heartbeats that carry it (P1)
//
// Each heartbeat carries when the person last did something (ActivityMonitor:
// steps, motion, app use) as `lastActiveAt` + `activitySource`. To keep that fresh
// while the phone lies still, the phone is woken by
//   - the background refresh task com.shoudeng.heartbeat (about every 30 min, as
//     iOS allows), and
//   - silent pushes (the server's heartbeat_wake after ~2 h of silence, and any other),
// and each wake reads the motion history and sends one heartbeat.
// Explore Mode sends nothing. docs/design/inactivity-alert.md §3.

extension AppCoordinator {

    static let heartbeatRefreshTaskId = "com.shoudeng.heartbeat"
    static let heartbeatRefreshInterval: TimeInterval = 30 * 60

    // MARK: Sending

    /// POST /v1/heartbeat for `signal`, with the person's last activity. Telemetry
    /// audience rules as before (a guardian nobody watches: now and then only).
    /// `onResult` is called once (true: delivered, or nothing needed sending).
    func sendHeartbeat(_ signal: HeartbeatSignal, onResult: ((Bool) -> Void)? = nil) {
        let audience = telemetryAudience
        guard Self.shouldSendHeartbeat(audience: audience, lastSent: lastUnwatchedHeartbeat) else {
            onResult?(true)
            return
        }
        lastUnwatchedHeartbeat = audience == .none ? Date() : nil
        let activity = isDemo ? nil
            : ActivityMonitor.shared.heartbeatPayload(preferNewest: signal.source == .appForeground)
        let request = HeartbeatRequest(
            userId: signal.userId,
            timestamp: signal.timestamp,
            source: signal.source,
            batteryLevel: signal.batteryLevel,
            batteryState: signal.batteryState,
            latitude: signal.location?.latitude,
            longitude: signal.location?.longitude,
            accuracy: signal.location?.accuracy
        )
        apiClient.postQueued("/v1/heartbeat", body: HeartbeatActivityBody(request, activity: activity), onResult: { ok in
            if ok, let activity { ActivityMonitor.shared.markReported(activity) }
            onResult?(ok)
        })
    }

    /// Woken in the background: read the motion history, then one heartbeat.
    /// True when it went (or wasn't needed: one went moments ago).
    @MainActor
    func sendActivityHeartbeat(source: HeartbeatSource = .silentPush) async -> Bool {
        guard !isDemo, !ExploreMode.isActive else { return false }
        // Launched in the background just now: the saved session may still be loading.
        // Never without one (a heartbeat without a session gets a 401).
        for _ in 0..<20 where authState == .unknown {
            try? await Task.sleep(nanoseconds: 250_000_000)
        }
        guard case .loggedIn(let userId) = authState else { return false }
        if heartbeatService.userId.isEmpty { heartbeatService.userId = userId }
        await ActivityMonitor.shared.refresh()
        guard let signal = heartbeatService.makeBeat(source: source) else { return true }
        return await withCheckedContinuation { continuation in
            sendHeartbeat(signal) { continuation.resume(returning: $0) }
        }
    }

    /// A silent push woke the app (the server's `heartbeat_wake`, or any other):
    /// what the person did since goes with a heartbeat.
    func handleHeartbeatWake() async {
        _ = await sendActivityHeartbeat(source: .silentPush)
    }

    // MARK: Background refresh

    /// Registered at launch (BGTaskScheduler requires it before launch finishes)
    static func registerHeartbeatBackgroundTask(_ coordinator: AppCoordinator) {
        BGTaskScheduler.shared.register(forTaskWithIdentifier: heartbeatRefreshTaskId, using: nil) { [weak coordinator] task in
            guard let coordinator else { task.setTaskCompleted(success: false); return }
            // The next one first, so the chain goes on whatever happens here
            coordinator.scheduleHeartbeatRefresh()
            let finish = HeartbeatTaskCompletion(task)
            let work = Task { @MainActor in
                let sent = await coordinator.sendActivityHeartbeat(source: .silentPush)
                finish.complete(success: sent)
            }
            task.expirationHandler = {
                work.cancel()
                finish.complete(success: false)
            }
        }
    }

    /// Ask iOS for the next background heartbeat (about 30 min from now; iOS decides).
    /// Call when going to the background and after signing in.
    func scheduleHeartbeatRefresh() {
        guard !isDemo, !ExploreMode.isActive else { return }
        // At a background launch the session may still be loading: keep the chain then
        if authState == .loggedOut { return }
        let request = BGAppRefreshTaskRequest(identifier: Self.heartbeatRefreshTaskId)
        request.earliestBeginDate = Date().addingTimeInterval(Self.heartbeatRefreshInterval)
        try? BGTaskScheduler.shared.submit(request)
    }

    /// Signed out: no more background heartbeats for this account
    func cancelHeartbeatRefresh() {
        BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: Self.heartbeatRefreshTaskId)
    }
}

/// `setTaskCompleted` once only (the work and the expiration handler race)
private final class HeartbeatTaskCompletion: @unchecked Sendable {
    private let task: BGTask
    private let lock = NSLock()
    private var done = false

    init(_ task: BGTask) { self.task = task }

    func complete(success: Bool) {
        let first = lock.withLock { () -> Bool in
            if done { return false }
            done = true
            return true
        }
        if first { task.setTaskCompleted(success: success) }
    }
}
