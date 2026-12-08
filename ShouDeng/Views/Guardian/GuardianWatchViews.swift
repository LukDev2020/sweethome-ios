import SwiftUI

// MARK: - Guardian: phone offline, no activity for long, a shared trip
//
// Amber, never SOS red: these are "please check on them", not emergencies.
// docs/design/home-map-next-stop.md §4, docs/design/inactivity-next-stop-api.md

enum WatchStyle {
    static let amber = Color(red: 196/255, green: 128/255, blue: 30/255)
    static let amberBg = Color(red: 222/255, green: 146/255, blue: 40/255).opacity(0.12)
    static let safe = Color(red: 63/255, green: 143/255, blue: 110/255)
}

// MARK: Text

enum WatchText {
    /// "14 小时", "35 分钟", "3 天"
    static func duration(since start: Date, now: Date = Date(), _ lang: LanguageManager = .shared) -> String {
        let minutes = max(1, Int(now.timeIntervalSince(start) / 60))
        if minutes < 60 { return String(format: lang.localized("watch.duration.minutes"), minutes) }
        let hours = minutes / 60
        if hours < 48 { return String(format: lang.localized("watch.duration.hours"), hours) }
        return String(format: lang.localized("watch.duration.days"), hours / 24)
    }

    static func time(_ date: Date) -> String {
        DateFormatter.localizedString(from: date, dateStyle: .none, timeStyle: .short)
    }

    /// A trip time on the person's clock: labelled with their zone when it isn't
    /// this phone's, with the date when it isn't today there
    static func tripTime(_ date: Date, _ trip: GuardianWatch.SharedTrip?, now: Date = Date()) -> String {
        ZonedTime.string(date, zone: trip?.zone, now: now, locale: .current, timeFormat: nil)
    }

    /// "Arrived at Park · 10:18 · Expected 10:20": the ETA stays next to the arrival
    static func tripLine(_ trip: GuardianWatch.SharedTrip, place: String, now: Date = Date(),
                         _ lang: LanguageManager = .shared) -> String {
        if let arrived = trip.arrivedAt {
            let line = String(format: lang.localized("watch.trip.arrived"), place, tripTime(arrived, trip, now: now))
            guard let eta = trip.eta else { return line }
            return line + " · " + lang.localized("report.trip.eta") + " " + tripTime(eta, trip, now: now)
        }
        if trip.isLate(at: now) {
            return String(format: lang.localized("watch.trip.late"), place, trip.eta.map { tripTime($0, trip, now: now) } ?? "—")
        }
        if let eta = trip.eta {
            return String(format: lang.localized("watch.trip.going"), place, tripTime(eta, trip, now: now))
        }
        return String(format: lang.localized("watch.trip.goingNoEta"), place)
    }

    static func source(_ source: String?, _ lang: LanguageManager = .shared) -> String? {
        guard let source, ["steps", "motion", "app", "move", "checkin"].contains(source) else { return nil }
        return lang.localized("watch.source.\(source)")
    }
}

extension ProtectedPerson {
    /// One line for what needs the guardian, nil when nothing does
    func watchHeadline(_ lang: LanguageManager = .shared, now: Date = Date()) -> String? {
        guard let watch, let concern = watch.concern(at: now) else { return nil }
        let name = user.displayName
        switch concern {
        case .inactive:
            let since = watch.inactivity?.since ?? watch.lastActiveAt
            return since.map { String(format: lang.localized("watch.headline.inactive"), name, WatchText.duration(since: $0, now: now, lang)) }
                ?? String(format: lang.localized("watch.headline.inactiveLong"), name)
        case .offline:
            return watch.offlineSince.map {
                String(format: lang.localized("watch.headline.offline"), name, WatchText.duration(since: $0, now: now, lang))
            }
        case .tripLate(let destination):
            return String(format: lang.localized("watch.headline.late"), name, destination ?? lang.localized("watch.trip.somewhere"))
        }
    }

    /// The short tag on the home card ("SOS", "手机离线", "很久没有动静"…)
    func attentionTag(_ lang: LanguageManager = .shared, now: Date = Date()) -> String {
        if status == .alert { return lang.localized("guardian.home.sos.active") }
        if let concern = watch?.concern(at: now), watch?.needsAttention(at: now) == true {
            switch concern {
            case .inactive: return lang.localized("watch.tag.inactive")
            case .offline: return lang.localized("watch.tag.offline")
            case .tripLate: return lang.localized("watch.tag.late")
            }
        }
        if status == .unreachable { return lang.localized("watch.tag.unreachable") }
        return lang.localized("guardian.home.missed.checkin")
    }

