import XCTest
import UserNotifications
@testable import ShouDeng

// Guardian watch: phone offline, no activity, shared trips (GuardianWatch.swift,
// docs/design/inactivity-next-stop-api.md §5)

final class GuardianWatchTests: XCTestCase {

    private let now = ISODates.parse("2026-12-08T12:00:00.000Z")!

    private func decode<T: Decodable>(_ type: T.Type, _ json: String) throws -> T {
        // Same date rule as APIClient
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .custom { d in
            let c = try d.singleValueContainer()
            let s = try c.decode(String.self)
            if let date = ISODates.parse(s) { return date }
            throw DecodingError.dataCorruptedError(in: c, debugDescription: s)
        }
        return try decoder.decode(T.self, from: Data(json.utf8))
    }

    private func person(status: SafetyStatus = .normal, lastCheckIn: Date?, watch: GuardianWatch?) -> ProtectedPerson {
        ProtectedPerson(id: "p1", user: User(id: "p1", displayName: "Mom", role: .protected_, avatarInitial: "M",
                                            timeZone: .current, countryCode: "CN", cityName: "", createdAt: now),
                        guardians: [], protectionLayers: 1, lastCheckIn: lastCheckIn, lastKnownLocation: nil,
                        batteryLevel: nil, batteryState: .unknown, lastPhoneActivity: nil, status: status, watch: watch)
    }

    // MARK: Decoding

    func testTheServersWatchBlockDecodes() throws {
        let w = try decode(GuardianWatch.self, """
        {"lastHeartbeatAt":"2026-12-08T11:58:00.000Z","offlineSince":null,"activeToday":true,"longInactive":false,
         "lastActiveAt":"2026-12-08T11:30:00.000Z","activitySource":"steps",
         "inactivity":{"state":"ok","since":null},
         "attention":{"kind":"offline","action":"contacting","byName":"Siya","at":"2026-12-08T11:00:00.000Z"},
         "settings":{"enabled":true,"thresholdHours":24,"askFirstMinutes":0,"realActivityOnly":true},
         "activeTrip":{"tripId":"t1","destinationName":"Market","eta":"2026-12-08T12:10:00.000Z","startedAt":"2026-12-08T11:50:00.000Z",
                       "mode":"walk","arrivedAt":null}}
        """)
        XCTAssertEqual(w.activeToday, true)
        XCTAssertEqual(w.activitySource, "steps")
        XCTAssertEqual(w.inactivity?.state, .ok)
        XCTAssertEqual(w.attention?.byName, "Siya")
        XCTAssertTrue(w.attention?.isContacting == true)
        XCTAssertEqual(w.settings, WatchSettings(enabled: true, thresholdHours: 24, askFirstMinutes: 0, realActivityOnly: true))
        XCTAssertEqual(w.activeTrip?.destinationName, "Market")
        XCTAssertNil(w.activeTrip?.latitude, "no coordinates unless the guardian may see them")
    }

    func testABadFieldDoesNotLoseThePerson() throws {
        let row = try decode(ProtectedPersonStatusResponse.self, """
        {"personId":"p1","displayName":"Mom","status":"normal","batteryState":"unknown","protectionLayers":1,
         "watch":{"offlineSince":"not a date","inactivity":{"state":"weird"},"settings":{"thresholdHours":7},
                  "activeTrip":{"destinationName":"no id"}}}
        """)
        let w = try XCTUnwrap(row.watch)
        XCTAssertNil(w.offlineSince)
        XCTAssertEqual(w.inactivity?.state, .ok, "unknown state reads as ok")
        XCTAssertEqual(w.settings?.thresholdHours, 12, "not a choice: the default")
        XCTAssertNil(w.activeTrip, "a trip without an id is dropped")
    }

