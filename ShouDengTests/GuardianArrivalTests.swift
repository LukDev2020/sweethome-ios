import XCTest
import UserNotifications
@testable import ShouDeng

// "Got home → tell my family", seen from the family's side: the timeline entry's kind,
// the push that opens the person's page, and the demo's arrival route.

final class GuardianArrivalTests: XCTestCase {

    private let decoder = APIClient(config: .init(baseURL: DemoURLProtocol.baseURL), offlineQueue: OfflineQueue(fileURL: nil)).decoder

    private func json(_ object: Any) throws -> Data {
        try JSONSerialization.data(withJSONObject: object)
    }

    // MARK: - TimelineEntry.kind

    func testTimelineEntryDecodesKindWhenThere() throws {
        let body: [String: Any] = ["entries": [
            ["id": "t1", "timestamp": "2026-12-08T18:02:00.000Z", "type": "arrivalReport",
             "description": "已安全到达「Home」", "detail": NSNull(), "kind": "home"],
        ]]
        let entry = try XCTUnwrap(decoder.decode(TimelineResponse.self, from: json(body)).entries.first)
        XCTAssertEqual(entry.kind, "home")
        XCTAssertTrue(entry.isHomeArrival)
    }

    func testTimelineEntryDecodesWithoutKind() throws {
        // Older servers (and every other entry) send no kind
        let body: [String: Any] = ["entries": [
            ["id": "t2", "timestamp": "2026-12-08T18:02:00.000Z", "type": "arrivalReport",
             "description": "已安全到达「Office」", "detail": NSNull()],
            ["id": "t3", "timestamp": "2026-12-08T17:00:00.000Z", "type": "checkIn",
             "description": "OK", "detail": NSNull()],
        ]]
        let entries = try decoder.decode(TimelineResponse.self, from: json(body)).entries
        XCTAssertEqual(entries.count, 2)
        XCTAssertNil(entries[0].kind)
        XCTAssertFalse(entries[0].isHomeArrival, "an arrival somewhere else keeps the server's text")
        XCTAssertFalse(entries[1].isHomeArrival)
    }

    func testOnlyAnArrivalCanBeAHomeArrival() {
        let checkIn = TimelineEntry(id: "x", timestamp: Date(), type: .checkIn, description: "", detail: nil, kind: "home")
        XCTAssertFalse(checkIn.isHomeArrival)
        // The memberwise init still works without a kind
        let plain = TimelineEntry(id: "y", timestamp: Date(), type: .arrivalReport, description: "", detail: nil)
        XCTAssertNil(plain.kind)
    }

    func testKindSurvivesARoundTrip() throws {
        let entry = TimelineEntry(id: "z", timestamp: Date(timeIntervalSince1970: 1_800_000_000), type: .arrivalReport,
                                  description: "Got home", detail: nil, kind: "home")
        let data = try AppCoordinator.sharedEncoder.encode(entry)
        XCTAssertEqual(try AppCoordinator.sharedDecoder.decode(TimelineEntry.self, from: data).kind, "home")
    }

    // MARK: - Opening the "got home" push

    private func route(_ action: String, userInfo: [AnyHashable: Any]) -> [String] {
        var log: [String] = []
        let handlers = PushService.ResponseHandlers(
            sosTakenOver: { log.append("ack:\($0)") }, checkIn: { log.append("checkin") },
            openSOSAlert: { id, _ in log.append("sos:\(id)") },
            deadManDismiss: {}, deadManExtend: {}, silentAlarmConfirm: {},
            openPerson: { log.append("person:\($0)") })
        PushService.route(actionIdentifier: action, categoryIdentifier: "", userInfo: userInfo, handlers: handlers)
        return log
    }

    func testTappingTheArrivalPushOpensThatPersonNotTheSOSScreen() {
        XCTAssertEqual(route(UNNotificationDefaultActionIdentifier,
                             userInfo: ["action": "arrival_report", "reportId": "r1", "kind": "home", "person_id": "mom"]),
                       ["person:mom"])
    }

    func testArrivalPushWithoutAPersonJustOpensTheApp() {
        // Servers before person_id was added
        XCTAssertEqual(route(UNNotificationDefaultActionIdentifier,
                             userInfo: ["action": "arrival_report", "reportId": "r1"]), [])
        XCTAssertEqual(route(UNNotificationDefaultActionIdentifier,
                             userInfo: ["action": "arrival_report", "person_id": ""]), [])
    }

    func testDismissingTheArrivalPushOpensNothing() {
        XCTAssertEqual(route(UNNotificationDismissActionIdentifier,
                             userInfo: ["action": "arrival_report", "person_id": "mom"]), [])
    }

    // MARK: - Explore Mode: POST /v1/arrival-report (kind home)

    private func post(_ store: DemoStore, _ path: String, _ body: [String: Any]) throws -> (Int, [String: Any]) {
        let r = try XCTUnwrap(store.respond(method: "POST", path: path, query: [:], body: json(body)), path)
        return (r.0, try XCTUnwrap(JSONSerialization.jsonObject(with: r.1) as? [String: Any]))
    }

