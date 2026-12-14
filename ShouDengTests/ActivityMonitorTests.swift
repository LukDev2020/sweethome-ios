import XCTest
@testable import ShouDeng

/// "The person did something" (inactivity alert P1): the last-activity logic of
/// ActivityMonitor (latest of, never backwards, never in the future, the step search,
/// the motion stretches, which time a heartbeat carries) and the heartbeat throttle
/// (location-driven heartbeats apart from the others). docs/design/inactivity-alert.md §3.
final class ActivityMonitorTests: XCTestCase {

    private let t0 = Date(timeIntervalSince1970: 1_800_000_000)
    private func at(_ minutes: Double) -> Date { t0.addingTimeInterval(minutes * 60) }
    private func stamp(_ minutes: Double, _ source: PersonActivitySource) -> ActivityStamp {
        ActivityStamp(at: at(minutes), source: source)
    }

    // MARK: - Latest of / never backwards / never future

    func testMergedTakesTheNewest() {
        let merged = ActivityMonitor.merged(stamp(10, .app), with: [stamp(5, .steps), stamp(20, .motion), stamp(15, .steps)], now: at(60))
        XCTAssertEqual(merged, stamp(20, .motion))
    }

    func testMergedNeverMovesBackwards() {
        XCTAssertEqual(ActivityMonitor.merged(stamp(30, .steps), with: [stamp(10, .app)], now: at(60)), stamp(30, .steps))
        XCTAssertEqual(ActivityMonitor.merged(stamp(30, .steps), with: [], now: at(60)), stamp(30, .steps))
    }

    func testMergedTieKeepsStored() {
        XCTAssertEqual(ActivityMonitor.merged(stamp(30, .steps), with: [stamp(30, .app)], now: at(60)), stamp(30, .steps))
    }

    func testMergedCandidateInTheFutureCountsAsNow() {
        XCTAssertEqual(ActivityMonitor.merged(nil, with: [stamp(90, .motion)], now: at(60)), stamp(60, .motion))
    }

    func testStoredSlightlyAheadIsTakenAsNow() {
        // Within the tolerance (clock adjusted a little): now, not the future
        let merged = ActivityMonitor.merged(stamp(62, .app), with: [], now: at(60))
        XCTAssertEqual(merged, stamp(60, .app))
    }

    func testStoredFarAheadIsNotTrusted() {
        // The clock was moved back a day: the stored time must not hide real silence
        XCTAssertNil(ActivityMonitor.trusted(stamp(60 * 24, .app), now: at(60)))
        XCTAssertEqual(ActivityMonitor.merged(stamp(60 * 24, .app), with: [stamp(10, .steps)], now: at(60)), stamp(10, .steps))
    }

    // MARK: - Motion stretches

    func testMotionEndIsTheStartOfTheNextStretch() {
        let segments: [ActivityMonitor.MotionSegment] = [
            .init(start: at(0), moving: false),
            .init(start: at(10), moving: true),    // walk 10–25
            .init(start: at(25), moving: false),
            .init(start: at(40), moving: true),    // ride 40–70
            .init(start: at(70), moving: false),
        ]
        XCTAssertEqual(ActivityMonitor.latestMotionTime(segments, end: at(300), ongoingCredit: 15 * 60), at(70))
    }

    func testMotionUnsortedInputAndStationaryOnly() {
        let segments: [ActivityMonitor.MotionSegment] = [
            .init(start: at(25), moving: false),
            .init(start: at(10), moving: true),
        ]
        XCTAssertEqual(ActivityMonitor.latestMotionTime(segments, end: at(300), ongoingCredit: 900), at(25))
        XCTAssertNil(ActivityMonitor.latestMotionTime([.init(start: at(0), moving: false)], end: at(300), ongoingCredit: 900))
        XCTAssertNil(ActivityMonitor.latestMotionTime([], end: at(300), ongoingCredit: 900))
    }

    func testOngoingStretchIsCreditedOnlyBriefly() {
        // Still "driving" at the end of the history (a car stopped with the person in it):
        // not "active until now"
        let segments: [ActivityMonitor.MotionSegment] = [.init(start: at(0), moving: false), .init(start: at(100), moving: true)]
        XCTAssertEqual(ActivityMonitor.latestMotionTime(segments, end: at(300), ongoingCredit: 15 * 60), at(115))
        // ... and never past the end
        XCTAssertEqual(ActivityMonitor.latestMotionTime(segments, end: at(105), ongoingCredit: 15 * 60), at(105))
    }

    func testMotionAfterTheEndIsIgnored() {
        let segments: [ActivityMonitor.MotionSegment] = [.init(start: at(400), moving: true)]
        XCTAssertNil(ActivityMonitor.latestMotionTime(segments, end: at(300), ongoingCredit: 900))
    }

