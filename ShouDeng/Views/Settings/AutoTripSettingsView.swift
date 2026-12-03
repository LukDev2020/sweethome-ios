import SwiftUI
import CoreLocation
import UserNotifications

// MARK: - Settings → Trips & places (1.1)
//
// Only the person turns automatic trips on, here, after the consent sheet; a
// guardian can only ask. The same section appears in the person's settings, in
// the guardian's (for their own phone) and in the rider's.

struct AutoTripSettingsSection: View {
    @EnvironmentObject var coordinator: AppCoordinator
    @ObservedObject private var lang = LanguageManager.shared

    var body: some View {
        // The engine publishes the settings; observe it directly
        AutoTripSettingsRows(engine: coordinator.autoTripEngine)
    }
}

/// Pushed from the guardian's and the rider's settings
struct AutoTripSettingsView: View {
    @EnvironmentObject var coordinator: AppCoordinator
    @ObservedObject private var lang = LanguageManager.shared

    var body: some View {
        ScrollView {
            AutoTripSettingsSection()
                .padding(16)
        }
        .background(Color(.systemGroupedBackground))
        .navigationTitle(lang.localized("autotrip.settings.section"))
        .navigationBarTitleDisplayMode(.inline)
    }
}

private struct AutoTripSettingsRows: View {
    @EnvironmentObject var coordinator: AppCoordinator
    @ObservedObject var engine: AutoTripEngine
    @ObservedObject private var lang = LanguageManager.shared
    @StateObject private var permissions = AutoTripPermissions()

    @State private var showConsent = false
    @State private var showTurnOff = false
    @State private var showSharing = false
    @State private var showHistory = false
    @State private var saving = false
    @State private var saveFailed = false
    @AppStorage(AutoTripSettings.exitNotifyKey) private var exitNotify = false

    private var settings: AutoTripSettings { engine.settings }

