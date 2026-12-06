import SwiftUI
import UserNotifications
import UIKit

// MARK: - Pieces shared by both Settings screens
//
// Rows a normal user can trust: every switch here changes something, and every
// value shown is the one the app and server actually use.

/// The version people quote when reporting a problem: "1.0.0 (57)"
enum AppVersion {
    static var display: String {
        let info = Bundle.main.infoDictionary
        let version = info?["CFBundleShortVersionString"] as? String ?? "1.0"
        let build = info?["CFBundleVersion"] as? String
        return build.map { "v\(version) (\($0))" } ?? "v\(version)"
    }
}

// MARK: Daily check-in reminder (protected person)

/// A real daily "Are you OK today?" notification on the phone, at a time the
/// person picks. (Settings used to show "09:00, 21:00" without scheduling anything.)
enum CheckInReminder {
    static let enabledKey = "checkin_daily_reminder_enabled"
    static let minutesKey = "checkin_daily_reminder_minutes"
    /// The default time is "about 9:00": a minute between 8:45 and 9:15 drawn once per
    /// install, so every phone's reminder (and the check-ins it brings) doesn't hit the
    /// server in the same minute. A time the person picked is theirs (`minutesKey`).
    static let defaultMinuteRange = (8 * 60 + 45)...(9 * 60 + 15)
    static var defaultMinutes: Int { defaultMinutes(defaults: .standard) }
    static func defaultMinutes(defaults: UserDefaults) -> Int {
        InstallSpread.value("checkinReminderDefault", in: defaultMinuteRange, defaults: defaults)
    }
    private static let idPrefix = "checkin_reminder_"

    static var isEnabled: Bool { UserDefaults.standard.object(forKey: enabledKey) as? Bool ?? true }
    static var minutes: Int { UserDefaults.standard.object(forKey: minutesKey) as? Int ?? defaultMinutes }

    /// Brings the scheduled notification in line with the setting (safe to call often)
    static func apply() {
        let center = UNUserNotificationCenter.current()
        center.getPendingNotificationRequests { requests in
            let old = requests.map(\.identifier).filter { $0.hasPrefix(idPrefix) }
            center.removePendingNotificationRequests(withIdentifiers: old)
            guard isEnabled else { return }
            let content = UNMutableNotificationContent()
            content.title = LanguageManager.shared.localized("notif.checkinReminder.title")
            content.body = LanguageManager.shared.localized("notif.checkinReminder.body")
            content.categoryIdentifier = PushService.categoryCheckInReminder
            content.sound = .default
            var when = DateComponents()
            when.hour = minutes / 60
            when.minute = minutes % 60
            center.add(UNNotificationRequest(
                identifier: idPrefix + "daily",
                content: content,
                trigger: UNCalendarNotificationTrigger(dateMatching: when, repeats: true)))
        }
    }

    /// Guardians and the demo don't get the protected person's reminder
    static func cancel() {
        let center = UNUserNotificationCenter.current()
        center.getPendingNotificationRequests { requests in
            center.removePendingNotificationRequests(
                withIdentifiers: requests.map(\.identifier).filter { $0.hasPrefix(idPrefix) })
        }
    }
}

/// "Daily check-in reminder" switch + time, and how long before family is alerted
/// (rows; the Settings section gives the title and the overdue hint)
struct CheckInSettingsPanel: View {
    @ObservedObject private var lang = LanguageManager.shared
    @AppStorage(CheckInReminder.enabledKey) private var enabled = true
    @AppStorage(CheckInReminder.minutesKey) private var minutes = CheckInReminder.defaultMinutes

    /// Same as the server's check-in overdue job (scheduled/checkinOverdue.ts)
    static let familyAlertHours = 8

    private var time: Binding<Date> {
        Binding(
            get: { Calendar.current.date(bySettingHour: minutes / 60, minute: minutes % 60, second: 0, of: Date()) ?? Date() },
            set: { date in
                let c = Calendar.current.dateComponents([.hour, .minute], from: date)
                minutes = (c.hour ?? 9) * 60 + (c.minute ?? 0)
                CheckInReminder.apply()
            }
        )
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            SettingsToggleRow(icon: "checkmark.circle.fill", tint: SettingsTint.safe,
                              title: lang.localized("protected.settings.checkIn.dailyReminder"), isOn: $enabled)
                .accessibilityLabel(lang.localized("protected.settings.checkIn.dailyReminder"))
                .onChange(of: enabled) { _, _ in CheckInReminder.apply() }
            if enabled {
                SettingsDivider()
                HStack(spacing: 12) {
                    SettingsIcon(systemName: "alarm.fill", tint: SettingsTint.safe)
                    DatePicker(lang.localized("protected.settings.checkIn.time"), selection: time,
                               displayedComponents: .hourAndMinute)
                        .font(.scaled(size: 15))
                }
                .padding(.vertical, 6)
            }
            SettingsDivider()
            SettingsRow(icon: "bell.badge.fill", tint: SettingsTint.safe,
                        title: lang.localized("protected.settings.checkIn.overdueThreshold"),
                        value: String(format: lang.localized("protected.settings.checkIn.hours"), Self.familyAlertHours),
                        chevron: false)
        }
    }
}

