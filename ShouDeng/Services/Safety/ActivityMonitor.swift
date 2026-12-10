import Foundation
import CoreMotion

// MARK: - Activity monitor ("the person did something")
//
// The phone being alive (heartbeats) is not the same as the person doing something.
// This works out when the person last did something, from what the phone already
// keeps — no GPS, nothing extra running:
//   - steps:  CMPedometer history (the phone keeps 7 days), the latest time with at
//             least `stepThreshold` steps after it;
//   - motion: CMMotionActivityManager history, the end of the latest walking /
//             running / cycling / driving stretch (medium or high confidence);
//   - app:    the app came to the front or was left (`noteAppUse()`).
// A move of 200 m and a check-in are counted by the server from the location report
// and POST /v1/checkin; they are not repeated here.
//
// Only the time and its kind leave the phone (with the heartbeat: `lastActiveAt`,
// `activitySource`); never step counts or motion history.
// docs/design/inactivity-alert.md §3, docs/design/inactivity-next-stop-api.md §1.
//
// Works when woken in the background (silent push, background refresh): the
// history queries need no running sensor. Never asks for Motion & Fitness on its
// own; only `requestAuthorization()` does (the UI calls it). Does nothing in
// Explore Mode.

enum PersonActivitySource: String, Codable, CaseIterable {
    case steps, motion, app, move, checkin

    /// Sensor-backed: what a "real activity only" guardian counts (a tap is not —
    /// anyone can tap the phone)
    var isReal: Bool { self == .steps || self == .motion || self == .move }
}

struct ActivityStamp: Equatable, Codable {
    let at: Date
    let source: PersonActivitySource
}

/// Device history the monitor reads. Nil = not available, not allowed, or failed.
protocol PersonActivityReader: AnyObject {
    func steps(from: Date, to: Date) async -> Int?
    func motionSegments(from: Date, to: Date) async -> [ActivityMonitor.MotionSegment]?
}

final class ActivityMonitor: @unchecked Sendable {

    static let shared = ActivityMonitor()

    // MARK: Tuning

    /// Fewer steps than this after a time is noise (the phone picked up, jostled)
    static let stepThreshold = 10
    /// How finely the step search pins the time down
    static let stepResolution: TimeInterval = 60
    /// How far back to look when nothing newer is known
    static let lookback: TimeInterval = 24 * 3600
    /// A moving stretch still going at the end of the history counts this long after
    /// it began, not "until now": a car that stopped with the person in it can stay
    /// "automotive" for a long time, and claiming activity that didn't happen would
    /// delay an alert.
    static let ongoingMotionCredit: TimeInterval = 15 * 60
    /// A stored time this far ahead of the clock means the clock was moved back: it is
    /// not trusted (closer than this, it is taken as now).
    static let futureTolerance: TimeInterval = 5 * 60

    // MARK: State

    private let defaults: UserDefaults
    private let now: () -> Date
    private let reader: PersonActivityReader?
    private let isolated: () -> Bool
    private let lock = NSLock()

    private enum Key {
        static let latestAt = "activity.latest.at"
        static let latestSource = "activity.latest.source"
        static let realAt = "activity.real.at"
        static let realSource = "activity.real.source"
        static let realReportedAt = "activity.real.reportedAt"
    }

    /// - Parameters:
    ///   - reader: device history (nil: app use only)
    ///   - isolated: true while nothing may be read or stored (Explore Mode)
    init(defaults: UserDefaults = .standard,
         now: @escaping () -> Date = Date.init,
         reader: PersonActivityReader? = CoreMotionPersonActivityReader(),
         isolated: @escaping () -> Bool = { ExploreMode.isActive }) {
        self.defaults = defaults
        self.now = now
        self.reader = reader
        self.isolated = isolated
    }

    // MARK: Reading

    /// When the person last did something, newest of all kinds (never in the future).
    var latest: (at: Date, source: String)? {
        guard let stamp = latestStamp else { return nil }
        return (stamp.at, stamp.source.rawValue)
    }

    var latestStamp: ActivityStamp? {
        guard !isolated() else { return nil }
        return lock.withLock { Self.trusted(load(Key.latestAt, Key.latestSource), now: now()) }
    }

    /// Newest steps / motion time
    var latestRealStamp: ActivityStamp? {
        guard !isolated() else { return nil }
        return lock.withLock { Self.trusted(load(Key.realAt, Key.realSource), now: now()) }
    }

    /// Motion & Fitness allowed and the hardware there (false on the simulator)
    var isAuthorized: Bool { CoreMotionPersonActivityReader.motionAuthorized || CoreMotionPersonActivityReader.stepsAuthorized }

    /// Not asked yet (the UI may explain and call `requestAuthorization()`)
    var needsAuthorization: Bool {
        CMMotionActivityManager.isActivityAvailable() && CMMotionActivityManager.authorizationStatus() == .notDetermined
    }

    // MARK: Updating

    /// The person used the app (came to the front, left it, tapped a notification)
    func noteAppUse() {
        record([ActivityStamp(at: now(), source: .app)])
    }