    var body: some View {
        SettingsSection(lang.localized("autotrip.settings.section"),
                        footer: lang.localized(settings.enabled ? "autotrip.settings.footer.on" : "autotrip.settings.footer.off")) {
            SettingsToggleRow(icon: "car.fill", tint: SettingsTint.blue,
                              title: lang.localized("autotrip.settings.toggle"),
                              subtitle: lang.localized("autotrip.settings.toggle.subtitle"),
                              isOn: Binding(get: { settings.enabled }, set: { on in
                                  if on { showConsent = true } else { showTurnOff = true }
                              }))
                .disabled(saving)
                .accessibilityIdentifier("autotrip.toggle")

            if settings.enabled {
                SettingsDivider()
                SettingsToggleRow(icon: "mappin.and.ellipse", tint: SettingsTint.safe,
                                  title: lang.localized("autotrip.settings.places"),
                                  subtitle: lang.localized("autotrip.settings.places.subtitle"),
                                  isOn: Binding(get: { settings.recordPlaces }, set: { on in
                                      var s = settings
                                      s.recordPlaces = on
                                      save(s, log: on ? "places_on" : "places_off")
                                  }))
                SettingsDivider()
                Button { showSharing = true } label: {
                    SettingsRow(icon: "person.2.fill", tint: SettingsTint.pro,
                                title: lang.localized("autotrip.settings.sharing"),
                                value: lang.localized(settings.shareWithGuardians ? "autotrip.sharing.guardians.short" : "autotrip.sharing.onlyMe.short"))
                }
                .buttonStyle(.settingsRow)
                SettingsDivider()
                SettingsToggleRow(icon: "bell.badge.fill", tint: SettingsTint.amber,
                                  title: lang.localized("autotrip.settings.notify"),
                                  subtitle: lang.localized("autotrip.settings.notify.subtitle"),
                                  isOn: Binding(get: { exitNotify }, set: { on in
                                      exitNotify = on
                                      if on {
                                          UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound]) { _, _ in }
                                      }
                                  }))
                if !coordinator.isDemo, let missing = permissions.missingText {
                    SettingsDivider()
                    Button { permissions.openSettings() } label: {
                        SettingsRow(icon: "exclamationmark.triangle.fill", tint: SettingsTint.sos,
                                    title: lang.localized("autotrip.settings.permissionsMissing"),
                                    subtitle: missing,
                                    value: lang.localized("autotrip.settings.openSettings"))
                    }
                    .buttonStyle(.settingsRow)
                } else if !coordinator.isDemo, permissions.reducedAccuracy {
                    SettingsDivider()
                    Button { permissions.openSettings() } label: {
                        SettingsRow(icon: "location.circle", tint: SettingsTint.amber,
                                    title: lang.localized("autotrip.settings.precise"),
                                    subtitle: lang.localized("autotrip.settings.precise.subtitle"),
                                    value: lang.localized("autotrip.settings.openSettings"))
                    }
                    .buttonStyle(.settingsRow)
                }
                SettingsDivider()
                Button { showHistory = true } label: {
                    SettingsRow(icon: "clock.arrow.circlepath", tint: SettingsTint.blue,
                                title: lang.localized("autotrip.settings.history"))
                }
                .buttonStyle(.settingsRow)
                .accessibilityIdentifier("autotrip.history")
            }
        }
        .onAppear { permissions.refresh() }
        .onReceive(NotificationCenter.default.publisher(for: UIApplication.didBecomeActiveNotification)) { _ in
            permissions.refresh()
        }
        .sheet(isPresented: $showConsent) {
            AutoTripConsentSheet { share in
                showConsent = false
                Task { await turnOn(share: share) }
            } onDecline: {
                showConsent = false
                ConsentLogger.shared.logFeatureDisclosure(.autoTrips, granted: false)
            }
            .environmentObject(coordinator)
        }
        .sheet(isPresented: $showHistory) {
            TripHistoryView(initialFilter: .auto).environmentObject(coordinator)
        }
        .confirmationDialog(lang.localized("autotrip.off.title"), isPresented: $showTurnOff, titleVisibility: .visible) {
            Button(lang.localized("autotrip.off.keep")) { Task { await turnOff(deleteAll: false) } }
            Button(lang.localized("autotrip.off.delete"), role: .destructive) { Task { await turnOff(deleteAll: true) } }
            Button(lang.localized("common.cancel"), role: .cancel) {}
        } message: {
            Text(lang.localized("autotrip.off.message"))
        }
        .confirmationDialog(lang.localized("autotrip.settings.sharing"), isPresented: $showSharing, titleVisibility: .visible) {
            Button(lang.localized("autotrip.sharing.onlyMe")) { setSharing(false) }
            Button(lang.localized("autotrip.sharing.guardians")) { setSharing(true) }
            Button(lang.localized("common.cancel"), role: .cancel) {}
        } message: {
            Text(lang.localized("autotrip.sharing.message"))
        }
        .alert(lang.localized("autotrip.saveFailed"), isPresented: $saveFailed) {
            Button(lang.localized("common.ok"), role: .cancel) {}
        }
        .alert(lang.localized("autotrip.permission.denied.title"), isPresented: $permissions.showDenied) {
            Button(lang.localized("autotrip.settings.openSettings")) { permissions.openSettings() }
            Button(lang.localized("common.cancel"), role: .cancel) {}
        } message: {
            Text(permissions.deniedMessage)
        }
    }

    private var userId: String { coordinator.authManager.currentUserId ?? coordinator.currentUser?.id ?? "unknown" }

    private func turnOn(share: Bool) async {
        saving = true
        defer { saving = false }
        // The demo never asks iOS for anything
        if !coordinator.isDemo {
            guard await permissions.requestAll() else { return }
        }
        ConsentLogger.shared.logFeatureDisclosure(.autoTrips, granted: true)
        ConsentLogger.shared.log(userId: userId, item: "auto_trips_sharing",
                                 copyVersion: AutoTripSettings.consentCopyVersion,
                                 action: share ? "share_guardians" : "only_me")
        var s = settings
        s.enabled = true
        s.recordPlaces = true
        s.shareWithGuardians = share
        s.consentVersion = AutoTripSettings.consentCopyVersion
        if !(await coordinator.saveAutoTripSettings(s)) { saveFailed = true }
    }

    private func turnOff(deleteAll: Bool) async {
        saving = true
        defer { saving = false }
        ConsentLogger.shared.log(userId: userId, item: "auto_trips", copyVersion: AutoTripSettings.consentCopyVersion,
                                 action: deleteAll ? "disabled_delete" : "disabled_keep")
        if !(await coordinator.disableAutoTrips(deleteAll: deleteAll)) { saveFailed = true }
    }

    private func setSharing(_ share: Bool) {
        guard share != settings.shareWithGuardians else { return }
        var s = settings
        s.shareWithGuardians = share
        save(s, log: share ? "sharing_changed_guardians" : "sharing_changed_only_me")
    }

    private func save(_ s: AutoTripSettings, log action: String) {
        ConsentLogger.shared.log(userId: userId, item: "auto_trips_sharing",
                                 copyVersion: AutoTripSettings.consentCopyVersion, action: action)
        Task {
            saving = true
            defer { saving = false }
            if !(await coordinator.saveAutoTripSettings(s)) { saveFailed = true }
        }
    }
}

