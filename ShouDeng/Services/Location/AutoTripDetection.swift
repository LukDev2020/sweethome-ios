import Foundation
import CoreLocation
import CoreMotion

// MARK: - Activity samples
//
// CoreMotion keeps a 7-day history of activity changes even while the app is
// not running, so a ride and the moment the person got out can always be
// worked out afterwards. The source is a protocol: the simulator has no motion
// data, and tests feed scripted timelines.

struct ActivitySample: Equatable, Codable {
    enum Kind: String, Codable {
        case automotive, walking, running, cycling, stationary, unknown
    }
    /// When this activity began (it lasts until the next sample)
    let start: Date
    let kind: Kind
    /// 0 low, 1 medium, 2 high (CMMotionActivityConfidence)
    let confidence: Int

    init(start: Date, kind: Kind, confidence: Int = 2) {
        self.start = start
        self.kind = kind
        self.confidence = confidence
    }

    /// CoreMotion can set several flags at once. At a red light it reports
    /// automotive + stationary: still in the vehicle.
    init(_ activity: CMMotionActivity) {
        let kind: Kind
        if activity.automotive { kind = .automotive }
        else if activity.cycling { kind = .cycling }
        else if activity.running { kind = .running }
        else if activity.walking { kind = .walking }
        else if activity.stationary { kind = .stationary }
        else { kind = .unknown }
        self.init(start: activity.startDate, kind: kind, confidence: activity.confidence.rawValue)
    }
}

protocol ActivityHistorySource: AnyObject {
    var isAvailable: Bool { get }
    var isAuthorized: Bool { get }
    /// History between two dates (at most 7 days back), oldest first, on the main queue
    func query(from: Date, to: Date, completion: @escaping ([ActivitySample]) -> Void)
    /// Live changes while the app runs (the main queue)
    func startLive(_ handler: @escaping (ActivitySample) -> Void)
    func stopLive()
}

final class CoreMotionActivitySource: ActivityHistorySource {
    private let manager = CMMotionActivityManager()
    private let queue: OperationQueue = {
        let q = OperationQueue()
        q.name = "com.shoudeng.autotrip.activity"
        q.maxConcurrentOperationCount = 1
        return q
    }()
    private var live = false

    var isAvailable: Bool { CMMotionActivityManager.isActivityAvailable() }
    var isAuthorized: Bool { CMMotionActivityManager.authorizationStatus() == .authorized }

    func query(from: Date, to: Date, completion: @escaping ([ActivitySample]) -> Void) {
        guard isAvailable, !ExploreMode.blocks("motion") else { completion([]); return }
        let earliest = to.addingTimeInterval(-7 * 24 * 3600)
        manager.queryActivityStarting(from: max(from, earliest), to: to, to: queue) { activities, _ in
            let samples = (activities ?? []).map(ActivitySample.init)
            DispatchQueue.main.async { completion(samples) }
        }
    }

    func startLive(_ handler: @escaping (ActivitySample) -> Void) {
        guard isAvailable, !live, !ExploreMode.blocks("motion") else { return }
        live = true
        manager.startActivityUpdates(to: queue) { activity in
            guard let activity else { return }
            let sample = ActivitySample(activity)
            DispatchQueue.main.async { handler(sample) }
        }
    }

    func stopLive() {
        guard live else { return }
        live = false
        manager.stopActivityUpdates()
    }

    /// Shows the Motion & Fitness prompt (a short query asks for it)
    func requestAuthorization(_ done: @escaping (Bool) -> Void) {
        guard isAvailable else { done(false); return }
        manager.queryActivityStarting(from: Date().addingTimeInterval(-60), to: Date(), to: queue) { _, _ in
            DispatchQueue.main.async {
                done(CMMotionActivityManager.authorizationStatus() == .authorized)
            }
        }
    }
}

// MARK: - Ride detection (pure)

struct DetectedRide: Equatable {
    enum State: Equatable {
        /// Still in the vehicle (the latest activity is automotive)
        case ongoing
        /// The vehicle stopped, but no walking yet: wait
        case pending
        /// Done: the exit time is known (or given up waiting)
        case final
    }
    let start: Date
    /// Last moment seen in the vehicle
    let end: Date
    /// When the person got out (nil while ongoing / pending)
    let exitTime: Date?
    let confidence: ExitConfidence
    let state: State
}

