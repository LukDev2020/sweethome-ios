import Foundation

// MARK: - API Client
//
// URLSession-based HTTP client with:
//   - Bearer token auth (+ one refresh-and-retry on 401; none if the token already
//     changed since the request was built)
//   - One retry on 5xx / transport error — for idempotent methods only, after a
//     jittered exponential wait (or the server's Retry-After) within an overall
//     deadline. A POST whose response we failed to read may already have been
//     applied (SOS!).
//   - GETs time out after 10 s (uploads keep 30 s)
//   - A circuit breaker (NetworkResilience.swift) pauses non-critical traffic after
//     repeated 5xx / timeouts; SOS and sign-in always go
//   - JSON encode/decode with iso8601 dates
//   - Typed errors for UI consumption
//   - Persist-first offline queue for requests that must eventually arrive
//   - Failover to the Hong Kong relay on transport failures (BaseURLFailover)

final class APIClient {

    // MARK: - Configuration

    struct Config {
        var baseURL: String
        var timeoutInterval: TimeInterval = 30
        var maxRetries: Int = 1
        /// SOS requests fail over to the queue fast instead of waiting ~61 s.
        var sosTimeoutInterval: TimeInterval = 8
        /// Relay base URL (Info.plist API_RELAY_URL); nil/empty = no relay.
        var relayBaseURL: String? = nil
        /// SOS goes out on the other route too if the first hasn't answered by then
        /// (at once if the first fails in transit). The server dedupes the trigger.
        var sosHedgeDelay: TimeInterval = 2.5
        /// Timeout of the background GET /health route checks.
        var routeCheckTimeout: TimeInterval = 10
        /// GETs answer fast or not at all (uploads keep `timeoutInterval`).
        var getTimeoutInterval: TimeInterval = 10
        /// Retry wait: base · 2^attempt, half of it random, at most `retryMaxDelay`.
        var retryBaseDelay: TimeInterval = 1
        var retryMaxDelay: TimeInterval = 8
        /// A retry is only made if it can start within this long of the first attempt.
        var requestDeadline: TimeInterval = 25
        /// A Retry-After longer than this is not waited for in the request (it fails).
        var maxRetryAfterWait: TimeInterval = 10
    }

    private let config: Config
    private let session: URLSession
    let encoder: JSONEncoder
    let decoder: JSONDecoder
    private let tokenLock = NSLock()
    private var _accessToken: String?
    private var accessToken: String? {
        get { tokenLock.withLock { _accessToken } }
        set { tokenLock.withLock { _accessToken = newValue } }
    }
    let offlineQueue: OfflineQueue
    /// Primary ↔ relay: which base requests go to.
    let route: BaseURLFailover

    /// Called when a 401 is received. The closure should attempt a token refresh
    /// and return true if the token was refreshed successfully.
    var onUnauthorized: (() async -> Bool)?

    /// Id of the signed-in user; queued items are tagged with it and only replayed
    /// for that same user.
    var currentOwnerId: (() -> String?)?

    /// Called after a flush with the queued items that reached the server.
    var onQueuedItemsDelivered: (([OfflineQueue.Item]) -> Void)?

    private let flushLock = NSLock()
    private var isFlushing = false

    /// Pauses non-critical requests after repeated server failures.
    let breaker: CircuitBreaker
    /// When the offline queue may next send non-critical items (persisted).
    let flushBackoff: FlushBackoff

    /// Called before a request goes out (not for /v1/auth/…): the session uses it to
    /// refresh the access token ahead of its expiry. Must return at once.
    var beforeRequest: (() -> Void)?

    /// Which requests may use carrier satellite data, and how often periodic ones go.
    let satellitePolicy = SatelliteDataPolicy()

    /// - Parameter sessionConfiguration: inject a configuration with custom
    ///   `protocolClasses` (Explore Mode's DemoURLProtocol, tests).
    /// - Parameter routeLog: where route events go (default: the diagnostic log;
    ///   nothing for Explore Mode, whose sample server says nothing about the network).
    init(config: Config, offlineQueue: OfflineQueue, sessionConfiguration: URLSessionConfiguration = .default,
         defaults: UserDefaults = .standard, routeLog: BaseURLFailover.Log? = nil,
         breaker: CircuitBreaker = CircuitBreaker(), flushBackoff: FlushBackoff? = nil) {
        self.config = config
        self.offlineQueue = offlineQueue
        self.breaker = breaker
        self.flushBackoff = flushBackoff ?? FlushBackoff(defaults: defaults)
        let log = routeLog ?? (config.baseURL == DemoURLProtocol.baseURL ? { _, _ in } : BaseURLFailover.diagnosticLog)
        self.route = BaseURLFailover(primary: config.baseURL, relay: config.relayBaseURL, defaults: defaults, log: log)
        route.logConfiguration()

        let sessionConfig = sessionConfiguration
        sessionConfig.timeoutIntervalForRequest = config.timeoutInterval
        if #available(iOS 26.1, *) {
            // Each request opts in or out below (SatelliteDataPolicy); the session must allow it.
            sessionConfig.allowsUltraConstrainedNetworkAccess = true
        }
        self.session = URLSession(configuration: sessionConfig)