    /// Reads the device history since the newest known time and keeps anything newer.
    /// Never moves backwards, never returns a time in the future.
    @discardableResult
    func refresh() async -> (at: Date, source: String)? {
        guard !isolated() else { return nil }
        if let reader {
            let now = self.now()
            let windowStart = now.addingTimeInterval(-Self.lookback)
            var found: [ActivityStamp] = []
            // Steps after the newest real time only matter (one query when there are none)
            let stepsFrom = max(windowStart, latestRealStamp?.at ?? windowStart)
            if let at = await Self.latestStepTime(from: stepsFrom, to: now, threshold: Self.stepThreshold,
                                                  resolution: Self.stepResolution, steps: { [reader] in
                                                      await reader.steps(from: $0, to: $1)
                                                  }) {
                found.append(ActivityStamp(at: at, source: .steps))
            }
            // The whole window: a stretch that began before the newest known time may end after it
            if let segments = await reader.motionSegments(from: windowStart, to: now),
               let at = Self.latestMotionTime(segments, end: now, ongoingCredit: Self.ongoingMotionCredit) {
                found.append(ActivityStamp(at: at, source: .motion))
            }
            record(found)
        }
        return latest
    }

    /// Shows the Motion & Fitness prompt if it was never answered (a tiny query asks
    /// for it). Call from the foreground, after explaining why. True if allowed.
    func requestAuthorization() async -> Bool {
        guard !isolated() else { return false }
        return await CoreMotionPersonActivityReader.requestAuthorization()
    }

    /// Another account on this phone: start over
    func reset() {
        lock.withLock {
            for key in [Key.latestAt, Key.latestSource, Key.realAt, Key.realSource, Key.realReportedAt] {
                defaults.removeObject(forKey: key)
            }
        }
    }

    // MARK: Heartbeat payload

    /// What the next heartbeat carries. The server keeps the newest of any kind and,
    /// apart, the newest steps / motion / move (for "real activity only" guardians).
    /// One time per heartbeat, so a steps / motion time the server hasn't had yet goes
    /// first, even when app use is newer (else opening the app would hide every walk);
    /// a heartbeat from opening the app (`preferNewest`) carries the newest.
    func heartbeatPayload(preferNewest: Bool) -> ActivityStamp? {
        guard !isolated() else { return nil }
        let reported = lock.withLock { defaults.object(forKey: Key.realReportedAt) as? Double }
        return Self.choosePayload(any: latestStamp, real: latestRealStamp,
                                  realReportedAt: reported.map(Date.init(timeIntervalSince1970:)),
                                  preferNewest: preferNewest)
    }

    /// The server has it (call when the heartbeat carrying `stamp` was delivered)
    func markReported(_ stamp: ActivityStamp) {
        guard stamp.source.isReal, !isolated() else { return }
        lock.withLock {
            let previous = defaults.object(forKey: Key.realReportedAt) as? Double ?? 0
            let at = stamp.at.timeIntervalSince1970
            if at > previous { defaults.set(at, forKey: Key.realReportedAt) }
        }
    }

    // MARK: Storage

    private func record(_ candidates: [ActivityStamp]) {
        guard !candidates.isEmpty, !isolated() else { return }
        lock.withLock {
            let now = self.now()
            if let merged = Self.merged(load(Key.latestAt, Key.latestSource), with: candidates, now: now) {
                store(merged, Key.latestAt, Key.latestSource)
            }
            let real = candidates.filter(\.source.isReal)
            if !real.isEmpty, let merged = Self.merged(load(Key.realAt, Key.realSource), with: real, now: now) {
                store(merged, Key.realAt, Key.realSource)
            }
        }
    }

    private func load(_ atKey: String, _ sourceKey: String) -> ActivityStamp? {
        guard let at = defaults.object(forKey: atKey) as? Double,
              let source = defaults.string(forKey: sourceKey).flatMap(PersonActivitySource.init(rawValue:)) else {
            return nil
        }
        return ActivityStamp(at: Date(timeIntervalSince1970: at), source: source)
    }

    private func store(_ stamp: ActivityStamp, _ atKey: String, _ sourceKey: String) {
        defaults.set(stamp.at.timeIntervalSince1970, forKey: atKey)
        defaults.set(stamp.source.rawValue, forKey: sourceKey)
    }
}

// MARK: - Pure logic (unit-tested)

extension ActivityMonitor {

    /// One stretch of the motion history (it lasts until the next one begins)
    struct MotionSegment: Equatable {
        let start: Date
        /// Walking, running, cycling or driving — not stationary — with medium or high confidence
        let moving: Bool

        init(start: Date, moving: Bool) {
            self.start = start
            self.moving = moving
        }

        /// A stopped car reports automotive + stationary: not moving.
        init(_ activity: CMMotionActivity) {
            let kind = activity.walking || activity.running || activity.cycling || activity.automotive
            self.init(start: activity.startDate,
                      moving: kind && !activity.stationary && activity.confidence != .low)
        }
    }