    /// "思雅正在联系" / "思雅确认平安", while it is the current concern
    func attentionNote(_ lang: LanguageManager = .shared) -> String? {
        guard let a = watch?.attention, !a.byName.isEmpty else { return nil }
        let key = a.isContacting ? "watch.attention.contacting" : "watch.attention.safe"
        let time = a.at.map(WatchText.time) ?? ""
        return String(format: lang.localized(key), a.byName, time)
    }
}

// MARK: - The section on the member page

struct MemberWatchSection: View {
    @EnvironmentObject var coordinator: AppCoordinator
    @ObservedObject private var lang = LanguageManager.shared
    let person: ProtectedPerson
    @State private var showSettings = false

    var body: some View {
        let now = Date()
        VStack(alignment: .leading, spacing: 10) {
            if let watch = person.watch, let concern = watch.concern(at: now) {
                concernCard(watch, concern)
            }
            if let trip = person.watch?.activeTrip {
                tripRow(trip, now: now)
            }
            activityRow
            Button { showSettings = true } label: {
                HStack(spacing: 8) {
                    Image(systemName: "bell.badge").foregroundStyle(WatchStyle.amber)
                    Text(lang.localized("watch.settings.open"))
                        .font(.scaled(size: 14))
                        .foregroundStyle(Color.appInk)
                    Spacer()
                    Text(settingsSummary).font(.scaled(size: 13)).foregroundStyle(.secondary)
                    Image(systemName: "chevron.right").font(.system(size: 12)).foregroundStyle(.tertiary)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("watch.settings")
            if ExploreMode.isActive {
                Button(lang.localized("watch.demo.simulate")) {
                    DemoWatchSimulation.inactive(personId: person.id)
                    Task {
                        await coordinator.fetchProtectedPersons(force: true)
                        // What the family would see: the amber alert and the lock-screen card
                        guard let p = coordinator.protectedPersons.first(where: { $0.id == person.id }) else { return }
                        let title = p.watchHeadline(lang) ?? p.user.displayName
                        coordinator.guardianAlertActivities.startDemoAlert(
                            protectedId: p.id, name: p.user.displayName, title: title,
                            body: lang.localized("watch.explain.inactiveOnline"))
                        WatchAlertCenter.shared.alert = WatchAlert(personId: p.id, personName: p.user.displayName,
                                                                   kind: .inactivity, title: title,
                                                                   body: lang.localized("watch.explain.inactiveOnline"), level: 2)
                    }
                }
                .font(.scaled(size: 13))
                .foregroundStyle(WatchStyle.amber)
            }
        }
        .padding(12)
        .background(RoundedRectangle(cornerRadius: 12).stroke(Color(.separator).opacity(0.3), lineWidth: 1))
        .sheet(isPresented: $showSettings) {
            WatchSettingsSheet(person: person).environmentObject(coordinator)
        }
    }

    private var settingsSummary: String {
        let s = person.watch?.settings ?? WatchSettings()
        guard s.enabled else { return lang.localized("watch.settings.off") }
        return String(format: lang.localized("watch.duration.hours"), s.thresholdHours)
    }

    // MARK: Concern

    private func concernCard(_ watch: GuardianWatch, _ concern: GuardianWatch.Concern) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .top, spacing: 8) {
                Image(systemName: icon(concern)).foregroundStyle(WatchStyle.amber).font(.system(size: 18, weight: .semibold))
                VStack(alignment: .leading, spacing: 3) {
                    Text(person.watchHeadline(lang) ?? "")
                        .font(.scaled(size: 16, weight: .semibold))
                        .foregroundStyle(Color.appInk)
                        .fixedSize(horizontal: false, vertical: true)
                    Text(explanation(watch, concern))
                        .font(.scaled(size: 13))
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                    if let note = person.attentionNote(lang) {
                        Text(note)
                            .font(.scaled(size: 13, weight: .medium))
                            .foregroundStyle(WatchStyle.safe)
                    }
                }
            }
            WatchAckButtons(person: person, kind: concern.ackKind)
        }
        .padding(12)
        .background(RoundedRectangle(cornerRadius: 12).fill(WatchStyle.amberBg))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("watch.concern")
    }

    private func icon(_ c: GuardianWatch.Concern) -> String {
        switch c {
        case .inactive: return "figure.stand"
        case .offline: return "iphone.slash"
        case .tripLate: return "clock.badge.exclamationmark"
        }
    }

    private func explanation(_ watch: GuardianWatch, _ c: GuardianWatch.Concern) -> String {
        switch c {
        case .inactive:
            return lang.localized(watch.offlineSince == nil ? "watch.explain.inactiveOnline" : "watch.explain.inactiveOffline")
        case .offline:
            return lang.localized("watch.explain.offline")
        case .tripLate:
            let eta = watch.activeTrip.flatMap { t in t.eta.map { WatchText.tripTime($0, t) } } ?? "—"
            return String(format: lang.localized("watch.explain.late"), eta)
        }
    }

    // MARK: Trip

    private func tripRow(_ trip: GuardianWatch.SharedTrip, now: Date) -> some View {
        let place = trip.destinationName ?? lang.localized("watch.trip.somewhere")
        let text = WatchText.tripLine(trip, place: place, now: now, lang)
        let color: Color = trip.arrivedAt != nil ? WatchStyle.safe : (trip.isLate(at: now) ? WatchStyle.amber : Color.appInk)
        return HStack(spacing: 8) {
            Image(systemName: trip.arrivedAt == nil ? "figure.walk.motion" : "flag.checkered")
                .foregroundStyle(color)
            Text(text).font(.scaled(size: 14)).foregroundStyle(color)
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
        }
        .accessibilityIdentifier("watch.trip")
    }

    // MARK: Activity

    @ViewBuilder private var activityRow: some View {
        if let watch = person.watch {
            HStack(spacing: 8) {
                let (text, ok) = activityText(watch)
                Circle().fill(ok ? WatchStyle.safe : WatchStyle.amber).frame(width: 8, height: 8)
                Text(text).font(.scaled(size: 14)).foregroundStyle(Color.appInk)
                    .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 0)
            }
            .accessibilityIdentifier("watch.activity")
        }
    }

    private func activityText(_ w: GuardianWatch) -> (String, Bool) {
        if w.inactivity?.state == .off {
            if let by = w.inactivity?.turnedOffBy, !by.isEmpty {
                return (String(format: lang.localized("watch.activity.turnedOff"), by), true)
            }
            return (lang.localized("watch.activity.off"), true)
        }
        if w.longInactive == true { return (lang.localized("watch.activity.longInactive"), false) }
        var text = lang.localized(w.activeToday == true ? "watch.activity.today" : "watch.activity.notToday")
        if let at = w.lastActiveAt {
            let detail = [WatchText.time(at), WatchText.source(w.activitySource, lang)].compactMap { $0 }.joined(separator: " · ")
            text += " · " + String(format: lang.localized("watch.activity.last"), detail)
        }
        return (text, w.activeToday != false)
    }
}