enum RideDetector {
    struct Config: Equatable {
        /// Stops at lights / in traffic shorter than this stay inside the ride
        var maxGap: TimeInterval = 180
        var minRideDuration: TimeInterval = 120
        /// Walking must start within this time after the vehicle stops
        var exitWindow: TimeInterval = 600
        /// ...and last at least this long (not a shuffle in the seat)
        var minWalk: TimeInterval = 20
        /// No walking this long after the stop: finalize with low confidence
        var pendingTimeout: TimeInterval = 1800
        /// Start and exit closer than this: not a ride (car park, sitting in a car)
        var minDisplacement: CLLocationDistance = 500
    }

    struct Interval: Equatable {
        let kind: ActivitySample.Kind
        let start: Date
        let end: Date
        var duration: TimeInterval { end.timeIntervalSince(start) }
    }

    /// Samples → contiguous intervals (low confidence dropped, repeats merged).
    /// The last interval runs until `now`.
    static func intervals(_ samples: [ActivitySample], now: Date) -> [Interval] {
        let usable = samples.filter { $0.confidence >= 1 && $0.start <= now }.sorted { $0.start < $1.start }
        var merged: [ActivitySample] = []
        for s in usable where merged.last?.kind != s.kind { merged.append(s) }
        return merged.enumerated().map { i, s in
            Interval(kind: s.kind, start: s.start, end: i + 1 < merged.count ? merged[i + 1].start : now)
        }
    }

    static func detect(_ samples: [ActivitySample], now: Date, config: Config = Config()) -> [DetectedRide] {
        let ivs = intervals(samples, now: now)
        var rides: [DetectedRide] = []
        var i = 0
        while i < ivs.count {
            guard ivs[i].kind == .automotive else { i += 1; continue }
            let rideStart = ivs[i].start
            var lastAuto = i
            var j = i + 1
            // Extend over short stops followed by more driving
            while j < ivs.count {
                let iv = ivs[j]
                if iv.kind == .automotive { lastAuto = j; j += 1; continue }
                if (iv.kind == .stationary || iv.kind == .unknown), iv.duration <= config.maxGap,
                   j + 1 < ivs.count, ivs[j + 1].kind == .automotive {
                    j += 1; continue
                }
                break
            }
            let rideEnd = ivs[lastAuto].end
            let ongoing = lastAuto == ivs.count - 1
            defer { i = lastAuto + 1 }
            if ongoing {
                rides.append(DetectedRide(start: rideStart, end: rideEnd, exitTime: nil, confidence: .high, state: .ongoing))
                continue
            }
            guard rideEnd.timeIntervalSince(rideStart) >= config.minRideDuration else { continue }

            // The first real walk (or ride on a bike) after the vehicle stops
            var exitTime: Date?
            var k = lastAuto + 1
            while k < ivs.count {
                let iv = ivs[k]
                if iv.start.timeIntervalSince(rideEnd) > config.exitWindow || iv.kind == .automotive { break }
                if [.walking, .running, .cycling].contains(iv.kind) {
                    let isLast = k == ivs.count - 1
                    if iv.duration >= config.minWalk { exitTime = iv.start; break }
                    if isLast { break } // still too short: wait for more
                }
                k += 1
            }
            if let exitTime {
                rides.append(DetectedRide(start: rideStart, end: rideEnd, exitTime: exitTime, confidence: .high, state: .final))
            } else if now.timeIntervalSince(rideEnd) < config.pendingTimeout {
                rides.append(DetectedRide(start: rideStart, end: rideEnd, exitTime: nil, confidence: .low, state: .pending))
            } else {
                rides.append(DetectedRide(start: rideStart, end: rideEnd, exitTime: rideEnd, confidence: .low, state: .final))
            }
        }
        return rides
    }
}

// MARK: - Where the person got out (pure)

struct LocationFix: Codable, Equatable {
    let latitude: Double
    let longitude: Double
    let accuracy: Double
    let speed: Double?
    let altitude: Double?
    let timestamp: Date

    init(latitude: Double, longitude: Double, accuracy: Double, speed: Double? = nil,
         altitude: Double? = nil, timestamp: Date) {
        self.latitude = latitude; self.longitude = longitude; self.accuracy = accuracy
        self.speed = speed; self.altitude = altitude; self.timestamp = timestamp
    }

    init(_ l: CLLocation) {
        self.init(latitude: l.coordinate.latitude, longitude: l.coordinate.longitude,
                  accuracy: l.horizontalAccuracy, speed: l.speed >= 0 ? l.speed : nil,
                  altitude: l.verticalAccuracy >= 0 ? l.altitude : nil, timestamp: l.timestamp)
    }

    var location: CLLocation { CLLocation(latitude: latitude, longitude: longitude) }

    func distance(to other: LocationFix) -> CLLocationDistance { location.distance(from: other.location) }

