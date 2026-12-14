import XCTest
import StoreKit
import StoreKitTest
@testable import ShouDeng

/// Paywall wording, account binding and server sync of StoreKitManager.
/// The StoreKitTest cases run against ShouDeng/StoreKit/ShouDeng.storekit.
@MainActor
final class StoreKitPurchaseTests: XCTestCase {

    private var savedLanguage: AppLanguage!

    override func setUp() async throws {
        savedLanguage = LanguageManager.shared.current
        LanguageManager.shared.current = .english
        StubURLProtocol.reset()
    }

    override func tearDown() async throws {
        LanguageManager.shared.current = savedLanguage
        StubURLProtocol.reset()
    }

    // MARK: - appAccountToken

    func testAppAccountTokenMatchesTheBackend() {
        // Same vector as shoudeng-backend/functions/src/__tests__/payment.apple.test.ts
        XCTAssertEqual(StoreKitManager.appAccountToken(for: "user-123").uuidString.lowercased(),
                       "2596f80f-e7ad-5757-8688-47d61878a0b9")
        XCTAssertNotEqual(StoreKitManager.appAccountToken(for: "a"), StoreKitManager.appAccountToken(for: "b"))
    }

    func testTransactionsOfAnotherAccountAreNotMine() {
        let manager = StoreKitManager(apiClient: stubClient(), observeTransactions: false)
        manager.setAccount("alice")
        XCTAssertTrue(manager.belongsToCurrentAccount(appAccountToken: StoreKitManager.appAccountToken(for: "alice"), originalID: 1))
        XCTAssertFalse(manager.belongsToCurrentAccount(appAccountToken: StoreKitManager.appAccountToken(for: "bob"), originalID: 1))
        XCTAssertTrue(manager.belongsToCurrentAccount(appAccountToken: nil, originalID: 1), "older purchases have no token")
    }

    // MARK: - Wording

    private let monthly = SubscriptionPricing.Period(value: 1, unit: .month)
    private let week = SubscriptionPricing.Period(value: 1, unit: .week)

    func testNoIntroOfferMeansNoTrialWording() {
        let pricing = SubscriptionPricing(displayPrice: "$1.49", period: monthly, introOffer: nil)
        XCTAssertEqual(pricing.subscribeButtonTitle(), "Subscribe · $1.49 per month")
        XCTAssertNil(pricing.introSummary())
        let legal = pricing.legalText(planName: "Individual")
        XCTAssertTrue(legal.hasPrefix("Individual: $1.49 per month."), legal)
        XCTAssertTrue(legal.contains("24 hours"), legal)
        XCTAssertFalse(legal.lowercased().contains("trial"), legal)
    }

    func testFreeTrialWordingUsesTheOffer() {
        let pricing = SubscriptionPricing(displayPrice: "$14.99", period: .init(value: 1, unit: .year),
                                          introOffer: .init(mode: .freeTrial, displayPrice: "$0.00", period: week, periodCount: 1))
        XCTAssertEqual(pricing.subscribeButtonTitle(), "Try free for 1 week")
        XCTAssertEqual(pricing.introSummary(), "Free for 1 week")
        let legal = pricing.legalText(planName: "Family")
        XCTAssertTrue(legal.hasPrefix("Family: free for 1 week, then $14.99 per year."), legal)
    }

    func testPaidIntroOfferWording() {
        let pricing = SubscriptionPricing(displayPrice: "$4.99", period: monthly,
                                          introOffer: .init(mode: .payAsYouGo, displayPrice: "$0.99", period: monthly, periodCount: 3))
        XCTAssertEqual(pricing.introSummary(), "$0.99 per month for the first 3 months")
        XCTAssertEqual(pricing.subscribeButtonTitle(), "Subscribe · $0.99 per month for the first 3 months")
        XCTAssertTrue(pricing.legalText(planName: "Family").contains("then $4.99 per month"))
    }

    func testWordingIsLocalized() {
        LanguageManager.shared.current = .chinese
        let pricing = SubscriptionPricing(displayPrice: "¥12", period: monthly, introOffer: nil)
        XCTAssertEqual(pricing.subscribeButtonTitle(), "订阅 · 每月 ¥12")
        LanguageManager.shared.current = .french
        // Foundation puts a no-break space between number and unit in French
        XCTAssertEqual(SubscriptionPricing.duration(week).replacingOccurrences(of: "\u{00A0}", with: " "), "1 semaine")
    }

