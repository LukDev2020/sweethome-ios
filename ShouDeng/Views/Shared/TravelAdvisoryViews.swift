import SwiftUI

// MARK: - Travel safety advisory views
//
// TravelAdvisoryBanner: a compact card on the home screens while the country the
// phone is in has an active embassy advisory (nothing otherwise). Tapping opens
// TravelAdvisoryDetailView. A tapped push is presented from RootView
// (.travelAdvisoryPresenter()). Settings: AdvisoryAlertsToggleRow.

private enum AdvisoryStyle {
    static func color(_ level: TravelAdvisory.Severity) -> Color {
        switch level {
        case .critical: return Color(red: 214/255, green: 69/255, blue: 65/255)
        case .warning: return Color(red: 196/255, green: 120/255, blue: 20/255)
        case .info: return Color(red: 47/255, green: 111/255, blue: 143/255)
        }
    }

    static func icon(_ level: TravelAdvisory.Severity) -> String {
        switch level {
        case .critical: return "exclamationmark.octagon.fill"
        case .warning: return "exclamationmark.triangle.fill"
        case .info: return "info.circle.fill"
        }
    }

    @MainActor static func label(_ level: TravelAdvisory.Severity) -> String {
        let lang = LanguageManager.shared
        switch level {
        case .critical: return lang.localized("advisory.severity.critical")
        case .warning: return lang.localized("advisory.severity.warning")
        case .info: return lang.localized("advisory.severity.info")
        }
    }
}

struct TravelAdvisoryBanner: View {
    @EnvironmentObject var coordinator: AppCoordinator
    @ObservedObject private var store = TravelAdvisoryStore.shared
    @ObservedObject private var lang = LanguageManager.shared
    @State private var showing: TravelAdvisory?

    // Loading is started by RootView (.travelAdvisoryPresenter): an empty banner has
    // no onAppear / task of its own
    var body: some View {
        if let advisory = store.banner {
            card(advisory)
                .sheet(item: $showing) { advisory in
                    TravelAdvisoryDetailView(advisory: advisory).environmentObject(coordinator)
                }
        }
    }

    private func card(_ advisory: TravelAdvisory) -> some View {
        let tint = AdvisoryStyle.color(advisory.level)
        return HStack(alignment: .top, spacing: 10) {
            Button { showing = advisory } label: {
                HStack(alignment: .top, spacing: 10) {
                    Image(systemName: AdvisoryStyle.icon(advisory.level))
                        .font(.system(size: 18, weight: .semibold))
                        .foregroundStyle(tint)
                    VStack(alignment: .leading, spacing: 3) {
                        Text(verbatim: "\(lang.localized("advisory.banner.label")) · \(AdvisoryStyle.label(advisory.level))")
                            .font(.scaled(size: 12, weight: .semibold))
                            .foregroundStyle(tint)
                        Text(advisory.localizedTitle(lang.current.rawValue))
                            .font(.scaled(size: 15, weight: .bold))
                            .foregroundStyle(Color.appInk)
                            .lineLimit(2)
                            .multilineTextAlignment(.leading)
                            .fixedSize(horizontal: false, vertical: true)
                        HStack(spacing: 4) {
                            Text(lang.localized("advisory.banner.more"))
                            if store.othersCount > 0 {
                                Text("· " + String(format: lang.localized("advisory.banner.count"), store.othersCount))
                            }
                            Image(systemName: "chevron.right").font(.system(size: 10, weight: .semibold))
                        }
                        .font(.scaled(size: 12, weight: .medium))
                        .foregroundStyle(.secondary)
                    }
                    Spacer(minLength: 0)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("advisory.banner")
            Button { store.dismiss(advisory.id) } label: {
                Image(systemName: "xmark")
                    .font(.system(size: 12, weight: .bold))
                    .foregroundStyle(.secondary)
                    .frame(width: 30, height: 30)
                    .contentShape(Rectangle())
            }
            .accessibilityLabel(lang.localized("common.close"))
            .accessibilityIdentifier("advisory.banner.close")
        }
        .padding(12)
        .background(tint.opacity(0.10), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).stroke(tint.opacity(0.35), lineWidth: 1))
        .accessibilityElement(children: .contain)
    }
}

struct TravelAdvisoryDetailView: View {
    let advisory: TravelAdvisory
    @EnvironmentObject var coordinator: AppCoordinator
    @ObservedObject private var lang = LanguageManager.shared
    @Environment(\.dismiss) private var dismiss
    @State private var showConsulate = false