// MARK: - Consent sheet

/// What it does, in plain words; two explicit choices, nothing pre-selected
struct AutoTripConsentSheet: View {
    @EnvironmentObject var coordinator: AppCoordinator
    @ObservedObject private var lang = LanguageManager.shared
    let onEnable: (_ shareWithGuardians: Bool) -> Void
    let onDecline: () -> Void

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    Image(systemName: "car.side.fill")
                        .font(.system(size: 40))
                        .foregroundStyle(SettingsTint.blue)
                        .frame(maxWidth: .infinity)
                        .padding(.top, 8)
                    Text(lang.localized("disclosure.autoTrips.title"))
                        .font(.scaled(size: 22, weight: .bold))
                    Text(lang.localized("disclosure.autoTrips.body"))
                        .font(.scaled(size: 15))
                        .fixedSize(horizontal: false, vertical: true)
                    VStack(alignment: .leading, spacing: 10) {
                        bullet("location.fill", "autotrip.consent.bullet.background")
                        bullet("person.2.fill", "autotrip.consent.bullet.choose")
                        bullet("calendar", "autotrip.consent.bullet.retention")
                        bullet("exclamationmark.circle", "autotrip.consent.bullet.limits")
                    }
                    if coordinator.isDemo {
                        Text(lang.localized("autotrip.consent.demo"))
                            .font(.scaled(size: 13))
                            .foregroundStyle(.secondary)
                    }
                    VStack(spacing: 10) {
                        choice("autotrip.consent.enableOnlyMe", filled: false) { onEnable(false) }
                            .accessibilityIdentifier("autotrip.consent.onlyMe")
                        choice("autotrip.consent.enableShare", filled: false) { onEnable(true) }
                            .accessibilityIdentifier("autotrip.consent.share")
                        Button(lang.localized("autotrip.consent.notNow")) { onDecline() }
                            .font(.scaled(size: 15))
                            .padding(.top, 4)
                    }
                    .padding(.top, 8)
                }
                .padding(20)
            }
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button(lang.localized("common.close")) { onDecline() }
                }
            }
        }
        .interactiveDismissDisabled()
    }

    private func bullet(_ icon: String, _ key: String) -> some View {
        HStack(alignment: .top, spacing: 10) {
            Image(systemName: icon).foregroundStyle(SettingsTint.blue).frame(width: 22)
            Text(lang.localized(key)).font(.scaled(size: 14)).fixedSize(horizontal: false, vertical: true)
        }
    }

    /// Both choices look the same: neither is the default
    private func choice(_ key: String, filled: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(lang.localized(key))
                .font(.scaled(size: 15, weight: .semibold))
                .frame(maxWidth: .infinity)
                .padding(.vertical, 13)
                .foregroundStyle(Color.inkSolid)
                .background(Color.inkSolid.opacity(0.1), in: RoundedRectangle(cornerRadius: 12))
        }
    }
}

