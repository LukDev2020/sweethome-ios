import SwiftUI
import StoreKit

// MARK: - Per-person paywall and the Seats page (docs/pricing/SEATS.md)
//
// One screen for both: buying (new) and changing seats later (manage).
//   - Common families to pick from (one-to-one, family of three, …), each with the price
//     it is charged; "Other numbers" opens steppers (and a number field) for the people
//     looked after and the people looking after; "I'm looked after too" for the payer;
//     monthly / yearly.
//   - Every price is the App Store price of the level the seats land on, with its
//     currency code ("CAD 9.99", "USD 4.99"): never a sum of per-person prices, which
//     are US-dollar list prices and, from 3 people, more than the family price.
//   - Buying: the level's product (with the app account token), then the seats are
//     sent to the server (PUT /v1/payment/seats). Changing: the same, and when the
//     level stays the same only the seats are sent. Fewer seats than people already in
//     the family is refused: remove someone first.
//   - SOS, silent SOS and tracker detection are free on every plan (said at the top).

struct SeatPaywallView: View {
    enum Mode: Equatable {
        /// No per-person plan yet
        case new
        /// Changing the seats of the per-person plan
        case manage
    }

    @EnvironmentObject var coordinator: AppCoordinator
    @ObservedObject private var lang = LanguageManager.shared

    var mode: Mode = .new
    /// Off where the screen already has a title (the setup after sign-up)
    var showsHeader = true
    /// More people looked after than now (an invite that needs a seat)
    var addProtected = 0
    /// Someone else in the family already pays (their name): said at the top
    var coveredBy: String? = nil
    /// Bought or changed
    var onDone: (() -> Void)? = nil

    @State private var config = SeatConfig(protected: 1, guardians: 1, dual: false)
    @State private var period: SeatPricing.Period = .monthly
    @State private var started = false
    /// "Other numbers" chosen (else the steppers show only for numbers no preset has)
    @State private var custom = false
    @State private var busy = false
    @State private var message: String?
    @State private var showPrivacyPolicy = false
    @State private var restoreResult: StoreKitManager.RestoreResult?

    private var store: StoreKitManager { coordinator.storeKitManager }
    private var pricing: SeatPricing { store.seatPricing }
    private var product: Product? { store.seatProduct(for: config, period: period) }