    func testAnOlderServerHasNoWatch() throws {
        let row = try decode(ProtectedPersonStatusResponse.self,
                             #"{"personId":"p1","displayName":"Mom","status":"normal","batteryState":"unknown","protectionLayers":1}"#)
        XCTAssertNil(row.watch)
    }

    // MARK: What needs the guardian

    func testNoActivityComesBeforeOfflineAndLate() {
        var w = GuardianWatch(offlineSince: now.addingTimeInterval(-5 * 3600), longInactive: true,
                              inactivity: .init(state: .alerted, since: now.addingTimeInterval(-14 * 3600)),
                              activeTrip: .init(tripId: "t", destinationName: "X", eta: now.addingTimeInterval(-3600), startedAt: nil, mode: nil))
        XCTAssertEqual(w.concern(at: now), .inactive(hours: 14))
        w.longInactive = false
        XCTAssertEqual(w.concern(at: now), .offline(hours: 5))
        w.offlineSince = nil
        XCTAssertEqual(w.concern(at: now), .tripLate(destination: "X"))
        w.activeTrip?.arrivedAt = now
        XCTAssertNil(w.concern(at: now))
    }

    func testLateOnlyAfterTwentyMinutesPastTheETA() {
        let trip = GuardianWatch.SharedTrip(tripId: "t", destinationName: nil, eta: now, startedAt: nil, mode: nil)
        XCTAssertFalse(trip.isLate(at: now.addingTimeInterval(19 * 60)))
        XCTAssertTrue(trip.isLate(at: now.addingTimeInterval(21 * 60)))
        XCTAssertFalse(GuardianWatch.SharedTrip(tripId: "t", destinationName: nil, eta: nil, startedAt: nil, mode: nil)
            .isLate(at: now.addingTimeInterval(86400)), "no ETA: never late")
    }

    func testSomeoneSayingTheyAreSafeClearsIt() {
        var w = GuardianWatch(offlineSince: now.addingTimeInterval(-3600))
        XCTAssertTrue(w.needsAttention(at: now))
        w.attention = .init(kind: "offline", action: "contacting", byName: "Siya", at: now)
        XCTAssertTrue(w.needsAttention(at: now), "someone is on it, but it isn't settled")
        w.attention = .init(kind: "offline", action: "safe", byName: "Siya", at: now)
        XCTAssertFalse(w.needsAttention(at: now))
        w.attention = .init(kind: "inactivity", action: "safe", byName: "Siya", at: now)
        XCTAssertTrue(w.needsAttention(at: now), "a different concern's answer doesn't count")
    }

    func testNeedsAttentionCoversUnreachableOfflineAndTheServersOverdueTime() {
        let recent = now.addingTimeInterval(-3600)
        XCTAssertFalse(person(lastCheckIn: Date().addingTimeInterval(-5 * 3600), watch: nil).needsAttention(),
                       "5 h: the server waits 8 h before calling it overdue")
        XCTAssertTrue(person(lastCheckIn: Date().addingTimeInterval(-9 * 3600), watch: nil).needsAttention())
        XCTAssertTrue(person(status: .unreachable, lastCheckIn: Date(), watch: nil).needsAttention())
        XCTAssertTrue(person(lastCheckIn: Date(), watch: GuardianWatch(offlineSince: recent)).needsAttention())
        XCTAssertFalse(person(lastCheckIn: Date(), watch: GuardianWatch(activeToday: true)).needsAttention())
    }

    // MARK: Settings

    func testSleepTimesRoundTrip() {
        XCTAssertEqual(PersonInactivitySettings.minutes("23:30"), 23 * 60 + 30)
        XCTAssertNil(PersonInactivitySettings.minutes("24:00"))
        XCTAssertNil(PersonInactivitySettings.minutes("7"))
        XCTAssertEqual(PersonInactivitySettings.hhmm(7 * 60 + 5), "07:05")
        XCTAssertEqual(PersonInactivitySettings.hhmm(-30), "23:30")
    }

    func testThePersonsSettingsFallBackToDefaults() throws {
        let s = try decode(PersonInactivitySettings.self, #"{"enabled":false,"sleepStart":"bad"}"#)
        XCTAssertFalse(s.enabled)
        XCTAssertEqual(s.sleepStart, "23:00")
        XCTAssertEqual(s.sleepEnd, "07:00")
        XCTAssertFalse(s.shareActivityDetail, "details stay private unless the person shares them")
    }

    func testTheAckIsSentAsTheContractSays() throws {
        let json = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(WatchAck(kind: .late, action: .safe))) as? [String: String])
        XCTAssertEqual(json, ["kind": "late", "action": "safe"])
    }