    func testDemoHomeArrivalReachesTheFamily() throws {
        let store = DemoStore(dataset: DemoDataset.build(now: Date(), language: .english), currentUserId: DemoDataset.momId)
        var events: [DemoStore.DemoEvent] = []
        store.onEvent = { events.append($0) }
        let before = store.dataset.momPerson.lastCheckIn

        let (status, reply) = try post(store, "/v1/arrival-report", ["kind": "home", "clientId": "abc-1"])
        XCTAssertEqual(status, 201)
        XCTAssertEqual(reply["success"] as? Bool, true)
        XCTAssertNotNil(reply["reportId"] as? String)
        let guardians = store.dataset.guardiansOfMom.count
        XCTAssertGreaterThan(guardians, 0)
        XCTAssertEqual(reply["guardians"] as? Int, guardians)
        XCTAssertEqual(reply["notified"] as? Int, guardians)
        XCTAssertNil(reply["duplicate"])

        // Mom's card: just checked in, all fine
        let last = try XCTUnwrap(store.dataset.momPerson.lastCheckIn)
        XCTAssertTrue(before == nil || last > before!)
        XCTAssertEqual(store.dataset.momPerson.status, .normal)
        if case .arrivedHome(let personId, _)? = events.last {
            XCTAssertEqual(personId, DemoDataset.momId)
        } else {
            XCTFail("the explore controller hears about it: \(events)")
        }

        // Sarah sees it on Mom's timeline as a home arrival (worded on her phone)
        store.currentUserId = DemoDataset.sarahId
        let r = try XCTUnwrap(store.respond(method: "GET", path: "/v1/timeline", query: ["personId": DemoDataset.momId], body: nil))
        let entries = try decoder.decode(TimelineResponse.self, from: r.1).entries
        let first = try XCTUnwrap(entries.first)
        XCTAssertEqual(first.type, .arrivalReport)
        XCTAssertTrue(first.isHomeArrival)
    }

    func testDemoHomeArrivalRetryIsNotToldTwice() throws {
        let store = DemoStore(dataset: DemoDataset.build(now: Date(), language: .english), currentUserId: DemoDataset.momId)
        var arrivals = 0
        store.onEvent = { if case .arrivedHome = $0 { arrivals += 1 } }

        XCTAssertEqual(try post(store, "/v1/arrival-report", ["kind": "home", "clientId": "same-1"]).0, 201)
        let (status, reply) = try post(store, "/v1/arrival-report", ["kind": "home", "clientId": "same-1"])
        XCTAssertEqual(status, 200)
        XCTAssertEqual(reply["duplicate"] as? Bool, true)
        XCTAssertEqual(arrivals, 1)

        let r = try XCTUnwrap(store.respond(method: "GET", path: "/v1/timeline", query: [:], body: nil))
        let homes = try decoder.decode(TimelineResponse.self, from: r.1).entries.filter(\.isHomeArrival)
        XCTAssertEqual(homes.count, 1)
    }

    func testDemoArrivalSomewhereElseIsNotAHomeArrival() throws {
        let store = DemoStore(dataset: DemoDataset.build(now: Date(), language: .english), currentUserId: DemoDataset.momId)
        var arrivals = 0
        store.onEvent = { if case .arrivedHome = $0 { arrivals += 1 } }
        XCTAssertEqual(try post(store, "/v1/arrival-report", ["placeName": "Office", "latitude": 30.6, "longitude": 104.0]).0, 200)
        XCTAssertEqual(arrivals, 0)
    }

    func testDemoKeepsTheSavedHome() throws {
        let store = DemoStore(dataset: DemoDataset.build(now: Date(), language: .english), currentUserId: DemoDataset.momId)
        func home() throws -> Any? {
            let r = try XCTUnwrap(store.respond(method: "GET", path: "/v1/safe-zone/home", query: [:], body: nil))
            return try XCTUnwrap(JSONSerialization.jsonObject(with: r.1) as? [String: Any])["home"]
        }
        XCTAssertTrue(try home() is NSNull)

        let put = try XCTUnwrap(store.respond(method: "PUT", path: "/v1/safe-zone/home", query: [:],
                                              body: json(["latitude": 30.66, "longitude": 104.06, "radius": 150, "enabled": true])))
        XCTAssertEqual(put.0, 200)
        let saved = try XCTUnwrap(try home() as? [String: Any])
        XCTAssertEqual(saved["radius"] as? Double, 150)
        XCTAssertEqual(saved["enabled"] as? Bool, true)

        let bad = try XCTUnwrap(store.respond(method: "PUT", path: "/v1/safe-zone/home", query: [:],
                                              body: json(["latitude": 30.66, "longitude": 104.06, "radius": 50, "enabled": true])))
        XCTAssertEqual(bad.0, 400, "radius is 100–1000 m")

        XCTAssertEqual(store.respond(method: "DELETE", path: "/v1/safe-zone/home", query: [:], body: nil)?.0, 200)
        XCTAssertTrue(try home() is NSNull)
    }
}