        self.encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .iso8601

        self.decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .custom { decoder in
            let container = try decoder.singleValueContainer()
            let string = try container.decode(String.self)
            if let date = ISODates.parse(string) { return date }
            throw DecodingError.dataCorruptedError(in: container, debugDescription: "Invalid date: \(string)")
        }
    }

    // MARK: - Token

    func setAccessToken(_ token: String?) {
        self.accessToken = token
    }

    // MARK: - GET

    func get<T: Decodable>(_ path: String) async throws -> T {
        let request = try buildRequest(path: path, method: "GET", body: nil as Empty?)
        return try await execute(request)
    }

    /// GET where a 4xx answer carrying a JSON `code` throws `APIServerError`
    /// (so the caller can tell failures apart) instead of the generic `APIError`.
    func getReportingCode<T: Decodable>(_ path: String) async throws -> T {
        let request = try buildRequest(path: path, method: "GET", body: nil as Empty?)
        return try await execute(request, reportsErrorCode: true)
    }

    /// GET with `If-None-Match`: `.notModified` when the server answers 304 (keep what
    /// you have). A server without ETag support always answers `.fresh(…, etag: nil)`.
    func getConditional<T: Decodable>(_ path: String, etag: String?) async throws -> ConditionalGet<T> {
        var request = try buildRequest(path: path, method: "GET", body: nil as Empty?)
        // Our own conditional request: URLCache must not answer or revalidate it itself
        request.cachePolicy = .reloadIgnoringLocalCacheData
        if let etag { request.setValue(etag, forHTTPHeaderField: "If-None-Match") }
        let raw: HTTPResult = try await execute(request)
        if raw.status == 304 { return .notModified }
        do {
            return .fresh(try decoder.decode(T.self, from: raw.data), etag: raw.etag)
        } catch {
            throw APIError.decoding(error)
        }
    }

    // MARK: - POST

    func post<B: Encodable, T: Decodable>(_ path: String, body: B) async throws -> T {
        let request = try buildRequest(path: path, method: "POST", body: body)
        return try await execute(request)
    }

    /// POST counterpart of `getReportingCode`.
    func postReportingCode<B: Encodable, T: Decodable>(_ path: String, body: B) async throws -> T {
        let request = try buildRequest(path: path, method: "POST", body: body)
        return try await execute(request, reportsErrorCode: true)
    }

    /// POST that must not trigger the 401 → refresh path (the refresh call itself:
    /// a 401 there awaiting a refresh would wait on itself forever).
    func postWithoutRefresh<B: Encodable, T: Decodable>(_ path: String, body: B) async throws -> T {
        let request = try buildRequest(path: path, method: "POST", body: body)
        return try await execute(request, allowRefresh: false)
    }

    // MARK: - PUT

    func put<B: Encodable, T: Decodable>(_ path: String, body: B) async throws -> T {
        let request = try buildRequest(path: path, method: "PUT", body: body)
        return try await execute(request)
    }

    // MARK: - DELETE

    func delete<T: Decodable>(_ path: String) async throws -> T {
        let request = try buildRequest(path: path, method: "DELETE", body: nil as Empty?)
        return try await execute(request)
    }

    /// DELETE with a JSON body, for sign-out: the request (with the current access
    /// token) is built now, so the caller may clear the session right after this
    /// returns. Sent once in the background, never queued, and a 401 starts no token
    /// refresh. The task's value is true when the server accepted it.
    @discardableResult
    func delete<B: Encodable>(_ path: String, body: B) -> Task<Bool, Never> {
        guard let request = try? buildRequest(path: path, method: "DELETE", body: body) else {
            return Task { false }
        }
        return Task {
            do {
                let _: EmptyResponse = try await self.execute(request, allowRefresh: false)
                return true
            } catch {
                return false
            }
        }
    }

    // MARK: - Fire-and-Forget (queues offline if network fails)

    func postQueued<B: Encodable>(_ path: String, body: B) {
        postQueued(path, body: body, onResult: nil)
    }

    /// Fire-and-forget with optional result callback for critical operations (e.g. SOS).
    /// The item is enqueued to disk FIRST so it survives app termination, then sent
    /// immediately if possible.
    func postQueued<B: Encodable>(_ path: String, body: B, onResult: ((Bool) -> Void)?) {
        // On satellite, periodic heartbeats / location reports are thinned: a skipped
        // one is neither sent nor queued (a stale heartbeat has no value later).
        if satellitePolicy.shouldSkip(path: path) {
            onResult?(false)
            return
        }
        guard let bodyData = try? encoder.encode(body) else {
            onResult?(false)
            return
        }
        let (itemId, claimed) = offlineQueue.enqueueAndClaim(OfflineQueue.Item(
            method: "POST", path: path, body: bodyData, ownerId: currentOwnerId?()
        ))
        // The same request is being sent already (a flush): don't send it twice
        guard claimed else {
            onResult?(false)
            return
        }
        // The server is struggling: it waits in the queue (only the newest heartbeat is
        // kept) and goes with the next flush. SOS and safety items always go now.
        guard mayAttemptNow(path: path) else {
            offlineQueue.release([itemId])
            onResult?(false)
            return
        }

        Task {
            let delivered = await self.sendQueuedNow(itemId: itemId, path: path, body: bodyData, timeout: nil)
            self.offlineQueue.release([itemId])
            await MainActor.run { onResult?(delivered != nil) }
            // Answered: whatever waited in the queue can go now
            if delivered != nil, !RequestPolicy.isCritical(path: path),
               self.offlineQueue.peekAvailable().contains(where: { $0.ownerId == self.currentOwnerId?() }) {
                await self.flushOfflineQueue()
            }
        }
    }

    /// Whether a queued request may be sent at once (otherwise it waits for a flush).
    func mayAttemptNow(path: String) -> Bool {
        if RequestPolicy.isCritical(path: path) { return true }
        if breaker.isOpen { return false }
        if RequestPolicy.isTelemetry(path: path), flushBackoff.isWaiting { return false }
        return true
    }

    /// SOS delivery: persist first, then try immediately with a short timeout.
    /// Returns the decoded response if the server answered in time; otherwise the
    /// request stays queued for the next flush (connectivity change, foreground).
    func postSOS<B: Encodable, T: Decodable>(_ path: String, body: B) async -> T? {
        guard let bodyData = try? encoder.encode(body) else { return nil }
        // Marked in flight so a flush running meanwhile doesn't send it a second time
        // (it would be harmless — the server dedupes — but it is load). An identical
        // one already in flight is sent anyway: an SOS never waits.
        let (itemId, claimed) = offlineQueue.enqueueAndClaim(OfflineQueue.Item(
            method: "POST", path: path, body: bodyData, ownerId: currentOwnerId?()
        ))
        defer { if claimed { offlineQueue.release([itemId]) } }
        let data: Data?
        if route.relay != nil {
            data = await sendSOSOnBothRoutes(itemId: itemId, path: path, body: bodyData)
        } else {
            data = await sendQueuedNow(itemId: itemId, path: path, body: bodyData, timeout: config.sosTimeoutInterval)
        }
        guard let data else { return nil }
        return try? decoder.decode(T.self, from: data)
    }

    private enum SOSAttempt {
        case delivered(Data)
        /// The server answered without accepting it (4xx/5xx; the queue keeps or drops it).
        case answered
        case failedInTransit
        case hedgeTimer
    }

    /// SOS never waits on a slow or blocked primary: the preferred route starts at
    /// once, the other one after `sosHedgeDelay` — or as soon as the first fails in
    /// transit. The first 2xx wins. Sending twice is safe: the server keeps one active
    /// SOS per person and dedupes by clientSOSId.
    private func sendSOSOnBothRoutes(itemId: String, path: String, body: Data) async -> Data? {
        let first = route.current
        guard let second = route.alternate(to: first) else { return nil }
        let timeout = config.sosTimeoutInterval
        let hedge = config.sosHedgeDelay

        let attempt: (String) async -> SOSAttempt = { [self] base in
            do {
                let (data, http) = try await self.sendSOSOnce(base: base, path: path, body: body, timeout: timeout)
                self.route.noteAnswered(base, status: http.statusCode)
                switch Self.disposition(for: http.statusCode) {
                case .delivered:
                    self.offlineQueue.removeItems(withIds: [itemId])
                    return .delivered(data)
                case .drop:
                    self.offlineQueue.removeItems(withIds: [itemId])
                    return .answered
                case .keep, .stopFlush:
                    return .answered
                }
            } catch {
                self.route.noteTransportFailure(base, error: error, path: path)
                return .failedInTransit
            }
        }

        return await withTaskGroup(of: (String?, SOSAttempt).self) { group in
            group.addTask { (first, await attempt(first)) }
            group.addTask {
                try? await Task.sleep(nanoseconds: UInt64(hedge * 1_000_000_000))
                return (nil, .hedgeTimer)
            }
            var secondStarted = false
            var firstFailedInTransit = false
            var anyAnswer = false
            var pending = 1
            func startSecond() {
                guard !secondStarted else { return }
                secondStarted = true
                pending += 1
                group.addTask { (second, await attempt(second)) }
            }
            for await (base, outcome) in group {
                switch outcome {
                case .hedgeTimer:
                    // The first route answered already (e.g. 5xx): the server is reachable
                    if !anyAnswer, !secondStarted {
                        route.note("sosHedged", ["from": route.routeName(first), "to": route.routeName(second)])
                        startSecond()
                    }
                    continue
                case .delivered(let data):
                    group.cancelAll()
                    route.note("sosDelivered", ["route": route.routeName(base), "hedged": secondStarted ? "yes" : "no"])
                    if base == second {
                        if firstFailedInTransit {
                            route.failedInTransit(on: first, thenAnswered: second)
                        } else {
                            // The first route was only slow (or blocked by a black hole): find out
                            checkRoutesInBackground(afterFailure: true)
                        }
                    }
                    return data
                case .answered:
                    anyAnswer = true
                case .failedInTransit:
                    if base == first {
                        firstFailedInTransit = true
                        startSecond()
                    }
                }
                pending -= 1
                // Nothing in flight, and nothing more to start
                if pending == 0 && (secondStarted || anyAnswer) { break }
            }
            group.cancelAll()
            return nil
        }
    }

    /// One SOS attempt on `base` (with the one refresh-and-retry on 401).
    private func sendSOSOnce(base: String, path: String, body: Data, timeout: TimeInterval) async throws -> (Data, HTTPURLResponse) {
        var request = try buildRawRequest(path: path, method: "POST", base: base)
        request.httpBody = body
        request.timeoutInterval = timeout
        var (data, response) = try await session.data(for: request)
        if (response as? HTTPURLResponse)?.statusCode == 401, await renewAfter401(request) {
            var retry = try buildRawRequest(path: path, method: "POST", base: base)
            retry.httpBody = body
            retry.timeoutInterval = timeout
            (data, response) = try await session.data(for: retry)
        }
        guard let http = response as? HTTPURLResponse else { throw APIError.unknown }
        return (data, http)
    }

    /// Sends one queued item. Removes it from the queue when the server accepted
    /// it or permanently rejected it; returns the response body on 2xx.
    /// The caller has claimed `itemId` (in flight) and releases it afterwards.
    private func sendQueuedNow(itemId: String, path: String, body: Data, timeout: TimeInterval?) async -> Data? {
        do {
            // Queued items are resent until delivered anyway: failing over is safe
            var request = try buildRawRequest(path: path, method: "POST")
            request.httpBody = body
            if let timeout { request.timeoutInterval = timeout }
            var (data, response) = try await send(request, resendIfAmbiguous: true)
            if (response as? HTTPURLResponse)?.statusCode == 401, await renewAfter401(request) {
                var retry = try buildRawRequest(path: path, method: "POST")
                retry.httpBody = body
                if let timeout { retry.timeoutInterval = timeout }
                (data, response) = try await send(retry, resendIfAmbiguous: true)
            }
            guard let http = response as? HTTPURLResponse else { return nil }
            switch Self.disposition(for: http.statusCode) {
            case .delivered:
                offlineQueue.removeItems(withIds: [itemId])
                return data
            case .drop:
                offlineQueue.removeItems(withIds: [itemId])
                return nil
            case .keep:
                return nil
            case .stopFlush:
                // The server is struggling: the queue holds back for a while
                flushBackoff.recordFailure(retryAfter: Backoff.retryAfter(http))
                return nil
            }
        } catch {
            // Network error — already in queue, will be flushed later
            if CircuitBreaker.isServerFailure(error) { flushBackoff.recordFailure(retryAfter: nil) }
            return nil
        }
    }

    /// After a 401: true if the request may be sent again with the current token —
    /// because it already changed since `request` was built (another request
    /// refreshed it meanwhile: no second refresh), or a refresh just worked.
    private func renewAfter401(_ request: URLRequest) async -> Bool {
        let used = request.value(forHTTPHeaderField: "Authorization")
        if let token = accessToken, "Bearer \(token)" != used { return true }
        guard let refresh = onUnauthorized else { return false }
        return await refresh()
    }

    // MARK: - Flush Offline Queue

    enum Disposition: Equatable { case delivered, drop, keep, stopFlush }

    /// What to do with a queued item after the server answered `status`.
    /// `.stopFlush` keeps it too, and stops the flush with a backoff.
    static func disposition(for status: Int) -> Disposition {
        switch status {
        case 200...399: return .delivered
        case 401: return .keep        // token problem — try again after refresh / next login
        case 408: return .stopFlush   // request timeout — the server is slow: back off
        case 429: return .stopFlush   // rate limited — keep everything, back off
        case 400...499: return .drop  // permanent client error (validation, forbidden, gone)
        default: return .stopFlush    // 5xx — keep, back off, retry later
        }
    }

    /// Which queued items a flush may send.
    enum FlushScope: Equatable {
        case all
        /// The SOS retry loop: SOS items only (telemetry waits for a normal flush).
        case sosOnly
    }

    /// One request of a flush: a queued item, or older location reports sent together.
    private enum FlushSend {
        case single(OfflineQueue.Item)
        case locationBatch([OfflineQueue.Item], Data)

        var items: [OfflineQueue.Item] {
            switch self {
            case .single(let item): return [item]
            case .locationBatch(let items, _): return items
            }
        }

        var request: (path: String, method: String, body: Data?) {
            switch self {
            case .single(let item): return (item.path, item.method, item.body)
            case .locationBatch(_, let data): return ("/v1/location/batch", "POST", data)
            }
        }
    }

    /// Most location reports in one POST /v1/location/batch (the server's own cap).
    static let locationBatchSize = 100

    /// Sends what the queue holds, SOS first. Stops at the first sign of a struggling
    /// server (5xx, 408, 429, timeout) and holds non-critical items back for a jittered,
    /// growing time (or the server's Retry-After); SOS and safety items always go.
    /// Only the newest heartbeat and the newest location report go one by one; older
    /// location reports go together to /v1/location/batch.
    func flushOfflineQueue(scope: FlushScope = .all) async {
        let started: Bool = flushLock.withLock {
            if isFlushing { return false }
            isFlushing = true
            return true
        }
        guard started else { return }
        defer { flushLock.withLock { isFlushing = false } }

        let owner = currentOwnerId?()
        guard owner != nil else { return }
        offlineQueue.prune()
        // Only replay items queued by the signed-in user (or legacy untagged items),
        // and not those being sent right now
        var items = offlineQueue.peekAvailable().filter { $0.ownerId == nil || $0.ownerId == owner }
        if scope == .sosOnly { items = items.filter(\.isSOS) }
        // The server struggled a moment ago: only SOS and safety items go now
        let holding = flushBackoff.isWaiting || breaker.isOpen
        let heldBack = holding ? items.filter { !$0.isCritical }.count : 0
        if holding { items = items.filter(\.isCritical) }
        guard !items.isEmpty else {
            if heldBack > 0 { Diag.log(.upload, "queueFlush", ["held": "\(heldBack)", "until": "backoff"]) }
            return
        }

        let claimed = offlineQueue.claim(items.map(\.id))
        defer { offlineQueue.release(claimed) }
        items = items.filter { claimed.contains($0.id) }

        var done = Set<String>()
        var delivered: [OfflineQueue.Item] = []
        var didRefreshToken = false
        var dropped: [String] = []
        var stoppedBy: String?
        var coalesced = 0

        // Order: SOS, other safety items, everything else, then telemetry
        let byAge: (OfflineQueue.Item, OfflineQueue.Item) -> Bool = { $0.createdAt < $1.createdAt }
        var sends: [FlushSend] = items.filter(\.isSOS).map { .single($0) }
        sends += items.filter { $0.isCritical && !$0.isSOS }.map { .single($0) }
        sends += items.filter { !$0.isCritical && !$0.isTelemetry }.map { .single($0) }
        let locations = items.filter { $0.isLocationReport && !$0.isCritical }.sorted(by: byAge)
        if let newest = locations.last { sends.append(.single(newest)) }
        let heartbeats = items.filter { $0.isHeartbeat && !$0.isCritical }.sorted(by: byAge)
        if let newest = heartbeats.last { sends.append(.single(newest)) }
        // An older heartbeat says nothing the newest doesn't
        for old in heartbeats.dropLast() {
            done.insert(old.id)
            coalesced += 1
        }
        var older = Array(locations.dropLast())
        while !older.isEmpty {
            let chunk = Array(older.prefix(Self.locationBatchSize))
            older.removeFirst(chunk.count)
            if let body = Self.locationBatchBody(chunk) {
                sends.append(.locationBatch(chunk, body))
            } else {
                sends += chunk.map { .single($0) }
            }
        }

        itemLoop: for send in sends {
            let (path, method, body) = send.request
            do {
                var request = try buildRawRequest(path: path, method: method)
                request.httpBody = body
                var (_, response) = try await self.send(request, resendIfAmbiguous: true)
                if (response as? HTTPURLResponse)?.statusCode == 401, !didRefreshToken {
                    didRefreshToken = true
                    if await renewAfter401(request) {
                        var retry = try buildRawRequest(path: path, method: method)
                        retry.httpBody = body
                        (_, response) = try await self.send(retry, resendIfAmbiguous: true)
                    }
                }
                guard let http = response as? HTTPURLResponse else { continue }
                switch Self.disposition(for: http.statusCode) {
                case .delivered:
                    send.items.forEach { done.insert($0.id) }
                    delivered += send.items
                case .drop:
                    send.items.forEach { done.insert($0.id) }
                    dropped.append("\(DiagnosticLog.pathOnly(path)) \(http.statusCode)")
                case .keep:
                    break
                case .stopFlush:
                    // 5xx / 408 / 429: keep everything and give the server room
                    stoppedBy = "\(http.statusCode)"
                    let wait = flushBackoff.recordFailure(retryAfter: Backoff.retryAfter(http))
                    Diag.log(.upload, "queueBackoff", ["wait": "\(Int(wait))s", "status": "\(http.statusCode)"])
                    break itemLoop
                }
            } catch {
                // Offline again (or the server didn't answer): stop, keep the rest
                stoppedBy = DiagnosticLog.describe(error)
                if CircuitBreaker.isServerFailure(error) {
                    let wait = flushBackoff.recordFailure(retryAfter: nil)
                    Diag.log(.upload, "queueBackoff", ["wait": "\(Int(wait))s", "status": "timeout"])
                }
                break itemLoop
            }
        }
        if stoppedBy == nil, !delivered.isEmpty { flushBackoff.recordSuccess() }
        offlineQueue.removeItems(withIds: done)
        var summary = ["queued": "\(items.count)", "delivered": "\(delivered.count)",
                       "kept": "\(items.count - done.count)"]
        if coalesced > 0 { summary["coalesced"] = "\(coalesced)" }
        if heldBack > 0 { summary["held"] = "\(heldBack)" }
        if delivered.contains(where: \.isSOS) { summary["sos"] = "delivered" }
        else if items.contains(where: \.isSOS) { summary["sos"] = "stillQueued" }
        if let stoppedBy { summary["stopped"] = stoppedBy }
        Diag.log(.upload, "queueFlush", summary)
        // Refused for good (4xx): say which, so a lost check-in can be explained
        for d in dropped.prefix(5) { Diag.log(.upload, "dropped", ["request": d]) }
        if !delivered.isEmpty {
            let callback = onQueuedItemsDelivered
            let deliveredItems = delivered
            await MainActor.run { callback?(deliveredItems) }
        }
    }

    /// `{"reports": [...]}` from queued /v1/location/report bodies; nil if one can't be read.
    static func locationBatchBody(_ items: [OfflineQueue.Item]) -> Data? {
        var reports: [Any] = []
        for item in items {
            guard let body = item.body,
                  let object = try? JSONSerialization.jsonObject(with: body) as? [String: Any] else { return nil }
            reports.append(object)
        }
        return try? JSONSerialization.data(withJSONObject: ["reports": reports])
    }

    // MARK: - Private

    private func buildRequest<B: Encodable>(path: String, method: String, body: B?) throws -> URLRequest {
        var request = try buildRawRequest(path: path, method: method)
        if let body, !(body is Empty) {
            request.httpBody = try encoder.encode(body)
        }
        return request
    }

    /// Test hook: sees every request any APIClient builds (Explore Mode isolation tests).
    nonisolated(unsafe) static var requestObserver: ((URLRequest) -> Void)?

    func buildRawRequest(path: String, method: String) throws -> URLRequest {
        try buildRawRequest(path: path, method: method, base: route.current)
    }

    func buildRawRequest(path: String, method: String, base: String) throws -> URLRequest {
        guard let url = URL(string: base + path) else {
            throw APIError.invalidURL
        }
        defer { if let observer = Self.requestObserver { observer(URLRequest(url: url)) } }
        var request = URLRequest(url: url)
        request.httpMethod = method
        // A GET answers fast or not at all; uploads keep the session's 30 s
        if method == "GET" { request.timeoutInterval = config.getTimeoutInterval }
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if let token = accessToken {
            request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        }
        if #available(iOS 26.1, *) {
            request.allowsUltraConstrainedNetworkAccess = SatelliteDataPolicy.allowsSatellite(path: path)
        }
        return request
    }

    // MARK: - Route failover

    private func send(_ request: URLRequest, resendIfAmbiguous: Bool) async throws -> (Data, URLResponse) {
        var tried = false
        return try await send(request, resendIfAmbiguous: resendIfAmbiguous, triedOtherRoute: &tried)
    }

    /// Sends `request` on the current route; on a transport failure, once more on the
    /// other route — if the request certainly never arrived, or `resendIfAmbiguous`.
    private func send(_ request: URLRequest, resendIfAmbiguous: Bool,
                      triedOtherRoute: inout Bool) async throws -> (Data, URLResponse) {
        // Built before the route changed (e.g. a 401 retry): use the current one
        var request = request
        if let base = route.base(of: request.url), base != route.current,
           let moved = route.rebased(request, to: route.current) {
            request = moved
        }
        let base = route.base(of: request.url)
        let path = route.apiPath(of: request.url)
        do {
            let result = try await session.data(for: request)
            let status = (result.1 as? HTTPURLResponse)?.statusCode
            route.noteAnswered(base, status: status)
            noteForBreaker(status: status)
            if let base, base == route.relay { checkRoutesInBackground(afterFailure: false) }
            return result
        } catch {
            route.noteTransportFailure(base, error: error, path: path)
            if CircuitBreaker.isServerFailure(error) { breaker.recordFailure() }
            let failure = BaseURLFailover.classify(error)
            guard let base, let other = route.alternate(to: base),
                  failure == .neverSent || failure == .ambiguous else { throw error }
            // A plain timeout is not resent on the other route: the relay fronts the
            // same backend, and a slow backend would get the request twice. (A blocked
            // primary is found by the route check below and used from then on.)
            let timedOut = (error as? URLError)?.code == .timedOut
            guard !timedOut, failure == .neverSent || resendIfAmbiguous,
                  let moved = route.rebased(request, to: other) else {
                // Not resent: find out which route works for the next request
                checkRoutesInBackground(afterFailure: true)
                throw error
            }
            triedOtherRoute = true
            let result: (Data, URLResponse)
            do {
                result = try await session.data(for: moved)
            } catch let second {
                route.noteFailover(from: base, to: other, path: path, status: nil, error: second)
                throw second
            }
            let status = (result.1 as? HTTPURLResponse)?.statusCode
            route.noteFailover(from: base, to: other, path: path, status: status, error: nil)
            route.noteAnswered(other, status: status)
            noteForBreaker(status: status)
            // A gateway error is the relay answering without reaching the backend
            if let status, !Self.isGatewayError(status) {
                route.failedInTransit(on: base, thenAnswered: other)
            }
            return result
        }
    }

    /// GET /health on both routes (in the background) and prefer the one that answers.
    /// After a failure at most once a minute; while on the relay at most hourly.
    func checkRoutesInBackground(afterFailure: Bool) {
        guard let relay = route.relay, route.claimCheck(afterFailure: afterFailure) else { return }
        let primary = route.primary
        Task.detached(priority: .utility) { [weak self] in
            guard let self else { return }
            async let p = self.answersHealth(primary)
            async let r = self.answersHealth(relay)
            let (primaryAnswered, relayAnswered) = await (p, r)
            let before = self.route.current
            self.route.recordCheck(primaryAnswered: primaryAnswered, relayAnswered: relayAnswered,
                                   trigger: afterFailure ? "afterFailure" : "hourly")
            // The timeouts were a blocked route, not a struggling server
            if self.route.current != before { self.breaker.recordSuccess() }
        }
    }

    /// Any HTTP answer below 500 means the server is fine; 5xx counts against it.
    private func noteForBreaker(status: Int?) {
        guard let status else { return }
        if CircuitBreaker.isServerFailure(status: status) { breaker.recordFailure() } else { breaker.recordSuccess() }
    }

    static func isGatewayError(_ status: Int) -> Bool { [502, 503, 504].contains(status) }

    /// Route checks run without the access token.
    func answersHealth(_ base: String) async -> Bool {
        guard let url = URL(string: base + "/health") else { return false }
        var request = URLRequest(url: url)
        request.timeoutInterval = config.routeCheckTimeout
        guard let (_, response) = try? await session.data(for: request) else { return false }
        return (response as? HTTPURLResponse)?.statusCode == 200
    }

    private static func isIdempotent(_ request: URLRequest) -> Bool {
        ["GET", "PUT", "DELETE", "HEAD"].contains(request.httpMethod ?? "GET")
    }

    private func execute<T: Decodable>(_ request: URLRequest, attempt: Int = 0, allowRefresh: Bool = true,
                                       reportsErrorCode: Bool = false, startedAt: Date = Date()) async throws -> T {
        let path = route.apiPath(of: request.url)
        if attempt == 0 {
            // The server is struggling: non-critical requests wait (fail at once)
            guard breaker.allows(path: path) else { throw APIError.serverError(503) }
            if !path.hasPrefix("/v1/auth/") { beforeRequest?() }
        }
        let data: Data
        let response: URLResponse
        var triedOtherRoute = false
        do {
            // A POST whose fate is unknown is not resent (it may have been applied)
            (data, response) = try await send(request, resendIfAmbiguous: Self.isIdempotent(request),
                                              triedOtherRoute: &triedOtherRoute)
        } catch {
            // Transport error: the server may or may not have applied a POST.
            // Trying the other route already was the retry.
            if Self.isIdempotent(request), attempt < config.maxRetries, !triedOtherRoute,
               breaker.allows(path: path),
               let wait = retryWait(attempt: attempt, retryAfter: nil, startedAt: startedAt) {
                try await Task.sleep(nanoseconds: PollInterval.nanoseconds(wait))
                return try await execute(request, attempt: attempt + 1, allowRefresh: allowRefresh,
                                         reportsErrorCode: reportsErrorCode, startedAt: startedAt)
            }
            throw APIError.networkError(error)
        }

        guard let http = response as? HTTPURLResponse else {
            throw APIError.unknown
        }

        if reportsErrorCode, (400...499).contains(http.statusCode), http.statusCode != 401,
           let coded = APIServerError(status: http.statusCode, body: data) {
            throw coded
        }

        if T.self == HTTPResult.self, http.statusCode == 304 || (200...299).contains(http.statusCode) {
            return HTTPResult(status: http.statusCode, data: data,
                              etag: http.value(forHTTPHeaderField: "ETag")) as! T
        }

        switch http.statusCode {
        case 200...299:
            if T.self == EmptyResponse.self {
                return EmptyResponse() as! T
            }
            if T.self == RawResponse.self {
                return RawResponse(data: data) as! T
            }
            do {
                return try decoder.decode(T.self, from: data)
            } catch {
                // Never retry on a decode error: the request already succeeded.
                throw APIError.decoding(error)
            }
        case 401:
            // Attempt token refresh on first 401 — unless another request already
            // replaced the token this one was sent with (then just use the new one)
            if allowRefresh, attempt == 0, await renewAfter401(request) {
                var retryRequest = request
                if let token = self.accessToken {
                    retryRequest.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
                }
                return try await execute(retryRequest, attempt: attempt + 1, allowRefresh: false,
                                         reportsErrorCode: reportsErrorCode, startedAt: startedAt)
            }
            throw APIError.unauthorized
        case 403:
            throw APIError.forbidden
        case 404:
            throw APIError.notFound
        case 409:
            throw APIError.conflict
        case 422:
            let detail = try? decoder.decode(ValidationError.self, from: data)
            throw APIError.validation(detail?.message ?? LanguageManager.shared.localized("api.error.validation"))
        case 429:
            throw APIError.rateLimited
        case 500...599:
            if Self.isIdempotent(request), attempt < config.maxRetries, breaker.allows(path: path),
               let wait = retryWait(attempt: attempt, retryAfter: Backoff.retryAfter(http), startedAt: startedAt) {
                try await Task.sleep(nanoseconds: PollInterval.nanoseconds(wait))
                return try await execute(request, attempt: attempt + 1, allowRefresh: allowRefresh,
                                         reportsErrorCode: reportsErrorCode, startedAt: startedAt)
            }
            throw APIError.serverError(http.statusCode)
        default:
            throw APIError.serverError(http.statusCode)
        }
    }

    /// How long to wait before retry `attempt + 1`, or nil if it shouldn't be made:
    /// the server asked for longer than `maxRetryAfterWait`, or it would start after
    /// the request's overall deadline.
    func retryWait(attempt: Int, retryAfter: TimeInterval?, startedAt: Date, now: Date = Date()) -> TimeInterval? {
        let wait: TimeInterval
        if let retryAfter {
            guard retryAfter <= config.maxRetryAfterWait else { return nil }
            wait = Backoff.spread(retryAfter: retryAfter)
        } else {
            wait = Backoff.equalJitter(attempt: attempt, base: config.retryBaseDelay, cap: config.retryMaxDelay)
        }
        guard now.timeIntervalSince(startedAt) + wait <= config.requestDeadline else { return nil }
        return wait
    }
}

