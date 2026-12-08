import XCTest
@testable import ShouDeng

/// Decodes JSON produced by the REAL backend routes (written by the backend jest
/// contract tests into ShouDengTests/ContractFixtures) with the app's own models
/// and API decoder. If the server shape drifts, one of the two suites fails.
final class ContractFixtureTests: XCTestCase {

    private let decoder = APIClient(config: .init(baseURL: "https://contract.invalid"), offlineQueue: OfflineQueue()).decoder

    private func fixture(_ name: String) throws -> Data {
        let url = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .appendingPathComponent("ContractFixtures")
            .appendingPathComponent(name)
        return try Data(contentsOf: url)
    }

    func testGuardianProtectedPersonsFromBigQueryFallback() throws {
        let list = try decoder.decode(LossyArray<ProtectedPersonStatusResponse>.self,
                                      from: fixture("guardian_protected_persons.json"))
        XCTAssertEqual(list.droppedCount, 0)
        XCTAssertEqual(list.elements.count, 2)
        let mom = try XCTUnwrap(list.elements.first { $0.personId == "mom" })
        XCTAssertNotNil(mom.locationTimestamp)
        XCTAssertNotNil(mom.lastPhoneActivity)
        XCTAssertNotNil(mom.lastCheckIn)
        XCTAssertEqual(mom.protectionLayers, 2)
        XCTAssertEqual(mom.status, .normal)
        XCTAssertEqual(mom.cityName, "Chengdu")
        // Strict decode must also work (no per-field fallback needed)
        XCTAssertNoThrow(try decoder.decode([ProtectedPersonStatusResponse].self,
                                            from: fixture("guardian_protected_persons.json")))
    }

    func testGuardianProtectedPersonsRealtime() throws {
        let list = try decoder.decode([ProtectedPersonStatusResponse].self,
                                      from: fixture("guardian_protected_persons_realtime.json"))
        let mom = try XCTUnwrap(list.first { $0.personId == "mom" })
        XCTAssertEqual(mom.batteryLevel, 0.41)
        XCTAssertEqual(mom.batteryState, .charging)
    }

    func testTimelineDecodesEveryBackendType() throws {
        let response = try decoder.decode(TimelineResponse.self, from: fixture("timeline.json"))
        XCTAssertEqual(response.hasMore, false)
        XCTAssertEqual(response.entries.count, 9)
        XCTAssertFalse(response.entries.contains { $0.type == .other },
                       "Every type the backend writes should have a dedicated case")
        XCTAssertTrue(response.entries.contains { $0.type == .bleSeparation })
        XCTAssertTrue(response.entries.contains { $0.type == .silentAlarmEscalated })
        XCTAssertTrue(response.entries.contains { $0.type == .voiceNote })
    }

    // MARK: - Tolerance

    func testOneBadPersonDoesNotBlankDashboard() throws {
        let json = """
        [
          {"personId":"a","displayName":"A","status":"normal","batteryState":"full","protectionLayers":1,
           "lastPhoneActivity":"[object Object]","locationTimestamp":{"value":"2026-10-30T11:55:00.000Z"}},
          {"displayName":"missing id"},
          {"personId":"b","displayName":"B","status":"somethingNew","batteryState":"weird","protectionLayers":2}
        ]
        """.data(using: .utf8)!
        let list = try decoder.decode(LossyArray<ProtectedPersonStatusResponse>.self, from: json)
        XCTAssertEqual(list.elements.map(\.personId), ["a", "b"])
        XCTAssertEqual(list.droppedCount, 1)
        XCTAssertNil(list.elements[0].lastPhoneActivity)
        XCTAssertNil(list.elements[0].locationTimestamp)
        XCTAssertEqual(list.elements[1].status, .unreachable)
        XCTAssertEqual(list.elements[1].batteryState, .unknown)
    }