// MARK: Notifications

/// SOS can't be muted (the server always sends it), so it's shown as always on.
/// If iOS notifications are off for the app, says so with a way to fix it —
/// otherwise an SOS would never reach this phone.
struct SOSNotificationRows: View {
    @ObservedObject private var lang = LanguageManager.shared
    @Environment(\.scenePhase) private var scenePhase
    @State private var systemOff = false
    private let alert = Color(red: 196/255, green: 69/255, blue: 60/255)
    private let safe = Color(red: 63/255, green: 143/255, blue: 110/255)

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if systemOff {
                Button {
                    if let url = URL(string: UIApplication.openNotificationSettingsURLString) {
                        UIApplication.shared.open(url)
                    }
                } label: {
                    HStack(alignment: .top, spacing: 8) {
                        Image(systemName: "bell.slash.fill").foregroundStyle(alert)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(lang.localized("settings.notification.systemOff.title"))
                                .font(.scaled(size: 13, weight: .semibold))
                                .foregroundStyle(alert)
                            Text(lang.localized("settings.notification.systemOff.body"))
                                .font(.scaled(size: 12))
                                .foregroundStyle(.secondary)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                        Spacer(minLength: 0)
                        Image(systemName: "chevron.right").font(.scaled(size: 11)).foregroundStyle(.secondary)
                    }
                    .padding(10)
                    .background(RoundedRectangle(cornerRadius: 10).fill(alert.opacity(0.08)))
                }
                .buttonStyle(.settingsRow)
                .accessibilityIdentifier("settings.notifications.systemOff")
            }
            HStack(spacing: 12) {
                SettingsIcon(systemName: "bell.badge.fill", tint: SettingsTint.sos)
                VStack(alignment: .leading, spacing: 2) {
                    Text(lang.localized("settings.notification.sos")).font(.scaled(size: 15))
                    Text(lang.localized("settings.notification.sos.alwaysOnHint"))
                        .font(.scaled(size: 12))
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
                Spacer(minLength: 8)
                Label(lang.localized("settings.notification.sos.alwaysOn"), systemImage: "checkmark.circle.fill")
                    .font(.scaled(size: 13, weight: .medium))
                    .foregroundStyle(systemOff ? Color.secondary : safe)
                    .labelStyle(.iconOnly)
                    .accessibilityLabel(lang.localized("settings.notification.sos.alwaysOn"))
            }
            .padding(.vertical, 3)
        }
        .task { await refresh() }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active { Task { await refresh() } }
        }
    }

    private func refresh() async {
        let status = await UNUserNotificationCenter.current().notificationSettings().authorizationStatus
        systemOff = status == .denied
    }
}

// MARK: Log out

extension View {
    /// "Log out?" — a stray tap must not quietly stop the family's alerts
    ///
    /// `sos`: while this phone has an SOS on, signing out would stop its live location,
    /// so it is refused. Someone holding the phone must not get round "end SOS needs
    /// Face ID / passcode" by signing out. After a duress cancel (`.concealed`) the
    /// refusal reads like a network failure so it gives nothing away.
    func logoutConfirmation(isPresented: Binding<Bool>, isProtected: Bool, sos: SignOutSOSBlock = .none, logout: @escaping () -> Void) -> some View {
        let lang = LanguageManager.shared
        return alert(lang.localized(sos == .none ? "settings.logout.confirm.title" : "settings.logout.blocked.title"), isPresented: isPresented) {
            if sos == .none {
                Button(lang.localized("settings.action.cancel"), role: .cancel) {}
                Button(lang.localized("settings.logout"), role: .destructive, action: logout)
            } else {
                Button(lang.localized("settings.action.ok"), role: .cancel) {}
            }
        } message: {
            switch sos {
            case .none:
                Text(lang.localized(isProtected ? "settings.logout.confirm.protected" : "settings.logout.confirm.guardian"))
            case .active:
                Text(lang.localized("settings.logout.blocked.sos"))
            case .concealed:
                Text(lang.localized("settings.logout.blocked.network"))
            }
        }
    }
}

