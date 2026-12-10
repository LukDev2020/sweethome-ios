import XCTest
import UserNotifications
import CoreLocation
@testable import ShouDeng

/// W2-i: offline SOS delivery, queue ownership, retries, refresh re-entrancy.
final class SOSDeliveryTests: XCTestCase {

    private var queue: OfflineQueue!
    private var client: APIClient!
    private var owner: String? = "mom"

    override func setUp() {
        super.setUp()
        StubURLProtocol.reset()
        queue = OfflineQueue(fileURL: nil) // in-memory
        client = APIClient(
            config: .init(baseURL: "https://api.test", sosTimeoutInterval: 4),
            offlineQueue: queue,
            sessionConfiguration: StubURLProtocol.session(),
            // The flush backoff is persisted: each test starts without one
            defaults: UserDefaults(suiteName: "sos-delivery-\(UUID().uuidString)")!
        )
        client.currentOwnerId = { [unowned self] in self.owner }
    }

    override func tearDown() {
        StubURLProtocol.reset()
        super.tearDown()
    }

    private func json(_ s: String) -> Data { s.data(using: .utf8)! }

    private func trigger(_ clientId: String) -> SOSTriggerRequest {
        SOSTriggerRequest(protectedPersonId: "mom", triggerMethod: .longPress, latitude: nil, longitude: nil,
                          batteryLevel: 0.5, clientSOSId: clientId, clientTriggeredAt: Date())
    }

    // MARK: - Dispositions

    func testDispositionKeepsSOSOn429And5xxAndDropsOnPermanentErrors() {
        XCTAssertEqual(APIClient.disposition(for: 201), .delivered)
        XCTAssertEqual(APIClient.disposition(for: 429), .stopFlush)
        // Kept, and the flush stops with a backoff (audit 2026-12-05 F1)
        XCTAssertEqual(APIClient.disposition(for: 503), .stopFlush)
        XCTAssertEqual(APIClient.disposition(for: 500), .stopFlush)
        XCTAssertEqual(APIClient.disposition(for: 408), .stopFlush)
        XCTAssertEqual(APIClient.disposition(for: 401), .keep)
        XCTAssertEqual(APIClient.disposition(for: 400), .drop)
        XCTAssertEqual(APIClient.disposition(for: 403), .drop)
    }

    // MARK: - postSOS

    func testSOSIsPersistedFirstAndUsesShortTimeout() async {
        StubURLProtocol.handler = { _ in throw URLError(.timedOut) }
        let response: SOSTriggerResponse? = await client.postSOS("/v1/sos/trigger", body: trigger("local-1"))
        XCTAssertNil(response)
        XCTAssertEqual(queue.peekAll().map(\.path), ["/v1/sos/trigger"], "SOS must stay queued for retry")
        XCTAssertEqual(queue.peekAll().first?.ownerId, "mom")
        // Only this SOS's requests: the stub is shared by every test in the process, and
        // background work an earlier test started (route checks, flushes) can still land
        // in it on a slow machine
        let mine = StubURLProtocol.recorded.filter {
            $0.host == "api.test" && $0.path == "/v1/sos/trigger"
                && String(decoding: $0.body ?? Data(), as: UTF8.self).contains("local-1")
        }
        XCTAssertEqual(mine.count, 1, "POST is never retried on a transport error")
        XCTAssertEqual(mine.first?.timeout, 4)
    }