    // MARK: Pushes

    func testWatchPushesOpenThePersonsPage() {
        for type in ["device_offline", "inactivity_alert", "trip_started", "trip_arrived", "trip_late", "attention_ack"] {
            var opened: String?
            PushService.route(actionIdentifier: UNNotificationDefaultActionIdentifier, categoryIdentifier: "",
                              userInfo: ["type": type, "action": type, "protectedId": "p1"],
                              handlers: .init(sosTakenOver: { _ in }, checkIn: {}, openSOSAlert: { _, _ in },
                                              deadManDismiss: {}, deadManExtend: {}, silentAlarmConfirm: {},
                                              openPerson: { opened = $0 }))
            XCTAssertEqual(opened, "p1", type)
        }
    }

    func testNotificationButtonsAreWatchActions() {
        XCTAssertTrue(PushService.isWatchAction(PushService.actionImOK))
        XCTAssertTrue(PushService.isWatchAction(PushService.actionContacting))
        XCTAssertTrue(PushService.isWatchAction(PushService.actionSafe))
        XCTAssertFalse(PushService.isWatchAction(PushService.actionCheckIn))
        XCTAssertEqual(WatchAlertCenter.kind(ofPush: "inactivity_alert"), .inactivity)
        XCTAssertEqual(WatchAlertCenter.kind(ofPush: "device_offline"), .offline)
        XCTAssertEqual(WatchAlertCenter.kind(ofPush: "trip_late"), .late)
        XCTAssertNil(WatchAlertCenter.kind(ofPush: "trip_started"))
    }

    // MARK: Trip history and report

    func testTripHistoryKeepsWhereTheyWent() throws {
        let base = #""id":"t1","userId":"u","status":"completed","startTime":"2026-12-08T10:00:00.000Z","totalDistanceMeters":800,"pointCount":9,"durationSeconds":1200"#
        let arrived = try decode(TripSummary.self, "{\(base),\"destination\":{\"name\":\"Market\",\"address\":null},\"eta\":\"2026-12-08T10:20:00.000Z\",\"arrivedAt\":\"2026-12-08T10:18:00.000Z\"}")
        let fmt: (Date) -> String = { _ in "T" }
        XCTAssertEqual(arrived.destination?.name, "Market")
        XCTAssertEqual(arrived.nextStopLine({ $0 }, time: fmt),
                       String(format: "trip.nextStop.arrived", "Market", "T") + " · report.trip.eta T",
                       "the ETA stays next to the arrival")
        let notYet = try decode(TripSummary.self, "{\(base),\"destination\":{\"name\":\"Market\"},\"eta\":\"2026-12-08T10:20:00.000Z\",\"arrivedAt\":null}")
        XCTAssertEqual(notYet.nextStopLine({ $0 == "trip.nextStop.eta" ? "%1$@|%2$@" : $0 }, time: fmt), "Market|T")
        let broken = try decode(TripSummary.self, "{\(base),\"destination\":{\"name\":5}}")
        XCTAssertNil(broken.nextStopLine({ $0 }, time: fmt), "a bad destination is no line, not a lost trip")
        XCTAssertNil(try decode(TripSummary.self, "{\(base)}").destination, "older servers")
    }

    // MARK: Crew "on my way"

    func testCrewDepartsAreReadBesideTheAlerts() throws {
        let both = try decode(CrewAlertsEnvelope.self, """
        {"alerts":[],"departs":[{"kind":"depart","tripId":"t1","riderId":"r1","riderName":"Wei","destinationName":"Market",
                                 "eta":"2026-12-08T12:10:00.000Z","mode":"bike","startedAt":"2026-12-08T12:00:00.000Z"},
                                {"kind":"depart"}]}
        """)
        XCTAssertEqual(both.departs.map(\.riderName), ["Wei"], "a broken one is dropped")
        XCTAssertEqual(try decode(CrewAlertsEnvelope.self, #"{"alerts":[]}"#).departs, [], "older servers")
    }
}
