import XCTest
import Combine
@testable import ShouDeng

/// High-concurrency hardening of the client (audit 2026-12-05, section F): backoff with
/// jitter, Retry-After, the offline queue's coalescing / cap / expiry / in-flight
/// marking, the circuit breaker (SOS and auth bypass it), live-trip `since` merging,
/// crew ETag, proactive token refresh, and the spread reminder times.
final class ConcurrencyHardeningTests: XCTestCase {

    private var queue: OfflineQueue!
    private var client: APIClient!
    private var defaults: UserDefaults!
    private var suiteName = ""
    private var owner: String? = "mom"

    override func setUp() {
        super.setUp()
        StubURLProtocol.reset()
        suiteName = "concurrency-\(UUID().uuidString)"
        defaults = UserDefaults(suiteName: suiteName)
        queue = OfflineQueue(fileURL: nil)
        client = makeClient()
    }

    override func tearDown() {
        client?.resetResilienceState()
        client = nil
        StubURLProtocol.reset()
        defaults.removePersistentDomain(forName: suiteName)
        super.tearDown()
    }

    private func makeClient(maxRetries: Int = 1, breaker: CircuitBreaker = CircuitBreaker(),
                            flushBackoff: FlushBackoff? = nil) -> APIClient {
        let c = APIClient(config: .init(baseURL: "https://api.test", maxRetries: maxRetries, sosTimeoutInterval: 4),
                          offlineQueue: queue, sessionConfiguration: StubURLProtocol.session(),
                          defaults: defaults, breaker: breaker, flushBackoff: flushBackoff)
        c.currentOwnerId = { [unowned self] in self.owner }
        return c
    }

    private func json(_ s: String) -> Data { Data(s.utf8) }
    private func paths() -> [String] { StubURLProtocol.recorded.map(\.path) }
    private func count(_ path: String) -> Int { StubURLProtocol.recorded.filter { $0.path == path }.count }

    private func item(_ path: String, _ body: String = "{}", ageSeconds: TimeInterval = 0,
                      owner: String? = "mom", duringSOS: Bool = false) -> OfflineQueue.Item {
        .init(method: "POST", path: path, body: json(body), ownerId: owner,
              createdAt: Date().addingTimeInterval(-ageSeconds), duringSOS: duringSOS)
    }

    private func location(_ n: Int, ageSeconds: TimeInterval = 0, duringSOS: Bool = false) -> OfflineQueue.Item {
        item("/v1/location/report", #"{"userId":"mom","latitude":1,"longitude":\#(n)}"#,
             ageSeconds: ageSeconds, duringSOS: duringSOS)
    }

    private func longitudes(_ body: Data?) -> [Int] {
        guard let body, let object = try? JSONSerialization.jsonObject(with: body) as? [String: Any] else { return [] }
        if let reports = object["reports"] as? [[String: Any]] { return reports.compactMap { $0["longitude"] as? Int } }
        return (object["longitude"] as? Int).map { [$0] } ?? []
    }

    private func trigger(_ clientId: String) -> SOSTriggerRequest {
        SOSTriggerRequest(protectedPersonId: "mom", triggerMethod: .longPress, latitude: nil, longitude: nil,
                          batteryLevel: 0.5, clientSOSId: clientId, clientTriggeredAt: Date())
    }

    private struct OK: Decodable { let ok: Bool }
    private struct Body: Encodable { var n = 1 }

    /// Polls the condition (returns as soon as it holds); the generous timeout only
    /// matters on a starved CI machine or when it never holds.
    private func waitUntil(_ condition: @escaping () -> Bool, timeout: TimeInterval = 30,
                           file: StaticString = #filePath, line: UInt = #line) async {
        let end = Date().addingTimeInterval(timeout)
        while !condition() && Date() < end { try? await Task.sleep(nanoseconds: 20_000_000) }
        XCTAssertTrue(condition(), "condition not met within \(Int(timeout)) s", file: file, line: line)
    }

    // MARK: - Backoff and jitter

    func testFullJitterStaysWithinZeroAndTheCappedExponential() {
        for attempt in 0...12 {
            let ceiling = min(300, 2 * pow(2, Double(attempt)))
            XCTAssertEqual(Backoff.fullJitter(attempt: attempt, base: 2, cap: 300, random: { $0.upperBound }), ceiling)
            XCTAssertEqual(Backoff.fullJitter(attempt: attempt, base: 2, cap: 300, random: { $0.lowerBound }), 0)
            for _ in 0..<200 {
                let d = Backoff.fullJitter(attempt: attempt, base: 2, cap: 300)
                XCTAssertGreaterThanOrEqual(d, 0)
                XCTAssertLessThanOrEqual(d, ceiling)
            }
        }
        XCTAssertEqual(Backoff.ceiling(attempt: 100, base: 2, cap: 300), 300, "no overflow on a long streak")
    }

    func testEqualJitterNeverRetriesAtOnce() {
        for attempt in 0...5 {
            let d = Backoff.ceiling(attempt: attempt, base: 1, cap: 8)
            for _ in 0..<200 {
                let w = Backoff.equalJitter(attempt: attempt, base: 1, cap: 8)
                XCTAssertGreaterThanOrEqual(w, d / 2)
                XCTAssertLessThanOrEqual(w, d)
            }
        }
    }

    func testRetryAfterIsReadAsSecondsOrHTTPDate() {
        let now = Date(timeIntervalSince1970: 1_700_000_000)
        XCTAssertEqual(Backoff.retryAfter(header: "120", now: now), 120)
        XCTAssertEqual(Backoff.retryAfter(header: " 5 ", now: now), 5)
        XCTAssertEqual(Backoff.retryAfter(header: "-3", now: now), 0)
        XCTAssertNil(Backoff.retryAfter(header: "soon", now: now))
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.timeZone = TimeZone(identifier: "GMT")
        f.dateFormat = "EEE, dd MMM yyyy HH:mm:ss zzz"
        let date = f.string(from: now.addingTimeInterval(90))
        XCTAssertEqual(Backoff.retryAfter(header: date, now: now) ?? -1, 90, accuracy: 1)
        XCTAssertEqual(Backoff.retryAfter(header: f.string(from: now.addingTimeInterval(-90)), now: now), 0)
    }

    func testRetryAfterIsSpreadByAtMostTwentyPercent() {
        XCTAssertEqual(Backoff.spread(retryAfter: 30, random: { $0.upperBound }), 36)
        XCTAssertEqual(Backoff.spread(retryAfter: 30, random: { $0.lowerBound }), 30)
        XCTAssertEqual(Backoff.spread(retryAfter: 600, random: { $0.upperBound }), 630, "at most 30 s extra")
    }

    func testFlushBackoffGrowsCapsHonoursRetryAfterAndPersists() {
        var now = Date(timeIntervalSince1970: 1_000)
        let backoff = FlushBackoff(defaults: defaults, now: { now }, random: { $0.upperBound })
        XCTAssertFalse(backoff.isWaiting)
        XCTAssertEqual(backoff.recordFailure(retryAfter: nil), 2)    // base 2 s
        XCTAssertEqual(backoff.recordFailure(retryAfter: nil), 4)
        XCTAssertEqual(backoff.recordFailure(retryAfter: nil), 8)
        for _ in 0..<20 { backoff.recordFailure(retryAfter: nil) }
        XCTAssertEqual(backoff.recordFailure(retryAfter: nil), 300, "capped at 5 minutes")
        XCTAssertTrue(backoff.isWaiting)

        XCTAssertEqual(backoff.recordFailure(retryAfter: 120), 144, "Retry-After + up to 20%")
        XCTAssertEqual(backoff.recordFailure(retryAfter: 86_400), 3630, "an absurd Retry-After is capped at an hour")
        // Survives a relaunch (same defaults, new object)
        let relaunched = FlushBackoff(defaults: defaults, now: { now })
        XCTAssertEqual(relaunched.nextAttemptAt, now.addingTimeInterval(3630))
        now = now.addingTimeInterval(3631)
        XCTAssertFalse(relaunched.isWaiting)
        backoff.recordSuccess()
        XCTAssertNil(relaunched.nextAttemptAt)
        XCTAssertEqual(relaunched.streak, 0)
    }

    func testRetryWaitRespectsTheDeadlineAndALongRetryAfter() {
        let now = Date()
        let first = client.retryWait(attempt: 0, retryAfter: nil, startedAt: now, now: now)
        XCTAssertNotNil(first)
        XCTAssertGreaterThanOrEqual(first ?? 0, 0.5)
        XCTAssertLessThanOrEqual(first ?? 9, 1)
        XCTAssertNil(client.retryWait(attempt: 0, retryAfter: 20, startedAt: now, now: now), "longer than the request waits")
        XCTAssertNotNil(client.retryWait(attempt: 0, retryAfter: 3, startedAt: now, now: now))
        XCTAssertNil(client.retryWait(attempt: 0, retryAfter: nil, startedAt: now.addingTimeInterval(-24.9), now: now),
                     "past the overall deadline")
    }