// MARK: - Call / I'll contact them / They're safe

struct WatchAckButtons: View {
    @EnvironmentObject var coordinator: AppCoordinator
    @ObservedObject private var lang = LanguageManager.shared
    let person: ProtectedPerson
    let kind: WatchAck.Kind
    var onDone: (() -> Void)? = nil
    @State private var busy: WatchAck.Action?
    @State private var failed = false

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 8) { buttons }
                VStack(spacing: 8) { buttons }
            }
            if failed {
                Text(lang.localized("watch.ack.failed")).font(.scaled(size: 13)).foregroundStyle(.red)
            }
        }
    }

    @ViewBuilder private var buttons: some View {
        if let phone = person.user.phone, !phone.isEmpty, let url = URL(string: "tel://\(phone.filter { !$0.isWhitespace })") {
            Button { ExternalURL.open(url) } label: {
                label(lang.localized("watch.ack.call"), icon: "phone.fill")
            }
            .buttonStyle(WatchButtonStyle(filled: true))
        }
        Button { send(.contacting) } label: {
            label(lang.localized("watch.ack.contacting"), icon: "person.wave.2.fill", spinning: busy == .contacting)
        }
        .buttonStyle(WatchButtonStyle(filled: false))
        .accessibilityIdentifier("watch.ack.contacting")
        Button { send(.safe) } label: {
            label(lang.localized("watch.ack.safe"), icon: "checkmark.shield.fill", spinning: busy == .safe)
        }
        .buttonStyle(WatchButtonStyle(filled: false, tint: WatchStyle.safe))
        .accessibilityIdentifier("watch.ack.safe")
    }

    private func label(_ text: String, icon: String, spinning: Bool = false) -> some View {
        HStack(spacing: 6) {
            if spinning { ProgressView().controlSize(.small) } else { Image(systemName: icon) }
            Text(text).lineLimit(1).minimumScaleFactor(0.8)
        }
        .font(.scaled(size: 15, weight: .semibold))
        .frame(maxWidth: .infinity, minHeight: 44)
    }

    private func send(_ action: WatchAck.Action) {
        guard busy == nil else { return }
        busy = action
        failed = false
        Task {
            let ok = await coordinator.acknowledgeWatch(personId: person.id, kind: kind, action: action)
            busy = nil
            failed = !ok
            if ok { onDone?() }
        }
    }
}