    private let ink = Color.appInk
    private let safe = Color(red: 63/255, green: 143/255, blue: 110/255)
    private let lamp = Color(red: 232/255, green: 165/255, blue: 61/255)
    private let navy = Color(red: 20/255, green: 36/255, blue: 58/255)

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                if showsHeader { header }
                if let coveredBy { coveredBanner(coveredBy) }
                periodPicker
                presetsSection
                if presetIndex == nil { customSection }
                dualSection
                totalCard
                actionButton
                footer
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 12)
        }
        .background(Color(red: 251/255, green: 248/255, blue: 241/255).ignoresSafeArea())
        .navigationTitle(lang.localized(mode == .manage ? "seats.nav.title" : "guardian.billing.title"))
        .navigationBarTitleDisplayMode(.inline)
        .task { await load() }
        .sheet(isPresented: $showPrivacyPolicy) { PrivacyPolicyView().environmentObject(coordinator) }
        .alert(lang.localized("guardian.billing.restore.purchase"), isPresented: Binding(
            get: { restoreResult != nil }, set: { if !$0 { restoreResult = nil } }
        )) {
            Button(lang.localized("guardian.billing.ok")) {}
        } message: {
            Text(lang.localized(restoreResult == .restored ? "guardian.billing.restore.success" : "guardian.billing.restore.none"))
        }
    }

    // MARK: Sections

    private var header: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(lang.localized(mode == .manage ? "seats.manage.title" : "seats.title"))
                .font(.scaled(size: 22, weight: .bold))
                .foregroundStyle(ink)
            Label(lang.localized("seats.safetyFloor"), systemImage: "sos.circle.fill")
                .font(.scaled(size: 13))
                .foregroundStyle(safe)
        }
        .padding(.bottom, 4)
    }

    private var periodPicker: some View {
        Picker("", selection: $period) {
            Text(lang.localized("seats.period.monthly")).tag(SeatPricing.Period.monthly)
            Text(lang.localized("seats.period.yearly")).tag(SeatPricing.Period.yearly)
        }
        .pickerStyle(.segmented)
        .accessibilityIdentifier("seats.period")
    }

    /// Common families, each with the price it is charged (the App Store price of its
    /// level, with the currency code: "CAD 9.99"). "Other numbers" opens the steppers.
    static let presets: [(key: String, protected: Int, guardians: Int)] = [
        ("seats.preset.pair", 1, 1),
        ("seats.preset.three", 1, 2),
        ("seats.preset.parents", 2, 1),
        ("seats.preset.four", 2, 2),
        ("seats.preset.siblings", 2, 3),
        ("seats.preset.big", 4, 3),
    ]

    private var presetIndex: Int? {
        custom ? nil : Self.presets.firstIndex { $0.protected == config.protected && $0.guardians == config.guardians }
    }

    private var presetsSection: some View {
        card {
            Text(lang.localized("seats.preset.title")).font(.scaled(size: 16, weight: .semibold)).foregroundStyle(ink)
            ForEach(Array(Self.presets.enumerated()), id: \.offset) { index, preset in
                let seats = SeatConfig(protected: preset.protected, guardians: preset.guardians, dual: config.dual)
                presetRow(title: lang.localized(preset.key),
                          detail: Self.breakdownText(SeatConfig(protected: preset.protected, guardians: preset.guardians, dual: false), lang: lang),
                          price: store.seatProduct(for: seats, period: period)?.markedPrice,
                          selected: presetIndex == index) {
                    config.protected = preset.protected
                    config.guardians = preset.guardians
                    custom = false
                }
                .accessibilityIdentifier("seats.preset.\(index)")
                Divider()
            }
            presetRow(title: lang.localized("seats.preset.custom"), detail: lang.localized("seats.preset.custom.desc"),
                      price: nil, selected: presetIndex == nil) {
                custom = true
            }
            .accessibilityIdentifier("seats.preset.custom")
            Text(lang.localized("seats.familyPrice"))
                .font(.scaled(size: 12)).foregroundStyle(safe)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    private func presetRow(title: String, detail: String, price: String?, selected: Bool,
                           action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 10) {
                Image(systemName: selected ? "largecircle.fill.circle" : "circle")
                    .font(.system(size: 20))
                    .foregroundStyle(selected ? safe : Color(.separator))
                VStack(alignment: .leading, spacing: 2) {
                    Text(title).font(.scaled(size: 15, weight: .semibold)).foregroundStyle(ink)
                    Text(detail).font(.scaled(size: 12)).foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
                Spacer(minLength: 4)
                if let price {
                    Text(String(format: lang.localized(period == .monthly ? "seats.preset.perMonth" : "seats.preset.perYear"), price))
                        .font(.scaled(size: 14, weight: .semibold).monospacedDigit())
                        .foregroundStyle(ink)
                        .multilineTextAlignment(.trailing)
                }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(selected ? .isSelected : [])
    }

    /// The steppers, for numbers the common families don't cover
    private var customSection: some View {
        card {
            HStack(alignment: .center, spacing: 10) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(lang.localized("seats.protected.title")).font(.scaled(size: 16, weight: .semibold)).foregroundStyle(ink)
                    Text(lang.localized("seats.protected.desc"))
                        .font(.scaled(size: 12)).foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
                Spacer(minLength: 4)
                CountStepper(value: $config.protected, range: 1...pricing.max.protected, label: lang.localized("seats.protected.title"))
                    .accessibilityIdentifier("seats.protected")
            }
            capNote(config.protected, cap: pricing.caps.protected)
            Text(lang.localized("seats.included.protected"))
                .font(.scaled(size: 12)).foregroundStyle(ink.opacity(0.75))
                .fixedSize(horizontal: false, vertical: true)
            Divider()
            HStack(alignment: .center, spacing: 10) {
                Text(lang.localized("seats.guardians.title")).font(.scaled(size: 16, weight: .semibold)).foregroundStyle(ink)
                Spacer(minLength: 4)
                CountStepper(value: $config.guardians, range: 1...pricing.max.guardians, label: lang.localized("seats.guardians.title"))
                    .accessibilityIdentifier("seats.guardians")
            }
            capNote(config.guardians, cap: pricing.caps.guardians)
            Text(lang.localized("seats.included.guardian"))
                .font(.scaled(size: 12)).foregroundStyle(ink.opacity(0.75))
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    private var dualSection: some View {
        card {
            Toggle(isOn: $config.dual) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(lang.localized("seats.dual.title")).font(.scaled(size: 15, weight: .semibold)).foregroundStyle(ink)
                    Text(lang.localized("seats.dual.desc"))
                        .font(.scaled(size: 12)).foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            .tint(safe)
            .accessibilityIdentifier("seats.dual")
        }
    }

    private var totalCard: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(breakdown)
                .font(.scaled(size: 12))
                .foregroundStyle(.white.opacity(0.8))
                .fixedSize(horizontal: false, vertical: true)
            HStack(alignment: .firstTextBaseline) {
                if let product {
                    Text(store.pricing(for: product).recurringPrice())
                        .font(.scaled(size: 24, weight: .bold))
                        .foregroundStyle(.white)
                        .accessibilityIdentifier("seats.total")
                    Spacer()
                    Text(String(format: lang.localized("seats.perDay"), perDay(product)))
                        .font(.scaled(size: 12))
                        .foregroundStyle(.white.opacity(0.8))
                } else if store.isLoadingProducts || !started {
                    ProgressView().tint(.white)
                    Text(lang.localized("seats.loading")).font(.scaled(size: 13)).foregroundStyle(.white.opacity(0.8))
                } else {
                    Text(lang.localized("store.error.loadPlans")).font(.scaled(size: 13)).foregroundStyle(.white)
                    Spacer()
                    Button(lang.localized("seats.retry")) { Task { await store.fetchProducts() } }
                        .font(.scaled(size: 13, weight: .semibold)).foregroundStyle(lamp)
                }
            }
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: 14).fill(navy))
    }

    private var actionButton: some View {
        VStack(spacing: 8) {
            Button {
                Task { await apply() }
            } label: {
                HStack(spacing: 6) {
                    if busy { ProgressView().tint(navy) }
                    Text(actionTitle)
                }
                .font(.scaled(size: 16, weight: .semibold))
                .foregroundStyle(navy)
                .frame(maxWidth: .infinity, minHeight: 50)
                .background(RoundedRectangle(cornerRadius: 13).fill(lamp.opacity(actionDisabled ? 0.45 : 1)))
            }
            .buttonStyle(.plain)
            .disabled(actionDisabled)
            .accessibilityIdentifier("seats.subscribe")
            if let message {
                Text(message)
                    .font(.scaled(size: 13))
                    .foregroundStyle(ink)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .accessibilityIdentifier("seats.message")
            }
        }
    }

    private var footer: some View {
        VStack(spacing: 8) {
            Text(lang.localized("seats.later"))
                .font(.scaled(size: 12)).foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
            if let product {
                // The price is the total for these seats, so the disclosure names them
                // ("Total for 2 looked after · 1 looking after: $6.99 per month…")
                Text(store.pricing(for: product).legalText(planName: Self.legalPlanName(breakdown, lang: lang)))
                    .font(.scaled(size: 11)).foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
                    .fixedSize(horizontal: false, vertical: true)
            }
            Button(lang.localized("guardian.billing.restore.purchase")) {
                Task {
                    restoreResult = await store.restorePurchases()
                    await coordinator.fetchSubscription()
                }
            }
            .font(.scaled(size: 13)).foregroundStyle(.secondary)
            SubscriptionLegalLinks(accent: navy) { showPrivacyPolicy = true }
        }
        .frame(maxWidth: .infinity)
        .padding(.top, 4)
    }

    private func coveredBanner(_ payer: String) -> some View {
        Label(String(format: lang.localized("seats.coveredBy"), payer.isEmpty ? lang.localized("seats.someone") : payer),
              systemImage: "house.fill")
            .font(.scaled(size: 14, weight: .semibold))
            .foregroundStyle(ink)
            .fixedSize(horizontal: false, vertical: true)
            .padding(12)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(RoundedRectangle(cornerRadius: 12).fill(safe.opacity(0.1)))
    }

    // MARK: Pieces

    private func card<C: View>(@ViewBuilder _ content: () -> C) -> some View {
        VStack(alignment: .leading, spacing: 8, content: content)
            .padding(12)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(RoundedRectangle(cornerRadius: 14).fill(Color.white))
            .overlay(RoundedRectangle(cornerRadius: 14).stroke(Color(red: 231/255, green: 225/255, blue: 212/255)))
    }

    @ViewBuilder private func capNote(_ count: Int, cap: Int) -> some View {
        if count > cap {
            Text(String(format: lang.localized("seats.cap.over"), cap + 1, cap))
                .font(.scaled(size: 12)).foregroundStyle(safe)
        } else if count == cap {
            Text(lang.localized("seats.cap.at")).font(.scaled(size: 12)).foregroundStyle(safe)
        }
    }

    /// Plan name in the auto-renewal disclosure: the total for the chosen seats
    /// (never "Per person", which read as a per-head price).
    static func legalPlanName(_ breakdown: String, lang: LanguageManager = .shared) -> String {
        String(format: lang.localized("seats.legal.planName"), breakdown)
    }

    private var breakdown: String { Self.breakdownText(config, lang: lang) }

    /// "2 looked after · 1 looking after" (+ "both roles")
    static func breakdownText(_ config: SeatConfig, lang: LanguageManager = .shared) -> String {
        var parts = [String(format: lang.localized("seats.breakdown.protected"), config.protected),
                     String(format: lang.localized("seats.breakdown.guardians"), config.guardians)]
        if config.dual { parts.append(lang.localized("seats.breakdown.dual")) }
        return parts.joined(separator: " · ")
    }

    private func perDay(_ product: Product) -> String {
        let days: Decimal = period == .monthly ? 30 : 365
        return (product.price / days).formatted(product.markedStyle)
    }

    private var unchanged: Bool {
        mode == .manage && store.seats?.chosen == config && store.currentSeatProductId == product?.id
    }

    private var actionDisabled: Bool { busy || product == nil || unchanged }

    private var actionTitle: String {
        if mode == .manage { return lang.localized(unchanged ? "seats.current" : "seats.update") }
        return product.map { store.pricing(for: $0).subscribeButtonTitle() } ?? lang.localized("seats.subscribe")
    }

    // MARK: Actions

    private func load() async {
        guard !started else { return }
        // Start from the family as it is (and the seats paid for, when changing them)
        if mode == .manage, let chosen = store.seats?.chosen ?? store.seats?.paidFor {
            config = chosen
            if let id = store.currentSeatProductId, let level = pricing.level(of: id) { period = level.period }
        } else {
            let h = store.household
            let protectedNow = coordinator.isGuardianSide ? coordinator.protectedPersons.count : (h?.protected ?? 0)
            config = SeatConfig(protected: max(protectedNow, 1), guardians: max(h?.guardians ?? 1, 1),
                                dual: coordinator.hasBothRoles)
        }
        if addProtected > 0 { config.protected = min(config.protected + addProtected, pricing.max.protected) }
        started = true
        await store.refreshSeatPricing()
        if store.products.isEmpty { await store.fetchProducts() }
    }

    private func apply() async {
        guard let product else { return }
        busy = true
        message = nil
        defer { busy = false }
        // The same level: only the seats change
        if store.currentSeatProductId != product.id {
            guard await store.purchase(product) else {
                message = store.errorMessage
                return
            }
            // The server learns of the purchase before it is asked to keep the seats
            _ = await store.syncEntitlementsWithServer()
        }
        switch await store.updateSeats(config) {
        case .success:
            await store.refreshHousehold()
            message = lang.localized("seats.updated")
            onDone?()
        case .failure(.inUse(let protectedCount, let guardians)):
            message = String(format: lang.localized("seats.inUse"), protectedCount, guardians)
        case .failure(.notPaid):
            // Bought, not confirmed yet: kept on the phone and sent again on refresh
            message = lang.localized("seats.confirming")
            onDone?()
        case .failure:
            message = lang.localized("seats.failed")
        }
    }
}