    func testGETWaitsForRetryAfterThenRetries() async throws {
        var calls = 0
        StubURLProtocol.handler = { _ in
            calls += 1
            return calls == 1 ? (503, Data("{}".utf8)) : (200, Data(#"{"ok":true}"#.utf8))
        }
        StubURLProtocol.responseHeaders = { _ in ["Retry-After": "1"] }
        let start = Date()
        let r: OK = try await client.get("/v1/user/me")
        XCTAssertTrue(r.ok)
        XCTAssertEqual(count("/v1/user/me"), 2)
        XCTAssertGreaterThanOrEqual(Date().timeIntervalSince(start), 1, "not before the server's Retry-After")
    }

    func testGETsTimeOutAfterTenSecondsUploadsKeepTheirs() async {
        StubURLProtocol.handler = { _ in (200, Data(#"{"ok":true}"#.utf8)) }
        let _: OK? = try? await client.get("/v1/user/me")
        let _: OK? = try? await client.post("/v1/checkin", body: Body())
        XCTAssertEqual(StubURLProtocol.recorded.first { $0.method == "GET" }?.timeout, 10)
        XCTAssertNotEqual(StubURLProtocol.recorded.first { $0.method == "POST" }?.timeout, 10)
    }

    // MARK: - Offline queue flush

    func testFlushStopsAtTheFirst5xxAndBacksOffWithRetryAfter() async {
        let now = Date()
        let backoff = FlushBackoff(defaults: defaults, now: { now }, random: { $0.upperBound })
        client = makeClient(flushBackoff: backoff)
        queue.enqueue(item("/v1/places/visits"))
        queue.enqueue(item("/v1/heartbeat"))
        queue.enqueue(item("/v1/diagnostics/crash"))
        StubURLProtocol.handler = { _ in (503, Data("{}".utf8)) }
        StubURLProtocol.responseHeaders = { _ in ["Retry-After": "30"] }

        await client.flushOfflineQueue()
        XCTAssertEqual(StubURLProtocol.recorded.count, 1, "stop at the first 503 — not one request per item")
        XCTAssertEqual(queue.pendingCount, 3, "everything kept")
        XCTAssertEqual(backoff.nextAttemptAt?.timeIntervalSince(now) ?? -1, 36, accuracy: 0.001)

        // While it waits, a flush (foreground, reconnect) sends nothing non-critical
        StubURLProtocol.handler = { _ in (200, Data("{}".utf8)) }
        await client.flushOfflineQueue()
        XCTAssertEqual(StubURLProtocol.recorded.count, 1)
    }

    func testDuringBackoffOnlySOSGoesAndASuccessEndsTheBackoff() async {
        let backoff = FlushBackoff(defaults: defaults)
        client = makeClient(flushBackoff: backoff)
        backoff.recordFailure(retryAfter: 600)
        queue.enqueue(item("/v1/heartbeat"))
        queue.enqueue(item("/v1/sos/trigger", #"{"clientSOSId":"a"}"#))
        StubURLProtocol.handler = { _ in (200, Data("{}".utf8)) }

        await client.flushOfflineQueue()
        XCTAssertEqual(paths(), ["/v1/sos/trigger"], "an SOS never waits for a backoff")
        XCTAssertEqual(queue.peekAll().map(\.path), ["/v1/heartbeat"])
        XCTAssertFalse(backoff.isWaiting, "the server answered: the backoff is over")

        await client.flushOfflineQueue()
        XCTAssertEqual(paths(), ["/v1/sos/trigger", "/v1/heartbeat"])
        XCTAssertTrue(queue.peekAll().isEmpty)
    }

    func testTimeoutStopsTheFlushAndBacksOff() async {
        queue.enqueue(item("/v1/checkin"))
        queue.enqueue(item("/v1/heartbeat"))
        StubURLProtocol.handler = { _ in throw URLError(.timedOut) }
        await client.flushOfflineQueue()
        XCTAssertEqual(StubURLProtocol.recorded.count, 1)
        XCTAssertEqual(client.flushBackoff.streak, 1)
    }

    func testBeingOfflineDoesNotStartABackoff() async {
        queue.enqueue(item("/v1/checkin"))
        StubURLProtocol.handler = { _ in throw URLError(.notConnectedToInternet) }
        await client.flushOfflineQueue()
        XCTAssertFalse(client.flushBackoff.isWaiting, "reconnecting must flush at once")
    }

    func testSOSRetryLoopFlushesSafetyItemsButNotOrdinaryTelemetry() async {
        queue.enqueue(item("/v1/heartbeat"))
        let ordinary = queue.enqueue(location(2, ageSeconds: 50))
        queue.enqueue(location(3, ageSeconds: 5, duringSOS: true))
        queue.enqueue(item("/v1/checkin", #"{"c":1}"#))
        queue.enqueue(item("/v1/sos/trigger", #"{"clientSOSId":"b"}"#))
        StubURLProtocol.handler = { _ in (200, Data("{}".utf8)) }
        await client.flushOfflineQueue(scope: .criticalOnly)
        XCTAssertEqual(paths(), ["/v1/sos/trigger", "/v1/checkin", "/v1/location/report"],
                       "SOS, then other safety items, then the SOS trail")
        XCTAssertEqual(longitudes(StubURLProtocol.recorded.last?.body), [3])
        XCTAssertEqual(Set(queue.peekAll().map(\.path)), ["/v1/heartbeat", "/v1/location/report"])
        XCTAssertEqual(queue.peekAll().first { $0.isLocationReport }?.id, ordinary)
    }

    // MARK: - Coalescing, cap, expiry

    func testOnlyTheNewestHeartbeatIsKept() {
        queue.enqueue(item("/v1/heartbeat", #"{"n":1}"#))
        queue.enqueue(item("/v1/heartbeat", #"{"n":2}"#))
        queue.enqueue(item("/v1/heartbeat", #"{"n":3}"#))
        queue.enqueue(item("/v1/heartbeat", #"{"n":9}"#, owner: "dad"))
        let mine = queue.peekAll().filter { $0.ownerId == "mom" }
        XCTAssertEqual(mine.map(\.body), [json(#"{"n":3}"#)])
        XCTAssertEqual(queue.pendingCount, 2, "another account's heartbeat is its own")
    }

    func testAHeartbeatBeingSentIsNotReplacedUnderneath() {
        let first = queue.enqueueAndClaim(item("/v1/heartbeat", #"{"n":1}"#))
        XCTAssertTrue(first.claimed)
        queue.enqueue(item("/v1/heartbeat", #"{"n":2}"#))
        XCTAssertEqual(queue.pendingCount, 2)
    }

    func testOlderLocationReportsGoAsOneBatchFirstThenTheNewestOnItsOwn() async throws {
        // Enqueued out of order: the flush goes by when they were made
        for n in [3, 1, 5, 2, 4] {
            queue.enqueue(location(n, ageSeconds: Double(60 - n)))
        }
        StubURLProtocol.handler = { _ in (200, Data(#"{"success":true,"processed":4,"errors":0}"#.utf8)) }
        await client.flushOfflineQueue()

        XCTAssertEqual(paths(), ["/v1/location/batch", "/v1/location/report"],
                       "older first: the server's latest place / SOS trail / fixAt keep their order")
        XCTAssertEqual(longitudes(StubURLProtocol.recorded.first?.body), [1, 2, 3, 4])
        XCTAssertEqual(longitudes(StubURLProtocol.recorded.last?.body), [5],
                       "the newest goes to /report last (it moves the family's map)")
        XCTAssertTrue(queue.peekAll().isEmpty)
    }

    func testA503FromTheBatchKeepsEverythingAndTheNewestWaitsBehindIt() async {
        for n in 1...3 { queue.enqueue(location(n, ageSeconds: Double(60 - n))) }
        StubURLProtocol.handler = { req in
            req.url?.path == "/v1/location/batch" ? (503, Data(#"{"error":"try again"}"#.utf8)) : (200, Data("{}".utf8))
        }
        await client.flushOfflineQueue()
        XCTAssertEqual(paths(), ["/v1/location/batch"], "the newest doesn't overtake the older ones")
        XCTAssertEqual(queue.pendingCount, 3, "a 503 from the batch keeps every report")
        XCTAssertFalse(client.breaker.isOpen)
    }

    func testANewLocationReportWaitsBehindOlderQueuedOnes() async {
        queue.enqueue(location(1, ageSeconds: 120))
        queue.enqueue(location(2, ageSeconds: 60))
        StubURLProtocol.handler = { _ in (200, Data(#"{"success":true}"#.utf8)) }
        client.postQueued("/v1/location/report",
                          body: LocationReportRequest(userId: "mom", latitude: 1, longitude: 3, accuracy: 5,
                                                      altitude: nil, speed: nil, timestamp: Date(),
                                                      isInSafeZone: false, safeZoneName: nil,
                                                      activityType: nil, encryptedPayload: nil))
        await waitUntil { self.queue.pendingCount == 0 && StubURLProtocol.recorded.count >= 2 }
        XCTAssertEqual(paths(), ["/v1/location/batch", "/v1/location/report"])
        XCTAssertEqual(longitudes(StubURLProtocol.recorded.first?.body), [1, 2])
        XCTAssertEqual(StubURLProtocol.recorded.last.map { longitudes($0.body) }, [3])
    }

    // MARK: - During an SOS: every location report goes, in order

    func testSOSTimeLocationReportsBypassBreakerAndBackoffAndFlushInOrder() async {
        let breaker = CircuitBreaker(threshold: 1)
        let backoff = FlushBackoff(defaults: defaults)
        client = makeClient(breaker: breaker, flushBackoff: backoff)
        breaker.recordFailure()
        backoff.recordFailure(retryAfter: 600)
        XCTAssertTrue(breaker.isOpen)
        for n in 1...4 { queue.enqueue(location(n, ageSeconds: Double(100 - n), duringSOS: true)) }
        queue.enqueue(location(9, ageSeconds: 200))          // before the SOS: waits
        queue.enqueue(item("/v1/heartbeat"))
        StubURLProtocol.handler = { _ in (200, Data(#"{"success":true}"#.utf8)) }

        await client.flushOfflineQueue()
        XCTAssertEqual(paths(), ["/v1/location/report", "/v1/location/batch"], "during an SOS the newest goes first")
        XCTAssertEqual(longitudes(StubURLProtocol.recorded.first?.body), [4])
        XCTAssertEqual(longitudes(StubURLProtocol.recorded.last?.body), [1, 2, 3], "every older SOS-time report, in order")
        XCTAssertEqual(Set(queue.peekAll().map(\.path)), ["/v1/location/report", "/v1/heartbeat"], "ordinary ones held")
    }

    func testDuringAnSOSTheNewestPlaceGoesAtOnceEvenWhileTheBatchFails() async {
        for n in 1...3 { queue.enqueue(location(n, ageSeconds: Double(100 - n), duringSOS: true)) }
        StubURLProtocol.handler = { req in
            req.url?.path == "/v1/location/batch" ? (503, Data(#"{"error":"bigquery"}"#.utf8)) : (200, Data("{}".utf8))
        }
        client.postQueued("/v1/location/report",
                          body: LocationReportRequest(userId: "mom", latitude: 1, longitude: 9, accuracy: 5,
                                                      altitude: nil, speed: nil, timestamp: Date(),
                                                      isInSafeZone: false, safeZoneName: nil,
                                                      activityType: nil, encryptedPayload: nil),
                          duringSOS: true, onResult: nil)
        await waitUntil { StubURLProtocol.recorded.count >= 2 }
        try? await Task.sleep(nanoseconds: 200_000_000)
        XCTAssertEqual(paths(), ["/v1/location/report", "/v1/location/batch"], "the newest isn't held behind the batch")
        XCTAssertEqual(longitudes(StubURLProtocol.recorded.first?.body), [9])
        XCTAssertEqual(longitudes(StubURLProtocol.recorded.last?.body), [1, 2, 3],
                       "older points follow in order — none of them to /report after the newer one")
        XCTAssertEqual(queue.pendingCount, 3, "the 503 keeps them")

        // The batch recovers: the older points go, in order, and nothing older reaches /report
        StubURLProtocol.handler = { _ in (200, Data(#"{"success":true}"#.utf8)) }
        // The failed flush may still be winding down (slow CI machines); a flush asked for
        // meanwhile is dropped by design, so ask again until it goes.
        for _ in 0..<100 {
            await client.flushOfflineQueue()
            if StubURLProtocol.recorded.count >= 3 { break }
            try? await Task.sleep(nanoseconds: 100_000_000)
        }
        XCTAssertEqual(paths(), ["/v1/location/report", "/v1/location/batch", "/v1/location/batch"])
        XCTAssertEqual(longitudes(StubURLProtocol.recorded.last?.body), [1, 2, 3])
        XCTAssertEqual(queue.pendingCount, 0)
    }

    func testSOSTimePointsAreCappedOldestFirstNeverTheNewestOrOtherSafetyItems() {
        let now = Date()
        let points = (0..<6).map { location($0, ageSeconds: 100 - Double($0), duringSOS: true) }
        let trigger = item("/v1/sos/trigger", ageSeconds: 200)
        let checkin = item("/v1/checkin", ageSeconds: 300)
        let kept = OfflineQueue.pruned(points + [trigger, checkin], now: now, maxSOSLocationItems: 3)
        XCTAssertEqual(Set(kept.map(\.id)), Set(points.suffix(3).map(\.id) + [trigger.id, checkin.id]))
        let none = OfflineQueue.pruned(points, now: now, maxSOSLocationItems: 0)
        XCTAssertEqual(none.map(\.id), [points[5].id], "the newest SOS point is never dropped")
        XCTAssertEqual(OfflineQueue.maxSOSLocationItems, 5000)
    }

    func testAnAddIsAppendedNotAFullRewrite() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("oq-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        let url = dir.appendingPathComponent("queue.jsonl")
        let fileQueue = OfflineQueue(fileURL: url)
        func fileNumber() throws -> Int? {
            try FileManager.default.attributesOfItem(atPath: url.path)[.systemFileNumber] as? Int
        }
        fileQueue.enqueue(location(1, duringSOS: true))
        let first = try fileNumber()
        for n in 2...5 { fileQueue.enqueue(location(n, duringSOS: true)) }
        XCTAssertEqual(try fileNumber(), first, "appended in place (an atomic rewrite makes a new file)")
        XCTAssertEqual(fileQueue.peekAll().count, 5)
        XCTAssertEqual(OfflineQueue(fileURL: url).peekAll().map { longitudes($0.body) }, [[1], [2], [3], [4], [5]])

        // A torn last line (crash mid-write): the next add rewrites instead of joining it
        let handle = try FileHandle(forWritingTo: url)
        try handle.seekToEnd()
        try handle.write(contentsOf: Data(#"{"id":"torn"#.utf8))
        try handle.close()
        fileQueue.enqueue(location(6, duringSOS: true))
        XCTAssertEqual(OfflineQueue(fileURL: url).peekAll().map { longitudes($0.body) }, [[1], [2], [3], [4], [5], [6]])
    }

    func testAnSOSTimeLocationReportIsSentAtOnceThroughAnOpenBreaker() async {
        let breaker = CircuitBreaker(threshold: 1)
        client = makeClient(breaker: breaker)
        breaker.recordFailure()
        client.flushBackoff.recordFailure(retryAfter: 600)
        StubURLProtocol.handler = { _ in (200, Data("{}".utf8)) }
        let sent = expectation(description: "sent")
        client.postQueued("/v1/location/report", body: Body(), duringSOS: true) { ok in
            XCTAssertTrue(ok)
            sent.fulfill()
        }
        await fulfillment(of: [sent], timeout: 20)
        XCTAssertEqual(paths(), ["/v1/location/report"])

        client.postQueued("/v1/location/report", body: Body(n: 2))
        XCTAssertEqual(StubURLProtocol.recorded.count, 1, "an ordinary one waits")
    }

    func testSOSTimeLocationReportsNeverExpireAreNeverCappedOrMerged() {
        let now = Date()
        let sos = (0..<5).map { location($0, ageSeconds: 30 * 3600 + Double($0), duringSOS: true) }
        let ordinary = (0..<3).map { location(10 + $0, ageSeconds: Double($0)) }
        let kept = OfflineQueue.pruned(sos + ordinary, now: now, maxItems: 4)
        XCTAssertEqual(Set(kept.map(\.id)), Set(sos.map(\.id)), "over the cap and a day old: all kept")

        // Written by an older version (no flag): reads as an ordinary report
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .iso8601
        let old = try? decoder.decode(OfflineQueue.Item.self, from: Data(
            #"{"id":"x","method":"POST","path":"/v1/location/report","createdAt":"2026-12-01T00:00:00Z","ownerId":"mom"}"#.utf8))
        XCTAssertNotNil(old)
        XCTAssertEqual(old?.isCritical, false)
        XCTAssertTrue(sos[0].isCritical)
    }

    func testLocationBatchesAreAtMostAHundred() {
        let items = (0..<250).map { item("/v1/location/report", #"{"userId":"mom","latitude":1,"longitude":\#($0)}"#) }
        XCTAssertNotNil(APIClient.locationBatchBody(Array(items.prefix(APIClient.locationBatchSize))))
        XCTAssertEqual(APIClient.locationBatchSize, 100)
        XCTAssertNil(APIClient.locationBatchBody([item("/v1/location/report", "not json")]))
    }

    func testCapDropsOldestTelemetryFirstAndNeverSOS() {
        let now = Date()
        let sos = (0..<3).map { item("/v1/sos/trigger", #"{"s":\#($0)}"#, ageSeconds: 50 - Double($0)) }
        let checkins = (0..<2).map { item("/v1/checkin", #"{"c":\#($0)}"#, ageSeconds: 40 - Double($0)) }
        let locations = (0..<4).map { item("/v1/location/report", #"{"l":\#($0)}"#, ageSeconds: 30 - Double($0)) }
        let all = sos + checkins + locations

        let five = OfflineQueue.pruned(all, now: now, maxItems: 5)
        XCTAssertEqual(Set(five.map(\.id)), Set((sos + checkins).map(\.id)), "telemetry goes first")

        let six = OfflineQueue.pruned(all, now: now, maxItems: 6)
        XCTAssertEqual(Set(six.map(\.id)), Set((sos + checkins).map(\.id) + [locations[3].id]), "oldest telemetry first")

        let two = OfflineQueue.pruned(all, now: now, maxItems: 2)
        XCTAssertEqual(Set(two.map(\.id)), Set((sos + checkins).map(\.id)),
                       "SOS and check-ins (safety items) are never dropped, even over the cap")

        let visits = (0..<2).map { item("/v1/places/visits", #"{"v":\#($0)}"#, ageSeconds: 45 - Double($0)) }
        let three = OfflineQueue.pruned(sos + visits + locations, now: now, maxItems: 3)
        XCTAssertEqual(Set(three.map(\.id)), Set(sos.map(\.id)), "telemetry, then other ordinary items go")
        XCTAssertEqual(OfflineQueue.maxItems, 500)
    }

    func testHeartbeatsExpireAfterAnHourLocationsAfterADaySOSAndCheckInsNever() {
        let now = Date()
        let clockQueue = OfflineQueue(fileURL: nil, now: { now })
        clockQueue.enqueue(item("/v1/heartbeat", ageSeconds: 2 * 3600))
        clockQueue.enqueue(item("/v1/location/report", #"{"a":1}"#, ageSeconds: 25 * 3600))
        clockQueue.enqueue(item("/v1/location/report", #"{"a":2}"#, ageSeconds: 3 * 3600))
        clockQueue.enqueue(item("/v1/location/report", #"{"a":3}"#, ageSeconds: 48 * 3600, duringSOS: true))
        clockQueue.enqueue(item("/v1/sos/trigger", ageSeconds: 30 * 3600))
        clockQueue.enqueue(item("/v1/checkin", ageSeconds: 30 * 3600))
        clockQueue.prune()
        XCTAssertEqual(clockQueue.peekAll().map(\.body), [json(#"{"a":2}"#), json(#"{"a":3}"#), json("{}"), json("{}")])
        XCTAssertEqual(clockQueue.peekAll().map(\.path),
                       ["/v1/location/report", "/v1/location/report", "/v1/sos/trigger", "/v1/checkin"])
        XCTAssertEqual(OfflineQueue.heartbeatMaxAge, 3600)
        XCTAssertEqual(OfflineQueue.locationMaxAge, 24 * 3600)
    }

    // MARK: - In flight

    func testImmediateSendAndFlushNeverSendTheSameHeartbeatTwice() async {
        StubURLProtocol.handler = { _ in (200, Data("{}".utf8)) }
        StubURLProtocol.delay = { _ in 0.4 }
        client.postQueued("/v1/heartbeat", body: Body())
        // Foreground: the heartbeat above and a flush, at the same moment (F8)
        await client.flushOfflineQueue()
        await waitUntil { self.queue.pendingCount == 0 }
        try? await Task.sleep(nanoseconds: 300_000_000)
        XCTAssertEqual(count("/v1/heartbeat"), 1)
        XCTAssertEqual(queue.pendingCount, 0)
    }

    func testClaimIsExclusiveUntilReleased() {
        let id = queue.enqueue(item("/v1/checkin"))
        XCTAssertEqual(queue.claim([id]), [id])
        XCTAssertEqual(queue.claim([id]), [], "someone is sending it")
        XCTAssertTrue(queue.peekAvailable().isEmpty)
        queue.release([id])
        XCTAssertEqual(queue.peekAvailable().map(\.id), [id])
    }

    // MARK: - Circuit breaker

    func testBreakerOpensAfterRepeatedFailuresForThirtyToTwoMinutes() {
        var now = Date(timeIntervalSince1970: 0)
        let breaker = CircuitBreaker(threshold: 3, window: 60, now: { now }, random: { $0.upperBound })
        breaker.recordFailure(); breaker.recordFailure()
        XCTAssertFalse(breaker.isOpen)
        breaker.recordFailure()
        XCTAssertTrue(breaker.isOpen)
        XCTAssertFalse(breaker.allows(path: "/v1/family/feed"))
        XCTAssertTrue(breaker.allows(path: "/v1/sos/trigger"))
        XCTAssertTrue(breaker.allows(path: "/v1/auth/refresh"))
        XCTAssertTrue(breaker.allows(path: "/v1/guardian/sos/active?personId=mom"))
        now = now.addingTimeInterval(119)
        XCTAssertTrue(breaker.isOpen)
        now = now.addingTimeInterval(2)
        XCTAssertFalse(breaker.isOpen, "at most 120 s")
        // Probing: one more failure opens it again at once; a success closes it
        breaker.recordFailure()
        XCTAssertTrue(breaker.isOpen)
        now = now.addingTimeInterval(121)
        breaker.recordSuccess()
        breaker.recordFailure()
        XCTAssertFalse(breaker.isOpen)

        // Failures spread over more than the window don't add up
        let slow = CircuitBreaker(threshold: 3, window: 60, now: { now })
        slow.recordFailure(); now = now.addingTimeInterval(61)
        slow.recordFailure(); now = now.addingTimeInterval(61)
        slow.recordFailure()
        XCTAssertFalse(slow.isOpen)
    }

    func testBreakerOpenDurationIsJitteredBetween30And120Seconds() {
        for _ in 0..<50 {
            var now = Date(timeIntervalSince1970: 0)
            let breaker = CircuitBreaker(threshold: 1, now: { now })
            breaker.recordFailure()
            now = now.addingTimeInterval(29.9)
            XCTAssertTrue(breaker.isOpen)
            now = now.addingTimeInterval(90.2)
            XCTAssertFalse(breaker.isOpen)
        }
    }

    func testOpenBreakerHoldsBackOrdinaryRequestsButNeverSOSOrSignIn() async throws {
        let breaker = CircuitBreaker(threshold: 3)
        client = makeClient(maxRetries: 0, breaker: breaker)
        StubURLProtocol.handler = { req in
            switch req.url?.path ?? "" {
            case "/v1/sos/trigger": return (201, Data(#"{"sosEventId":"srv-1","escalationState":"initiated"}"#.utf8))
            case "/v1/auth/refresh": return (200, Data(#"{"ok":true}"#.utf8))
            case "/v1/sos/resolve": return (200, Data("{}".utf8))
            default: return (500, Data("{}".utf8))
            }
        }
        for _ in 0..<3 { let _: OK? = try? await client.get("/v1/user/me") }
        XCTAssertTrue(breaker.isOpen)
        let before = StubURLProtocol.recorded.count

        do {
            let _: OK = try await client.get("/v1/family/feed")
            XCTFail("held back")
        } catch APIError.serverError(let code) {
            XCTAssertEqual(code, 503)
        }
        client.postQueued("/v1/heartbeat", body: Body())
        XCTAssertEqual(StubURLProtocol.recorded.count, before, "nothing ordinary went out")
        XCTAssertEqual(queue.peekAll().map(\.path), ["/v1/heartbeat"], "kept for later")

        // SOS: straight through
        let sos: SOSTriggerResponse? = await client.postSOS("/v1/sos/trigger", body: trigger("local-9"))
        XCTAssertEqual(sos?.sosEventId, "srv-1")
        // A queued SOS follow-up too
        let resolved = expectation(description: "resolve sent")
        client.postQueued("/v1/sos/resolve", body: Body()) { ok in XCTAssertTrue(ok); resolved.fulfill() }
        await fulfillment(of: [resolved], timeout: 20)
        // Sign-in / refresh too
        let refreshed: OK = try await client.postWithoutRefresh("/v1/auth/refresh", body: Body())
        XCTAssertTrue(refreshed.ok)
        XCTAssertEqual(paths().suffix(3), ["/v1/sos/trigger", "/v1/sos/resolve", "/v1/auth/refresh"])
    }

    // MARK: - Token

    private func jwt(iat: Int, exp: Int) -> String {
        func b64(_ s: String) -> String {
            Data(s.utf8).base64EncodedString()
                .replacingOccurrences(of: "=", with: "").replacingOccurrences(of: "+", with: "-")
                .replacingOccurrences(of: "/", with: "_")
        }
        return b64(#"{"alg":"HS256","typ":"JWT"}"#) + "." + b64(#"{"uid":"mom","type":"access","iat":\#(iat),"exp":\#(exp)}"#) + ".sig"
    }

    func testProactiveRefreshIsAtAboutEightyPercentOfTheLifetime() {
        let token = jwt(iat: 1000, exp: 4600)   // 1 h
        XCTAssertEqual(AuthManager.proactiveRefreshDate(for: token, random: { $0.lowerBound }),
                       Date(timeIntervalSince1970: 1000 + 3600 * 0.75))
        XCTAssertEqual(AuthManager.proactiveRefreshDate(for: token, random: { $0.upperBound }),
                       Date(timeIntervalSince1970: 1000 + 3600 * 0.85))
        for _ in 0..<100 {
            let at = AuthManager.proactiveRefreshDate(for: token)!.timeIntervalSince1970
            XCTAssertTrue((3700...4060).contains(at))
        }
        XCTAssertNil(AuthManager.proactiveRefreshDate(for: "dev_token_123"))
        XCTAssertNil(AuthManager.proactiveRefreshDate(for: "a.b.c"))
    }

    @MainActor
    func testRefreshAheadRunsOnceWhenDueAndNotBefore() async {
        let token = jwt(iat: 1000, exp: 4600)
        let api = APIClient(config: .init(baseURL: "https://api.test"), offlineQueue: OfflineQueue(fileURL: nil),
                            sessionConfiguration: StubURLProtocol.session(), defaults: defaults)
        let manager = AuthManager(api: api, phoneAuth: MockPhoneAuthProvider(), defaults: defaults,
                                  keychainRead: { $0 == .accessToken ? .value(token) : ($0 == .userId ? .value("mom") : .notFound) },
                                  appIsActive: { true }, protectedDataAvailable: { true })
        XCTAssertTrue(manager.isLoggedIn)
        var runs = 0
        let ran = expectation(description: "refreshed ahead")
        manager.proactiveRefresh = { runs += 1; ran.fulfill() }

        manager.refreshAheadIfDue(now: Date(timeIntervalSince1970: 3000))
        manager.refreshAheadIfDue(now: Date(timeIntervalSince1970: 4100))
        manager.refreshAheadIfDue(now: Date(timeIntervalSince1970: 4100))
        await fulfillment(of: [ran], timeout: 20)
        try? await Task.sleep(nanoseconds: 100_000_000)
        XCTAssertEqual(runs, 1, "not before ~80%, and once however many requests ask")
    }

    func testA401ForATokenAlreadyReplacedRetriesWithoutAnotherRefresh() async throws {
        client.setAccessToken("old")
        var refreshes = 0
        client.onUnauthorized = { refreshes += 1; return true }
        StubURLProtocol.handler = { [unowned self] req in
            if req.value(forHTTPHeaderField: "Authorization") == "Bearer old" {
                // Another request refreshed the token while this one was on its way
                self.client.setAccessToken("new")
                return (401, Data("{}".utf8))
            }
            return (200, Data(#"{"ok":true}"#.utf8))
        }
        let r: OK = try await client.get("/v1/user/me")
        XCTAssertTrue(r.ok)
        XCTAssertEqual(refreshes, 0)
        XCTAssertEqual(StubURLProtocol.recorded.map(\.authorization), ["Bearer old", "Bearer new"])
    }

    // MARK: - Conditional GET (crew ETag)

    private struct Crewish: Decodable { let crew: String? }

    func testConditionalGETSendsTheETagAndKeepsDataOn304() async throws {
        StubURLProtocol.handler = { req in
            req.value(forHTTPHeaderField: "If-None-Match") == "\"v1\"" ? (304, Data()) : (200, Data(#"{"crew":"riders"}"#.utf8))
        }
        StubURLProtocol.responseHeaders = { _ in ["ETag": "\"v1\""] }

        let first: ConditionalGet<Crewish> = try await client.getConditional("/v1/crew", etag: nil)
        guard case .fresh(let body, let etag) = first else { return XCTFail("expected a body") }
        XCTAssertEqual(body.crew, "riders")
        XCTAssertEqual(etag, "\"v1\"")

        let second: ConditionalGet<Crewish> = try await client.getConditional("/v1/crew", etag: etag)
        guard case .notModified = second else { return XCTFail("expected 304") }
        XCTAssertEqual(StubURLProtocol.recorded.last?.headers["If-None-Match"], "\"v1\"")
    }

    func testConditionalGETAgainstAServerWithoutETags() async throws {
        StubURLProtocol.handler = { _ in (200, Data(#"{"crew":null}"#.utf8)) }
        let r: ConditionalGet<Crewish> = try await client.getConditional("/v1/crew", etag: "\"stale\"")
        guard case .fresh(_, let etag) = r else { return XCTFail("old server: always a body") }
        XCTAssertNil(etag)
    }

    // MARK: - Live trip: since + merge

    private func point(_ seconds: Double, lat: Double = 45) -> TripPoint {
        TripPoint(latitude: lat, longitude: -73, accuracy: 5, altitude: nil, speed: nil,
                  timestamp: Date(timeIntervalSince1970: seconds), activityType: nil)
    }

    func testSinceMergeDedupesByTimeAndKeepsOrder() {
        let held = [point(10), point(20), point(30)]
        // Old server: everything again, plus the new one
        let old = TripPointMerge.merge(held, [point(10), point(20), point(30), point(40)])
        XCTAssertEqual(old.map(\.timestamp.timeIntervalSince1970), [10, 20, 30, 40])
        // New server: only what's after `since` (and maybe the boundary point again)
        let new = TripPointMerge.merge(held, [point(30, lat: 46), point(50), point(40)])
        XCTAssertEqual(new.map(\.timestamp.timeIntervalSince1970), [10, 20, 30, 40, 50])
        XCTAssertEqual(new[2].latitude, 46, "the server's copy wins")
        XCTAssertEqual(TripPointMerge.merge([], []), [])
    }

    func testSinceCursorAndPath() {
        XCTAssertNil(TripPointMerge.cursor(points: [], latestPointAt: nil))
        XCTAssertEqual(TripPointMerge.cursor(points: [point(10), point(30)], latestPointAt: nil),
                       Date(timeIntervalSince1970: 30))
        XCTAssertEqual(TripPointMerge.cursor(points: [point(10)], latestPointAt: "1970-01-01T00:01:00.000Z"),
                       Date(timeIntervalSince1970: 60), "the server knows of a newer point")
        XCTAssertEqual(TripPointMerge.cursor(points: [point(90)], latestPointAt: "garbage"),
                       Date(timeIntervalSince1970: 90))
        XCTAssertEqual(TripPointMerge.path(tripId: "t1", since: nil), "/v1/trip/t1")
        XCTAssertEqual(TripPointMerge.path(tripId: "t1", since: Date(timeIntervalSince1970: 1.5)),
                       "/v1/trip/t1?since=1970-01-01T00:00:01.500Z")
    }

    func testTripDetailDecodesWithAndWithoutLatestPointAt() throws {
        let base = """
        {"trip":{"id":"t","userId":"u","status":"recording","startTime":"2026-12-05T10:00:00Z","totalDistanceMeters":0,
        "pointCount":0,"durationSeconds":0},"points":[],"segments":[]
        """
        XCTAssertNil(try client.decoder.decode(TripDetailResponse.self, from: Data((base + "}").utf8)).latestPointAt)
        let newer = try client.decoder.decode(TripDetailResponse.self,
                                              from: Data((base + #","latestPointAt":"2026-12-05T10:05:00.000Z"}"#).utf8))
        XCTAssertEqual(newer.latestPointAt, "2026-12-05T10:05:00.000Z")
    }

    // MARK: - Single in-flight load

    @MainActor
    func testConcurrentLoadsShareOneRequestAndFreshDataIsNotReloaded() async {
        let deduper = InFlightDeduper()
        var runs = 0
        let work: () async -> Void = {
            runs += 1
            try? await Task.sleep(nanoseconds: 200_000_000)
        }
        async let a = deduper.run("persons", freshness: 10, work)
        async let b = deduper.run("persons", freshness: 10, work)
        async let c = deduper.run("persons", freshness: 10, work)
        let started = await [a, b, c]
        XCTAssertEqual(runs, 1)
        XCTAssertEqual(started.filter { $0 }.count, 1)

        await deduper.run("persons", freshness: 10, work)
        XCTAssertEqual(runs, 1, "loaded a moment ago")
        await deduper.run("guardians", freshness: 10, work)
        XCTAssertEqual(runs, 2, "another list is its own")
        await deduper.run("persons", freshness: 10, notBefore: Date(), work)
        XCTAssertEqual(runs, 3, "pull to refresh / an SOS push asks for data from now on")
        deduper.reset()
        await deduper.run("persons", freshness: 10, work)
        XCTAssertEqual(runs, 4)
    }

    // MARK: - Send only when changed

    func testFingerprintsAreCurrentOnlyForTheSameAccountPayloadAndAge() {
        var now = Date(timeIntervalSince1970: 1_000_000)
        var prints = SyncFingerprints(defaults: defaults)
        prints.now = { now }
        XCTAssertFalse(prints.isCurrent("locale", account: "mom", payload: ["fr", "Europe/Paris"], maxAge: 100))
        prints.record("locale", account: "mom", payload: ["fr", "Europe/Paris"])
        XCTAssertTrue(prints.isCurrent("locale", account: "mom", payload: ["fr", "Europe/Paris"], maxAge: 100))
        XCTAssertFalse(prints.isCurrent("locale", account: "dad", payload: ["fr", "Europe/Paris"], maxAge: 100))
        XCTAssertFalse(prints.isCurrent("locale", account: "mom", payload: ["en", "Europe/Paris"], maxAge: 100))
        now = now.addingTimeInterval(101)
        XCTAssertFalse(prints.isCurrent("locale", account: "mom", payload: ["fr", "Europe/Paris"], maxAge: 100),
                       "re-sent after a while in case the server lost it")
        prints.record("token", account: "mom", payload: ["abc"])
        prints.clearAll()
        XCTAssertFalse(prints.isCurrent("token", account: "mom", payload: ["abc"], maxAge: 100), "sign-out forgets")
    }

    // MARK: - Spread reminder times

    func testDailyCheckInDefaultIsARandomMinuteAroundNineKeptPerInstall() {
        let first = CheckInReminder.defaultMinutes(defaults: defaults)
        XCTAssertTrue((525...555).contains(first), "08:45–09:15")
        for _ in 0..<10 { XCTAssertEqual(CheckInReminder.defaultMinutes(defaults: defaults), first) }
        // Spread across installs
        var seen = Set<Int>()
        for _ in 0..<60 {
            let suite = "install-\(UUID().uuidString)"
            let d = UserDefaults(suiteName: suite)!
            seen.insert(CheckInReminder.defaultMinutes(defaults: d))
            d.removePersistentDomain(forName: suite)
        }
        XCTAssertGreaterThan(seen.count, 5)
        XCTAssertTrue(seen.allSatisfy { (525...555).contains($0) })
    }

    func testAPickedReminderTimeIsKept() {
        let suite = UserDefaults.standard
        let saved = suite.object(forKey: CheckInReminder.minutesKey)
        defer { suite.set(saved, forKey: CheckInReminder.minutesKey) }
        suite.set(7 * 60 + 30, forKey: CheckInReminder.minutesKey)
        XCTAssertEqual(CheckInReminder.minutes, 450)
        suite.removeObject(forKey: CheckInReminder.minutesKey)
        XCTAssertEqual(CheckInReminder.minutes, CheckInReminder.defaultMinutes)
    }

    func testInstallSpreadRedrawsAValueOutsideItsRange() {
        defaults.set(99, forKey: "installSpread.x")
        let v = InstallSpread.value("x", in: 0...5, defaults: defaults)
        XCTAssertTrue((0...5).contains(v))
        XCTAssertEqual(InstallSpread.value("x", in: 0...5, defaults: defaults), v)
    }

    func testShiftReminderMovesAFewMinutesEarlierAcrossMidnight() {
        XCTAssertTrue((0...5).contains(AppCoordinator.shiftReminderOffsetMinutes))
        let nine = AppCoordinator.shiftReminderTime(weekday: 2, hour: 9, minute: 0, earlierBy: 5)
        XCTAssertEqual([nine.weekday, nine.hour, nine.minute], [2, 8, 55])
        let sundayMidnight = AppCoordinator.shiftReminderTime(weekday: 1, hour: 0, minute: 2, earlierBy: 5)
        XCTAssertEqual([sundayMidnight.weekday, sundayMidnight.hour, sundayMidnight.minute], [7, 23, 57])
        let none = AppCoordinator.shiftReminderTime(weekday: 4, hour: 17, minute: 30, earlierBy: 0)
        XCTAssertEqual([none.weekday, none.hour, none.minute], [4, 17, 30])
    }

    // MARK: - Guardian telemetry

    func testTelemetryAudience() {
        typealias C = AppCoordinator
        XCTAssertEqual(C.telemetryAudience(protectedSide: true, workRole: false, inSOS: false, watchedBack: false), .full)
        XCTAssertEqual(C.telemetryAudience(protectedSide: false, workRole: true, inSOS: false, watchedBack: false), .full)
        XCTAssertEqual(C.telemetryAudience(protectedSide: false, workRole: false, inSOS: true, watchedBack: false), .full)
        XCTAssertEqual(C.telemetryAudience(protectedSide: false, workRole: false, inSOS: false, watchedBack: true), .reduced)
        XCTAssertEqual(C.telemetryAudience(protectedSide: false, workRole: false, inSOS: false, watchedBack: nil), .reduced,
                       "not known yet: keep sending")
        XCTAssertEqual(C.telemetryAudience(protectedSide: false, workRole: false, inSOS: false, watchedBack: false), .none)
    }

    func testReducedCadenceForAWatchedBackGuardian() {
        typealias C = AppCoordinator
        let now = Date()
        XCTAssertTrue(C.shouldSendHeartbeat(audience: .full))
        XCTAssertTrue(C.shouldSendHeartbeat(audience: .reduced), "the 30-minute heartbeat check covers them")

        let last = (at: now.addingTimeInterval(-60), latitude: 45.5, longitude: -73.6)
        XCTAssertFalse(C.shouldSendLocation(audience: .none, last: nil, latitude: 45.5, longitude: -73.6, now: now))
        XCTAssertFalse(C.shouldSendLocation(audience: .reduced, last: last, latitude: 45.501, longitude: -73.6, now: now),
                       "100 m, a minute later")
        XCTAssertTrue(C.shouldSendLocation(audience: .reduced, last: last, latitude: 45.51, longitude: -73.6, now: now),
                      "moved over 500 m")
        XCTAssertTrue(C.shouldSendLocation(audience: .reduced, last: (now.addingTimeInterval(-901), 45.5, -73.6),
                                           latitude: 45.5, longitude: -73.6, now: now))
        XCTAssertTrue(C.shouldSendLocation(audience: .full, last: last, latitude: 45.5, longitude: -73.6, now: now))
    }

    func testAGuardianWithAGuardianOfTheirOwnIsWatched() {
        typealias C = AppCoordinator
        let mine = WatchBackEntry(id: "g1", name: "Dad", state: "none")
        let active = WatchBackEntry(id: "p1", name: "Mom", state: "active")
        let pending = WatchBackEntry(id: "p2", name: "Kid", state: "pending")
        XCTAssertTrue(C.isWatched(WatchBackOverview(guardians: [mine], people: [])),
                      "a guardian-role account looked after by someone is watched")
        XCTAssertTrue(C.isWatched(WatchBackOverview(guardians: [], people: [pending, active])), "watched back")
        XCTAssertFalse(C.isWatched(WatchBackOverview(guardians: [], people: [pending])))
        XCTAssertFalse(C.isWatched(WatchBackOverview(guardians: [], people: [])))
    }

    func testAStoredNotWatchedExpiresAfterAFewHours() {
        typealias C = AppCoordinator
        let t0 = Date(timeIntervalSince1970: 1_000_000)
        XCTAssertNil(C.storedWatchedFlag(defaults, now: t0), "never read: not known")
        C.storeWatchedFlag(false, in: defaults, now: t0)
        XCTAssertEqual(C.storedWatchedFlag(defaults, now: t0.addingTimeInterval(3600)), false)
        XCTAssertNil(C.storedWatchedFlag(defaults, now: t0.addingTimeInterval(C.unwatchedFlagMaxAge + 1)),
                     "an old 'nobody watches me' is not believed")
        XCTAssertLessThanOrEqual(C.unwatchedFlagMaxAge, 6 * 3600)
        C.storeWatchedFlag(true, in: defaults, now: t0)
        XCTAssertEqual(C.storedWatchedFlag(defaults, now: t0.addingTimeInterval(30 * 24 * 3600)), true)
        // A flag from before this version (no time): not known
        defaults.set(false, forKey: C.watchedBackKey)
        defaults.removeObject(forKey: C.watchedBackAtKey)
        XCTAssertNil(C.storedWatchedFlag(defaults, now: t0))
        XCTAssertEqual(C.telemetryAudience(protectedSide: false, workRole: false, inSOS: false,
                                           watchedBack: C.storedWatchedFlag(defaults, now: t0)), .reduced)
    }

    func testAnUnwatchedGuardianStillSendsAHeartbeatEveryFifteenMinutes() {
        typealias C = AppCoordinator
        let now = Date()
        XCTAssertTrue(C.shouldSendHeartbeat(audience: .none, lastSent: nil), "never silent")
        XCTAssertFalse(C.shouldSendHeartbeat(audience: .none, lastSent: now.addingTimeInterval(-60), now: now))
        XCTAssertFalse(C.shouldSendHeartbeat(audience: .none, lastSent: now.addingTimeInterval(-14 * 60), now: now))
        XCTAssertTrue(C.shouldSendHeartbeat(audience: .none, lastSent: now.addingTimeInterval(-15 * 60), now: now))
        XCTAssertTrue(C.shouldSendHeartbeat(audience: .none, lastSent: now.addingTimeInterval(60), now: now),
                      "a clock moved back doesn't silence it")
        XCTAssertTrue((15 * 60...20 * 60).contains(C.unwatchedHeartbeatInterval),
                      "inside the server's 30-minute missing threshold")
        XCTAssertTrue(C.shouldSendHeartbeat(audience: .reduced, lastSent: now, now: now))
    }

    func testWatchStatePushesAreRecognised() {
        for action in ["watch_back", "watch_back_request", "watch_back_started", "heartbeat_wake"] {
            XCTAssertTrue(PushService.changesWatchState(["action": action]), action)
        }
        XCTAssertFalse(PushService.changesWatchState(["action": "sos_alert"]))
        XCTAssertFalse(PushService.changesWatchState([:]))
    }

    func testPushTokenIsResentDaily() {
        XCTAssertEqual(AppCoordinator.deviceTokenResendAge, 24 * 3600)
        var now = Date()
        let fp = SyncFingerprints(defaults: defaults, now: { now })
        fp.record("deviceToken", account: "mom", payload: ["tok", "production"])
        now = now.addingTimeInterval(23 * 3600)
        XCTAssertTrue(fp.isCurrent("deviceToken", account: "mom", payload: ["tok", "production"],
                                   maxAge: AppCoordinator.deviceTokenResendAge))
        now = now.addingTimeInterval(2 * 3600)
        XCTAssertFalse(fp.isCurrent("deviceToken", account: "mom", payload: ["tok", "production"],
                                    maxAge: AppCoordinator.deviceTokenResendAge))
    }

    // MARK: - Breaker accounting

    func testOnlyServerWideFailuresCountForTheBreaker() {
        typealias B = CircuitBreaker
        XCTAssertEqual(B.verdict(status: 500, path: "/v1/user/me"), .failure)
        XCTAssertEqual(B.verdict(status: 502, path: "/v1/checkin"), .failure)
        XCTAssertEqual(B.verdict(status: 503, path: "/v1/user/me"), .neutral, "one endpoint's 'not now'")
        XCTAssertEqual(B.verdict(status: 500, path: "/v1/location/batch"), .neutral, "telemetry's own trouble")
        XCTAssertEqual(B.verdict(status: 500, path: "/v1/heartbeat"), .neutral)
        XCTAssertEqual(B.verdict(status: 404, path: "/v1/user/me"), .success)
        XCTAssertEqual(B.verdict(status: 200, path: "/v1/user/me"), .success)
        let timeout = URLError(.timedOut)
        XCTAssertEqual(B.verdict(error: timeout, path: "/v1/guardian/dashboard", method: "GET"), .neutral,
                       "one slow screen query is not an outage")
        XCTAssertEqual(B.verdict(error: timeout, path: "/v1/location/report", method: "POST"), .neutral)
        XCTAssertEqual(B.verdict(error: timeout, path: "/v1/places/visits", method: "POST"), .failure)
        XCTAssertEqual(B.verdict(error: URLError(.notConnectedToInternet), path: "/v1/places/visits", method: "POST"), .neutral)
    }

    func testRepeated503sAndGETTimeoutsDoNotOpenTheBreaker() async {
        let breaker = CircuitBreaker(threshold: 2)
        client = makeClient(maxRetries: 0, breaker: breaker)
        StubURLProtocol.handler = { req in
            switch req.url?.path ?? "" {
            case "/v1/slow": throw URLError(.timedOut)
            case "/v1/location/batch": return (500, Data("{}".utf8))
            default: return (503, Data("{}".utf8))
            }
        }
        for _ in 0..<4 {
            let _: OK? = try? await client.get("/v1/user/me")
            let _: OK? = try? await client.get("/v1/slow")
            let _: OK? = try? await client.post("/v1/location/batch", body: Body())
        }
        XCTAssertFalse(breaker.isOpen)
        let _: OK? = try? await client.post("/v1/checkin", body: Body())   // still goes
        XCTAssertEqual(paths().last, "/v1/checkin")
    }

    func testA2xxOnAnyRequestEndsTheQueueBackoff() async throws {
        let backoff = FlushBackoff(defaults: defaults)
        client = makeClient(flushBackoff: backoff)
        backoff.recordFailure(retryAfter: 600)
        StubURLProtocol.handler = { _ in (404, Data("{}".utf8)) }
        let _: OK? = try? await client.get("/v1/user/me")
        XCTAssertTrue(backoff.isWaiting, "a 4xx says nothing about the queue")
        StubURLProtocol.handler = { _ in (200, Data(#"{"ok":true}"#.utf8)) }
        let _: OK = try await client.get("/v1/user/me")
        XCTAssertFalse(backoff.isWaiting)

        backoff.recordFailure(retryAfter: 600)
        StubURLProtocol.handler = { _ in (201, Data(#"{"sosEventId":"srv-2","escalationState":"initiated"}"#.utf8)) }
        let sos: SOSTriggerResponse? = await client.postSOS("/v1/sos/trigger", body: trigger("local-2"))
        XCTAssertNotNil(sos)
        XCTAssertFalse(backoff.isWaiting, "the direct SOS send counts too")
    }

    func testAFlushIsScheduledForWhenTheHoldEnds() async {
        let backoff = FlushBackoff(defaults: defaults)
        client = makeClient(flushBackoff: backoff)
        client.flushesWhenHoldEnds = true
        queue.enqueue(item("/v1/heartbeat"))
        backoff.recordFailure(retryAfter: 0.2)
        StubURLProtocol.handler = { _ in (200, Data("{}".utf8)) }
        await client.flushOfflineQueue()
        XCTAssertTrue(StubURLProtocol.recorded.isEmpty, "held")
        await waitUntil({ self.queue.pendingCount == 0 }, timeout: 30)
        XCTAssertEqual(paths(), ["/v1/heartbeat"], "sent when the hold ended — no foreground or send needed")
    }

    func testSignOutClearsTheBackoffAndTheBreaker() {
        let breaker = CircuitBreaker(threshold: 1)
        client = makeClient(breaker: breaker)
        breaker.recordFailure()
        client.flushBackoff.recordFailure(retryAfter: 600)
        XCTAssertNotNil(client.holdEndsAt)
        client.resetResilienceState()
        XCTAssertFalse(breaker.isOpen)
        XCTAssertFalse(client.flushBackoff.isWaiting)
        XCTAssertEqual(client.flushBackoff.streak, 0)
        XCTAssertNil(client.holdEndsAt)
    }

    // MARK: - Sign-out / account switch during a refresh

    func testA401RetryNeverCrossesASignOutOrAccountSwitch() async {
        client.setAccessToken("mom-token")
        var refreshes = 0
        client.onUnauthorized = { [unowned self] in
            refreshes += 1
            // Mom signs out and Dad signs in while the refresh is on its way
            self.client.beginNewSession()
            self.client.setAccessToken("dad-token")
            return true
        }
        StubURLProtocol.handler = { req in
            req.value(forHTTPHeaderField: "Authorization") == "Bearer mom-token" ? (401, Data("{}".utf8)) : (200, Data(#"{"ok":true}"#.utf8))
        }
        do {
            let _: OK = try await client.get("/v1/user/me")
            XCTFail("must not be retried with another account's token")
        } catch APIError.unauthorized {}
        catch { XCTFail("\(error)") }
        XCTAssertEqual(refreshes, 1)
        XCTAssertEqual(StubURLProtocol.recorded.map(\.authorization), ["Bearer mom-token"])

        // A request that got a 401 after the switch: the new token is not used for it either
        let generation = client.sessionGeneration
        client.beginNewSession()
        XCTAssertNotEqual(client.sessionGeneration, generation)
    }

    func testARefreshAnsweredAfterSignOutOrForAnotherAccountIsDropped() {
        let api = APIClient(config: .init(baseURL: "https://api.test"), offlineQueue: OfflineQueue(fileURL: nil),
                            sessionConfiguration: StubURLProtocol.session(), defaults: defaults)
        let manager = AuthManager(api: api, phoneAuth: MockPhoneAuthProvider(), defaults: defaults, restore: false)
        api.setAccessToken("current")
        let response = AuthResponse(accessToken: "refreshed", refreshToken: "r2", userId: "mom",
                                    role: "protected", displayName: "Mom")
        let generation = api.sessionGeneration
        api.beginNewSession()   // sign-out (or a sign-in) while the refresh was out
        XCTAssertFalse(manager.applyRefreshed(response, generation: generation, userId: "mom"))
        XCTAssertFalse(manager.applyRefreshed(response, generation: api.sessionGeneration, userId: "dad"),
                       "another account's answer")
        XCTAssertEqual(try? api.buildRawRequest(path: "/v1/user/me", method: "GET").value(forHTTPHeaderField: "Authorization"),
                       "Bearer current", "nothing was written")
    }

    func testAFlushStopsWhenTheAccountChangesUnderIt() async {
        queue.enqueue(item("/v1/places/visits", #"{"a":1}"#))
        queue.enqueue(item("/v1/diagnostics/crash", #"{"a":2}"#))
        StubURLProtocol.handler = { [unowned self] _ in
            self.client.beginNewSession()
            return (200, Data("{}".utf8))
        }
        await client.flushOfflineQueue()
        XCTAssertEqual(StubURLProtocol.recorded.count, 1, "the rest isn't sent under the next account's token")
        XCTAssertEqual(queue.pendingCount, 1)
    }

    // MARK: - Request classes

    func testCriticalPathsAndTelemetry() {
        for p in ["/v1/sos/trigger", "/v1/sos/resolve", "/v1/auth/refresh", "/v1/guardian/sos/active?personId=x",
                  "/v1/device/ble-separation", "/v1/safety-events/fall", "/v1/silent-alarm/confirm", "/v1/voice-call",
                  "/v1/safety-timer", "/v1/home-timer/dismiss", "/v1/crew/alerts",
                  "/v1/checkin", "/v1/crew/shift/ok", "/v1/crew/respond", "/v1/crew/caution", "/v1/arrival-report",
                  "/v1/silent-alarm/schedule", "/v1/safety-events/crash", "/v1/home-timer/extend",
                  "/v1/watch-back/respond", "/v1/watch-back/offer"] {
            XCTAssertTrue(RequestPolicy.isCritical(path: p), p)
        }
        for p in ["/v1/heartbeat", "/v1/location/report", "/v1/location/batch", "/v1/crew", "/v1/crew/shift",
                  "/v1/user/me", "/v1/family/feed", "/v1/watch-back"] {
            XCTAssertFalse(RequestPolicy.isCritical(path: p), p)
        }
        XCTAssertTrue(RequestPolicy.isTelemetry(path: "/v1/heartbeat"))
        XCTAssertTrue(RequestPolicy.isTelemetry(path: "/v1/location/report"))
        XCTAssertFalse(RequestPolicy.isTelemetry(path: "/v1/location/batch"))
        XCTAssertFalse(RequestPolicy.isTelemetry(path: "/v1/checkin"))
    }
}

/// Launch and home speed (review 2026-12-08): the home lists load side by side, the
/// persons and guardians loads share one subscription request, a spent token is renewed
/// before the launch requests, crew polls share one owner and publish only changes, the
/// crew is cached, the launch restore merges, and the two launch flushes coalesce.
final class LoadSpeedTests: XCTestCase {

    private var suiteName = ""

    override func setUp() {
        super.setUp()
        StubURLProtocol.reset()
        suiteName = "load-speed-\(UUID().uuidString)"
    }

    override func tearDown() {
        StubURLProtocol.reset()
        UserDefaults().removePersistentDomain(forName: suiteName)
        super.tearDown()
    }

    /// Not signed in (demo store in memory): only what the test calls hits the stub.
    @MainActor
    private func makeCoordinator() async -> AppCoordinator {
        let coordinator = AppCoordinator(environment: .init(
            isDemo: true,
            baseURL: "https://api.test",
            sessionConfiguration: StubURLProtocol.session(),
            offlineQueue: OfflineQueue(fileURL: nil),
            defaults: UserDefaults(suiteName: suiteName)!
        ))
        // The signed-out handler runs first (it clears the lists)
        try? await Task.sleep(nanoseconds: 100_000_000)
        await coordinator.localRestore?.value
        StubURLProtocol.requests = []
        return coordinator
    }

    private func count(_ path: String) -> Int { StubURLProtocol.recorded.filter { $0.path == path }.count }

    private func waitUntil(_ condition: @escaping () -> Bool, timeout: TimeInterval = 30,
                           file: StaticString = #filePath, line: UInt = #line) async {
        let end = Date().addingTimeInterval(timeout)
        while !condition() && Date() < end { try? await Task.sleep(nanoseconds: 20_000_000) }
        XCTAssertTrue(condition(), "condition not met within \(Int(timeout)) s", file: file, line: line)
    }

    private static func body(for path: String) -> String {
        switch path {
        case "/v1/timeline": return #"{"entries":[]}"#
        case "/v1/crew/alerts":
            return #"{"alerts":[{"sosEventId":"s1","riderId":"r2","riderName":"Ahmed","responses":[]}],"departs":[]}"#
        default: return "[]"
        }
    }

    /// Answers every request after `delay` and notes, at the first answer, which paths
    /// had already started — side by side means all of them.
    private final class InFlight {
        private let lock = NSLock()
        private var started: [String] = []
        private var atFirstAnswer: [String]?
        func start(_ path: String) { lock.withLock { started.append(path) } }
        func answer() { lock.withLock { if atFirstAnswer == nil { atFirstAnswer = started } } }
        var startedBeforeFirstAnswer: Set<String> { lock.withLock { Set(atFirstAnswer ?? []) } }
    }

    private func stubSlowly(_ inFlight: InFlight, delay: TimeInterval = 1.5) {
        StubURLProtocol.delay = { req in
            inFlight.start(req.url?.path ?? "")
            return delay
        }
        StubURLProtocol.handler = { req in
            inFlight.answer()
            return (200, Data(Self.body(for: req.url?.path ?? "").utf8))
        }
    }

    // MARK: - Home lists side by side

    @MainActor
    func testProtectedHomeListsLoadSideBySide() async {
        let coordinator = await makeCoordinator()
        let inFlight = InFlight()
        stubSlowly(inFlight)
        await coordinator.loadProtectedHome()
        XCTAssertEqual(inFlight.startedBeforeFirstAnswer, ["/v1/protected/guardians", "/v1/family/posts", "/v1/timeline"],
                       "all three were on their way before the first answer (they used to go one after another)")
    }

    @MainActor
    func testGuardianHomeListsLoadSideBySide() async {
        let coordinator = await makeCoordinator()
        let inFlight = InFlight()
        stubSlowly(inFlight)
        await coordinator.loadGuardianHome()
        XCTAssertEqual(inFlight.startedBeforeFirstAnswer, ["/v1/guardian/protected-persons", "/v1/family/posts"])
    }

    // MARK: - One subscription request for both lists

    @MainActor
    func testPersonsAndGuardiansShareOneSubscriptionRefresh() async {
        let coordinator = await makeCoordinator()
        StubURLProtocol.handler = { req in (200, Data(Self.body(for: req.url?.path ?? "").utf8)) }
        let refreshes = Counter()
        coordinator.householdRefresh = { refreshes.add() }

        async let persons: Void = coordinator.fetchProtectedPersons()
        async let guardians: Void = coordinator.fetchGuardians()
        _ = await (persons, guardians)
        await waitUntil { refreshes.value >= 1 }
        // The second load's request would have started by now (it isn't awaited)
        try? await Task.sleep(nanoseconds: 300_000_000)
        XCTAssertEqual(refreshes.value, 1, "a dual-role account asked for its subscription twice")

        // A forced load (a new link, pull to refresh) asks again
        await coordinator.fetchProtectedPersons(force: true)
        await waitUntil { refreshes.value == 2 }
    }

    private final class Counter {
        private let lock = NSLock()
        private var n = 0
        func add() { lock.withLock { n += 1 } }
        var value: Int { lock.withLock { n } }
    }

    // MARK: - A spent token is renewed before the launch requests

    private func jwt(iat: Int, exp: Int) -> String {
        func b64(_ s: String) -> String {
            Data(s.utf8).base64EncodedString()
                .replacingOccurrences(of: "=", with: "").replacingOccurrences(of: "+", with: "-")
                .replacingOccurrences(of: "/", with: "_")
        }
        return b64(#"{"alg":"HS256","typ":"JWT"}"#) + "." + b64(#"{"uid":"mom","type":"access","iat":\#(iat),"exp":\#(exp)}"#) + ".sig"
    }

    @MainActor
    private func manager(token: String) -> AuthManager {
        let defaults = UserDefaults(suiteName: suiteName)!
        let api = APIClient(config: .init(baseURL: "https://api.test"), offlineQueue: OfflineQueue(fileURL: nil),
                            sessionConfiguration: StubURLProtocol.session(), defaults: defaults)
        return AuthManager(api: api, phoneAuth: MockPhoneAuthProvider(), defaults: defaults,
                           keychainRead: { $0 == .accessToken ? .value(token) : ($0 == .userId ? .value("mom") : .notFound) },
                           appIsActive: { true }, protectedDataAvailable: { true })
    }

    @MainActor
    func testAnExpiredTokenIsRenewedBeforeTheLaunchRequests() async {
        let now = Date(timeIntervalSince1970: 100_000)
        let auth = manager(token: jwt(iat: 90_000, exp: 93_600))   // expired ~2 h ago
        XCTAssertTrue(auth.accessTokenExpired(now: now))
        var refreshes = 0
        auth.proactiveRefresh = { refreshes += 1 }
        await auth.refreshIfExpired(now: now)
        XCTAssertEqual(refreshes, 1, "awaited before returning — the burst goes out with the new token")
    }

    @MainActor
    func testATokenAboutToExpireIsRenewedFirstButAValidOneIsNot() async {
        let auth = manager(token: jwt(iat: 1000, exp: 4600))
        var refreshes = 0
        auth.proactiveRefresh = { refreshes += 1 }
        // 10 s left: within the margin
        await auth.refreshIfExpired(now: Date(timeIntervalSince1970: 4590))
        XCTAssertEqual(refreshes, 1)
        // Half its life left: the launch doesn't wait (the proactive refresh handles it)
        XCTAssertFalse(auth.accessTokenExpired(now: Date(timeIntervalSince1970: 2800)))
        await auth.refreshIfExpired(now: Date(timeIntervalSince1970: 2800))
        XCTAssertEqual(refreshes, 1)
        // Not one of our JWTs (dev token): never treated as expired
        let dev = manager(token: "dev_token_123")
        XCTAssertFalse(dev.accessTokenExpired(now: Date.distantFuture))
    }

    @MainActor
    func testAFailedLaunchRefreshDoesNotThrowOrSignOut() async {
        let auth = manager(token: jwt(iat: 1000, exp: 4600))
        auth.proactiveRefresh = { throw URLError(.timedOut) }
        await auth.refreshIfExpired(now: Date(timeIntervalSince1970: 10_000))
        XCTAssertTrue(auth.isLoggedIn, "only the 401 path may end the session")
    }

    // MARK: - Crew polls: one owner, publish only changes, cached

    @MainActor
    func testCrewAlertPollsShareOneRequestAndPublishOnlyChanges() async {
        let coordinator = await makeCoordinator()
        StubURLProtocol.handler = { req in (200, Data(Self.body(for: req.url?.path ?? "").utf8)) }
        var published = 0
        let sub = coordinator.$crewAlerts.dropFirst().sink { _ in published += 1 }
        defer { sub.cancel() }

        // The rider home, the Crew tab and the alert view ask at about the same time
        async let a: Void = coordinator.refreshCrewAlerts()
        async let b: Void = coordinator.refreshCrewAlerts()
        _ = await (a, b)
        await coordinator.refreshCrewAlerts()
        XCTAssertEqual(count("/v1/crew/alerts"), 1, "one request for the polls asking within the freshness window")
        XCTAssertEqual(coordinator.crewAlerts.map(\.id), ["s1"])
        XCTAssertEqual(published, 1)

        // Forced (a push, an answer sent): asked again — the same list isn't published again
        await coordinator.refreshCrewAlerts(force: true)
        await coordinator.refreshCrewAlerts(force: true)
        XCTAssertEqual(count("/v1/crew/alerts"), 3)
        XCTAssertEqual(published, 1, "an unchanged list redraws nothing")
    }

    func testCrewIsCachedForTheNextLaunch() throws {
        let store = LocalStore.inMemory()
        let json = #"{"id":"c1","name":"Night riders","inviteCode":"ABC123","isOwner":true,"members":[],"cautions":[]}"#
        let crew = try JSONDecoder().decode(Crew.self, from: Data(json.utf8))
        store.saveCrew(crew)
        XCTAssertEqual(store.loadCrew(), crew)
        store.saveCrew(nil)
        XCTAssertNil(store.loadCrew(), "left the crew: nothing shown at the next launch")
    }

    // MARK: - Launch restore off the main thread

    private func entry(_ id: String, _ seconds: Double) -> TimelineEntry {
        TimelineEntry(id: id, timestamp: Date(timeIntervalSince1970: seconds), type: .checkIn,
                      description: id, detail: nil)
    }

    @MainActor
    func testRestoredTimelineMergesWithEntriesAddedMeanwhile() async {
        let coordinator = await makeCoordinator()
        // An SOS / check-in entry made before the cached timeline was decoded
        coordinator.timeline = [entry("new", 3000)]
        coordinator.applyRestored(timeline: [entry("old2", 2000), entry("old1", 1000), entry("new", 3000)],
                                  familyPosts: [])
        XCTAssertEqual(coordinator.timeline.map(\.id), ["new", "old2", "old1"])

        // Nothing added meanwhile: the cached order as is
        coordinator.timeline = []
        coordinator.applyRestored(timeline: [entry("b", 2000), entry("a", 1000)], familyPosts: [])
        XCTAssertEqual(coordinator.timeline.map(\.id), ["b", "a"])
    }

    private func post(_ id: String, _ seconds: Double) -> FamilyPost {
        FamilyPost(id: id, authorId: "mom", authorName: "Mom", authorInitial: "M", authorAvatarPath: nil,
                   text: id, mediaURLs: [], createdAt: Date(timeIntervalSince1970: seconds),
                   comments: [], commentCount: 0, latitude: nil, longitude: nil, locationName: nil, delivery: nil)
    }

    @MainActor
    func testAnEntryAddedDuringTheRestoreNeverReplacesTheHistoryOnDisk() async {
        let coordinator = await makeCoordinator()
        let store = coordinator.localStore
        // The files from the last session, still being decoded
        store.saveTimeline([entry("old2", 2000), entry("old1", 1000)])
        store.saveFamilyPosts([post("p-old", 1000)])
        coordinator.timeline = []
        coordinator.familyPosts = []
        coordinator.localRestorePending = true

        // An SOS / check-in entry and a post written before the decode finished
        coordinator.addTimelineEntry(type: .checkIn, description: "new")
        coordinator.familyPosts.insert(post("p-new", 3000), at: 0)
        coordinator.persistFamilyPosts()
        // Killed now: the files must still hold the history
        XCTAssertEqual(store.loadTimeline().map(\.id), ["old2", "old1"])
        XCTAssertEqual(store.loadFamilyPosts().map(\.id), ["p-old"])

        // The restore finishes: one merged write
        coordinator.applyRestored(timeline: [entry("old2", 2000), entry("old1", 1000)],
                                  familyPosts: [post("p-old", 1000)])
        let ids = store.loadTimeline().map(\.id)
        XCTAssertEqual(ids.count, 3)
        XCTAssertEqual(Array(ids.suffix(2)), ["old2", "old1"], "the new entry first, the history kept")
        XCTAssertEqual(store.loadFamilyPosts().map(\.id), ["p-new", "p-old"])

        // Writes go through again after the restore
        coordinator.addTimelineEntry(type: .checkIn, description: "later")
        XCTAssertEqual(store.loadTimeline().count, 4)
    }

    @MainActor
    func testACancelledRestoreWritesNothing() async {
        let coordinator = await makeCoordinator()
        let store = coordinator.localStore
        store.saveTimeline([entry("old1", 1000)])
        coordinator.timeline = []
        coordinator.localRestorePending = true
        coordinator.addTimelineEntry(type: .checkIn, description: "new")
        coordinator.cancelLocalRestore()   // sign-out before the decode finished
        XCTAssertEqual(store.loadTimeline().map(\.id), ["old1"], "nothing written by the cancelled restore")
        XCTAssertFalse(coordinator.localRestorePending, "the next account's writes go through")
    }

    // MARK: - Launch flushes coalesce

    @MainActor
    func testSignInAndBecomingActiveFlushOnce() async {
        let coordinator = await makeCoordinator()
        let t = Date()
        coordinator.flushQueueAtLaunch(now: t)
        let first = coordinator.lastLaunchFlush?.at
        coordinator.flushQueueAtLaunch(now: t.addingTimeInterval(0.5))
        XCTAssertEqual(coordinator.lastLaunchFlush?.at, first, "the second flush a moment later is skipped")

        // Something queued since: flushed again
        coordinator.offlineQueue.enqueue(.init(method: "POST", path: "/v1/checkin", body: Data("{}".utf8),
                                               ownerId: "mom", createdAt: Date(), duringSOS: false))
        coordinator.flushQueueAtLaunch(now: t.addingTimeInterval(1))
        XCTAssertEqual(coordinator.lastLaunchFlush?.at, t.addingTimeInterval(1))

        // Later on: always
        coordinator.flushQueueAtLaunch(now: t.addingTimeInterval(10))
        XCTAssertEqual(coordinator.lastLaunchFlush?.at, t.addingTimeInterval(10))
    }
}