    var tripPoint: TripPoint {
        TripPoint(latitude: latitude, longitude: longitude, accuracy: accuracy, altitude: altitude,
                  speed: speed, timestamp: timestamp, activityType: nil)
    }
}

enum VehicleExitLocator {
    /// The fix that best marks where the person got out, and how much to trust it.
    /// Prefers a slow, accurate fix around the stop; then the first steps; then
    /// whatever is nearest in time (a significant-change fix, when the app slept).
    static func locate(exitTime: Date, rideEnd: Date, fixes: [LocationFix]) -> (fix: LocationFix, precision: ExitPrecision)? {
        let lo = rideEnd.addingTimeInterval(-30)
        let hi = exitTime.addingTimeInterval(30)
        let stopped = fixes.filter {
            $0.timestamp >= lo && $0.timestamp <= hi && $0.accuracy >= 0 && $0.accuracy <= 30 && ($0.speed ?? 0) < 2
        }
        if let best = stopped.min(by: { abs($0.timestamp.timeIntervalSince(exitTime)) < abs($1.timestamp.timeIntervalSince(exitTime)) }) {
            return (best, .precise)
        }
        let firstSteps = fixes.filter {
            $0.timestamp >= exitTime && $0.timestamp <= exitTime.addingTimeInterval(120) && $0.accuracy >= 0 && $0.accuracy <= 30
        }.min { $0.timestamp < $1.timestamp }
        if let firstSteps { return (firstSteps, .precise) }

        let near = fixes.filter { $0.accuracy >= 0 && abs($0.timestamp.timeIntervalSince(exitTime)) <= 1800 }
        guard let nearest = near.min(by: { score($0, exitTime) < score($1, exitTime) }) else { return nil }
        let gap = abs(nearest.timestamp.timeIntervalSince(exitTime))
        return (nearest, ExitPrecision.from(accuracy: nearest.accuracy, timeGap: gap))
    }

    /// Time gap plus inaccuracy (a 1 km fix one minute away loses to a 20 m fix three minutes away)
    private static func score(_ f: LocationFix, _ t: Date) -> Double {
        abs(f.timestamp.timeIntervalSince(t)) + f.accuracy * 0.5
    }

    /// Best fix near a time (the ride's start)
    static func nearest(to time: Date, in fixes: [LocationFix], within: TimeInterval = 600) -> LocationFix? {
        fixes.filter { $0.accuracy >= 0 && abs($0.timestamp.timeIntervalSince(time)) <= within }
            .min { score($0, time) < score($1, time) }
    }
}

// MARK: - Line simplification

enum RouteSimplifier {
    /// Douglas–Peucker with a growing tolerance until the line fits `maxPoints`
    static func simplify(_ points: [TripPoint], maxPoints: Int, tolerance: Double = 10) -> [TripPoint] {
        guard points.count > maxPoints, maxPoints >= 2 else { return points }
        var tol = tolerance
        var out = points
        repeat {
            out = dp(points, tol)
            tol *= 1.6
        } while out.count > maxPoints
        return out
    }

    private static func dp(_ pts: [TripPoint], _ tol: Double) -> [TripPoint] {
        guard pts.count > 2 else { return pts }
        var keep = [Bool](repeating: false, count: pts.count)
        keep[0] = true; keep[pts.count - 1] = true
        var stack = [(0, pts.count - 1)]
        while let (a, b) = stack.popLast() {
            guard b > a + 1 else { continue }
            var maxD = 0.0, idx = a
            for i in (a + 1)..<b {
                let d = perpendicular(pts[i], pts[a], pts[b])
                if d > maxD { maxD = d; idx = i }
            }
            if maxD > tol { keep[idx] = true; stack.append((a, idx)); stack.append((idx, b)) }
        }
        return pts.enumerated().filter { keep[$0.offset] }.map(\.element)
    }

    /// Metres from p to the segment a–b (local flat projection; fine at street scale)
    private static func perpendicular(_ p: TripPoint, _ a: TripPoint, _ b: TripPoint) -> Double {
        let k = 111_320.0
        let cosLat = cos(a.latitude * .pi / 180)
        let ax = a.longitude * k * cosLat, ay = a.latitude * k
        let bx = b.longitude * k * cosLat, by = b.latitude * k
        let px = p.longitude * k * cosLat, py = p.latitude * k
        let dx = bx - ax, dy = by - ay
        let len2 = dx * dx + dy * dy
        guard len2 > 0 else { return hypot(px - ax, py - ay) }
        let t = max(0, min(1, ((px - ax) * dx + (py - ay) * dy) / len2))
        return hypot(px - (ax + t * dx), py - (ay + t * dy))
    }
}