// MARK: - Count stepper: − n +, the number can also be typed

private struct CountStepper: View {
    @Binding var value: Int
    let range: ClosedRange<Int>
    let label: String
    @State private var text = ""
    @FocusState private var focused: Bool

    var body: some View {
        HStack(spacing: 6) {
            round("minus") { value = max(range.lowerBound, value - 1) }
                .disabled(value <= range.lowerBound)
                .accessibilityLabel(LanguageManager.shared.localized("seats.decrease"))
            TextField("", text: $text)
                .keyboardType(.numberPad)
                .multilineTextAlignment(.center)
                .font(.scaled(size: 17, weight: .semibold).monospacedDigit())
                .frame(width: 42, height: 32)
                .background(RoundedRectangle(cornerRadius: 8).stroke(Color(.separator)))
                .focused($focused)
                .accessibilityLabel(label)
                .onChange(of: text) { _, new in
                    let digits = new.filter(\.isNumber)
                    if digits != new { text = digits; return }
                    // Kept within the range as it's typed; empty while typing is fine
                    if let n = Int(digits) { value = min(max(n, range.lowerBound), range.upperBound) }
                }
                .onChange(of: focused) { _, isFocused in if !isFocused { text = "\(value)" } }
            round("plus") { value = min(range.upperBound, value + 1) }
                .disabled(value >= range.upperBound)
                .accessibilityLabel(LanguageManager.shared.localized("seats.increase"))
        }
        .onAppear { text = "\(value)" }
        .onChange(of: value) { _, v in if !focused { text = "\(v)" } }
    }