    /// A stored time as it may be used now: one in the future within the tolerance is
    /// taken as now; further ahead (the clock was moved back) it is not trusted.
    static func trusted(_ stamp: ActivityStamp?, now: Date, tolerance: TimeInterval = ActivityMonitor.futureTolerance) -> ActivityStamp? {
        guard let stamp else { return nil }
        if stamp.at <= now { return stamp }
        if stamp.at.timeIntervalSince(now) <= tolerance { return ActivityStamp(at: now, source: stamp.source) }
        return nil
    }

    /// The newest of the stored time and the candidates. Never earlier than a trusted
    /// stored time; a candidate in the future counts as now. A tie keeps the stored one.
    static func merged(_ stored: ActivityStamp?, with candidates: [ActivityStamp], now: Date) -> ActivityStamp? {
        var best = trusted(stored, now: now)
        for candidate in candidates {
            let at = min(candidate.at, now)
            if best.map({ at > $0.at }) ?? true {
                best = ActivityStamp(at: at, source: candidate.source)
            }
        }
        return best
    }

    /// The end of the latest moving stretch: the start of the stretch after it, or —
    /// still moving at `end` — its start plus `ongoingCredit` (at most `end`).
    static func latestMotionTime(_ segments: [MotionSegment], end: Date, ongoingCredit: TimeInterval) -> Date? {
        let sorted = segments.filter { $0.start <= end }.sorted { $0.start < $1.start }
        var latest: Date?
        for (i, segment) in sorted.enumerated() where segment.moving {
            let stretchEnd = i + 1 < sorted.count
                ? sorted[i + 1].start
                : min(end, segment.start.addingTimeInterval(ongoingCredit))
            if latest.map({ stretchEnd > $0 }) ?? true { latest = stretchEnd }
        }
        return latest
    }

    /// The latest time `t` in [from, to] with at least `threshold` steps in [t, to],
    /// to within `resolution` (binary search: about a dozen queries over a day, one
    /// when there are no new steps). Nil when [from, to] has fewer steps or can't be read.
    static func latestStepTime(from: Date, to: Date, threshold: Int, resolution: TimeInterval,
                               steps: (Date, Date) async -> Int?) async -> Date? {
        guard to > from, let total = await steps(from, to), total >= threshold else { return nil }
        var low = from   // steps(low, to) >= threshold
        var high = to    // steps(high, to) < threshold
        while high.timeIntervalSince(low) > max(resolution, 1) {
            let mid = low.addingTimeInterval(high.timeIntervalSince(low) / 2)
            guard let count = await steps(mid, to) else { break }
            if count >= threshold { low = mid } else { high = mid }
        }
        return low
    }

    /// See `heartbeatPayload(preferNewest:)`
    static func choosePayload(any: ActivityStamp?, real: ActivityStamp?, realReportedAt: Date?,
                              preferNewest: Bool) -> ActivityStamp? {
        if let real, realReportedAt.map({ real.at > $0 }) ?? true, !preferNewest || any == nil {
            return real
        }
        return any ?? real
    }
}

// MARK: - CoreMotion reader

final class CoreMotionPersonActivityReader: PersonActivityReader {
    private let pedometer = CMPedometer()
    private let activityManager = CMMotionActivityManager()
    private let queue: OperationQueue = {
        let q = OperationQueue()
        q.name = "com.shoudeng.activity.monitor"
        q.maxConcurrentOperationCount = 1
        return q
    }()

    /// Only when already allowed: a query while not yet asked would show the prompt
    static var stepsAuthorized: Bool {
        CMPedometer.isStepCountingAvailable() && CMPedometer.authorizationStatus() == .authorized
    }

    static var motionAuthorized: Bool {
        CMMotionActivityManager.isActivityAvailable() && CMMotionActivityManager.authorizationStatus() == .authorized
    }

    func steps(from: Date, to: Date) async -> Int? {
        guard Self.stepsAuthorized, to > from else { return nil }
        return await withCheckedContinuation { continuation in
            pedometer.queryPedometerData(from: from, to: to) { data, error in
                continuation.resume(returning: error == nil ? data?.numberOfSteps.intValue : nil)
            }
        }
    }

    func motionSegments(from: Date, to: Date) async -> [ActivityMonitor.MotionSegment]? {
        guard Self.motionAuthorized, to > from else { return nil }
        return await withCheckedContinuation { continuation in
            activityManager.queryActivityStarting(from: from, to: to, to: queue) { activities, error in
                guard error == nil, let activities else { continuation.resume(returning: nil); return }
                continuation.resume(returning: activities.map(ActivityMonitor.MotionSegment.init))
            }
        }
    }

    /// The Motion & Fitness prompt (a one-minute query asks for it when not yet answered)
    static func requestAuthorization() async -> Bool {
        guard CMMotionActivityManager.isActivityAvailable() else { return false }
        if CMMotionActivityManager.authorizationStatus() != .notDetermined { return motionAuthorized }
        let manager = CMMotionActivityManager()
        let queue = OperationQueue()
        let end = Date()
        return await withCheckedContinuation { continuation in
            manager.queryActivityStarting(from: end.addingTimeInterval(-60), to: end, to: queue) { _, _ in
                withExtendedLifetime((manager, queue)) {
                    continuation.resume(returning: CMMotionActivityManager.authorizationStatus() == .authorized)
                }
            }
        }
    }
}