// MARK: - Placeholder for nil body

private struct Empty: Encodable {}

// MARK: - API Errors

enum APIError: LocalizedError {
    case invalidURL
    case unauthorized
    case forbidden
    case notFound
    case conflict
    case validation(String)
    case rateLimited
    case serverError(Int)
    case networkError(Error)
    case decoding(Error)
    case unknown

    /// A failure that says nothing about whether the session is valid
    /// (offline, timeout, server trouble, rate limit).
    var isTransient: Bool {
        switch self {
        case .networkError, .serverError, .rateLimited, .unknown: return true
        default: return false
        }
    }

    var errorDescription: String? {
        switch self {
        case .invalidURL:           return LanguageManager.shared.localized("api.error.invalidURL")
        case .unauthorized:         return LanguageManager.shared.localized("api.error.unauthorized")
        case .forbidden:            return LanguageManager.shared.localized("api.error.forbidden")
        case .notFound:             return LanguageManager.shared.localized("api.error.notFound")
        case .conflict:             return LanguageManager.shared.localized("api.error.conflict")
        case .validation(let msg):  return msg
        case .rateLimited:          return LanguageManager.shared.localized("api.error.rateLimited")
        case .serverError(let c):   return String(format: LanguageManager.shared.localized("api.error.server"), c)
        case .networkError:         return LanguageManager.shared.localized("api.error.network")
        case .decoding:             return LanguageManager.shared.localized("api.error.decoding")
        case .unknown:              return LanguageManager.shared.localized("api.error.unknown")
        }
    }
}