    func testDeliveredSOSIsRemovedAndDecoded() async {
        StubURLProtocol.handler = { _ in (201, self.json(#"{"sosEventId":"srv-1","escalationState":"initiated"}"#)) }
        let response: SOSTriggerResponse? = await client.postSOS("/v1/sos/trigger", body: trigger("local-2"))
        XCTAssertEqual(response?.sosEventId, "srv-1")
        XCTAssertTrue(queue.peekAll().isEmpty)
    }

    func testUnknownEscalationStateDoesNotBreakTriggerResponse() async {
        StubURLProtocol.handler = { _ in (200, self.json(#"{"sosEventId":"srv-1","escalationState":"hop4_shareSent"}"#)) }
        let response: SOSTriggerResponse? = await client.postSOS("/v1/sos/trigger", body: trigger("local-3"))
        XCTAssertEqual(response?.escalationState, .hop4_shareSent)
        let odd = try? JSONDecoder().decode(EscalationState.self, from: json(#""somethingNew""#))
        XCTAssertEqual(odd, .unknown)
    }

    // MARK: - Flush

    func testFlushReplaysOnlyTheSignedInUsersItemsSOSFirst() async {
        queue.enqueue(.init(method: "POST", path: "/v1/heartbeat", body: json("{}"), ownerId: "mom"))
        queue.enqueue(.init(method: "POST", path: "/v1/sos/trigger", body: json(#"{"a":1}"#), ownerId: "mom"))
        queue.enqueue(.init(method: "POST", path: "/v1/sos/trigger", body: json(#"{"b":2}"#), ownerId: "dad"))
        StubURLProtocol.handler = { _ in (200, self.json("{}")) }
        var delivered: [OfflineQueue.Item] = []
        let exp = expectation(description: "delivered")
        client.onQueuedItemsDelivered = { delivered = $0; exp.fulfill() }

        await client.flushOfflineQueue()
        await fulfillment(of: [exp], timeout: 20)

        XCTAssertEqual(StubURLProtocol.requests.map(\.path), ["/v1/sos/trigger", "/v1/heartbeat"])
        XCTAssertEqual(delivered.map(\.path), ["/v1/sos/trigger", "/v1/heartbeat"])
        XCTAssertEqual(queue.peekAll().map(\.ownerId), ["dad"], "another account's SOS waits for that account")
    }

    func testRateLimitedFlushKeepsEverything() async {
        queue.enqueue(.init(method: "POST", path: "/v1/sos/trigger", body: json("{}"), ownerId: "mom"))
        queue.enqueue(.init(method: "POST", path: "/v1/heartbeat", body: json("{}"), ownerId: "mom"))
        StubURLProtocol.handler = { _ in (429, self.json("{}")) }
        await client.flushOfflineQueue()
        XCTAssertEqual(queue.pendingCount, 2)
        XCTAssertEqual(StubURLProtocol.requests.count, 1, "stop at the first 429")
    }

    func testFlushRefreshesTokenOnceOn401ThenRetries() async {
        queue.enqueue(.init(method: "POST", path: "/v1/sos/trigger", body: json("{}"), ownerId: "mom"))
        var refreshed = 0
        client.onUnauthorized = { [unowned self] in
            refreshed += 1
            self.client.setAccessToken("new-token")
            return true
        }
        StubURLProtocol.handler = { req in
            req.value(forHTTPHeaderField: "Authorization") == "Bearer new-token" ? (200, Data("{}".utf8)) : (401, Data())
        }
        await client.flushOfflineQueue()
        XCTAssertEqual(refreshed, 1)
        XCTAssertEqual(queue.pendingCount, 0)
    }

    func testNoFlushWithoutASignedInUser() async {
        owner = nil
        queue.enqueue(.init(method: "POST", path: "/v1/sos/trigger", body: json("{}"), ownerId: "mom"))
        StubURLProtocol.handler = { _ in (200, Data("{}".utf8)) }
        await client.flushOfflineQueue()
        XCTAssertTrue(StubURLProtocol.requests.isEmpty)
    }

    // MARK: - execute()

    func testPOSTIsNotRetriedOnDecodeError() async {
        StubURLProtocol.handler = { _ in (200, Data("not json".utf8)) }
        do {
            let _: SOSTriggerResponse = try await client.post("/v1/sos/trigger", body: trigger("x"))
            XCTFail("expected decoding error")
        } catch let error as APIError {
            guard case .decoding = error else { return XCTFail("got \(error)") }
        } catch { XCTFail("\(error)") }
        XCTAssertEqual(StubURLProtocol.requests.count, 1)
    }

    func testRefreshCallNeverAwaitsItself() async {
        var unauthorizedCalls = 0
        client.onUnauthorized = { unauthorizedCalls += 1; return false }
        StubURLProtocol.handler = { _ in (401, Data()) }
        do {
            let _: AuthResponse = try await client.postWithoutRefresh("/v1/auth/refresh", body: RefreshRequest(refreshToken: "r"))
            XCTFail("expected 401")
        } catch {
            XCTAssertEqual(unauthorizedCalls, 0, "a 401 from /refresh must not trigger another refresh")
        }
    }

    func testOnlyDefinitiveRefreshFailuresLogOut() {
        XCTAssertTrue(AuthManager.refreshFailureIsDefinitive(APIError.unauthorized))
        XCTAssertTrue(AuthManager.refreshFailureIsDefinitive(APIError.forbidden))
        XCTAssertFalse(AuthManager.refreshFailureIsDefinitive(APIError.networkError(URLError(.timedOut))))
        XCTAssertFalse(AuthManager.refreshFailureIsDefinitive(APIError.serverError(503)))
        XCTAssertFalse(AuthManager.refreshFailureIsDefinitive(APIError.rateLimited))
        XCTAssertFalse(AuthManager.refreshFailureIsDefinitive(URLError(.notConnectedToInternet)))
    }

    // MARK: - Offline queue

    func testDuplicateEnqueueReturnsTheExistingIdSoItCanBeRemoved() {
        let first = queue.enqueue(.init(method: "POST", path: "/v1/sos/trigger", body: json("{}"), ownerId: "mom"))
        let second = queue.enqueue(.init(method: "POST", path: "/v1/sos/trigger", body: json("{}"), ownerId: "mom"))
        XCTAssertEqual(first, second)
        queue.removeItems(withIds: [second])
        XCTAssertEqual(queue.pendingCount, 0, "no stale copy left to replay after resolve")
    }

    func testRemoveWherePredicate() {
        queue.enqueue(.init(method: "POST", path: "/v1/sos/trigger", body: json(#"{"clientSOSId":"local-9"}"#), ownerId: "mom"))
        queue.enqueue(.init(method: "POST", path: "/v1/heartbeat", body: json("{}"), ownerId: "mom"))
        let removed = queue.removeItems { $0.path == "/v1/sos/trigger" }
        XCTAssertEqual(removed.count, 1)
        XCTAssertEqual(queue.peekAll().map(\.path), ["/v1/heartbeat"])
    }

    func testQueueFileIsReadableWhileLocked() throws {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("q-\(UUID().uuidString).jsonl")
        defer { try? FileManager.default.removeItem(at: url) }
        let diskQueue = OfflineQueue(fileURL: url)
        diskQueue.enqueue(.init(method: "POST", path: "/v1/sos/trigger", body: nil, ownerId: "mom"))
        diskQueue.enqueue(.init(method: "POST", path: "/v1/heartbeat", body: nil, ownerId: "mom"))
        let attrs = try FileManager.default.attributesOfItem(atPath: url.path)
        // Simulator file systems may not report protection; when they do it must not be .complete
        if let protection = attrs[.protectionKey] as? FileProtectionType {
            XCTAssertNotEqual(protection, .complete)
        }
        XCTAssertEqual(OfflineQueue(fileURL: url).pendingCount, 2, "survives a new instance (app relaunch)")
    }

    func testLegacyItemsWithoutOwnerStillDecode() throws {
        let legacy = #"{"id":"1","method":"POST","path":"/v1/sos/trigger","createdAt":"2026-10-30T12:00:00Z"}"#
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .iso8601
        let item = try decoder.decode(OfflineQueue.Item.self, from: json(legacy))
        XCTAssertNil(item.ownerId)
        XCTAssertTrue(item.isSOS)
    }
}

/// W2-j: notification actions reach the right service.
final class NotificationRoutingTests: XCTestCase {

    private func handlers(_ log: @escaping (String) -> Void) -> PushService.ResponseHandlers {
        .init(
            sosTakenOver: { log("ack:\($0)") },
            checkIn: { log("checkin") },
            openSOSAlert: { log("open:\($0):\($1 ?? "-")") },
            deadManDismiss: { log("dms-dismiss") },
            deadManExtend: { log("dms-extend") },
            silentAlarmConfirm: { log("silent-safe") }
        )
    }

    private func route(_ action: String, category: String = "", userInfo: [AnyHashable: Any] = [:]) -> [String] {
        var log: [String] = []
        PushService.route(actionIdentifier: action, categoryIdentifier: category, userInfo: userInfo, handlers: handlers { log.append($0) })
        return log
    }

    func testGuardianTakeOverCallsAcknowledge() {
        XCTAssertEqual(route(PushService.actionTakenOver, userInfo: ["sos_id": "s1"]), ["ack:s1"])
    }

    func testTappingAnSOSPushOpensThatPersonsAlert() {
        XCTAssertEqual(route(UNNotificationDefaultActionIdentifier, category: "SOS_ALERT",
                             userInfo: ["action": "sos_alert", "sos_id": "s1", "person_id": "mom"]), ["open:mom:s1"])
    }

    func testDeadManAndSilentAlarmActionsAreHandled() {
        XCTAssertEqual(route("DMS_DISMISS"), ["dms-dismiss"])
        XCTAssertEqual(route("DMS_EXTEND_5"), ["dms-extend"])
        XCTAssertEqual(route(SilentAlarmService.confirmActionId), ["silent-safe"])
    }

    func testAllCategoriesCarryTheirActions() {
        let cats = DeadManSwitchService.notificationCategories()
            .union(SilentAlarmService.notificationCategories())
            .union(FakeCallService.notificationCategories())
        XCTAssertTrue(cats.contains { $0.identifier == "DMS_WARNING" && $0.actions.map(\.identifier) == ["DMS_DISMISS", "DMS_EXTEND_5"] })
        XCTAssertTrue(cats.contains { $0.identifier == "SILENT_ALARM_CHECKIN" })
        XCTAssertTrue(cats.contains { $0.identifier == "FAKE_CALL_INCOMING" })
    }
}

/// W2-j / W2-n / W2-b odds and ends.
final class SafetyPathTests: XCTestCase {

    func testDuressIsTheOnlySilentTrigger() {
        XCTAssertTrue(SOSTriggerMethod.duressPassword.isSilent)
        XCTAssertFalse(SOSTriggerMethod.longPress.isSilent)
        XCTAssertFalse(SOSTriggerMethod.deadManSwitch.isSilent)
    }

    /// The hold is 3 s (owner's choice, the 5 s cancel countdown follows); every text
    /// that names the hold must say the same.
    func testSOSHoldIsThreeSecondsAndTheCopySaysSo() throws {
        XCTAssertEqual(FloatingSOSButton.holdDuration, 3.0)
        let bundle = Bundle(for: AppCoordinator.self)
        for lang in ["en", "zh-Hans", "zh-Hant", "fr", "ja"] {
            let url = try XCTUnwrap(bundle.url(forResource: "Localizable", withExtension: "strings", subdirectory: nil, localization: lang))
            let table = try XCTUnwrap(NSDictionary(contentsOf: url) as? [String: String])
            for key in ["sos.button.holdHint", "home.sos.hold", "sos.button.a11yHint", "simple.sosHold",
                        "protected.settings.sos.longPress", "protected.home.sosHint"] {
                let text = try XCTUnwrap(table[key], "\(lang) \(key)")
                XCTAssertTrue(text.contains("3") || text.contains("三"), "\(lang) \(key): \(text)")
                XCTAssertFalse(text.contains("5") || text.contains("五"), "\(lang) \(key): \(text)")
            }
        }
    }

    func testLockScreenLocationButtonIsQueued() {
        _ = WidgetDataStore.takePendingActions()
        WidgetDataStore.enqueuePendingAction(.shareLocation)
        XCTAssertEqual(WidgetDataStore.takePendingActions(), [.shareLocation])
    }

    func testWidgetPendingActionsAreTakenOnceAndExpire() {
        _ = WidgetDataStore.takePendingActions()
        let now = Date()
        WidgetDataStore.enqueuePendingAction(.checkIn, at: now.addingTimeInterval(-30))
        WidgetDataStore.enqueuePendingAction(.arrived, at: now.addingTimeInterval(-3600))
        XCTAssertEqual(WidgetDataStore.takePendingActions(now: now), [.checkIn])
        XCTAssertEqual(WidgetDataStore.takePendingActions(now: now), [])
    }

    // MARK: Lock-screen card: emergency features

    func testSilentSOSNeedsTwoTapsWithinTheWindow() {
        let t0 = Date()
        _ = WidgetDataStore.silentSOSTap(now: t0.addingTimeInterval(-100))   // whatever state: reset below
        _ = WidgetDataStore.silentSOSTap(now: t0.addingTimeInterval(-100))
        XCTAssertFalse(WidgetDataStore.silentSOSTap(now: t0), "first tap only arms")
        XCTAssertNotNil(WidgetDataStore.silentSOSArmedUntil(now: t0))
        XCTAssertTrue(WidgetDataStore.silentSOSTap(now: t0.addingTimeInterval(3)), "second tap within 5 s sends")
        XCTAssertNil(WidgetDataStore.silentSOSArmedUntil(now: t0.addingTimeInterval(3)), "sending disarms")
        // A late second tap only arms again
        XCTAssertFalse(WidgetDataStore.silentSOSTap(now: t0.addingTimeInterval(20)))
        XCTAssertFalse(WidgetDataStore.silentSOSTap(now: t0.addingTimeInterval(26)))
        XCTAssertTrue(WidgetDataStore.silentSOSTap(now: t0.addingTimeInterval(27)))
    }

    /// Two quick taps on "Silent SOS" reach the app as two intents running at the same
    /// time. Both used to read "not armed" and only arm: the SOS was never sent.
    func testTwoSimultaneousSilentSOSTapsSendExactlyOnce() {
        for round in 0..<20 {
            let t0 = Date().addingTimeInterval(Double(round) * 100)
            _ = WidgetDataStore.silentSOSTap(now: t0.addingTimeInterval(-50))   // arm or send: reset below
            if WidgetDataStore.silentSOSArmedUntil(now: t0.addingTimeInterval(-50)) != nil {
                _ = WidgetDataStore.silentSOSTap(now: t0.addingTimeInterval(-50))
            }
            let results = LockedBox<[Bool]>([])
            DispatchQueue.concurrentPerform(iterations: 2) { _ in
                let sent = WidgetDataStore.silentSOSTap(now: t0)
                results.mutate { $0.append(sent) }
            }
            XCTAssertEqual(results.value.filter { $0 }.count, 1, "round \(round): one tap arms, the other sends"); XCTAssertEqual(results.value.count, 2)
        }
    }

    /// Several actions queued at the same time (quick taps, the widget extension next to
    /// the app) all stay in the queue
    func testActionsQueuedAtTheSameTimeAreAllKept() {
        for _ in 0..<10 {
            _ = WidgetDataStore.takePendingActions()
            let actions: [WidgetDataStore.PendingAction] = [.checkIn, .fakeCall, .silentSOS, .shareLocation, .extendTimer,
                                                            .arrived, .armSilentSOS, .acknowledgeSOS]
            DispatchQueue.concurrentPerform(iterations: actions.count) { WidgetDataStore.enqueuePendingAction(actions[$0]) }
            XCTAssertEqual(Set(WidgetDataStore.takePendingActions()), Set(actions))
        }
    }

    /// Queueing and taking at the same time: every action is taken exactly once
    func testTakingWhileQueueingNeverLosesOrRepeatsAnAction() {
        _ = WidgetDataStore.takePendingActions()
        let taken = LockedBox<[WidgetDataStore.PendingAction]>([])
        DispatchQueue.concurrentPerform(iterations: 16) { i in
            if i.isMultiple(of: 2) {
                WidgetDataStore.enqueuePendingAction(i.isMultiple(of: 4) ? .checkIn : .fakeCall)
            } else {
                let got = WidgetDataStore.takePendingActions([.checkIn, .fakeCall])
                taken.mutate { $0 += got }
            }
        }
        let rest = WidgetDataStore.takePendingActions()
        let all = taken.value + rest
        XCTAssertEqual(all.filter { $0 == .checkIn }.count, 4)
        XCTAssertEqual(all.filter { $0 == .fakeCall }.count, 4)
    }

    /// "OK" on the lock-screen card is a check-in in the timeline: the simple home shows
    /// it (it kept saying "not checked in today", read once when the screen opened)
    func testSimpleHomeShowsTheNewestCheckInFromTheTimeline() {
        let now = Date()
        func entry(_ type: TimelineEntryType, _ ago: TimeInterval) -> TimelineEntry {
            TimelineEntry(id: UUID().uuidString, timestamp: now.addingTimeInterval(-ago), type: type, description: "", detail: nil)
        }
        let timeline = [entry(.sosResolved, 10), entry(.checkIn, 60), entry(.checkIn, 3600)]
        XCTAssertEqual(SimpleProtectedHomeView.newerCheckIn(nil, from: timeline), now.addingTimeInterval(-60))
        XCTAssertEqual(SimpleProtectedHomeView.newerCheckIn(now.addingTimeInterval(-7200), from: timeline),
                       now.addingTimeInterval(-60), "a newer check-in from the lock screen replaces what is shown")
        XCTAssertEqual(SimpleProtectedHomeView.newerCheckIn(now, from: timeline), now, "never goes back to an older one")
        XCTAssertEqual(SimpleProtectedHomeView.newerCheckIn(now, from: [entry(.sosResolved, 5)]), now)
        XCTAssertNil(SimpleProtectedHomeView.newerCheckIn(nil, from: []))
    }

    func testTakingSomeActionsLeavesTheOthersQueued() {
        _ = WidgetDataStore.takePendingActions()
        WidgetDataStore.enqueuePendingAction(.checkIn)
        WidgetDataStore.enqueuePendingAction(.silentSOS)
        WidgetDataStore.enqueuePendingAction(.fakeCall)
        XCTAssertEqual(WidgetDataStore.takePendingActions([.silentSOS, .fakeCall]), [.silentSOS, .fakeCall])
        XCTAssertEqual(WidgetDataStore.takePendingActions([.silentSOS]), [])
        XCTAssertEqual(WidgetDataStore.takePendingActions(), [.checkIn])
    }

    func testCardModeFollowsTheState() {
        var state = ProtectedActivityAttributes.ContentState.sample(full: true, timer: false)
        XCTAssertEqual(ProtectedLockScreenCard.mode(for: state), .everyday)
        state.homeTimerDeadline = Date().addingTimeInterval(600)
        XCTAssertEqual(ProtectedLockScreenCard.mode(for: state), .countdown)
        state.status = .sosActive
        XCTAssertEqual(ProtectedLockScreenCard.mode(for: state), .sos, "an SOS beats the countdown")
        state.sos = .init(startedAt: Date(), bystander: true)
        XCTAssertEqual(ProtectedLockScreenCard.mode(for: state), .bystander)
        XCTAssertEqual(ProtectedLockScreenCard.nextStepKey("voice2"), "la.sos.next.call")
        XCTAssertEqual(ProtectedLockScreenCard.nextStepKey("hop2"), "la.sos.next.sms")
        XCTAssertNil(ProtectedLockScreenCard.nextStepKey(nil))
    }

    func testOnlyDuressAndTheSilentFlagHideTheSOSFromTheCard() {
        // A fall: bystander card straight away; widget tap: the person's own card first
        XCTAssertFalse(SOSTriggerMethod.widgetTap.isSilent)
        XCTAssertTrue(SOSTriggerMethod.duressPassword.isSilent)
    }

    func testNewCardsDecodeFromOlderState() throws {
        // A card started by the previous build (no emergency fields) still decodes
        var old = ProtectedActivityAttributes.ContentState.sample(full: true, timer: false)
        old.sos = nil
        var json = try JSONSerialization.jsonObject(with: JSONEncoder().encode(old)) as! [String: Any]
        for key in ["timerStartedAt", "timerKind", "sos", "silentSOSArmedUntil", "silentSOSSentAt",
                    "familyContactName", "familyContactPhone"] { json.removeValue(forKey: key) }
        let decoded = try JSONDecoder().decode(ProtectedActivityAttributes.ContentState.self,
                                               from: JSONSerialization.data(withJSONObject: json))
        XCTAssertNil(decoded.sos)
        XCTAssertNil(decoded.silentSOSArmedUntil)
    }

    func testOldDefaultCardColoursMoveToTheCalmDefaultOnce() throws {
        let defaults = try XCTUnwrap(UserDefaults(suiteName: "test.lsc.\(UUID().uuidString)"))
        var old = LockScreenCardStyle.standard
        old.theme = .navy; old.accent = .lantern; old.textSize = .large
        defaults.set(try JSONEncoder().encode(old), forKey: "lockscreen_card_style")
        XCTAssertTrue(LockScreenCardStyle.migrateToCalmDefaultIfNeeded(defaults: defaults))
        let moved = try JSONDecoder().decode(LockScreenCardStyle.self,
                                             from: XCTUnwrap(defaults.data(forKey: "lockscreen_card_style")))
        XCTAssertEqual(moved.theme, .graphite)
        XCTAssertEqual(moved.accent, .slate)
        XCTAssertEqual(moved.textSize, .large, "the rest of the style stays")
        // Picking navy + lantern again afterwards sticks
        defaults.set(try JSONEncoder().encode(old), forKey: "lockscreen_card_style")
        XCTAssertFalse(LockScreenCardStyle.migrateToCalmDefaultIfNeeded(defaults: defaults))
        // A colour the person chose is never touched
        let other = try XCTUnwrap(UserDefaults(suiteName: "test.lsc.\(UUID().uuidString)"))
        var forest = old; forest.theme = .forest
        other.set(try JSONEncoder().encode(forest), forKey: "lockscreen_card_style")
        XCTAssertFalse(LockScreenCardStyle.migrateToCalmDefaultIfNeeded(defaults: other))
    }

    func testOvernightDutySlotSplitsAcrossDays() {
        // Calendar weekdays: 2 = Monday, 3 = Tuesday
        let slot = DutySlot(startHour: 22, endHour: 6, dayOfWeek: [2], isConfirmed: true)
        XCTAssertEqual(DutyScheduler.coveredHours(of: slot, today: 2, yesterday: 1), [22, 23])
        XCTAssertEqual(DutyScheduler.coveredHours(of: slot, today: 3, yesterday: 2), [0, 1, 2, 3, 4, 5])
        let lateSlot = DutySlot(startHour: 23, endHour: 24, dayOfWeek: [], isConfirmed: true)
        XCTAssertEqual(DutyScheduler.coveredHours(of: lateSlot, today: 5, yesterday: 4), [23])
    }

    func testCoverageUsesTheProtectedPersonsWeekday() {
        // 2026-10-30 23:30 UTC = Friday in Toronto but Saturday 07:30 in Chengdu
        let date = ISO8601DateFormatter().date(from: "2026-10-30T23:30:00Z")!
        let mom = User(id: "mom", displayName: "Mom", role: .protected_, avatarInitial: "M",
                       timeZone: TimeZone(identifier: "Asia/Shanghai")!, countryCode: "CN", cityName: "Chengdu", createdAt: date)
        let kevin = User(id: "kevin", displayName: "Kevin", role: .guardian, avatarInitial: "K",
                         timeZone: TimeZone(identifier: "Asia/Shanghai")!, countryCode: "CN", cityName: "Shanghai", createdAt: date)
        // Saturday-only (Calendar 7) 06-09 slot
        let g = Guardian(id: "kevin", user: kevin, permissions: .defaultPermissions, isOnDuty: false,
                         dutySchedule: DutySchedule(guardianId: "kevin", slots: [DutySlot(startHour: 6, endHour: 9, dayOfWeek: [7], isConfirmed: true)]),
                         averageResponseTime: 60, linkedSince: date)
        let person = ProtectedPerson(id: "mom", user: mom, guardians: [g], protectionLayers: 1, lastCheckIn: nil,
                                     lastKnownLocation: nil, batteryLevel: nil, batteryState: .unknown,
                                     lastPhoneActivity: nil, status: .normal)
        let coverage = DutyScheduler().buildDayCoverage(protectedPerson: person, guardians: [g], date: date)
        XCTAssertFalse(coverage.slots[7].isGap, "07:00 Saturday in Chengdu is covered")
    }

    func testUserDecodesTimeZoneAsStringOrObject() throws {
        let d = JSONDecoder()
        d.dateDecodingStrategy = .iso8601
        let a = try d.decode(User.self, from: Data(#"{"id":"k","displayName":"K","role":"guardian","avatarInitial":"K","timeZone":"Asia/Shanghai","countryCode":"CN","cityName":"S","createdAt":"2026-01-01T00:00:00Z"}"#.utf8))
        XCTAssertEqual(a.timeZone.identifier, "Asia/Shanghai")
        let b = try d.decode(User.self, from: Data(#"{"id":"k","displayName":"K","role":"guardian","timeZone":{"identifier":"Europe/Paris"}}"#.utf8))
        XCTAssertEqual(b.timeZone.identifier, "Europe/Paris")
        XCTAssertEqual(b.avatarInitial, "K")
    }

    func testLocationLeavesSOSModeAfterExit() {
        let manager = AdaptiveLocationManager()
        manager.enterSOSMode()
        XCTAssertEqual(manager.currentMode, .sos)
        manager.exitSOSMode()
        XCTAssertNotEqual(manager.currentMode, .sos, "exitSOSMode must not leave GPS at best accuracy forever")
    }

    func testKeychainDistinguishesMissingFromUnavailable() {
        KeychainHelper.shared.delete(.deviceSecret)
        XCTAssertEqual(KeychainHelper.shared.readResult(.deviceSecret), .notFound)
    }

    func testDuressCodeSurvivesLogoutWipe() {
        let had = KeychainHelper.shared.read(.duressCode)
        defer {
            if let had { KeychainHelper.shared.save(had, for: .duressCode) } else { KeychainHelper.shared.delete(.duressCode) }
        }
        let saved = (KeychainHelper.shared.read(.accessToken), KeychainHelper.shared.read(.refreshToken), KeychainHelper.shared.read(.userId))
        defer {
            if let v = saved.0 { KeychainHelper.shared.save(v, for: .accessToken) }
            if let v = saved.1 { KeychainHelper.shared.save(v, for: .refreshToken) }
            if let v = saved.2 { KeychainHelper.shared.save(v, for: .userId) }
        }
        KeychainHelper.shared.save("4321", for: .duressCode)
        KeychainHelper.shared.deleteAll()
        XCTAssertEqual(KeychainHelper.shared.read(.duressCode), "4321")
    }

    /// Forced to open the disguised app: the duress code (not 911/999) always sends
    /// a silent SOS, even with "silent SOS on reveal" turned off.
    @MainActor
    func testDuressCodeOnTheDisguiseCalculatorAlwaysSendsSilentSOS() {
        final class Spy: SOSTriggerTarget { var methods: [SOSTriggerMethod] = []
            func triggerSOS(method: SOSTriggerMethod) { methods.append(method) } }
        let service = DisguiseModeService.shared
        let had = KeychainHelper.shared.read(.duressCode)
        let hadSilent = service.silentSOSOnReveal
        defer {
            if let had { KeychainHelper.shared.save(had, for: .duressCode) } else { KeychainHelper.shared.delete(.duressCode) }
            service.setSilentSOSOnReveal(hadSilent)
        }
        KeychainHelper.shared.save("4321", for: .duressCode)
        XCTAssertTrue(service.isDuressCode("4321"))
        XCTAssertFalse(service.isDuressCode("911"))
        XCTAssertTrue(service.isSecretCalculatorCode("4321"))

        let spy = Spy()
        service.configure(coordinator: spy)
        service.setSilentSOSOnReveal(false)
        service.handleSecretGestureDetected(duress: false)
        XCTAssertTrue(spy.methods.isEmpty, "911= with the setting off only opens the app")
        service.handleSecretGestureDetected(duress: true)
        XCTAssertEqual(spy.methods, [.duressPassword])
    }

    /// Disguise could not be turned off: "turn off" showed only while the disguise
    /// covered the screen. Now the switch follows the saved setting, an unlock keeps
    /// it (it comes back), and unlocking alone never sends an SOS by default.
    @MainActor
    func testDisguiseStaysOnAfterUnlockAndCanBeTurnedOff() {
        final class Spy: SOSTriggerTarget { var methods: [SOSTriggerMethod] = []
            func triggerSOS(method: SOSTriggerMethod) { methods.append(method) } }
        ExploreModeController.shared.exit()
        let service = DisguiseModeService.shared
        let had = (service.disguiseEnabled, service.configuredDisguise, service.silentSOSOnReveal)
        defer {
            service.setSilentSOSOnReveal(had.2)
            if had.0 { service.activateDisguise(type: had.1); service.revealTemporarily() } else {
                service.setDisguiseType(had.1); service.deactivateDisguise()
            }
        }
        let spy = Spy()
        service.configure(coordinator: spy)
        service.setSilentSOSOnReveal(false)

        service.activateDisguise(type: .weather)
        XCTAssertTrue(service.isDisguiseActive)
        XCTAssertTrue(service.disguiseEnabled)

        service.handleSecretGestureDetected()            // triple tap
        XCTAssertFalse(service.isDisguiseActive, "the real app shows")
        XCTAssertTrue(service.disguiseEnabled, "still on: Settings must offer \"turn off\"")
        XCTAssertTrue(spy.methods.isEmpty, "unlocking alone sends nothing")

        service.rearmIfEnabled()                          // app left the screen
        XCTAssertTrue(service.isDisguiseActive)
        XCTAssertEqual(service.currentDisguise, .weather)

        service.revealTemporarily()
        service.deactivateDisguise()
        XCTAssertFalse(service.disguiseEnabled)
        service.rearmIfEnabled()
        XCTAssertFalse(service.isDisguiseActive, "off stays off")

        service.setSilentSOSOnReveal(true)
        service.activateDisguise(type: .calculator)
        service.handleSecretGestureDetected()
        XCTAssertEqual(spy.methods, [.disguiseReveal], "opted in: the unlock also alerts (its own silent method)")
    }

    /// The demo can try disguise, but never saves it and never sends an SOS
    @MainActor
    func testDisguiseInTheDemoIsTemporaryAndSilent() {
        final class Spy: SOSTriggerTarget { var methods: [SOSTriggerMethod] = []
            func triggerSOS(method: SOSTriggerMethod) { methods.append(method) } }
        let service = DisguiseModeService.shared
        let hadEnabled = service.disguiseEnabled
        let spy = Spy()
        service.configure(coordinator: spy)
        ExploreModeController.shared.start(role: .mom)
        defer {
            ExploreModeController.shared.exit()
        }
        service.activateDisguise(type: .calculator)
        XCTAssertTrue(service.isDisguiseActive)
        XCTAssertEqual(service.disguiseEnabled, hadEnabled, "the real setting is untouched")
        service.handleSecretGestureDetected(duress: true)
        XCTAssertFalse(service.isDisguiseActive)
        XCTAssertTrue(spy.methods.isEmpty, "the demo never alerts anyone")
    }

    /// Nobody answers: the app's own call screen stops ringing like a real call (it
    /// stayed up for good and covered the SOS) — a missed call, never an SOS
    @MainActor
    func testUnansweredFakeCallEndsByItself() async throws {
        ExploreModeController.shared.exit()
        let service = FakeCallService.shared
        let had = (service.selectedDelay, service.triggerSilentSOSOnEnd, service.onTriggerSOS, service.ringTimeout)
        var sent: [SOSTriggerMethod] = []
        service.onTriggerSOS = { sent.append($0) }
        defer {
            service.selectedDelay = had.0
            service.triggerSilentSOSOnEnd = had.1
            service.onTriggerSOS = had.2
            service.ringTimeout = had.3
        }
        XCTAssertEqual(FakeCallService.defaultRingTimeout, 30)
        service.selectedDelay = .instant
        service.triggerSilentSOSOnEnd = true
        service.ringTimeout = 0.3

        service.scheduleCall()
        XCTAssertTrue(service.showsInAppScreen)
        // Wait for the ring timeout to act, not a fixed time (late on a loaded machine)
        let deadline = Date().addingTimeInterval(20)
        while service.showsInAppScreen && Date() < deadline { try await Task.sleep(for: .milliseconds(50)) }
        XCTAssertFalse(service.showsInAppScreen, "unanswered: the call screen goes away")
        XCTAssertNotEqual(service.callState, .ringing)
        XCTAssertEqual(sent, [], "a missed call is not an SOS")

        // Answered in time: the timeout does not cut the call
        service.scheduleCall()
        service.answerInApp()
        try await Task.sleep(for: .seconds(0.8))
        XCTAssertEqual(service.callState, .active, "an answered call runs on")
        service.declineInApp()
    }

    /// An SOS is requested while the app's own call screen rings (or a call waits to
    /// ring): the call gets out of the way, without an SOS of its own
    @MainActor
    func testFakeCallYieldsToAnSOS() {
        ExploreModeController.shared.exit()
        let service = FakeCallService.shared
        let had = (service.selectedDelay, service.triggerSilentSOSOnEnd, service.onTriggerSOS)
        var sent: [SOSTriggerMethod] = []
        service.onTriggerSOS = { sent.append($0) }
        defer {
            service.selectedDelay = had.0
            service.triggerSilentSOSOnEnd = had.1
            service.onTriggerSOS = had.2
        }
        service.triggerSilentSOSOnEnd = true

        service.selectedDelay = .instant
        service.scheduleCall()
        XCTAssertTrue(service.showsInAppScreen)
        service.yieldToSOS()
        XCTAssertFalse(service.showsInAppScreen)

        // Answered and running: also out of the way, and no extra "end of call" SOS
        service.scheduleCall()
        service.answerInApp()
        service.yieldToSOS()
        XCTAssertFalse(service.showsInAppScreen)

        // Still waiting to ring: it never rings over the SOS
        service.selectedDelay = .thirty
        service.scheduleCall()
        XCTAssertTrue(service.isScheduled)
        service.yieldToSOS()
        XCTAssertFalse(service.isScheduled)
        XCTAssertEqual(sent, [])
    }

    /// The lock-screen card's changes build on each other: a change starts from the
    /// newest state written even while the card still shows an older one (that is how
    /// "Sent" came back after a silent SOS a guardian had closed), and a state set from
    /// outside (a push) is kept.
    func testCardChangesStartFromTheNewestWrittenState() {
        typealias Updates = CardUpdates<ProtectedActivityAttributes>
        func card(_ sent: Date?, _ checkIn: Date? = nil) -> ProtectedActivityAttributes.ContentState {
            var s = ProtectedActivityAttributes.ContentState(
                status: .normal, statusText: "", guardians: [], lastCheckIn: checkIn,
                homeTimerDeadline: nil, homeTimerLabel: nil, emergencyPhone: "", emergencyLabel: "",
                bloodType: nil, allergies: [], conditions: [], emergencyNote: nil,
                emergencyMedications: [], latestUpdate: nil, latestUpdateAt: nil)
            s.silentSOSSentAt = sent
            return s
        }
        let sentAt = Date(timeIntervalSince1970: 1_000), checkIn = Date(timeIntervalSince1970: 2_000)
        let withSent = card(sentAt), cleared = card(nil), clearedAndCheckIn = card(nil, checkIn)

        // Nothing written yet: what the card shows
        XCTAssertEqual(Updates.base(shown: withSent, written: []), withSent)
        // The card still shows "Sent" (one or two writes behind): build on the newest write
        XCTAssertEqual(Updates.base(shown: withSent, written: [withSent, cleared]), cleared)
        XCTAssertEqual(Updates.base(shown: withSent, written: [withSent, cleared, clearedAndCheckIn]),
                       clearedAndCheckIn)
        // Changed from outside: that wins
        let pushed = card(nil, Date(timeIntervalSince1970: 3_000))
        XCTAssertEqual(Updates.base(shown: pushed, written: [withSent, cleared]), pushed)
    }

    /// Fake call without the system call screen (simulator, mainland China, demo,
    /// CallKit refused): the app's own screen rings, answers, ends; "SOS after the
    /// call" fires only for a call that was answered, and never from the demo.
    @MainActor
    func testFakeCallRingsOnTheAppsOwnScreen() async {
        ExploreModeController.shared.exit()
        let service = FakeCallService.shared
        let had = (service.selectedDelay, service.triggerSilentSOSOnEnd, service.onTriggerSOS)
        var sent: [SOSTriggerMethod] = []
        service.onTriggerSOS = { sent.append($0) }
        defer {
            service.selectedDelay = had.0
            service.triggerSilentSOSOnEnd = had.1
            service.onTriggerSOS = had.2
        }
        service.selectedDelay = .instant
        service.triggerSilentSOSOnEnd = true

        // Declined: no SOS (the call never started)
        service.scheduleCall()
        XCTAssertTrue(service.showsInAppScreen)
        XCTAssertEqual(service.callState, .ringing)
        service.declineInApp()
        XCTAssertFalse(service.showsInAppScreen)

        // Answered, then ended: the silent SOS goes out
        service.scheduleCall()
        service.answerInApp()
        XCTAssertEqual(service.callState, .active)
        service.endCall()
        XCTAssertFalse(service.showsInAppScreen)
        XCTAssertEqual(service.callState, .ended)
        await Task.yield(); await Task.yield()
        XCTAssertEqual(sent, [.fakeCall])

        // The demo: same screen, never an SOS
        ExploreModeController.shared.start(role: .mom)
        service.scheduleCall()
        XCTAssertTrue(service.showsInAppScreen, "the demo can try the fake call")
        service.answerInApp()
        service.endCall()
        ExploreModeController.shared.exit()
        await Task.yield(); await Task.yield()
        XCTAssertEqual(sent, [.fakeCall], "nothing more from the demo")
        XCTAssertEqual(FakeCallService.voiceLineKeys.count, 4)
    }

    /// "After SOS": one follow-up per SOS (reopening the SOS screen doesn't call
    /// again), read from the coordinator's store (the demo keeps its own), default none.
    func testSOSFollowUpRunsOncePerSOSAndDefaultsToNothing() {
        let defaults = UserDefaults(suiteName: "test.sosFollowUp")!
        defaults.removePersistentDomain(forName: "test.sosFollowUp")
        XCTAssertEqual(SOSFollowUp.stored(in: defaults), .none)
        defaults.set("textLocation", forKey: SOSFollowUp.key)
        XCTAssertEqual(SOSFollowUp.stored(in: defaults), .textLocation)
        defaults.set("bogus", forKey: SOSFollowUp.key)
        XCTAssertEqual(SOSFollowUp.stored(in: defaults), .none)

        XCTAssertTrue(SOSFollowUp.claim(for: "sos-1", defaults: defaults))
        XCTAssertFalse(SOSFollowUp.claim(for: "sos-1", defaults: defaults), "same SOS: not again")
        XCTAssertTrue(SOSFollowUp.claim(for: "sos-2", defaults: defaults), "a new SOS gets its own")
        defaults.removePersistentDomain(forName: "test.sosFollowUp")
    }

    /// Fall and distress-sound detection are not offered in 1.0
    func testFallAndSoundDetectionAreOffIn1_0() {
        XCTAssertFalse(SafetyFeatures.fallDetection)
        XCTAssertFalse(SafetyFeatures.distressSound)
        XCTAssertFalse(TutorialCatalog.all.contains { $0.id == "fall" })
    }

    /// Nearby alerts: the simple home shows one line per category — the most serious
    /// item, "nothing reported", or "no public information here" — never a blank.
    func testNearbyCardShowsOneLinePerCategoryAndTheMostSeriousFirst() throws {
        let json = """
        {"radiusKm":30,"updatedAt":"2026-11-26T00:00:00Z",
         "coverage":{"disaster":{"status":"found","sources":["USGS"]},
                     "traffic":{"status":"noData","sources":[]},
                     "crime":{"status":"clear","sources":["police.uk"]}},
         "alerts":[{"id":"a","category":"disaster","kind":"earthquake","severity":1,"distanceKm":5,"source":"USGS","magnitude":3.1},
                   {"id":"b","category":"disaster","kind":"flood","severity":3,"distanceKm":40,"source":"GDACS","occurredAt":"2026-11-20T00:00:00"}]}
        """
        let r = try JSONDecoder().decode(NearbyAlertsResponse.self, from: Data(json.utf8))
        let rows = NearbyRows.rows(for: r, style: .compact)
        XCTAssertEqual(rows.count, 3)
        guard case .alert(let first) = rows[0].kind else { return XCTFail("disaster line should be an alert") }
        XCTAssertEqual(first.id, "b", "the serious flood beats the nearer small quake")
        guard case .state(.traffic, .noData, _) = rows[1].kind else { return XCTFail("traffic: no public data") }
        guard case .state(.crime, .clear, _) = rows[2].kind else { return XCTFail("crime: covered, nothing reported") }
        XCTAssertNotNil(NearbyAlert.parseDate("2026-11-20T00:00:00"))
        XCTAssertNotNil(NearbyAlert.parseDate("2026-09-30T04:00:00.000Z"))
        XCTAssertNotNil(NearbyAlert.parseDate("2026-09-01"))
    }

    /// "Who's online": green within 15 minutes; an older server without the field still decodes.
    func testWhoIsOnlineUsesLastActive() throws {
        func guardian(_ lastActive: String?) throws -> Guardian {
            let extra = lastActive.map { ",\"lastActiveAt\":\"\($0)\"" } ?? ""
            let json = """
            {"id":"g","user":{"id":"g","displayName":"Sarah","role":"guardian","timeZone":"America/Toronto"\(extra)},
             "permissions":{"canSeeLocation":true,"canSeeBattery":true,"canSeeHealth":false,"canSeePhoneActivity":false,"canHearEmergencyAudio":false},
             "isOnDuty":false,"averageResponseTime":60,"linkedSince":"2026-01-01T00:00:00Z"}
            """
            let d = JSONDecoder(); d.dateDecodingStrategy = .iso8601
            return try d.decode(Guardian.self, from: Data(json.utf8))
        }
        let now = ISO8601DateFormatter().date(from: "2026-11-26T12:00:00Z")!
        XCTAssertTrue(WhoIsOnlineRow.isOnline(try guardian("2026-11-26T11:50:00Z"), now: now))
        XCTAssertFalse(WhoIsOnlineRow.isOnline(try guardian("2026-11-26T11:30:00Z"), now: now))
        let old = try guardian(nil)
        XCTAssertNil(old.user.lastActiveAt)
        XCTAssertFalse(WhoIsOnlineRow.isOnline(old, now: now))
    }

    func testMedicalCardCacheRoundTripAndClear() {
        let previous = MedicalCardCache.fileURL
        MedicalCardCache.fileURL = FileManager.default.temporaryDirectory.appendingPathComponent("mc-\(UUID().uuidString).enc")
        defer { MedicalCardCache.clear(); MedicalCardCache.fileURL = previous }
        XCTAssertNil(MedicalCardCache.load())
        let card = MedicalCardData(bloodType: "A+", allergies: ["Penicillin"])
        MedicalCardCache.save(card)
        XCTAssertEqual(MedicalCardCache.load()?.bloodType, "A+")
        MedicalCardCache.clear()
        XCTAssertNil(MedicalCardCache.load())
    }

    // MARK: - Text fallback (server unreachable)

    func testTextFallbackOffersAfterFailureOrSilenceAndHidesOnceServerAnswers() {
        let t0 = Date()
        func offer(ended: Bool = false, reached: Bool = false, failed: Bool = false, after s: TimeInterval) -> Bool {
            SOSTextFallback.shouldOffer(ended: ended, reachedServer: reached, deliveryFailed: failed,
                                        triggeredAt: t0, now: t0.addingTimeInterval(s))
        }
        XCTAssertFalse(offer(after: 3), "still waiting for the first answer")
        XCTAssertTrue(offer(failed: true, after: 3), "delivery failed: offer at once")
        XCTAssertFalse(offer(after: 14.9))
        XCTAssertTrue(offer(after: SOSTextFallback.waitForServer), "no answer after 15 s")
        XCTAssertFalse(offer(reached: true, failed: true, after: 60), "server answered: hide it")
        XCTAssertFalse(offer(ended: true, failed: true, after: 60), "SOS ended: hide it")
        XCTAssertFalse(SOSTextFallback.shouldOffer(ended: false, reachedServer: false, deliveryFailed: false,
                                                   triggeredAt: nil, now: t0))
    }

    func testTextFallbackRecipientsSkipEmptyAndDuplicateNumbers() {
        XCTAssertEqual(SOSTextFallback.recipients(["+1 514-555-0101", nil, "  ", "+15145550101", " +86 138 0000 0000 "]),
                       ["+1 514-555-0101", "+86 138 0000 0000"])
        XCTAssertEqual(SOSTextFallback.recipients([]), [])
    }

    private let englishSMS: [String: String] = [
        "sos.sms.head": "SOS from %@. I need help.",
        "sos.sms.headNoName": "SOS. I need help.",
        "sos.sms.location": "Location: %1$@ (%2$@)",
        "sos.sms.noLocation": "Location unknown (%@)",
    ]

    func testTextFallbackMessageBodyHasNameMapLinkAndTimeWithZone() {
        let shanghai = TimeZone(identifier: "Asia/Shanghai")!
        let time = Date(timeIntervalSince1970: 1_794_117_900) // 2026-11-08 06:05 UTC = 14:05 in Shanghai
        let body = SOSTextFallback.messageBody(name: " Mei Chen ",
                                               coordinate: CLLocationCoordinate2D(latitude: 31.2304, longitude: 121.4737),
                                               at: time, locale: Locale(identifier: "fr"), timeZone: shanghai,
                                               localize: { self.englishSMS[$0] ?? $0 })
        XCTAssertTrue(body.hasPrefix("SOS from Mei Chen. I need help. Location: https://maps.apple.com/?ll=31.23040,121.47370 ("), body)
        XCTAssertTrue(body.contains("14:05"), body)
        XCTAssertTrue(body.contains("UTC+8") || body.contains("GMT+8"), body)
        XCTAssertTrue(body.hasSuffix(")"), body)
        XCTAssertFalse(body.contains("%"), body)
        XCTAssertLessThan(body.count, 160, "fits one text in English")
    }

    func testTextFallbackMessageBodyWithoutNameOrLocation() {
        let body = SOSTextFallback.messageBody(name: "", coordinate: nil, at: Date(), locale: Locale(identifier: "en_US"),
                                               timeZone: .current, localize: { self.englishSMS[$0] ?? $0 })
        XCTAssertTrue(body.hasPrefix("SOS. I need help. Location unknown ("), body)
        let zero = SOSTextFallback.messageBody(name: "Mei", coordinate: CLLocationCoordinate2D(latitude: 0, longitude: 0),
                                               at: Date(), locale: Locale(identifier: "en_US"), timeZone: .current,
                                               localize: { self.englishSMS[$0] ?? $0 })
        XCTAssertTrue(zero.contains("Location unknown"), "0,0 is no fix")
    }

    func testTextFallbackStringsExistInEveryLanguage() {
        for lang in ["en", "zh-Hans", "zh-Hant", "fr", "ja"] {
            let bundle = Bundle(path: Bundle(for: AppCoordinator.self).path(forResource: lang, ofType: "lproj")!)!
            let body = SOSTextFallback.messageBody(name: "Mei", coordinate: CLLocationCoordinate2D(latitude: 31.2, longitude: 121.4),
                                                   at: Date(), locale: Locale(identifier: lang), timeZone: .current,
                                                   localize: { bundle.localizedString(forKey: $0, value: nil, table: nil) })
            XCTAssertTrue(body.contains("Mei") && body.contains("https://maps.apple.com/?ll=31.20000,121.40000"), "\(lang): \(body)")
            XCTAssertFalse(body.contains("sos.sms"), "\(lang): \(body)")
        }
    }
}