extension View {
    /// "Delete account?" — refused like sign-out while an SOS is on (`sos`): deleting
    /// would end the SOS and erase its record, trail and recordings with one confirm
    /// (the server refuses too: 409 SOS_ACTIVE). For a hidden SOS (`.concealed`) the
    /// refusal reads like a network failure.
    func deleteAccountConfirmation(isPresented: Binding<Bool>, sos: SignOutSOSBlock, delete: @escaping () -> Void) -> some View {
        let lang = LanguageManager.shared
        return alert(lang.localized(sos == .none ? "settings.alert.deleteAccount.title" : "sfa.delete.blocked.title"),
                     isPresented: isPresented) {
            if sos == .none {
                Button(lang.localized("settings.action.cancel"), role: .cancel) {}
                Button(lang.localized("settings.action.deletePermanently"), role: .destructive, action: delete)
            } else {
                Button(lang.localized("settings.action.ok"), role: .cancel) {}
            }
        } message: {
            switch sos {
            case .none: Text(lang.localized("settings.alert.deleteAccount.message"))
            case .active: Text(lang.localized("sfa.delete.blocked.sos"))
            case .concealed: Text(lang.localized("sfa.delete.blocked.network"))
            }
        }
    }
}

/// Why sign-out (or deleting the account) is refused right now (see `logoutConfirmation`)
enum SignOutSOSBlock: Equatable {
    /// `.concealed`: an SOS runs that this phone must not show — one "ended" with the
    /// duress code, a silent one, a duress one: the refusal is worded as a network failure
    case none, active, concealed

    @MainActor static func current(_ coordinator: AppCoordinator) -> SignOutSOSBlock {
        guard coordinator.activeSOSEvent != nil else { return .none }
        return coordinator.isSOSHidden ? .concealed : .active
    }
}

// MARK: SOS follow-up

/// What opens right after an SOS goes to the family. iOS always asks for one tap
/// before a call or a text goes out, so nothing is ever dialled or sent by itself.
enum SOSFollowUp: String, CaseIterable, Identifiable {
    case none, callCarer, callEmergency, textLocation

    static let key = "sos_followup"
    /// The SOS that already had its follow-up (reopening the SOS screen doesn't repeat it)
    static let doneKey = "sos_followup_done"

    /// `defaults`: the coordinator's (the demo keeps its own, like @AppStorage there)
    static func stored(in defaults: UserDefaults) -> SOSFollowUp {
        SOSFollowUp(rawValue: defaults.string(forKey: key) ?? "") ?? .none
    }

    var id: String { rawValue }

    var icon: String {
        switch self {
        case .none: return "bell.fill"
        case .callCarer: return "phone.fill"
        case .callEmergency: return "cross.case.fill"
        case .textLocation: return "location.fill"
        }
    }

    var titleKey: String { "sos.followup.\(rawValue)" }

    /// Once per SOS: true the first time for this SOS id (and records it)
    static func claim(for sosId: String, defaults: UserDefaults = .standard) -> Bool {
        guard defaults.string(forKey: doneKey) != sosId else { return false }
        defaults.set(sosId, forKey: doneKey)
        return true
    }
}

/// Settings row: "After SOS" with a menu of the follow-ups
struct SOSFollowUpRow: View {
    @ObservedObject private var lang = LanguageManager.shared
    @AppStorage(SOSFollowUp.key) private var raw = SOSFollowUp.none.rawValue

    var body: some View {
        HStack(alignment: .top, spacing: 12) {
            SettingsIcon(systemName: "arrow.turn.down.right", tint: SettingsTint.sos)
            VStack(alignment: .leading, spacing: 4) {
                Text(lang.localized("sos.followup.title")).font(.scaled(size: 15))
                // Its own line: the longer choices wrap instead of covering the hint
                Picker(lang.localized("sos.followup.title"), selection: $raw) {
                    ForEach(SOSFollowUp.allCases) { f in
                        Text(lang.localized(f.titleKey)).tag(f.rawValue)
                    }
                }
                .pickerStyle(.menu)
                .labelsHidden()
                .padding(.leading, -12)   // the menu button's own inset
                .accessibilityIdentifier("settings.sosFollowUp")
                Text(lang.localized("sos.followup.hint"))
                    .font(.scaled(size: 12))
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 0)
        }
        .padding(.vertical, 6)
    }
}