struct WatchButtonStyle: ButtonStyle {
    var filled: Bool
    var tint: Color = WatchStyle.amber

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .padding(.horizontal, 10)
            .foregroundStyle(filled ? Color.white : tint)
            .background(RoundedRectangle(cornerRadius: 10).fill(filled ? tint : tint.opacity(0.12)))
            .opacity(configuration.isPressed ? 0.7 : 1)
    }
}

// MARK: - Per-person settings

struct WatchSettingsSheet: View {
    @EnvironmentObject var coordinator: AppCoordinator
    @Environment(\.dismiss) private var dismiss
    @ObservedObject private var lang = LanguageManager.shared
    let person: ProtectedPerson
    @State private var settings = WatchSettings()
    @State private var saving = false
    @State private var failed = false

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    Toggle(lang.localized("watch.settings.enabled"), isOn: $settings.enabled)
                        .accessibilityIdentifier("watch.settings.enabled")
                } footer: {
                    Text(String(format: lang.localized("watch.settings.enabledFooter"), person.user.displayName))
                }
                if settings.enabled {
                    Section {
                        Picker(lang.localized("watch.settings.threshold"), selection: $settings.thresholdHours) {
                            ForEach(WatchSettings.thresholdChoices, id: \.self) { h in
                                Text(String(format: lang.localized("watch.duration.hours"), h)).tag(h)
                            }
                        }
                        Picker(lang.localized("watch.settings.askFirst"), selection: $settings.askFirstMinutes) {
                            ForEach(WatchSettings.askFirstChoices, id: \.self) { m in
                                Text(m == 0 ? lang.localized("watch.settings.askFirst.none")
                                            : String(format: lang.localized("watch.settings.askFirst.minutes"), m)).tag(m)
                            }
                        }
                    } footer: {
                        Text(String(format: lang.localized("watch.settings.thresholdFooter"), person.user.displayName))
                    }
                    Section {
                        Toggle(lang.localized("watch.settings.realOnly"), isOn: $settings.realActivityOnly)
                    } footer: {
                        Text(lang.localized("watch.settings.realOnlyFooter"))
                    }
                }
                Section {
                    Text(lang.localized("watch.settings.limits"))
                        .font(.scaled(size: 13))
                        .foregroundStyle(.secondary)
                }
                if failed {
                    Text(lang.localized("watch.settings.failed")).foregroundStyle(.red)
                }
            }
            .navigationTitle(String(format: lang.localized("watch.settings.title"), person.user.displayName))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(lang.localized("common.cancel")) { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    if saving { ProgressView() } else {
                        Button(lang.localized("common.save")) { save() }
                            .accessibilityIdentifier("watch.settings.save")
                    }
                }
            }
            .onAppear { settings = person.watch?.settings ?? WatchSettings() }
        }
    }

    private func save() {
        saving = true
        failed = false
        Task {
            let ok = await coordinator.saveWatchSettings(personId: person.id, settings)
            saving = false
            if ok { dismiss() } else { failed = true }
        }
    }
}

// MARK: - The amber alert (in the app, over everything but SOS)