// MARK: - Coded Server Error

/// A 4xx answer whose body names the failure, e.g.
/// `{"error": "Invite has expired", "code": "INVITE_EXPIRED"}`.
struct APIServerError: LocalizedError, Equatable {
    let status: Int
    let code: String
    let message: String?
    /// Other fields of the body (numbers, booleans and strings only).
    var details: [String: String] = [:]

    init(status: Int, code: String, message: String? = nil, details: [String: String] = [:]) {
        self.status = status
        self.code = code
        self.message = message
        self.details = details
    }

    /// nil when the body has no `code` string.
    init?(status: Int, body: Data) {
        guard let object = try? JSONSerialization.jsonObject(with: body) as? [String: Any],
              let code = object["code"] as? String, !code.isEmpty else { return nil }
        self.status = status
        self.code = code
        self.message = object["error"] as? String
        for (key, value) in object where key != "code" && key != "error" {
            if let n = value as? NSNumber {
                // JSON booleans arrive as NSNumber too
                details[key] = CFGetTypeID(n) == CFBooleanGetTypeID() ? (n.boolValue ? "true" : "false") : n.stringValue
            } else if let s = value as? String {
                details[key] = s
            }
        }
    }

    var errorDescription: String? { message ?? code }
}

// MARK: - Server Validation Error

