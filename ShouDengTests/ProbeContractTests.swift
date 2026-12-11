import XCTest
@testable import ShouDeng

/// Decodes every response in ContractFixtures/probe — made by the REAL backend routes
/// from the probe world (shoudeng-backend/functions/src/__tests__/probe/probe.contract.test.ts)
/// — with the type and decoder the app uses for that call. A field the server renamed,
/// a type it changed or a date it formats differently fails here.
/// Lists decoded leniently by the app (LossyArray) must also drop nothing.
final class ProbeContractTests: XCTestCase {

    private let decoder = APIClient(config: .init(baseURL: "https://contract.invalid"), offlineQueue: OfflineQueue()).decoder

    private func data(_ name: String) throws -> Data {
        let url = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .appendingPathComponent("ContractFixtures/probe/\(name).json")
        return try Data(contentsOf: url)
    }

    @discardableResult
    private func decode<T: Decodable>(_ name: String, as type: T.Type, file: StaticString = #filePath, line: UInt = #line) -> T? {
        do {
            return try decoder.decode(T.self, from: try data(name))
        } catch {
            XCTFail("\(name).json does not decode as \(T.self): \(error)", file: file, line: line)
            return nil
        }
    }

    private func lossless<E: Decodable>(_ name: String, _ type: E.Type, file: StaticString = #filePath, line: UInt = #line) {
        guard let list = decode(name, as: LossyArray<E>.self, file: file, line: line) else { return }
        XCTAssertEqual(list.droppedCount, 0, "\(name).json: \(list.droppedCount) item(s) dropped decoding \(E.self)", file: file, line: line)
        XCTAssertFalse(list.elements.isEmpty, "\(name).json: nothing decoded", file: file, line: line)
    }

    // Local response types the app declares inside functions (SafetyCheckService)
    private struct Pending: Decodable { let checks: [SafetyCheckIncoming] }
    private struct Off: Decodable { let off: [String] }

    func testAccountAndPlaces() {
        decode("user_me", as: UserProfileResponse.self)
        decode("safe_zones", as: [SafeZoneResponse].self)
        decode("safe_zone_home", as: HomeBackupResponse.self)
        decode("safe_zone_home_put", as: HomeBackupResponse.self)
        decode("consulate_selected", as: SelectedHotline?.self)
        decode("emergency_contacts", as: [LocalEmergencyContact].self)
        decode("medical_card", as: MedicalCardData.self)
        decode("medical_card_guardian", as: MedicalCardData.self)
        decode("itinerary", as: [ItineraryItem].self)
        decode("auth_providers", as: AuthProvidersResponse.self)
        decode("auth_methods", as: SignInMethodsResponse.self)
        decode("seat_pricing", as: SeatPricing.self)
    }

    func testFamilyAndGuardians() {
        decode("timeline_person", as: TimelineResponse.self)
        decode("timeline_guardian", as: TimelineResponse.self)
        decode("guardian_circle", as: [Guardian].self)
        decode("protected_guardians", as: [Guardian].self)
        lossless("guardian_protected_persons", ProtectedPersonStatusResponse.self)
        decode("guardian_protected_persons", as: [ProtectedPersonStatusResponse].self)
        lossless("family_posts", FamilyPost.self)
        decode("family_post_create", as: CreatePostResponse.self)
        decode("family_comment_create", as: AddCommentResponse.self)
        decode("invite_create", as: CreateInviteResponse.self)
        decode("invite_preview", as: InvitePreviewResponse.self)
        decode("guardian_watch", as: GuardianWatch.self)
        decode("watch_settings_put", as: GuardianWatch.self)
        decode("inactivity_settings", as: PersonInactivitySettings.self)
        decode("inactivity_settings_put", as: PersonInactivitySettings.self)
    }

    func testSOSAndSafety() {
        decode("sos_trigger", as: SOSTriggerResponse.self)
        decode("sos_active_person", as: ActiveSOSResponse.self)
        decode("sos_active_guardian", as: ActiveSOSResponse.self)
        decode("home_timer", as: HomeTimerResponse?.self)
        decode("home_timer_extend", as: HomeTimerExtendResponse.self)
        decode("arrival_report", as: ArrivalReportResponse.self)
        decode("recordings", as: EmergencyRecordingListResponse.self)
        decode("recordings_guardian", as: EmergencyRecordingListResponse.self)
        decode("safety_check_pending", as: Pending.self)
        decode("safety_check_latest", as: SafetyCheckService.Latest.self)
        decode("safety_check_requests", as: Off.self)
        decode("nearby_alerts", as: NearbyAlertsResponse.self)
        decode("advisories_current", as: TravelAdvisoryList.self)
    }

    func testTripsAndRiders() {
        decode("auto_settings", as: AutoTripSettings.self)
        decode("auto_settings_put", as: AutoTripSettings.self)
        decode("auto_settings_shared", as: AutoTripSharedResponse.self)
        decode("last_exit", as: LastExitResponse.self)
        decode("last_exit_guardian", as: LastExitResponse.self)
        decode("place_visits", as: PlaceVisitsResponse.self)
        decode("place_visits_guardian", as: PlaceVisitsResponse.self)
        decode("trip_list", as: TripListResponse.self)
        decode("trip_list_auto", as: TripListResponse.self)
        decode("trip_list_guardian", as: TripListResponse.self)
        decode("trip_detail", as: TripDetailResponse.self)
        decode("trip_detail_guardian", as: TripDetailResponse.self)
        decode("trip_detail_since", as: TripDetailResponse.self)
        decode("trip_start", as: TripStartResponse.self)
        decode("crew", as: CrewEnvelope.self)
        decode("crew_alerts", as: CrewAlertsEnvelope.self)
        decode("watch_back", as: WatchBackOverview.self)
    }

    /// Data the probe world put in must come out where the app shows it
    func testValuesSurviveDecoding() throws {
        let me = try XCTUnwrap(decode("user_me", as: UserProfileResponse.self))
        XCTAssertEqual(me.displayName, "Pa ZQXA")
        let trips = try XCTUnwrap(decode("trip_list", as: TripListResponse.self))
        XCTAssertFalse(trips.trips.isEmpty, "the world's trip is listed")
        let posts = try XCTUnwrap(decode("family_posts", as: LossyArray<FamilyPost>.self))
        XCTAssertTrue(posts.elements.contains { $0.text.contains("ZQXA post") })
    }
}