    func testYearlySavingsComeFromPrices() {
        // ShouDeng.storekit (A tier, USD): 2.99/22.99, 5.99/49.99 → 35.9%, 30.5%
        let pairs: [(monthly: Decimal, yearly: Decimal)] = [(2.99, 22.99), (5.99, 49.99)]
        XCTAssertEqual(SubscriptionPricing.yearlySavingsPercent(pairs), 30)
        XCTAssertNil(SubscriptionPricing.yearlySavingsPercent([(10, 115)]), "4% is too little to advertise")
        XCTAssertNil(SubscriptionPricing.yearlySavingsPercent([]))
    }

    func testLifetimeWording() {
        let pricing = SubscriptionPricing(lifetimePrice: "$99.99")
        XCTAssertTrue(pricing.isLifetime)
        XCTAssertNil(pricing.introSummary(), "no trial on a one-time purchase")
        XCTAssertEqual(pricing.subscribeButtonTitle(), "Buy lifetime access · $99.99")
        XCTAssertEqual(pricing.recurringPrice(), "$99.99 one-time")
        let legal = pricing.legalText(planName: "Family")
        XCTAssertTrue(legal.hasPrefix("Family, lifetime access: a one-time payment of $99.99"), legal)
        XCTAssertTrue(legal.contains("not a subscription"), legal)
    }

    /// Same answers as the backend (shoudeng-backend/functions/src/__tests__/seats.test.ts)
    func testSeatPricingMatchesTheServer() throws {
        let p = SeatPricing.standard
        func c(_ protectedCount: Int, _ guardians: Int = 1, _ dual: Bool = false) -> SeatConfig {
            SeatConfig(protected: protectedCount, guardians: guardians, dual: dual)
        }
        XCTAssertEqual(p.priceCents(c(1), .monthly), 498)
        XCTAssertEqual(p.priceCents(c(2), .monthly), 697)
        XCTAssertEqual(p.priceCents(c(2, 2), .monthly), 797)
        XCTAssertEqual(p.priceCents(c(2, 1, true), .monthly), 797)
        XCTAssertEqual(p.priceCents(c(2), .yearly), 6997)
        XCTAssertEqual(p.priceCents(c(9, 7), .monthly), p.priceCents(c(4, 3), .monthly), "capped at 4 + 3")
        XCTAssertEqual(p.productId(for: c(1), period: .monthly), "com.shoudeng.app.seats.monthly.499")
        // 3 people or more: the family price, one level lower; one-to-one unchanged
        XCTAssertEqual(p.productId(for: c(2), period: .yearly), "com.shoudeng.app.seats.yearly.5999")
        XCTAssertEqual(p.levelCents(for: c(1, 1), period: .monthly), 499)
        XCTAssertEqual(p.levelCents(for: c(1, 1, true), period: .monthly), 599)
        XCTAssertEqual(p.levelCents(for: c(1, 2), period: .monthly), 499)
        XCTAssertEqual(p.levelCents(for: c(2, 1), period: .monthly), 599)
        XCTAssertEqual(p.levelCents(for: c(2, 2), period: .monthly), 699)
        XCTAssertEqual(p.levelCents(for: c(2, 3), period: .monthly), 799)
        XCTAssertEqual(p.levelCents(for: c(4, 3), period: .monthly), 1199)
        XCTAssertEqual(p.levelCents(for: c(1, 1), period: .yearly), 4999)
        XCTAssertEqual(p.levelCents(for: c(4, 3), period: .yearly), 11999)
        // Without the server's family rule (an older answer): list price levels
        let listOnly = SeatPricing(prices: p.prices, caps: p.caps, max: p.max, levels: p.levels)
        XCTAssertEqual(listOnly.levelCents(for: c(1, 2), period: .monthly), 599)
        XCTAssertEqual(p.productIds.count, 20)
        XCTAssertEqual(p.level(of: "com.shoudeng.app.seats.yearly.8999")?.cents, 8999)
        XCTAssertNil(p.level(of: "com.shoudeng.app.family.monthly"))
        // Every config lands on a level: at or above its price for one-to-one, one level
        // below that for a family of 3 or more
        for period in SeatPricing.Period.allCases {
            let levels = p.levels[period]
            for protectedCount in 1...12 { for guardians in 1...8 { for dual in [false, true] {
                let config = c(protectedCount, guardians, dual)
                let list = try XCTUnwrap(listOnly.levelCents(for: config, period: period))
                XCTAssertGreaterThanOrEqual(list, p.priceCents(config, period))
                let index = try XCTUnwrap(levels.firstIndex(of: list))
                let family = protectedCount + guardians >= 3
                XCTAssertEqual(p.levelCents(for: config, period: period), family ? levels[max(0, index - 1)] : list)
            } } }
        }
        XCTAssertTrue(StoreKitManager.productIds.isSuperset(of: p.productIds))
    }