    private func round(_ icon: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: icon)
                .font(.system(size: 14, weight: .semibold))
                .frame(width: 32, height: 32)
                .background(Circle().stroke(Color(.separator)))
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
    }
}

// MARK: - Free trial (3 days from sign-up; server: services/trial.ts)

/// One small line above the screens while the free trial runs: "Free trial: 2 days
/// left · Choose a plan ›". Nothing for a paid plan, a plan a family member pays, or the
/// demo (the server sends no trial). Tapping it opens the plans.
struct TrialBanner: View {
    @EnvironmentObject var coordinator: AppCoordinator
    @ObservedObject var store: StoreKitManager
    @ObservedObject private var lang = LanguageManager.shared
    @State private var showPlans = false

    private let lamp = Color(red: 232/255, green: 165/255, blue: 61/255)
    private let ink = Color.appInk

    var body: some View {
        // Redraws on the hour: the count goes down while the app stays open
        TimelineView(.periodic(from: .now, by: 3600)) { context in
            if let trial = store.trialNow(context.date), !trial.expired {
                Button { showPlans = true } label: {
                    HStack(spacing: 6) {
                        Image(systemName: "hourglass")
                            .font(.system(size: 12, weight: .semibold))
                        Text(TrialCopy.left(trial, lang))
                            .font(.scaled(size: 13, weight: .semibold))
                        Text("·").font(.scaled(size: 13))
                        Text(lang.localized("trial.choosePlan"))
                            .font(.scaled(size: 13, weight: .bold))
                            .underline()
                        Image(systemName: "chevron.right")
                            .font(.system(size: 10, weight: .bold))
                    }
                    .lineLimit(1)
                    .minimumScaleFactor(0.8)
                    .foregroundStyle(ink)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 5)
                    .frame(maxWidth: .infinity)
                    .background(lamp.opacity(trial.daysLeft <= 1 ? 0.45 : 0.22))
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("trial.banner")
            }
        }
        .sheet(isPresented: $showPlans) {
            NavigationStack {
                SeatPaywallView(mode: .new, onDone: { showPlans = false })
                    .environmentObject(coordinator)
                    .toolbar {
                        ToolbarItem(placement: .cancellationAction) {
                            Button(lang.localized("common.cancel")) { showPlans = false }
                        }
                    }
            }
        }
    }
}