    // MARK: - Step search

    /// Steps at the given times; [from, to] counts those inside
    private final class StepTimeline {
        var times: [Date]
        var queries = 0
        var fails = false
        init(_ times: [Date]) { self.times = times }
        func count(_ from: Date, _ to: Date) -> Int? {
            queries += 1
            if fails { return nil }
            return times.filter { $0 >= from && $0 <= to }.count
        }
    }

    private func walk(startingAt minute: Double, steps: Int) -> [Date] {
        (0..<steps).map { at(minute).addingTimeInterval(Double($0)) }   // one a second
    }

    func testStepSearchFindsTheLastWalkWithinResolution() async {
        let timeline = StepTimeline(walk(startingAt: 9 * 60, steps: 60))  // 09:00:00–09:00:59
        let found = await ActivityMonitor.latestStepTime(from: at(0), to: at(12 * 60), threshold: 10, resolution: 60,
                                                         steps: { timeline.count($0, $1) })
        // The 10th-last step is at 09:00:50
        let tenthLast = at(9 * 60).addingTimeInterval(50)
        XCTAssertNotNil(found)
        XCTAssertLessThanOrEqual(found!, tenthLast)
        XCTAssertGreaterThan(found!, tenthLast.addingTimeInterval(-60))
        XCTAssertLessThanOrEqual(timeline.queries, 14, "a binary search, not a scan")
    }

    func testStepSearchIgnoresAFewStraySteps() async {
        // A walk at 08:00, then 3 steps at 11:00 (phone picked up): still about 08:00
        let timeline = StepTimeline(walk(startingAt: 8 * 60, steps: 100) + walk(startingAt: 11 * 60, steps: 3))
        let found = await ActivityMonitor.latestStepTime(from: at(0), to: at(12 * 60), threshold: 10, resolution: 60,
                                                         steps: { timeline.count($0, $1) })
        XCTAssertNotNil(found)
        XCTAssertLessThan(found!, at(8 * 60 + 5))
        XCTAssertGreaterThan(found!, at(8 * 60 - 1))
    }

    func testStepSearchNothingNewIsOneQuery() async {
        let timeline = StepTimeline(walk(startingAt: 9 * 60, steps: 5))
        let found = await ActivityMonitor.latestStepTime(from: at(0), to: at(12 * 60), threshold: 10, resolution: 60,
                                                         steps: { timeline.count($0, $1) })
        XCTAssertNil(found)
        XCTAssertEqual(timeline.queries, 1)
    }

    func testStepSearchUnreadableOrEmptyWindow() async {
        let timeline = StepTimeline(walk(startingAt: 9 * 60, steps: 100))
        timeline.fails = true
        let unreadable = await ActivityMonitor.latestStepTime(from: at(0), to: at(600), threshold: 10, resolution: 60,
                                                              steps: { timeline.count($0, $1) })
        XCTAssertNil(unreadable)
        timeline.fails = false
        let empty = await ActivityMonitor.latestStepTime(from: at(600), to: at(600), threshold: 10, resolution: 60,
                                                         steps: { timeline.count($0, $1) })
        XCTAssertNil(empty)
    }

    // MARK: - Heartbeat payload

    func testPayloadSendsAnUnreportedRealTimeFirst() {
        let any = stamp(60, .app), real = stamp(30, .steps)
        XCTAssertEqual(ActivityMonitor.choosePayload(any: any, real: real, realReportedAt: nil, preferNewest: false), real)
        XCTAssertEqual(ActivityMonitor.choosePayload(any: any, real: real, realReportedAt: at(20), preferNewest: false), real)
        // The server has it: the newest
        XCTAssertEqual(ActivityMonitor.choosePayload(any: any, real: real, realReportedAt: at(30), preferNewest: false), any)
        // Opening the app: the newest right away
        XCTAssertEqual(ActivityMonitor.choosePayload(any: any, real: real, realReportedAt: nil, preferNewest: true), any)
        XCTAssertNil(ActivityMonitor.choosePayload(any: nil, real: nil, realReportedAt: nil, preferNewest: false))
    }

    // MARK: - Monitor (fake device history)

    private final class FakeReader: PersonActivityReader {
        var stepTimes: [Date] = []
        var segments: [ActivityMonitor.MotionSegment]?
        func steps(from: Date, to: Date) async -> Int? { stepTimes.filter { $0 >= from && $0 <= to }.count }
        func motionSegments(from: Date, to: Date) async -> [ActivityMonitor.MotionSegment]? {
            segments?.filter { $0.start >= from && $0.start <= to }
        }
    }

    private final class Clock { var now: Date; init(_ now: Date) { self.now = now } }

