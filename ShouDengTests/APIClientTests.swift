import XCTest
@testable import ShouDeng

final class APIClientTests: XCTestCase {

    // MARK: - Configuration

    func testBaseURLConfiguration() {
        let config = APIClient.Config(baseURL: "https://api.shoudeng.app")
        XCTAssertEqual(config.baseURL, "https://api.shoudeng.app")
        XCTAssertEqual(config.timeoutInterval, 30)
        XCTAssertEqual(config.maxRetries, 1)
    }

    func testCustomTimeout() {
        let config = APIClient.Config(baseURL: "https://api.shoudeng.app", timeoutInterval: 60)
        XCTAssertEqual(config.timeoutInterval, 60)
    }

    // MARK: - Token Management

    func testSetAccessToken() {
        let queue = OfflineQueue()
        let client = APIClient(
            config: .init(baseURL: "https://api.shoudeng.app"),
            offlineQueue: queue
        )

        client.setAccessToken("test-token-123")
        // Token is private, but we can verify it doesn't crash
        client.setAccessToken(nil)
    }

    // MARK: - Sign-out DELETE (device token)

    /// Sign-out clears the token right after the call: the request must already carry it.
    func testDeleteWithBodyIsBuiltWithTheTokenOfTheCall() async throws {
        StubURLProtocol.reset()
        defer { StubURLProtocol.reset() }
        StubURLProtocol.handler = { _ in (200, Data("{\"success\":true,\"removed\":1}".utf8)) }
        let client = APIClient(config: .init(baseURL: "https://api.test"), offlineQueue: OfflineQueue(),
                               sessionConfiguration: StubURLProtocol.session())
        client.setAccessToken("signed-in")

        let signedOutAt = Date(timeIntervalSince1970: 1_796_000_000.25)
        let sent = client.delete("/v1/device/token", body: DeviceTokenUnregisterRequest(token: "abc123", signedOutAt: signedOutAt))
        client.setAccessToken(nil)
        let ok = await sent.value

        XCTAssertTrue(ok)
        let r = try XCTUnwrap(StubURLProtocol.recorded.first)
        XCTAssertEqual(r.method, "DELETE")
        XCTAssertEqual(r.path, "/v1/device/token")
        XCTAssertEqual(r.authorization, "Bearer signed-in")
        let json = try JSONSerialization.jsonObject(with: try XCTUnwrap(r.body)) as? [String: Any]
        XCTAssertEqual(json?["token"] as? String, "abc123")
        // When the sign-out started, ISO 8601 (the server keeps registrations made after it)
        let sentAt = try XCTUnwrap(json?["signedOutAt"] as? String)
        XCTAssertEqual(sentAt, "2026-11-30T00:53:20.250Z")
        let parser = ISO8601DateFormatter()
        parser.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        XCTAssertEqual(try XCTUnwrap(parser.date(from: sentAt)).timeIntervalSince1970, signedOutAt.timeIntervalSince1970, accuracy: 0.001)
    }

    /// A 401 (session already ended) fails quietly: no token refresh, no retry.
    func testDeleteWithBodyNeverRefreshesOn401() async {
        StubURLProtocol.reset()
        defer { StubURLProtocol.reset() }
        StubURLProtocol.handler = { _ in (401, Data("{}".utf8)) }
        let client = APIClient(config: .init(baseURL: "https://api.test"), offlineQueue: OfflineQueue(),
                               sessionConfiguration: StubURLProtocol.session())
        client.setAccessToken("expired")
        var refreshed = false
        client.onUnauthorized = { refreshed = true; return true }

        let ok = await client.delete("/v1/device/token", body: DeviceTokenUnregisterRequest(token: "abc123")).value

        XCTAssertFalse(ok)
        XCTAssertFalse(refreshed)
        XCTAssertEqual(StubURLProtocol.recorded.count, 1)
    }

    // MARK: - Error Descriptions

    /// Messages follow the app's language (they were always Chinese).
    func testAPIErrorDescriptions() {
        let lang = LanguageManager.shared
        let saved = lang.current
        defer { lang.choose(saved) }
        lang.choose(.chinese)
        XCTAssertEqual(APIError.unauthorized.errorDescription, "登录已过期，请重新登录")
        XCTAssertEqual(APIError.serverError(500).errorDescription, "服务器错误（500）")
        lang.choose(.english)
        XCTAssertEqual(APIError.unauthorized.errorDescription, "Your session expired. Sign in again.")
        XCTAssertEqual(APIError.serverError(500).errorDescription, "Server error (500)")
        for error in [APIError.invalidURL, .forbidden, .notFound, .conflict, .rateLimited, .unknown] {
            let text = error.errorDescription ?? ""
            XCTAssertFalse(text.isEmpty || text.hasPrefix("api.error."), "\(error): \(text)")
        }
    }

    func testValidationError() {
        let error = APIError.validation("手机号格式错误")
        XCTAssertEqual(error.errorDescription, "手机号格式错误")
    }

    func testNetworkError() {
        let underlying = NSError(domain: NSURLErrorDomain, code: -1009)
        let error = APIError.networkError(underlying)
        XCTAssertEqual(error.errorDescription, LanguageManager.shared.localized("api.error.network"))
        XCTAssertFalse(error.errorDescription?.hasPrefix("api.error.") ?? true)
    }

    // MARK: - OnUnauthorized Callback

    func testOnUnauthorizedCallbackConfigurable() {
        let queue = OfflineQueue()
        let client = APIClient(
            config: .init(baseURL: "https://api.shoudeng.app"),
            offlineQueue: queue
        )

        XCTAssertNil(client.onUnauthorized)

        client.onUnauthorized = { return false }
        XCTAssertNotNil(client.onUnauthorized)
    }

    // MARK: - Request/Response Types

    func testHeartbeatRequestEncoding() throws {
        let request = HeartbeatRequest(
            userId: "user-1",
            timestamp: Date(timeIntervalSince1970: 1000000),
            source: .appForeground,
            batteryLevel: 0.85,
            batteryState: .charging,
            latitude: 39.9042,
            longitude: 116.4074,
            accuracy: 10
        )

        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .iso8601
        encoder.keyEncodingStrategy = .convertToSnakeCase
        let data = try encoder.encode(request)
        let json = try JSONSerialization.jsonObject(with: data) as? [String: Any]

        XCTAssertEqual(json?["user_id"] as? String, "user-1")
        XCTAssertEqual(json?["battery_level"] as? Double, 0.85)
        XCTAssertEqual(json?["latitude"] as? Double, 39.9042)
    }

    func testSOSTriggerRequestEncoding() throws {
        let request = SOSTriggerRequest(
            protectedPersonId: "person-1",
            triggerMethod: .longPress,
            latitude: 39.9042,
            longitude: 116.4074,
            batteryLevel: 0.5
        )

        let encoder = JSONEncoder()
        encoder.keyEncodingStrategy = .convertToSnakeCase
        let data = try encoder.encode(request)
        let json = try JSONSerialization.jsonObject(with: data) as? [String: Any]

        XCTAssertEqual(json?["protected_person_id"] as? String, "person-1")
        XCTAssertEqual(json?["trigger_method"] as? String, "longPress")
    }

    func testEmptyResponseDecodable() throws {
        let data = "{}".data(using: .utf8)!
        let response = try JSONDecoder().decode(EmptyResponse.self, from: data)
        XCTAssertNotNil(response)
    }
}
