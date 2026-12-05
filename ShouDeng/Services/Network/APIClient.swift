import Foundation

// MARK: - API Client
//
// URLSession-based HTTP client with:
//   - Bearer token auth (+ one refresh-and-retry on 401)
//   - One retry on 5xx / transport error — for idempotent methods only. A POST
//     whose response we failed to read may already have been applied (SOS!).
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

    /// Which requests may use carrier satellite data, and how often periodic ones go.
    let satellitePolicy = SatelliteDataPolicy()

    /// - Parameter sessionConfiguration: inject a configuration with custom
    ///   `protocolClasses` (Explore Mode's DemoURLProtocol, tests).
    /// - Parameter routeLog: where route events go (default: the diagnostic log;
    ///   nothing for Explore Mode, whose sample server says nothing about the network).
    init(config: Config, offlineQueue: OfflineQueue, sessionConfiguration: URLSessionConfiguration = .default,
         defaults: UserDefaults = .standard, routeLog: BaseURLFailover.Log? = nil) {
        self.config = config
        self.offlineQueue = offlineQueue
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
        let itemId = offlineQueue.enqueue(OfflineQueue.Item(
            method: "POST", path: path, body: bodyData, ownerId: currentOwnerId?()
        ))

        Task {
            let delivered = await self.sendQueuedNow(itemId: itemId, path: path, body: bodyData, timeout: nil)
            await MainActor.run { onResult?(delivered != nil) }
        }
    }

    /// SOS delivery: persist first, then try immediately with a short timeout.
    /// Returns the decoded response if the server answered in time; otherwise the
    /// request stays queued for the next flush (connectivity change, foreground).
    func postSOS<B: Encodable, T: Decodable>(_ path: String, body: B) async -> T? {
        guard let bodyData = try? encoder.encode(body) else { return nil }
        let itemId = offlineQueue.enqueue(OfflineQueue.Item(
            method: "POST", path: path, body: bodyData, ownerId: currentOwnerId?()
        ))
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
        if (response as? HTTPURLResponse)?.statusCode == 401, let refresh = onUnauthorized, await refresh() {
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
    private func sendQueuedNow(itemId: String, path: String, body: Data, timeout: TimeInterval?) async -> Data? {
        do {
            // Queued items are resent until delivered anyway: failing over is safe
            var request = try buildRawRequest(path: path, method: "POST")
            request.httpBody = body
            if let timeout { request.timeoutInterval = timeout }
            var (data, response) = try await send(request, resendIfAmbiguous: true)
            if (response as? HTTPURLResponse)?.statusCode == 401, let refresh = onUnauthorized, await refresh() {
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
            case .keep, .stopFlush:
                return nil
            }
        } catch {
            // Network error — already in queue, will be flushed later
            return nil
        }
    }

    // MARK: - Flush Offline Queue

    enum Disposition: Equatable { case delivered, drop, keep, stopFlush }

    /// What to do with a queued item after the server answered `status`.
    static func disposition(for status: Int) -> Disposition {
        switch status {
        case 200...399: return .delivered
        case 401: return .keep        // token problem — try again after refresh / next login
        case 408: return .keep        // request timeout
        case 429: return .stopFlush   // rate limited — keep everything, back off
        case 400...499: return .drop  // permanent client error (validation, forbidden, gone)
        default: return .keep         // 5xx — retry later
        }
    }

    func flushOfflineQueue() async {
        let started: Bool = flushLock.withLock {
            if isFlushing { return false }
            isFlushing = true
            return true
        }
        guard started else { return }
        defer { flushLock.withLock { isFlushing = false } }

        let owner = currentOwnerId?()
        // Only replay items queued by the signed-in user (or legacy untagged items).
        let items = offlineQueue.peekAll().filter { $0.ownerId == nil || $0.ownerId == owner }
        guard !items.isEmpty, owner != nil else { return }

        var done = Set<String>()
        var delivered: [OfflineQueue.Item] = []
        var didRefreshToken = false
        var dropped: [String] = []
        var stoppedBy: String?

        // SOS first: a flush right after connectivity returns must deliver it before telemetry
        let ordered = items.filter(\.isSOS) + items.filter { !$0.isSOS }

        itemLoop: for item in ordered {
            do {
                var request = try buildRawRequest(path: item.path, method: item.method)
                request.httpBody = item.body
                var (_, response) = try await send(request, resendIfAmbiguous: true)
                if (response as? HTTPURLResponse)?.statusCode == 401, !didRefreshToken, let refresh = onUnauthorized {
                    didRefreshToken = true
                    if await refresh() {
                        var retry = try buildRawRequest(path: item.path, method: item.method)
                        retry.httpBody = item.body
                        (_, response) = try await send(retry, resendIfAmbiguous: true)
                    }
                }
                guard let http = response as? HTTPURLResponse else { continue }
                switch Self.disposition(for: http.statusCode) {
                case .delivered:
                    done.insert(item.id)
                    delivered.append(item)
                case .drop:
                    done.insert(item.id)
                    dropped.append("\(DiagnosticLog.pathOnly(item.path)) \(http.statusCode)")
                case .keep:
                    break
                case .stopFlush:
                    stoppedBy = "\(http.statusCode)"
                    break itemLoop
                }
            } catch {
                // Offline again: stop, keep the rest for next time
                stoppedBy = DiagnosticLog.describe(error)
                break itemLoop
            }
        }
        offlineQueue.removeItems(withIds: done)
        var summary = ["queued": "\(items.count)", "delivered": "\(delivered.count)",
                       "kept": "\(items.count - done.count)"]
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
            route.noteAnswered(base, status: (result.1 as? HTTPURLResponse)?.statusCode)
            if let base, base == route.relay { checkRoutesInBackground(afterFailure: false) }
            return result
        } catch {
            route.noteTransportFailure(base, error: error, path: path)
            let failure = BaseURLFailover.classify(error)
            guard let base, let other = route.alternate(to: base),
                  failure == .neverSent || failure == .ambiguous else { throw error }
            guard failure == .neverSent || resendIfAmbiguous,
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
            self.route.recordCheck(primaryAnswered: primaryAnswered, relayAnswered: relayAnswered,
                                   trigger: afterFailure ? "afterFailure" : "hourly")
        }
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
                                       reportsErrorCode: Bool = false) async throws -> T {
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
            if Self.isIdempotent(request), attempt < config.maxRetries, !triedOtherRoute {
                try await Task.sleep(nanoseconds: 1_000_000_000)
                return try await execute(request, attempt: attempt + 1, allowRefresh: allowRefresh,
                                         reportsErrorCode: reportsErrorCode)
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
            // Attempt token refresh on first 401
            if allowRefresh, attempt == 0, let refresh = onUnauthorized {
                let refreshed = await refresh()
                if refreshed {
                    // Rebuild request with new token
                    var retryRequest = request
                    if let token = self.accessToken {
                        retryRequest.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
                    }
                    return try await execute(retryRequest, attempt: attempt + 1, allowRefresh: false,
                                             reportsErrorCode: reportsErrorCode)
                }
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
            if Self.isIdempotent(request), attempt < config.maxRetries {
                try await Task.sleep(nanoseconds: UInt64(1_000_000_000 * (attempt + 1)))
                return try await execute(request, attempt: attempt + 1, allowRefresh: allowRefresh,
                                         reportsErrorCode: reportsErrorCode)
            }
            throw APIError.serverError(http.statusCode)
        default:
            throw APIError.serverError(http.statusCode)
        }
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