// MARK: - Permissions

/// Location "Always" (+ precise), Motion & Fitness
final class AutoTripPermissions: NSObject, ObservableObject, CLLocationManagerDelegate, @unchecked Sendable {
    @Published private(set) var missingText: String?
    @Published private(set) var reducedAccuracy = false
    @Published var showDenied = false
    @Published private(set) var deniedMessage = ""

    private let manager = CLLocationManager()
    private let motion = CoreMotionActivitySource()
    private var waiter: CheckedContinuation<Void, Never>?

    override init() {
        super.init()
        manager.delegate = self
    }

    func refresh() {
        var missing: [String] = []
        let lang = LanguageManager.shared
        if manager.authorizationStatus != .authorizedAlways { missing.append(lang.localized("autotrip.permission.locationAlways")) }
        if !motion.isAuthorized { missing.append(lang.localized("autotrip.permission.motion")) }
        missingText = missing.isEmpty ? nil : missing.joined(separator: " · ")
        reducedAccuracy = manager.accuracyAuthorization == .reducedAccuracy
    }

    /// Asks for what is missing; false (with an explanation) if something was refused
    @MainActor
    func requestAll() async -> Bool {
        let lang = LanguageManager.shared
        switch manager.authorizationStatus {
        case .notDetermined, .authorizedWhenInUse:
            await waitForAnswer { self.manager.requestAlwaysAuthorization() }
        default: break
        }
        guard manager.authorizationStatus == .authorizedAlways else {
            deniedMessage = lang.localized("autotrip.permission.denied.location")
            showDenied = true
            refresh()
            return false
        }
        if !motion.isAuthorized {
            let ok = await withCheckedContinuation { c in motion.requestAuthorization { c.resume(returning: $0) } }
            guard ok else {
                deniedMessage = lang.localized("autotrip.permission.denied.motion")
                showDenied = true
                refresh()
                return false
            }
        }
        refresh()
        return true
    }

    /// The "Always" upgrade prompt may not appear at all (already answered): don't wait forever
    @MainActor
    private func waitForAnswer(_ ask: @escaping () -> Void) async {
        // The system prompt makes the app inactive; coming back without a change
        // ("Keep Only While Using") ends the wait too
        let observer = NotificationCenter.default.addObserver(forName: UIApplication.didBecomeActiveNotification,
                                                              object: nil, queue: .main) { [weak self] _ in
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.7) { self?.resumeWaiter() }
        }
        defer { NotificationCenter.default.removeObserver(observer) }
        await withCheckedContinuation { (c: CheckedContinuation<Void, Never>) in
            waiter = c
            ask()
            DispatchQueue.main.asyncAfter(deadline: .now() + 20) { [weak self] in self?.resumeWaiter() }
        }
    }

    private func resumeWaiter() {
        waiter?.resume()
        waiter = nil
    }

    func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
        // The first callback arrives at once with the current status: only a real answer ends the wait
        guard manager.authorizationStatus != .notDetermined else { return }
        if manager.authorizationStatus == .authorizedWhenInUse, waiter != nil {
            // Asked for Always from When-In-Use: wait for the next change or the timeout
            DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) { [weak self] in
                if self?.manager.authorizationStatus == .authorizedAlways { self?.resumeWaiter() }
            }
            return
        }
        DispatchQueue.main.async { self.resumeWaiter() }
    }

    func openSettings() {
        if let url = URL(string: UIApplication.openSettingsURLString) { UIApplication.shared.open(url) }
    }
}