    func testTimelineWithoutHasMoreAndUnknownType() throws {
        let json = """
        {"entries":[
          {"id":"1","type":"brandNewType","description":"x","detail":null,"timestamp":"2026-10-30T12:00:00.000Z"},
          {"id":"2","type":"checkIn","description":"y","detail":null,"timestamp":null}
        ]}
        """.data(using: .utf8)!
        let response = try decoder.decode(TimelineResponse.self, from: json)
        XCTAssertNil(response.hasMore)
        XCTAssertEqual(response.entries.map(\.id), ["1"])
        XCTAssertEqual(response.entries.first?.type, .other)
    }

    // MARK: - W2 SOS + guardians

    func testGuardianDashboardCarriesActiveSOS() throws {
        let list = try decoder.decode([ProtectedPersonStatusResponse].self, from: fixture("guardian_protected_persons_sos.json"))
        let mom = try XCTUnwrap(list.first { $0.personId == "mom" })
        XCTAssertEqual(mom.status, .alert)
        XCTAssertEqual(mom.activeSOS?.sosEventId, "s1")
        XCTAssertEqual(mom.activeSOS?.escalationState, .hop2_allNotified)
        XCTAssertEqual(mom.activeSOS?.guardiansNotified, 2)
    }

    func testGuardianActiveSOSDetail() throws {
        let r = try decoder.decode(ActiveSOSResponse.self, from: fixture("guardian_sos_active.json"))
        XCTAssertTrue(r.active)
        XCTAssertEqual(r.sos?.personName, "Mom")
        XCTAssertEqual(r.sos?.batteryLevel, 0.23)
        XCTAssertNotNil(r.sos?.triggeredAt)
        XCTAssertNil(r.sos?.acknowledgedBy)
    }

    func testProtectedGuardiansListDecodes() throws {
        let guardians = try decoder.decode([Guardian].self, from: fixture("protected_guardians.json"))
        XCTAssertEqual(guardians.map(\.id), ["kevin", "lucy"])
        XCTAssertEqual(guardians[0].user.timeZone.identifier, "Asia/Shanghai")
        XCTAssertEqual(guardians[0].dutySchedule?.slots.first?.dayOfWeek, [2])
    }

    // MARK: - gt-datafix: structured timeline params, nearby, watch, lossy SOS

    /// English strings straight from the app bundle (independent of the device language)
    private let english: TimelineText.Localize = { key in
        guard let path = Bundle.main.path(forResource: "en", ofType: "lproj"),
              let bundle = Bundle(path: path) else { return key }
        return bundle.localizedString(forKey: key, value: key, table: nil)
    }

    func testTimelineParamsAreWordedByTheApp() throws {
        let response = try decoder.decode(TimelineResponse.self, from: fixture("timeline_params.json"))
        let byId = Dictionary(uniqueKeysWithValues: response.entries.map { ($0.id, $0) })
        // snake_case and camelCase server types both map to their case
        XCTAssertEqual(byId["p12"]?.type, .incidentReport)
        XCTAssertEqual(byId["p13"]?.type, .bleSeparation)
        XCTAssertEqual(byId["p14"]?.type, .silentAlarmMissed)
        XCTAssertEqual(byId["p16"]?.type, .silentAlarmEscalated)
        XCTAssertFalse(response.entries.contains { $0.type == .other })
        func text(_ id: String) -> String { TimelineText.text(for: byId[id]!, english) }
        // With params: never the server's fixed-language description, never a raw enum
        // value. (Without params and with an unknown wording the description is all there is.)
        for e in response.entries {
            let t = TimelineText.text(for: e, english)
            if e.params != nil {
                XCTAssertFalse(t.hasPrefix("server text"), "\(e.id) \(e.type) fell back to the description")
            }
            XCTAssertFalse(t.contains("gt.timeline."), "\(e.id): missing string \(t)")
            XCTAssertFalse(t.contains("guardianConfirmedSafe"), "\(e.id): raw enum in \(t)")
        }
        XCTAssertEqual(text("p02"), "SOS ended — a guardian confirmed they're safe")
        XCTAssertEqual(text("p03"), "Sarah is handling the SOS")
        XCTAssertEqual(text("p04"), "Arrived safely at “Park”")
        XCTAssertEqual(text("p07"), "Home timer set: Gym")
        XCTAssertEqual(text("p09"), "Added a flight: Chengdu → Toronto")
        XCTAssertEqual(text("p14"), "Silent alarm: no answer (1/2)")
    }