struct ValidationError: Codable {
    let message: String
}

/// A 2xx or 304 answer with its status and ETag (conditional GETs).
struct HTTPResult: Decodable {
    let status: Int
    let data: Data
    let etag: String?
    init(status: Int, data: Data, etag: String?) {
        self.status = status
        self.data = data
        self.etag = etag
    }
    init(from decoder: Decoder) throws {
        throw DecodingError.dataCorrupted(.init(codingPath: [], debugDescription: "HTTPResult is not decoded"))
    }
}

enum ConditionalGet<T> {
    case notModified
    case fresh(T, etag: String?)
}

/// The response body as-is (e.g. the account data export, saved to a file).
struct RawResponse: Decodable {
    let data: Data
    init(data: Data) { self.data = data }
    init(from decoder: Decoder) throws {
        throw DecodingError.dataCorrupted(.init(codingPath: [], debugDescription: "RawResponse is not decoded"))
    }
}

/// ISO 8601 parsing with two shared formatters. The decoders used to build a new
/// ISO8601DateFormatter for every date in every response (feeds, timelines…),
/// which is expensive. ISO8601DateFormatter is thread-safe.
enum ISODates {
    nonisolated(unsafe) private static let fractional: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()
    nonisolated(unsafe) private static let whole: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime]
        return f
    }()

    nonisolated static func parse(_ string: String) -> Date? {
        fractional.date(from: string) ?? whole.date(from: string)
    }
}