    private var tint: Color { AdvisoryStyle.color(advisory.level) }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    Label(AdvisoryStyle.label(advisory.level), systemImage: AdvisoryStyle.icon(advisory.level))
                        .font(.scaled(size: 13, weight: .bold))
                        .foregroundStyle(.white)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 5)
                        .background(tint, in: Capsule())
                    Text(advisory.localizedTitle(lang.current.rawValue))
                        .font(.scaled(size: 22, weight: .bold))
                        .foregroundStyle(Color.appInk)
                        .fixedSize(horizontal: false, vertical: true)
                    meta
                    if !advisory.isActive() {
                        Text(lang.localized("advisory.detail.expired"))
                            .font(.scaled(size: 13, weight: .semibold))
                            .foregroundStyle(.secondary)
                    }
                    Text(advisory.localizedBody(lang.current.rawValue))
                        .font(.scaled(size: 16))
                        .foregroundStyle(Color.appInk)
                        .fixedSize(horizontal: false, vertical: true)
                        .textSelection(.enabled)
                    Text(lang.localized("advisory.detail.disclaimer"))
                        .font(.scaled(size: 12))
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                    actions
                }
                .padding(20)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .navigationTitle(lang.localized("advisory.detail.title"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(lang.localized("common.close")) { dismiss() }
                }
            }
            .sheet(isPresented: $showConsulate) {
                ConsulateView().environmentObject(coordinator)
            }
        }
    }

    private var meta: some View {
        VStack(alignment: .leading, spacing: 4) {
            if let issued = advisory.issuedDate {
                Text(String(format: lang.localized("advisory.detail.issued"), issued.formatted(date: .abbreviated, time: .omitted)))
            }
            if let name = advisory.sourceName, !name.isEmpty {
                Text(verbatim: "\(lang.localized("advisory.detail.source")): \(name)")
            }
        }
        .font(.scaled(size: 13))
        .foregroundStyle(.secondary)
    }

    private var actions: some View {
        VStack(spacing: 10) {
            if let url = advisory.sourceURL {
                actionButton(icon: "safari", title: lang.localized("advisory.detail.openSource"), id: "advisory.source") {
                    ExternalURL.open(url)
                }
            }
            actionButton(icon: "building.columns.fill", title: lang.localized("advisory.detail.consulate"), id: "advisory.consulate") {
                showConsulate = true
            }
            actionButton(icon: "phone.fill", title: lang.localized("advisory.detail.call12308"), id: "advisory.call12308") {
                if let url = URL(string: "tel:+861012308") { ExternalURL.open(url) }
            }
        }
        .padding(.top, 6)
    }

    private func actionButton(icon: String, title: String, id: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 10) {
                Image(systemName: icon).font(.system(size: 16, weight: .semibold)).frame(width: 22)
                Text(title).font(.scaled(size: 15, weight: .semibold))
                Spacer(minLength: 0)
                Image(systemName: "chevron.right").font(.system(size: 12, weight: .semibold)).foregroundStyle(.tertiary)
            }
            .foregroundStyle(Color.appInk)
            .padding(.horizontal, 14)
            .frame(minHeight: 48)
            .background(Color(.secondarySystemGroupedBackground), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier(id)
    }
}

/// Settings → Notifications: "Embassy safety alerts" (default on)
struct AdvisoryAlertsToggleRow: View {
    @EnvironmentObject var coordinator: AppCoordinator
    @ObservedObject private var lang = LanguageManager.shared
    @AppStorage(TravelAdvisoryStore.alertsPrefKey) private var enabled = true

    var body: some View {
        SettingsToggleRow(icon: "building.columns.fill", tint: SettingsTint.blue,
                          title: lang.localized("settings.notification.advisory"),
                          subtitle: lang.localized("settings.notification.advisory.footnote"),
                          isOn: $enabled)
            .onChange(of: enabled) { coordinator.syncNotificationPrefs() }
            .accessibilityIdentifier("settings.advisoryAlerts")
    }
}

/// RootView: loads the advisories for the home banners (on sign-in and whenever the
/// app comes to the front, at most every 10 minutes) and opens a tapped push.
struct TravelAdvisoryPresenter: ViewModifier {
    @EnvironmentObject var coordinator: AppCoordinator
    @ObservedObject private var store = TravelAdvisoryStore.shared
    @Environment(\.scenePhase) private var scenePhase

    private func refresh() async {
        await store.load(api: coordinator.apiClient, account: coordinator.authManager.currentUserId)
    }

    func body(content: Content) -> some View {
        content
            .task { await refresh() }
            .onChange(of: scenePhase) { _, phase in
                if phase == .active { Task { await refresh() } }
            }
            .task(id: store.pendingOpenId) {
                guard let id = store.pendingOpenId else { return }
                await store.open(id: id, api: coordinator.apiClient)
                store.pendingOpenId = nil
            }
            .sheet(item: $store.presented) { advisory in
                TravelAdvisoryDetailView(advisory: advisory).environmentObject(coordinator)
            }
            .alert(
                LanguageManager.shared.localized(store.openFailure == .offline ? "advisory.open.offline.title" : "advisory.open.unavailable.title"),
                isPresented: Binding(get: { store.openFailure != nil }, set: { if !$0 { store.openFailure = nil } })
            ) {
                Button(LanguageManager.shared.localized("common.ok"), role: .cancel) { store.openFailure = nil }
            } message: {
                Text(LanguageManager.shared.localized(store.openFailure == .offline ? "advisory.open.offline.body" : "advisory.open.unavailable.body"))
            }
    }
}

extension View {
    func travelAdvisoryPresenter() -> some View { modifier(TravelAdvisoryPresenter()) }
}