struct GuardianWatchAlertSheet: View {
    @EnvironmentObject var coordinator: AppCoordinator
    @Environment(\.dismiss) private var dismiss
    @ObservedObject private var lang = LanguageManager.shared
    let alert: WatchAlert

    private var person: ProtectedPerson? { coordinator.protectedPersons.first { $0.id == alert.personId } }

    var body: some View {
        VStack(spacing: 18) {
            Spacer(minLength: 12)
            Image(systemName: alert.kind == .offline ? "iphone.slash" : "figure.stand")
                .font(.system(size: 54, weight: .semibold))
                .foregroundStyle(WatchStyle.amber)
            Text(person?.watchHeadline(lang) ?? alert.title)
                .font(.scaled(size: 24, weight: .bold))
                .multilineTextAlignment(.center)
                .foregroundStyle(Color.appInk)
            if !alert.body.isEmpty {
                Text(alert.body)
                    .font(.scaled(size: 17))
                    .multilineTextAlignment(.center)
                    .foregroundStyle(.secondary)
            }
            Text(lang.localized("watch.alert.hint"))
                .font(.scaled(size: 15))
                .multilineTextAlignment(.center)
                .foregroundStyle(.secondary)
            if let note = person?.attentionNote(lang) {
                Text(note).font(.scaled(size: 15, weight: .medium)).foregroundStyle(WatchStyle.safe)
            }
            Spacer(minLength: 0)
            if let person {
                WatchAckButtons(person: person, kind: alert.kind) { dismiss() }
            }
            Button(lang.localized("watch.alert.later")) { dismiss() }
                .font(.scaled(size: 16))
                .padding(.top, 4)
                .accessibilityIdentifier("watch.alert.later")
        }
        .padding(24)
        .frame(maxWidth: 560)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Color(red: 1, green: 0.97, blue: 0.9).ignoresSafeArea())
        .accessibilityIdentifier("watch.alert")
    }
}

// MARK: - The person: "Are you OK?"

struct InactivityCheckSheet: View {
    @EnvironmentObject var coordinator: AppCoordinator
    @Environment(\.dismiss) private var dismiss
    @ObservedObject private var lang = LanguageManager.shared
    @State private var sending = false

    var body: some View {
        VStack(spacing: 22) {
            Spacer()
            Image(systemName: "hand.wave.fill").font(.system(size: 60)).foregroundStyle(WatchStyle.amber)
            Text(lang.localized("watch.check.title"))
                .font(.scaled(size: 30, weight: .bold))
                .foregroundStyle(Color.appInk)
            Text(lang.localized("watch.check.body"))
                .font(.scaled(size: 19))
                .multilineTextAlignment(.center)
                .foregroundStyle(.secondary)
            Spacer()
            Button {
                sending = true
                Task {
                    await coordinator.answerInactivityCheck()
                    sending = false
                    dismiss()
                }
            } label: {
                HStack {
                    if sending { ProgressView().tint(.white) }
                    Text(lang.localized("watch.check.ok"))
                }
                .font(.scaled(size: 24, weight: .bold))
                .frame(maxWidth: .infinity, minHeight: 72)
                .foregroundStyle(.white)
                .background(RoundedRectangle(cornerRadius: 18).fill(WatchStyle.safe))
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("watch.check.ok")
            Button(lang.localized("watch.check.later")) { dismiss() }
                .font(.scaled(size: 17))
        }
        .padding(28)
        .frame(maxWidth: 560)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .interactiveDismissDisabled(sending)
    }
}

// MARK: - The person's settings (Settings › Check-in)

struct InactivitySettingsRows: View {
    @EnvironmentObject var coordinator: AppCoordinator
    @ObservedObject private var lang = LanguageManager.shared
    @State private var settings = PersonInactivitySettings()
    @State private var loaded = false
    @State private var failed = false
    @State private var motionAllowed = ActivityMonitor.shared.isAuthorized