    func testTimelineLegacyDescriptionsAreStillWorded() throws {
        let json = """
        {"entries":[
          {"id":"a","type":"sosResolved","description":"SOS resolved (protectedCancelled)","timestamp":"2026-12-08T12:00:00.000Z"},
          {"id":"b","type":"guardianAlert","description":"Sarah is handling the SOS","timestamp":"2026-12-08T12:00:00.000Z"},
          {"id":"c","type":"home_timer_set","description":"设置了回家计时：Gym","timestamp":"2026-12-08T12:00:00.000Z"},
          {"id":"d","type":"sos_triggered","description":"SOS triggered (fakeCall)","timestamp":"2026-12-08T12:00:00.000Z"}
        ]}
        """
        let r = try decoder.decode(TimelineResponse.self, from: Data(json.utf8))
        XCTAssertEqual(r.entries.map(\.type), [.sosResolved, .guardianAlert, .homeTimerSet, .sosTriggered])
        let t = r.entries.map { TimelineText.text(for: $0, english) }
        XCTAssertEqual(t[0], "SOS ended — ended on their phone")
        XCTAssertEqual(t[2], "Home timer set: Gym")
        XCTAssertTrue(t[3].hasPrefix("Silent SOS"), t[3])
    }

    func testNearbyAlertsFixtureAndOneBadAlert() throws {
        let r = try decoder.decode(NearbyAlertsResponse.self, from: fixture("nearby_alerts.json"))
        XCTAssertEqual(r.radiusKm, 30)
        XCTAssertEqual(r.alerts.map(\.id), ["gdacs-FL-7", "usgs-q1"])
        XCTAssertEqual(r.status(.disaster), .found)
        let json = """
        {"radiusKm":30,"coverage":{},"alerts":[
          {"id":"bad","category":"disaster","kind":"flood","severity":2,"distanceKm":null,"source":"GDACS"},
          {"id":"ok","category":"disaster","kind":"flood","severity":2,"distanceKm":3,"source":"GDACS"}]}
        """
        let lossy = try decoder.decode(NearbyAlertsResponse.self, from: Data(json.utf8))
        XCTAssertEqual(lossy.alerts.map(\.id), ["ok"])
    }

    func testGuardianWatchFixture() throws {
        let list = try decoder.decode([ProtectedPersonStatusResponse].self,
                                      from: fixture("guardian_protected_persons_watch.json"))
        let watch = try XCTUnwrap(list.first?.watch, "the watch block must decode (it is lossy: nil = drift)")
        XCTAssertNotNil(watch.offlineSince)
        XCTAssertEqual(watch.inactivity?.state, .ok)
        XCTAssertEqual(watch.settings?.thresholdHours, 12)
    }

    func testSOSStatusDropsOneBadSubObject() throws {
        let json = """
        {"sosEventId":"s1","protectedPersonId":"mom","personName":"Mom","escalationState":"hop1_notified",
         "guardiansNotified":1,"callsPlaced":0,"shareLinkSent":false,"noGuardians":false,
         "emergencyContactsNotified":0,"elapsedSeconds":12,
         "trail":[{"latitude":1,"longitude":2,"timestamp":"2026-12-08T12:00:00.000Z"},{"latitude":"x"}],
         "lastVehicleExit":{"bogus":true}}
        """
        let s = try decoder.decode(SOSStatus.self, from: Data(json.utf8))
        XCTAssertEqual(s.sosEventId, "s1")
        XCTAssertEqual(s.trail?.count, 1)
        XCTAssertNil(s.lastVehicleExit)
    }
}