enum TrialCopy {
    /// "Free trial: 2 days left" / "Last day of your free trial"
    static func left(_ trial: StoreKitManager.TrialInfo, _ lang: LanguageManager) -> String {
        trial.daysLeft <= 1 ? lang.localized("trial.lastDay")
            : String(format: lang.localized("trial.daysLeft"), trial.daysLeft)
    }
}

/// The free trial is over and no plan covers this account: in place of the app's
/// screens. Choose a plan, restore a purchase, or refresh (a family member may have
/// just paid). SOS still works — a trial never stands between someone and help — and
/// signing out / deleting the account stay possible.
struct TrialEndedView: View {
    @EnvironmentObject var coordinator: AppCoordinator
    @ObservedObject var store: StoreKitManager
    @ObservedObject private var lang = LanguageManager.shared
    @State private var showPlans = false
    @State private var busy = false
    @State private var note: String?
    @State private var showLogout = false
    @State private var showDelete = false
    @State private var deleteFailed = false

    private let ink = Color.appInk
    private let navy = Color(red: 20/255, green: 36/255, blue: 58/255)
    private let lamp = Color(red: 232/255, green: 165/255, blue: 61/255)

    var body: some View {
        VStack(spacing: 0) {
            ScrollView {
                VStack(spacing: 16) {
                    Image(systemName: "hourglass.bottomhalf.filled")
                        .font(.system(size: 44, weight: .semibold))
                        .foregroundStyle(lamp)
                        .padding(.top, 36)
                    Text(lang.localized("trial.ended.title"))
                        .font(.scaled(size: 24, weight: .bold))
                        .foregroundStyle(ink)
                        .multilineTextAlignment(.center)
                    Text(String(format: lang.localized("trial.ended.body"), store.trial?.days ?? 3))
                        .font(.scaled(size: 16))
                        .foregroundStyle(ink.opacity(0.8))
                        .multilineTextAlignment(.center)
                        .fixedSize(horizontal: false, vertical: true)

                    Button { showPlans = true } label: {
                        Text(lang.localized("trial.choosePlan"))
                            .font(.scaled(size: 17, weight: .bold))
                            .foregroundStyle(.white)
                            .frame(maxWidth: .infinity, minHeight: 52)
                            .background(navy, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                    }
                    .accessibilityIdentifier("trial.ended.choose")
                    .padding(.top, 8)

                    HStack(spacing: 20) {
                        Button(lang.localized("trial.ended.refresh")) {
                            Task { await refresh() }
                        }
                        Button(lang.localized("trial.ended.restore")) {
                            Task { await restore() }
                        }
                    }
                    .font(.scaled(size: 15, weight: .semibold))
                    .foregroundStyle(navy)
                    .disabled(busy)

                    if busy { ProgressView() }
                    if let note {
                        Text(note)
                            .font(.scaled(size: 14))
                            .foregroundStyle(ink.opacity(0.7))
                            .multilineTextAlignment(.center)
                    }

                    HStack(spacing: 20) {
                        Button(lang.localized("trial.ended.signOut")) { showLogout = true }
                        Button(lang.localized("trial.ended.delete"), role: .destructive) { showDelete = true }
                    }
                    .font(.scaled(size: 13))
                    .foregroundStyle(ink.opacity(0.6))
                    .padding(.top, 12)
                }
                .padding(.horizontal, 24)
                .frame(maxWidth: 520)
                .frame(maxWidth: .infinity)
            }
            // SOS keeps working after the trial
            SOSHoldBar()
                .padding(.horizontal, 16)
                .padding(.vertical, 10)
        }
        .background(Color(red: 250/255, green: 247/255, blue: 240/255))
        .sheet(isPresented: $showPlans) {
            NavigationStack {
                SeatPaywallView(mode: .new, onDone: { showPlans = false })
                    .environmentObject(coordinator)
                    .toolbar {
                        ToolbarItem(placement: .cancellationAction) {
                            Button(lang.localized("common.cancel")) { showPlans = false }
                        }
                    }
            }
        }
        .logoutConfirmation(isPresented: $showLogout, isProtected: coordinator.userRole == .protected_,
                            sos: .current(coordinator)) {
            coordinator.authManager.logout()
        }
        .deleteAccountConfirmation(isPresented: $showDelete, sos: .current(coordinator)) {
            Task { await deleteAccount() }
        }
        .alert(lang.localized("trial.ended.deleteFailed"), isPresented: $deleteFailed) {
            Button(lang.localized("common.ok"), role: .cancel) {}
        }
        .accessibilityIdentifier("trial.ended")
    }

    private func refresh() async {
        busy = true; note = nil
        await coordinator.fetchSubscription()
        busy = false
        if store.trialNow()?.expired == true { note = lang.localized("trial.ended.stillNone") }
    }

    private func restore() async {
        busy = true; note = nil
        let result = await store.restorePurchases()
        await coordinator.fetchSubscription()
        busy = false
        if store.trialNow()?.expired == true {
            note = result == .restored ? nil : lang.localized("guardian.billing.restore.none")
        }
    }

    private func deleteAccount() async {
        do {
            let _: EmptyResponse = try await coordinator.apiClient.post("/v1/user/delete", body: EmptyBody())
            coordinator.accountWasDeleted()
        } catch {
            deleteFailed = true
        }
    }
}

/// The app's screens, or — once the free trial is over with no plan — the screen that
/// asks for one (SOS overlays above it still show)
struct TrialGate<Content: View>: View {
    @EnvironmentObject var coordinator: AppCoordinator
    @ObservedObject var store: StoreKitManager
    @ViewBuilder var content: () -> Content

    var body: some View {
        TimelineView(.periodic(from: .now, by: 60)) { context in
            let ended = store.trialNow(context.date)?.expired == true
            // The tabs stay underneath: the SOS screen, guardian alerts and crew/crash
            // reports are sheets on them, and must still open (and stay open) after the
            // trial ends. The ended screen covers them and takes the taps.
            ZStack {
                content()
                    .allowsHitTesting(!ended)
                    .accessibilityHidden(ended)
                if ended {
                    TrialEndedView(store: store)
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                        .accessibilityIdentifier("trial.ended")
                }
            }
        }
    }
}