    private func time(_ keyPath: WritableKeyPath<PersonInactivitySettings, String>) -> Binding<Date> {
        Binding(
            get: {
                let m = PersonInactivitySettings.minutes(settings[keyPath: keyPath]) ?? 0
                return Calendar.current.date(bySettingHour: m / 60, minute: m % 60, second: 0, of: Date()) ?? Date()
            },
            set: { date in
                let c = Calendar.current.dateComponents([.hour, .minute], from: date)
                settings[keyPath: keyPath] = PersonInactivitySettings.hhmm((c.hour ?? 0) * 60 + (c.minute ?? 0))
                save()
            }
        )
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            SettingsToggleRow(icon: "figure.stand", tint: SettingsTint.amber,
                              title: lang.localized("watch.mine.enabled"),
                              subtitle: lang.localized("watch.mine.enabledDetail"),
                              isOn: Binding(get: { settings.enabled }, set: { settings.enabled = $0; save() }))
                .disabled(!loaded)
            if settings.enabled {
                SettingsDivider()
                HStack(spacing: 12) {
                    SettingsIcon(systemName: "moon.fill", tint: SettingsTint.pro)
                    Text(lang.localized("watch.mine.sleep")).font(.scaled(size: 15))
                    Spacer()
                    DatePicker("", selection: time(\.sleepStart), displayedComponents: .hourAndMinute).labelsHidden()
                    Text("–")
                    DatePicker("", selection: time(\.sleepEnd), displayedComponents: .hourAndMinute).labelsHidden()
                }
                .padding(.vertical, 6)
                .disabled(!loaded)
            }
            SettingsDivider()
            motionRow
            SettingsDivider()
            SettingsToggleRow(icon: "eye.fill", tint: SettingsTint.blue,
                              title: lang.localized("watch.mine.share"),
                              subtitle: lang.localized("watch.mine.shareDetail"),
                              isOn: Binding(get: { settings.shareActivityDetail }, set: { settings.shareActivityDetail = $0; save() }))
                .disabled(!loaded)
            if failed {
                Text(lang.localized("watch.settings.failed")).font(.scaled(size: 13)).foregroundStyle(.red).padding(.top, 4)
            }
        }
        .task {
            if let s = await coordinator.fetchMyInactivitySettings() { settings = s }
            loaded = true
        }
    }

    /// "Activity detection: on / not allowed" (steps and motion, P1)
    @ViewBuilder private var motionRow: some View {
        if motionAllowed {
            SettingsRow(icon: "figure.walk", tint: SettingsTint.safe,
                        title: lang.localized("watch.mine.motion"),
                        value: lang.localized("watch.mine.motionOn"), chevron: false)
        } else {
            Button {
                Task {
                    if ActivityMonitor.shared.needsAuthorization {
                        motionAllowed = await ActivityMonitor.shared.requestAuthorization()
                    } else if let url = URL(string: UIApplication.openSettingsURLString) {
                        ExternalURL.open(url)
                    }
                }
            } label: {
                SettingsRow(icon: "figure.walk", tint: SettingsTint.amber,
                            title: lang.localized("watch.mine.motion"),
                            subtitle: lang.localized("watch.mine.motionOffDetail"),
                            value: lang.localized("watch.mine.motionOff"), valueColor: SettingsTint.amber)
            }
            .buttonStyle(.plain)
        }
    }

    private func save() {
        let wanted = settings
        Task {
            if let saved = await coordinator.saveMyInactivitySettings(wanted) {
                failed = false
                if settings == wanted { settings = saved }
            } else {
                failed = true
            }
        }
    }
}

// MARK: - Presenting the alerts

struct WatchAlertPresenter: ViewModifier {
    @EnvironmentObject var coordinator: AppCoordinator
    @ObservedObject private var center = WatchAlertCenter.shared

    func body(content: Content) -> some View {
        content
            .fullScreenCover(item: Binding(
                get: { coordinator.isGuardianSide && coordinator.pendingAlertPersonId == nil ? center.alert : nil },
                set: { center.alert = $0 })) { alert in
                GuardianWatchAlertSheet(alert: alert).environmentObject(coordinator)
            }
            .sheet(isPresented: Binding(
                get: { coordinator.isProtectedSide && center.askingIfOK },
                set: { center.askingIfOK = $0 })) {
                InactivityCheckSheet().environmentObject(coordinator)
            }
    }
}

extension View {
    func watchAlerts() -> some View { modifier(WatchAlertPresenter()) }
}

// MARK: - Demo: "Mom hasn't moved for 12 hours"

@MainActor
enum DemoWatchSimulation {
    static func inactive(personId: String) {
        ExploreModeController.shared.store?.simulateInactive(personId: personId)
    }
}
