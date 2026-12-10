import Foundation
import XCTest

/// Test transport: every request is answered by `handler` (or fails), and is
/// recorded. Nothing reaches the network.
///
/// Per-test isolation: the stub is shared by the whole test process, and background
/// work an earlier test started (a route check, a flush, a delayed send) can reach it
/// seconds later on a slow CI machine — it used to show up in the next test's
/// `recorded` and be answered by that test's `handler`. Each session is stamped with
/// the test it was made in; a request from an earlier test's session is failed
/// (cancelled) and not recorded.
final class StubURLProtocol: URLProtocol {
    struct Recorded {
        let method: String
        let host: String
        let path: String
        let body: Data?
        let timeout: TimeInterval
        let authorization: String?
        var headers: [String: String] = [:]
    }

    nonisolated(unsafe) static var handler: ((URLRequest) throws -> (Int, Data))?
    nonisolated(unsafe) static var requests: [Recorded] = []
    /// Seconds before the answer (or failure) arrives; nil/0 = at once. A cancelled
    /// request never gets its late answer.
    nonisolated(unsafe) static var delay: ((URLRequest) -> TimeInterval)?
    /// Extra response headers (Retry-After, ETag…).
    nonisolated(unsafe) static var responseHeaders: ((URLRequest) -> [String: String])?
    private static let lock = NSLock()
    private let stateLock = NSLock()
    private var stopped = false

    private static let epochHeader = "X-Stub-Test-Epoch"
    /// Bumped as each test starts (TestStartObserver)
    nonisolated(unsafe) private static var epoch = 0
    nonisolated(unsafe) private static var observing = false

    private final class TestStartObserver: NSObject, XCTestObservation {
        func testCaseWillStart(_ testCase: XCTestCase) {
            StubURLProtocol.lock.withLock { StubURLProtocol.epoch += 1 }
        }
    }
    nonisolated(unsafe) private static var observer: TestStartObserver?

    /// Registers the observer the first time the stub is used (from a test's setUp or
    /// body: that test keeps the current epoch, the next one starts a new epoch).
    private static func observeTestStarts() {
        let register: Bool = lock.withLock {
            guard !observing else { return false }
            observing = true
            return true
        }
        guard register else { return }
        let o = TestStartObserver()
        observer = o
        if Thread.isMainThread {
            XCTestObservationCenter.shared.addTestObserver(o)
        } else {
            DispatchQueue.main.sync { XCTestObservationCenter.shared.addTestObserver(o) }
        }
    }

    /// Made in an earlier test: its session's work outlived that test
    private static func isLeftover(_ request: URLRequest) -> Bool {
        guard let stamp = request.value(forHTTPHeaderField: epochHeader), let made = Int(stamp) else { return false }
        return lock.withLock { made < epoch }
    }

    static func reset() {
        observeTestStarts()
        lock.withLock {
            handler = nil
            delay = nil
            responseHeaders = nil
            requests = []
        }
    }

    static var recorded: [Recorded] { lock.withLock { requests } }

    static func session() -> URLSessionConfiguration {
        observeTestStarts()
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [StubURLProtocol.self]
        config.httpAdditionalHeaders = [epochHeader: "\(lock.withLock { epoch })"]
        return config
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        guard !Self.isLeftover(request) else {
            client?.urlProtocol(self, didFailWithError: URLError(.cancelled))
            return
        }
        var body = request.httpBody
        if body == nil, let stream = request.httpBodyStream {
            stream.open()
            var data = Data()
            var buffer = [UInt8](repeating: 0, count: 4096)
            while stream.hasBytesAvailable {
                let n = stream.read(&buffer, maxLength: buffer.count)
                if n <= 0 { break }
                data.append(buffer, count: n)
            }
            stream.close()
            body = data
        }
        let path = request.url?.path ?? ""
        Self.lock.withLock {
            Self.requests.append(Recorded(
                method: request.httpMethod ?? "GET",
                host: request.url?.host ?? "",
                path: path,
                body: body,
                timeout: request.timeoutInterval,
                authorization: request.value(forHTTPHeaderField: "Authorization"),
                headers: (request.allHTTPHeaderFields ?? [:]).filter { $0.key != Self.epochHeader }
            ))
        }
        let wait = Self.lock.withLock { Self.delay }?(request) ?? 0
        guard wait > 0 else { return answer(body: body) }
        DispatchQueue.global().asyncAfter(deadline: .now() + wait) { [self] in
            guard !stateLock.withLock({ stopped }) else { return }
            answer(body: body)
        }
    }

    private func answer(body: Data?) {
        guard let handler = Self.lock.withLock({ Self.handler }) else {
            client?.urlProtocol(self, didFailWithError: URLError(.notConnectedToInternet))
            return
        }
        do {
            var req = request
            req.httpBody = body
            let (status, data) = try handler(req)
            var headers = ["Content-Type": "application/json"]
            if let extra = Self.lock.withLock({ Self.responseHeaders })?(req) {
                headers.merge(extra) { _, new in new }
            }
            let response = HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: "HTTP/1.1",
                                           headerFields: headers)!
            client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: data)
            client?.urlProtocolDidFinishLoading(self)
        } catch {
            client?.urlProtocol(self, didFailWithError: error)
        }
    }

    override func stopLoading() {
        stateLock.withLock { stopped = true }
    }
}