    private var suiteName = ""
    private var defaults: UserDefaults!

    override func setUp() {
        super.setUp()
        suiteName = "activity-\(UUID().uuidString)"
        defaults = UserDefaults(suiteName: suiteName)
    }

    override func tearDown() {
        defaults.removePersistentDomain(forName: suiteName)
        super.tearDown()
    }

    func testRefreshFindsStepsAndMotionAndKeepsTheNewest() async {
        let clock = Clock(at(12 * 60))
        let reader = FakeReader()
        reader.stepTimes = walk(startingAt: 9 * 60, steps: 200)
        reader.segments = [.init(start: at(9 * 60), moving: true), .init(start: at(10 * 60), moving: false)]
        let monitor = ActivityMonitor(defaults: defaults, now: { clock.now }, reader: reader, isolated: { false })

        let first = await monitor.refresh()
        XCTAssertEqual(first?.source, "motion")
        XCTAssertEqual(first?.at, at(10 * 60))
        XCTAssertEqual(monitor.latestRealStamp?.source, .motion)

        // Later, the motion history has aged out of the window: the stored time stays
        clock.now = at(40 * 60)
        reader.segments = []
        reader.stepTimes = []
        let later = await monitor.refresh()
        XCTAssertEqual(later?.at, at(10 * 60), "never backwards")
    }

    func testAppUseAndClockMovedBack() async {
        let clock = Clock(at(100))
        let monitor = ActivityMonitor(defaults: defaults, now: { clock.now }, reader: nil, isolated: { false })
        XCTAssertNil(monitor.latest)
        monitor.noteAppUse()
        XCTAssertEqual(monitor.latest?.at, at(100))
        XCTAssertEqual(monitor.latest?.source, "app")
        XCTAssertNil(monitor.latestRealStamp, "app use is not real activity")

        // Clock moved back by a day: the stored time is not returned as a future time
        clock.now = at(100 - 24 * 60)
        XCTAssertNil(monitor.latest)
        monitor.noteAppUse()
        XCTAssertEqual(monitor.latest?.at, at(100 - 24 * 60))
        // Never in the future
        clock.now = at(200)
        XCTAssertLessThanOrEqual(monitor.latest!.at, clock.now)
    }

    func testPayloadAndMarkReported() async {
        let clock = Clock(at(12 * 60))
        let reader = FakeReader()
        reader.segments = [.init(start: at(9 * 60), moving: true), .init(start: at(10 * 60), moving: false)]
        let monitor = ActivityMonitor(defaults: defaults, now: { clock.now }, reader: reader, isolated: { false })
        await monitor.refresh()
        monitor.noteAppUse()                                    // app at 12:00, motion at 10:00

        let first = monitor.heartbeatPayload(preferNewest: false)
        XCTAssertEqual(first, stamp(10 * 60, .motion), "the walk goes first")
        monitor.markReported(first!)
        XCTAssertEqual(monitor.heartbeatPayload(preferNewest: false), stamp(12 * 60, .app))
        XCTAssertEqual(monitor.heartbeatPayload(preferNewest: true), stamp(12 * 60, .app))
    }

    func testIsolatedReadsAndStoresNothing() async {
        let reader = FakeReader()
        reader.segments = [.init(start: at(9 * 60), moving: true), .init(start: at(10 * 60), moving: false)]
        var isolated = true
        let monitor = ActivityMonitor(defaults: defaults, now: { self.at(12 * 60) }, reader: reader, isolated: { isolated })
        monitor.noteAppUse()
        let refreshed = await monitor.refresh()
        XCTAssertNil(refreshed)
        XCTAssertNil(monitor.heartbeatPayload(preferNewest: false))
        isolated = false
        XCTAssertNil(monitor.latest, "nothing was stored while isolated")
    }

    // MARK: - Heartbeat throttle

    func testRideDoesNotStarveHeartbeats() {
        var throttle = HeartbeatThrottle()
        // A location report every minute for an hour
        var locationBeats: [Date] = []
        for minute in 0..<60 where throttle.allow(.significantLocation, at: at(Double(minute))) {
            locationBeats.append(at(Double(minute)))
        }
        XCTAssertEqual(locationBeats.count, 6, "one per 10 minutes")
        // The gap between heartbeats is never more than 10 minutes
        for (a, b) in zip(locationBeats, locationBeats.dropFirst()) {
            XCTAssertLessThanOrEqual(b.timeIntervalSince(a), 10 * 60)
        }
        // App / push heartbeats are still free
        XCTAssertTrue(throttle.allow(.appForeground, at: at(30)))
        XCTAssertTrue(throttle.allow(.silentPush, at: at(45)))
    }