    func testBetterPlanPicksTheHigherTier() {
        XCTAssertEqual(StoreKitManager.betterPlan("single", "family"), "family")
        XCTAssertEqual(StoreKitManager.betterPlan("family", "single"), "family")
        XCTAssertEqual(StoreKitManager.betterPlan(nil, "single"), "single")
        XCTAssertNil(StoreKitManager.betterPlan(nil, nil))
        XCTAssertTrue(StoreKitManager.isLifetime("com.shoudeng.app.family.lifetime"))
        XCTAssertFalse(StoreKitManager.productIds.contains { $0.contains("ultimate") }, "ultimate is not sold in the app")
    }

    // MARK: - StoreKitTest

    /// One session per process: a second SKTestSession resets the environment under the first.
    private static var sharedSession: SKTestSession?

    private static func newSession() throws -> SKTestSession {
        let url = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("ShouDeng/StoreKit/ShouDeng.storekit")
        let session = try SKTestSession(contentsOf: url)
        session.resetToDefaultState()
        session.disableDialogs = true
        session.clearTransactions()
        sharedSession = session
        return session
    }

    private func makeSession() async throws -> SKTestSession {
        var session: SKTestSession
        if let existing = Self.sharedSession {
            session = existing
            session.resetToDefaultState()
            session.disableDialogs = true
            session.clearTransactions()
        } else {
            session = try Self.newSession()
        }
        // Both settle asynchronously in the StoreKit daemon: wait until the previous
        // test's purchases are gone, the products load and the intro offer is available again.
        // On a freshly created simulator the first session sometimes never serves
        // products; a new session does.
        for attempt in 0..<300 {
            if attempt > 0, attempt % 50 == 0,
               ((try? await Product.products(for: StoreKitManager.productIds).count) ?? 0) == 0 {
                session = try Self.newSession()
            }
            var hasEntitlement = false
            for await _ in Transaction.currentEntitlements { hasEntitlement = true; break }
            let products = (try? await Product.products(for: StoreKitManager.productIds)) ?? []
            let eligible = await products.first?.subscription?.isEligibleForIntroOffer ?? false
            if !hasEntitlement && eligible && products.count == StoreKitManager.productIds.count { return session }
            try await Task.sleep(nanoseconds: 100_000_000)
        }
        XCTFail("StoreKit test session did not reset")
        return session
    }

