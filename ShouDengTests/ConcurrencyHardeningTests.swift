import XCTest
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
                      owner: String? = "mom") -> OfflineQueue.Item {
        .init(method: "POST", path: path, body: json(body), ownerId: owner,
              createdAt: Date().addingTimeInterval(-ageSeconds))
    }

    private func trigger(_ clientId: String) -> SOSTriggerRequest {
        SOSTriggerRequest(protectedPersonId: "mom", triggerMethod: .longPress, latitude: nil, longitude: nil,
                          batteryLevel: 0.5, clientSOSId: clientId, clientTriggeredAt: Date())
    }

    private struct OK: Decodable { let ok: Bool }
    private struct Body: Encodable { var n = 1 }

    private func waitUntil(_ condition: @escaping () -> Bool, timeout: TimeInterval = 3) async {
        let end = Date().addingTimeInterval(timeout)
        while !condition() && Date() < end { try? await Task.sleep(nanoseconds: 20_000_000) }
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
        queue.enqueue(item("/v1/checkin"))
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

    func testSOSRetryLoopFlushesOnlySOSItems() async {
        queue.enqueue(item("/v1/heartbeat"))
        queue.enqueue(item("/v1/location/report", #"{"userId":"mom","latitude":1,"longitude":2}"#))
        queue.enqueue(item("/v1/sos/trigger", #"{"clientSOSId":"b"}"#))
        StubURLProtocol.handler = { _ in (200, Data("{}".utf8)) }
        await client.flushOfflineQueue(scope: .sosOnly)
        XCTAssertEqual(paths(), ["/v1/sos/trigger"])
        XCTAssertEqual(Set(queue.peekAll().map(\.path)), ["/v1/heartbeat", "/v1/location/report"])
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

    func testOlderLocationReportsGoAsOneBatchTheNewestOnItsOwn() async throws {
        for n in 1...5 {
            queue.enqueue(item("/v1/location/report", #"{"userId":"mom","latitude":1,"longitude":\#(n)}"#,
                               ageSeconds: Double(60 - n)))
        }
        StubURLProtocol.handler = { _ in (200, Data(#"{"success":true,"processed":4,"errors":0}"#.utf8)) }
        await client.flushOfflineQueue()

        XCTAssertEqual(paths(), ["/v1/location/report", "/v1/location/batch"])
        let single = try XCTUnwrap(StubURLProtocol.recorded.first?.body)
        XCTAssertEqual((try JSONSerialization.jsonObject(with: single) as? [String: Any])?["longitude"] as? Int, 5,
                       "the newest goes to /report (it moves the family's map)")
        let batch = try XCTUnwrap(StubURLProtocol.recorded.last?.body)
        let reports = try XCTUnwrap((try JSONSerialization.jsonObject(with: batch) as? [String: Any])?["reports"] as? [[String: Any]])
        XCTAssertEqual(reports.compactMap { $0["longitude"] as? Int }, [1, 2, 3, 4])
        XCTAssertTrue(queue.peekAll().isEmpty)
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
        XCTAssertEqual(Set(two.map(\.id)), Set(sos.map(\.id)), "SOS is never dropped, even over the cap")
        XCTAssertEqual(OfflineQueue.maxItems, 500)
    }

    func testTelemetryOlderThanAnHourExpiresSOSAndCheckInsDoNot() {
        let now = Date()
        let clockQueue = OfflineQueue(fileURL: nil, now: { now })
        clockQueue.enqueue(item("/v1/heartbeat", ageSeconds: 2 * 3600))
        clockQueue.enqueue(item("/v1/location/report", #"{"a":1}"#, ageSeconds: 3601))
        clockQueue.enqueue(item("/v1/location/report", #"{"a":2}"#, ageSeconds: 600))
        clockQueue.enqueue(item("/v1/sos/trigger", ageSeconds: 5 * 3600))
        clockQueue.enqueue(item("/v1/checkin", ageSeconds: 5 * 3600))
        clockQueue.prune()
        XCTAssertEqual(clockQueue.peekAll().map(\.path), ["/v1/location/report", "/v1/sos/trigger", "/v1/checkin"])
        XCTAssertEqual(clockQueue.peekAll().first?.body, json(#"{"a":2}"#))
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
        await fulfillment(of: [resolved], timeout: 3)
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
        await fulfillment(of: [ran], timeout: 2)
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
        XCTAssertFalse(C.shouldSendHeartbeat(audience: .none))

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

    // MARK: - Request classes

    func testCriticalPathsAndTelemetry() {
        for p in ["/v1/sos/trigger", "/v1/sos/resolve", "/v1/auth/refresh", "/v1/guardian/sos/active?personId=x",
                  "/v1/device/ble-separation", "/v1/safety-events/fall", "/v1/silent-alarm/confirm", "/v1/voice-call",
                  "/v1/safety-timer", "/v1/home-timer/dismiss", "/v1/crew/alerts"] {
            XCTAssertTrue(RequestPolicy.isCritical(path: p), p)
        }
        for p in ["/v1/heartbeat", "/v1/location/report", "/v1/checkin", "/v1/crew", "/v1/user/me", "/v1/family/feed"] {
            XCTAssertFalse(RequestPolicy.isCritical(path: p), p)
        }
        XCTAssertTrue(RequestPolicy.isTelemetry(path: "/v1/heartbeat"))
        XCTAssertTrue(RequestPolicy.isTelemetry(path: "/v1/location/report"))
        XCTAssertFalse(RequestPolicy.isTelemetry(path: "/v1/location/batch"))
        XCTAssertFalse(RequestPolicy.isTelemetry(path: "/v1/checkin"))
    }
}