    func testLocationAndOtherAreCountedApart() {
        var throttle = HeartbeatThrottle()
        XCTAssertTrue(throttle.allow(.appForeground, at: at(0)))
        XCTAssertTrue(throttle.allow(.significantLocation, at: at(0.1)), "an app beat doesn't hold back a location beat")
        XCTAssertFalse(throttle.allow(.significantLocation, at: at(5)))
        XCTAssertFalse(throttle.allow(.silentPush, at: at(0.5)), "other beats: a minute apart")
        XCTAssertTrue(throttle.allow(.silentPush, at: at(1.5)))
        XCTAssertTrue(throttle.allow(.significantLocation, at: at(10.1)))
    }

    func testOtherBeatsHourlyCapIsRolling() {
        var throttle = HeartbeatThrottle()
        for minute in 0..<12 { XCTAssertTrue(throttle.allow(.pushReceipt, at: at(Double(minute * 2)))) }
        XCTAssertFalse(throttle.allow(.pushReceipt, at: at(30)), "12 in the hour")
        XCTAssertTrue(throttle.allow(.significantLocation, at: at(30)), "location has its own budget")
        XCTAssertTrue(throttle.allow(.pushReceipt, at: at(60)), "the first one has left the hour")
    }

    func testThrottleClockMovedBack() {
        var throttle = HeartbeatThrottle()
        XCTAssertTrue(throttle.allow(.significantLocation, at: at(100)))
        XCTAssertTrue(throttle.allow(.significantLocation, at: at(50)), "clock moved back: not blocked")
        XCTAssertTrue(throttle.allow(.appForeground, at: at(100)))
        XCTAssertTrue(throttle.allow(.appForeground, at: at(50)))
    }

    func testServiceUsesTheInjectedClock() {
        let clock = Clock(at(0))
        let service = HeartbeatService(now: { clock.now }, activityMonitor: nil)
        service.userId = "mom"
        var sent: [HeartbeatSignal] = []
        service.onHeartbeat = { sent.append($0) }
        let fix = Location(latitude: 45.5, longitude: -73.6, accuracy: 10, altitude: nil, speed: nil,
                           timestamp: at(0), address: nil, isInSafeZone: nil, safeZoneName: nil)
        for minute in 0..<25 {
            clock.now = at(Double(minute))
            service.significantLocationChanged(location: fix)
        }
        XCTAssertEqual(sent.map(\.timestamp), [at(0), at(10), at(20)])
        clock.now = at(25)
        service.appDidBecomeActive()
        XCTAssertEqual(sent.last?.source, .appForeground)
        XCTAssertNil(service.makeBeat(source: .silentPush), "a minute after the app beat")
    }

    /// The app opens before the saved session is back: no beat without an account (the
    /// server answers 400 and the app-open slot was used up); it goes once there is one.
    func testBeatWaitsForTheAccount() {
        let clock = Clock(at(0))
        let service = HeartbeatService(now: { clock.now }, activityMonitor: nil)
        var sent: [HeartbeatSignal] = []
        service.onHeartbeat = { sent.append($0) }
        service.appDidBecomeActive()
        service.silentPushReceived()
        XCTAssertTrue(sent.isEmpty, "nothing without an account")
        XCTAssertNil(service.makeBeat(source: .silentPush))
        service.userId = "mom"
        XCTAssertEqual(sent.map(\.source), [.appForeground], "the first one held, sent once signed in")
        XCTAssertEqual(sent.first?.userId, "mom")
        service.userId = "mom"
        XCTAssertEqual(sent.count, 1, "held only once")
    }

    // MARK: - Request body

    func testBodyCarriesActivityOnlyWhenKnown() throws {
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .iso8601
        let request = HeartbeatRequest(userId: "mom", timestamp: t0, source: .silentPush, batteryLevel: 0.5,
                                       batteryState: .unplugged, latitude: nil, longitude: nil, accuracy: nil)

        let with = try JSONSerialization.jsonObject(with: encoder.encode(
            HeartbeatActivityBody(request, activity: stamp(-30, .steps)))) as? [String: Any]
        XCTAssertEqual(with?["userId"] as? String, "mom")
        XCTAssertEqual(with?["source"] as? String, "silentPush")
        XCTAssertEqual(with?["activitySource"] as? String, "steps")
        let iso = ISO8601DateFormatter()
        XCTAssertEqual((with?["lastActiveAt"] as? String).flatMap(iso.date(from:)), at(-30))

        let without = try JSONSerialization.jsonObject(with: encoder.encode(
            HeartbeatActivityBody(request, activity: nil))) as? [String: Any]
        XCTAssertNil(without?["lastActiveAt"])
        XCTAssertNil(without?["activitySource"])
        XCTAssertEqual(without?["userId"] as? String, "mom")
    }
}