    /// Purchases show up in currentEntitlements a moment after buyProduct returns: buy,
    /// then wait until StoreKit reports it.
    private func buy(_ session: SKTestSession, _ productID: String,
                     options: Set<Product.PurchaseOption> = []) async throws {
        do {
            _ = try await session.buyProduct(identifier: productID, options: options)
        } catch {
            // GitHub's hosted runners only have the iOS 26 simulator, whose StoreKitTest
            // refuses ad-hoc-signed test purchases with notEntitled. Local runs (iOS 27
            // simulator) make the purchases, so the flow is still covered there.
            if #available(iOS 18.4, *), case .notEntitled = error as? StoreKitError {
                throw XCTSkip("StoreKitTest purchases are refused (notEntitled) on this simulator")
            }
            throw error
        }
        for _ in 0..<100 {
            var owned = false
            for await result in Transaction.currentEntitlements {
                if case .verified(let t) = result, t.productID == productID { owned = true }
            }
            if owned { return }
            try await Task.sleep(nanoseconds: 100_000_000)
        }
        XCTFail("\(productID) purchase never showed up")
    }

    private func stubClient() -> APIClient {
        APIClient(config: .init(baseURL: "https://api.test"), offlineQueue: OfflineQueue(fileURL: nil),
                  sessionConfiguration: StubURLProtocol.session())
    }

    private func json(_ s: String) -> Data { Data(s.utf8) }

    /// One end-to-end pass on a fresh session (StoreKitTest's reset between test methods
    /// settles asynchronously and unreliably, so the purchase-dependent steps share one test).
    func testPurchaseFlowAgainstTheStoreKitConfiguration() async throws {
        let session = try await makeSession()
        StubURLProtocol.handler = { _ in (200, self.json(#"{"success":true,"restored":true}"#)) }
        let alice = StoreKitManager(apiClient: stubClient())
        alice.setAccount("alice")

        // Before any purchase: products, eligibility, trial wording, yearly saving
        await alice.fetchProducts()
        XCTAssertEqual(alice.products.count, 26, "20 seat levels + Single / Family")
        // Per person: 2 looked after + 1 is a family of three: the $5.99 level
        let seats = try XCTUnwrap(alice.seatProduct(for: SeatConfig(protected: 2, guardians: 1, dual: false), period: .monthly))
        XCTAssertEqual(seats.id, "com.shoudeng.app.seats.monthly.599")
        XCTAssertEqual(seats.displayPrice, "$5.99")
        // The test storefront is Canada: "$5.99" there is Canadian dollars, which only
        // the currency code makes clear
        XCTAssertEqual(seats.markedPrice.replacingOccurrences(of: "\u{00A0}", with: " "), "CAD 5.99")
        XCTAssertEqual(alice.planId(for: seats), "seats")
        XCTAssertFalse(alice.productsLoadFailed)
        XCTAssertTrue(alice.isEligibleForIntroOffer)
        XCTAssertEqual(alice.yearlySavingsPercent, 30)
        let lifetime = try XCTUnwrap(alice.products(forPlan: "family").lifetime)
        XCTAssertEqual(lifetime.type, .nonConsumable)
        XCTAssertEqual(lifetime.displayPrice, "$129.99")
        XCTAssertTrue(alice.pricing(for: lifetime).isLifetime)
        XCTAssertNil(alice.pricing(for: lifetime).introOffer)
        let single = try XCTUnwrap(alice.products(forPlan: "single").monthly)
        let pricing = alice.pricing(for: single)
        XCTAssertEqual(pricing.introOffer?.mode, .freeTrial)
        XCTAssertEqual(pricing.introOffer?.period, .init(value: 3, unit: .day))
        XCTAssertEqual(pricing.subscribeButtonTitle(), "Try free for 3 days")

        // Alice subscribes (purchases carry her appAccountToken)
        try await buy(session, "com.shoudeng.app.family.yearly",
                      options: [.appAccountToken(StoreKitManager.appAccountToken(for: "alice"))])
        await alice.refreshSubscriptionStatus()
        XCTAssertEqual(alice.purchasedPlanId, "family")

        XCTAssertNil(alice.lifetimePlanId)

        // Lifetime single on top of the family subscription: family stays in effect, the
        // subscription keeps renewing (Apple doesn't cancel it → the paywall says so)
        try await buy(session, "com.shoudeng.app.single.lifetime",
                      options: [.appAccountToken(StoreKitManager.appAccountToken(for: "alice"))])
        await alice.refreshSubscriptionStatus()
        XCTAssertEqual(alice.lifetimePlanId, "single")
        XCTAssertEqual(alice.purchasedPlanId, "family")
        XCTAssertTrue(alice.hasRenewingSubscription)

        // Login sync sends the entitlements' JWS (subscription + lifetime) to the server
        StubURLProtocol.reset()
        StubURLProtocol.handler = { _ in (200, self.json(#"{"success":true,"restored":true}"#)) }
        let result = await alice.syncEntitlementsWithServer()
        XCTAssertEqual(result, .restored)
        let restore = try XCTUnwrap(StubURLProtocol.requests.last { $0.path == "/v1/payment/restore" })
        XCTAssertEqual(restore.method, "POST")
        let body = try JSONDecoder().decode(RestorePurchaseRequest.self, from: try XCTUnwrap(restore.body))
        XCTAssertEqual(body.signedTransactions.count, 2)
        XCTAssertEqual(body.signedTransactions.first?.split(separator: ".").count, 3, "a JWS")

        // Not eligible any more → no trial wording (StoreKitTest doesn't reliably update
        // eligibility after a test purchase, so the ineligible case is checked directly)
        let ineligible = SubscriptionPricing(product: single, eligibleForIntroOffer: false)
        XCTAssertNil(ineligible.introOffer)
        XCTAssertEqual(ineligible.subscribeButtonTitle().replacingOccurrences(of: "\u{00A0}", with: " "), "Subscribe · CAD 2.99 per month")

        // Bob signs in on the same Apple ID: Alice's subscription is not his plan
        let bob = StoreKitManager(apiClient: stubClient())
        bob.setAccount("bob")
        await bob.refreshSubscriptionStatus()
        XCTAssertNil(bob.purchasedPlanId)
        let bobSync = await bob.syncEntitlementsWithServer()
        XCTAssertEqual(bobSync, .restored, "sent anyway; the server decides whose it is")
    }

    func testServerRefusingTheSubscriptionLocksItLocally() async {
        StubURLProtocol.handler = { _ in
            (409, self.json(#"{"error":"linked elsewhere","code":"SUBSCRIPTION_OWNED_BY_OTHER_ACCOUNT"}"#))
        }
        let manager = StoreKitManager(apiClient: stubClient(), observeTransactions: false)
        manager.setAccount("bob")
        XCTAssertTrue(manager.belongsToCurrentAccount(appAccountToken: nil, originalID: 42))
        let result = await manager.sendEntitlements([(jws: "h.p.s", originalID: 42)])
        XCTAssertEqual(result, .ownedByOtherAccount)
        XCTAssertFalse(manager.belongsToCurrentAccount(appAccountToken: nil, originalID: 42),
                       "token-less purchase the server gave to another account unlocks nothing here")
        XCTAssertTrue(manager.belongsToCurrentAccount(appAccountToken: nil, originalID: 43))
        manager.setAccount("carol")
        XCTAssertTrue(manager.belongsToCurrentAccount(appAccountToken: nil, originalID: 42), "reset per account")
    }

    func testRestoreWithNothingOnTheServer() async {
        StubURLProtocol.handler = { _ in (200, self.json(#"{"success":true,"restored":false}"#)) }
        let manager = StoreKitManager(apiClient: stubClient(), observeTransactions: false)
        manager.setAccount("alice")
        let result = await manager.sendEntitlements([(jws: "h.p.s", originalID: 1)])
        XCTAssertEqual(result, .nothingToRestore)
    }

    func testNothingToSyncSendsNothing() async {
        let manager = StoreKitManager(apiClient: stubClient(), observeTransactions: false)
        manager.setAccount("alice")
        let result = await manager.sendEntitlements([])
        XCTAssertEqual(result, .nothingToRestore)
        XCTAssertFalse(StubURLProtocol.requests.contains { $0.path == "/v1/payment/restore" })
    }
}

/// Free trial (3 days from sign-up, server: services/trial.ts)
@MainActor
final class FreeTrialTests: XCTestCase {

    func testTheServersTrialDecodes() throws {
        let json = #"{"days":3,"startedAt":"2026-12-07T10:00:00.000Z","endsAt":"2026-12-10T10:00:00.000Z","daysLeft":2,"expired":false}"#
        let trial = try JSONDecoder().decode(StoreKitManager.TrialInfo.self, from: Data(json.utf8))
        XCTAssertEqual(trial.days, 3)
        XCTAssertEqual(trial.daysLeft, 2)
        XCTAssertFalse(trial.expired)
        XCTAssertEqual(trial.endsAt, ISO8601DateFormatter().date(from: "2026-12-10T10:00:00Z"))
    }

    func testDaysLeftCountDownWhileTheAppIsOpen() {
        let end = Date(timeIntervalSince1970: 1_000_000)
        XCTAssertEqual(StoreKitManager.TrialInfo.daysLeft(until: end, now: end.addingTimeInterval(-3 * 86_400)), 3)
        XCTAssertEqual(StoreKitManager.TrialInfo.daysLeft(until: end, now: end.addingTimeInterval(-86_401)), 2)
        XCTAssertEqual(StoreKitManager.TrialInfo.daysLeft(until: end, now: end.addingTimeInterval(-60)), 1)
        XCTAssertEqual(StoreKitManager.TrialInfo.daysLeft(until: end, now: end), 0)
    }

    func testTrialEndsOnTimeAndGoesAwayWithAPurchase() {
        let manager = StoreKitManager(apiClient: APIClient(config: .init(baseURL: "https://api.test"),
                                                           offlineQueue: OfflineQueue(fileURL: nil)),
                                      observeTransactions: false)
        XCTAssertNil(manager.trialNow(), "no trial from the server: nothing shown (paid plan, demo)")

        let end = Date().addingTimeInterval(2 * 86_400 - 60)
        manager.applyTrial(.init(days: 3, endsAt: end, daysLeft: 2, expired: false))
        XCTAssertEqual(manager.trialNow()?.daysLeft, 2)
        XCTAssertEqual(manager.trialNow()?.expired, false)
        // The app stayed open past the end: over without asking the server again
        XCTAssertEqual(manager.trialNow(end.addingTimeInterval(1))?.expired, true)

        // Bought here, before the server knows: no trial line, no "trial ended" screen
        manager.purchasedPlanId = "seats"
        XCTAssertNil(manager.trialNow(end.addingTimeInterval(1)))
        manager.purchasedPlanId = nil

        // Signing out forgets it
        manager.setAccount("someone")
        XCTAssertNil(manager.trialNow())
    }

    func testTrialWording() {
        let lang = LanguageManager.shared
        let saved = lang.current
        defer { lang.current = saved }
        lang.current = .english
        let end = Date().addingTimeInterval(86_400)
        XCTAssertEqual(TrialCopy.left(.init(days: 3, endsAt: end, daysLeft: 3, expired: false), lang), "Free trial: 3 days left")
        XCTAssertEqual(TrialCopy.left(.init(days: 3, endsAt: end, daysLeft: 1, expired: false), lang), "Last day of your free trial")
        lang.current = .chinese
        XCTAssertEqual(TrialCopy.left(.init(days: 3, endsAt: end, daysLeft: 2, expired: false), lang), "免费试用还剩 2 天")
    }
}

/// PUT /v1/payment/seats answers with codes the app acts on (it used a PUT that hid them)
@MainActor
final class SeatUpdateErrorTests: XCTestCase {
    override func setUp() {
        super.setUp()
        StubURLProtocol.reset()
        UserDefaults.standard.removeObject(forKey: StoreKitManager.pendingSeatsKey)
    }

    override func tearDown() {
        StubURLProtocol.reset()
        UserDefaults.standard.removeObject(forKey: StoreKitManager.pendingSeatsKey)
        super.tearDown()
    }

    private func store() -> StoreKitManager {
        StoreKitManager(apiClient: APIClient(config: .init(baseURL: "https://api.test"), offlineQueue: OfflineQueue(fileURL: nil),
                                             sessionConfiguration: StubURLProtocol.session()),
                        observeTransactions: false)
    }

    func testMorePeopleThanSeatsSaysRemoveSomeoneAndStopsResending() async {
        StubURLProtocol.handler = { _ in
            (409, Data(#"{"error":"More people","code":"SEATS_IN_USE","inUseProtected":3,"inUseGuardians":2}"#.utf8))
        }
        let result = await store().updateSeats(SeatConfig(protected: 1, guardians: 1, dual: false))
        XCTAssertEqual(failure(result), .inUse(protected: 3, guardians: 2))
        XCTAssertNil(UserDefaults.standard.data(forKey: StoreKitManager.pendingSeatsKey), "not sent again on every refresh")
    }

    func testNotPaidYetKeepsTheSeatsForAfterThePurchase() async {
        StubURLProtocol.handler = { _ in
            (402, Data(#"{"error":"Not paid","code":"SEATS_NOT_PAID","productId":"com.shoudeng.app.seats.monthly.699"}"#.utf8))
        }
        let result = await store().updateSeats(SeatConfig(protected: 2, guardians: 1, dual: false))
        XCTAssertEqual(failure(result), .notPaid(productId: "com.shoudeng.app.seats.monthly.699"))
        XCTAssertNotNil(UserDefaults.standard.data(forKey: StoreKitManager.pendingSeatsKey))
    }

    func testNoPerPersonPlanIsRefusedForGood() async {
        StubURLProtocol.handler = { _ in (409, Data(#"{"error":"No per-person plan","code":"NOT_PER_PERSON"}"#.utf8)) }
        let result = await store().updateSeats(SeatConfig(protected: 1, guardians: 1, dual: false))
        XCTAssertEqual(failure(result), .failed)
        XCTAssertNil(UserDefaults.standard.data(forKey: StoreKitManager.pendingSeatsKey))
    }

    private func failure(_ r: Result<Void, StoreKitManager.SeatsError>) -> StoreKitManager.SeatsError? {
        if case .failure(let e) = r { return e }
        return nil
    }
}
