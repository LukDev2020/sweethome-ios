import SwiftUI
import MapKit
import AVFoundation
import CoreImage.CIFilterBuiltins

// MARK: - Rider mode screens
//
// Home (shift, big SOS, hands-free tips, quick actions), Crew (map, members, invite
// QR, create / join), the alert a crew mate's SOS opens, bike-tampering report, and the
// rider part of the SOS screen (street to read out, "say this to 000", bleeding control,
// crew answers). Model and API: Models/Rider.swift, AppCoordinator+Rider.swift.

/// Rider colours (rider screens and the rider setup)
enum RC {
    static let ink = Color.appInk
    static let safe = Color(red: 63/255, green: 143/255, blue: 110/255)
    static let alert = Color(red: 196/255, green: 69/255, blue: 60/255)
    static let lamp = Color(red: 232/255, green: 163/255, blue: 61/255)
    static let card = Color.paper(251, 248, 241, elevated: true)
}

// MARK: - Home

struct RiderHomeView: View {
    /// Crew alerts (a mate's SOS) are polled often; the crew itself slowly, with its ETag
    static let alertsPollSeconds: Double = 20
    static let crewPollSeconds: Double = 60
    @EnvironmentObject var coordinator: AppCoordinator
    @ObservedObject private var lang = LanguageManager.shared
    @State private var showShiftStart = false
    @State private var showHandsFree = false
    @State private var showInvite = false
    @State private var confirmEnd = false
    @State private var showSettings = false
    @State private var customReport: String?
    @State private var templateForShift: ShiftTemplate?
    @Environment(\.horizontalSizeClass) private var sizeClass

    /// Every guardian lives in another country: nobody can be there in minutes
    private var needsLocalContact: Bool {
        guard let country = coordinator.currentUser?.countryCode, !country.isEmpty else { return false }
        return !coordinator.myGuardians.contains { $0.user.countryCode == country }
    }

    var body: some View {
        Group {
            if sizeClass == .regular { twoPanes } else { onePage }
        }
        .background(Color(.systemBackground))
        .task {
            // Crew alerts stay current while the home is open and the app is in front
            // (background location keeps the app alive; pushes cover that time)
            while !Task.isCancelled {
                if UIApplication.shared.applicationState == .active {
                    await coordinator.refreshCrewAlerts()
                }
                try? await Task.sleep(nanoseconds: PollInterval.nanoseconds(PollInterval.jittered(Self.alertsPollSeconds)))
            }
        }
        .task {
            // The crew (members, places, cautions) changes slowly: every ~60 s with its
            // ETag (an unchanged crew costs the server almost nothing), in front only
            while !Task.isCancelled {
                if UIApplication.shared.applicationState == .active {
                    await coordinator.refreshCrew()
                }
                try? await Task.sleep(nanoseconds: PollInterval.nanoseconds(PollInterval.jittered(Self.crewPollSeconds)))
            }
        }
        .sheet(isPresented: $showShiftStart) { ShiftStartSheet().environmentObject(coordinator) }
        .sheet(item: $templateForShift) { t in ShiftStartSheet(template: t).environmentObject(coordinator) }
        .sheet(isPresented: $showSettings) { RiderSettingsView().environmentObject(coordinator) }
        .sheet(item: Binding(get: { customReport.map(IdentifiedReport.init) }, set: { customReport = $0?.title })) { r in
            BikeReportView(customTitle: r.title).environmentObject(coordinator)
        }
        // "Start your shift?" reminder opened
        .onChange(of: coordinator.pendingShiftTemplateId, initial: true) { _, id in
            guard let id, !coordinator.isOnShift else { coordinator.pendingShiftTemplateId = nil; return }
            templateForShift = coordinator.riderSettings.templates.first { $0.id == id }
            coordinator.pendingShiftTemplateId = nil
        }
        .sheet(isPresented: $showHandsFree) { HandsFreeSheet() }
        .sheet(isPresented: $showInvite) { InviteGuardianSheet(inviterRole: .protected_).environmentObject(coordinator) }
        .confirmationDialog(lang.localized("rider.shift.endConfirm"), isPresented: $confirmEnd, titleVisibility: .visible) {
            Button(lang.localized("rider.shift.end")) { Task { await coordinator.endShift() } }
            Button(lang.localized("common.cancel"), role: .cancel) {}
        }
    }

    /// One phone screen: everything in one column
    private var onePage: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                shiftColumn
                sosBlock
                EvidenceQuickButtons()
                handsFreeRow
                // How to use: always on Home so guides can be watched again
                TutorialHelpButton(role: .rider, style: .card, tint: RC.safe)
                reportColumn
            }
            .padding(16)
        }
    }

    /// Open iPhone Duo: my shift and crew news on one side; SOS and the reports on the
    /// other, next to the thumb, so nothing urgent needs a scroll
    private var twoPanes: some View {
        FoldSplitView(dividerColor: RC.ink.opacity(0.08)) {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    shiftColumn
                    handsFreeRow
                    TutorialHelpButton(role: .rider, style: .card, tint: RC.safe)
                }
                .padding(16)
            }
        } trailing: {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    sosBlock
                    EvidenceQuickButtons()
                    reportColumn
                }
                .padding(16)
            }
        }
    }

    @ViewBuilder
    private var shiftColumn: some View {
        header
        // Overseas edition in mainland China: maps and alerts may not work
        ChinaTravelNotice(location: coordinator.locationService)
        TravelAdvisoryBanner()
        ForEach(coordinator.crewAlerts) { alert in crewAlertBanner(alert) }
        if AppCoordinator.shiftLooksForgotten(coordinator.riderShift) { forgottenShiftCard }
        shiftCard
        // After the shift: arriving home tells the family by itself. Hidden during a
        // shift so SOS stays high on the screen (it is held until the shift ends anyway)
        if coordinator.riderShift == nil {
            HomeArrivalControl(style: .card)
            // Home, a second place (the pick-up point…), the next stop, the way since
            // leaving, directions — the same map as the looked-after homes
            PlacesMapCard(style: .rider)
        } else {
            // On shift: the next stop in one line (navigate, tell the crew)
            PlacesMapCard(style: .shift)
        }
        if !coordinator.isDemo && !coordinator.riderChecklist.essentialsDone { finishSetupCard }
    }

    private var sosBlock: some View {
        VStack(spacing: 8) {
            BigSOSButton()
                .coachMark(CoachAnchor.sosButton)
            Text(lang.localized("rider.sos.hint")).font(.scaled(size: 13)).foregroundStyle(.secondary)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 4)
    }

    @ViewBuilder
    private var reportColumn: some View {
        Text(lang.localized("rider.quick")).font(.scaled(size: 13, weight: .semibold)).foregroundStyle(.secondary)
        quickAction("car.side.rear.and.collision.and.car.side.front", lang.localized("rider.crash.title"),
                    lang.localized("rider.crash.short"), RC.alert) {
            coordinator.showCrashReport = true
        }
        .accessibilityIdentifier("rider.crash.open")
        quickAction("exclamationmark.shield", lang.localized("rider.bike.title"), lang.localized("rider.bike.short"), RC.lamp) {
            coordinator.showBikeReport = true
        }
        ForEach(coordinator.riderSettings.customReports, id: \.self) { r in
            quickAction("exclamationmark.bubble", r, lang.localized("rider.report.customShort"), RC.lamp) { customReport = r }
        }
        if needsLocalContact {
            quickAction("person.2.badge.plus", lang.localized("rider.local.title"), lang.localized("rider.local.detail"), RC.safe) {
                showInvite = true
            }
        }
    }

    /// Long past its planned end: probably forgotten (the watchers were already told).
    private var forgottenShiftCard: some View {
        VStack(alignment: .leading, spacing: 10) {
            Label(lang.localized("rider.forgotten.title"), systemImage: "clock.badge.questionmark")
                .font(.scaled(size: 16, weight: .bold))
            Text(lang.localized("rider.forgotten.body"))
                .font(.scaled(size: 13)).foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
            HStack(spacing: 10) {
                Button(lang.localized("rider.shift.end")) { Task { await coordinator.endShift() } }
                    .buttonStyle(.borderedProminent).tint(RC.alert)
                Button(lang.localized("rider.forgotten.still")) { showShiftStart = true }
                    .buttonStyle(.bordered).tint(RC.safe)
            }
            .font(.scaled(size: 14, weight: .semibold))
        }
        .padding(14)
        .background(RoundedRectangle(cornerRadius: 16).fill(Color.orange.opacity(0.12)))
    }

    /// Crew, someone at home, lock-screen card: what still leaves a shift uncovered.
    private var finishSetupCard: some View {
        let c = coordinator.riderChecklist
        let missing: [(String, RiderSetupStep)] = [
            (c.crew ? nil : ("rider.setup.check.crew", RiderSetupStep.crew)),
            (c.watcher ? nil : ("rider.setup.check.watcher", RiderSetupStep.home)),
            (c.lockCard ? nil : ("rider.setup.check.lockCard", RiderSetupStep.sos)),
        ].compactMap { $0 }
        return Button { coordinator.beginRiderSetup(at: missing.first?.1 ?? .ride) } label: {
            VStack(alignment: .leading, spacing: 8) {
                HStack {
                    Text(lang.localized("rider.finish.title")).font(.scaled(size: 16, weight: .bold)).foregroundStyle(RC.ink)
                    Spacer()
                    Text(String(format: lang.localized("rider.finish.count"), c.doneCount, RiderChecklist.total))
                        .font(.scaled(size: 13)).foregroundStyle(.secondary)
                }
                ProgressView(value: Double(c.doneCount), total: Double(RiderChecklist.total)).tint(RC.safe)
                ForEach(missing, id: \.0) { item in
                    Label(lang.localized(item.0), systemImage: "circle")
                        .font(.scaled(size: 14)).foregroundStyle(RC.ink)
                }
                if !c.watcher {
                    Text(lang.localized("rider.finish.noWatcher"))
                        .font(.scaled(size: 12)).foregroundStyle(.orange)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            .padding(14)
            .background(RoundedRectangle(cornerRadius: 16).stroke(RC.safe.opacity(0.5)))
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("rider.finishSetup")
    }

    private var header: some View {
        HStack {
            VStack(alignment: .leading, spacing: 2) {
                Text(lang.localized("rider.title")).font(.scaled(size: 26, weight: .bold)).foregroundStyle(RC.ink)
                Text([coordinator.currentUser?.displayName, coordinator.currentUser?.cityName]
                    .compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · "))
                    .font(.scaled(size: 14)).foregroundStyle(.secondary)
            }
            Spacer()
            Image(systemName: coordinator.riderSettings.vehicle.symbol).font(.system(size: 28)).foregroundStyle(RC.safe)
            TutorialHelpButton(role: .rider, style: .icon, tint: RC.ink)
            Button { showSettings = true } label: {
                Image(systemName: "slider.horizontal.3").font(.system(size: 20)).foregroundStyle(RC.ink)
                    .frame(width: 40, height: 40)
            }
            .accessibilityLabel(lang.localized("rider.settings.title"))
            .accessibilityIdentifier("rider.settings.open")
        }
    }

    private func crewAlertBanner(_ alert: CrewAlert) -> some View {
        Button { coordinator.pendingCrewAlertId = alert.sosEventId } label: {
            HStack(spacing: 10) {
                Image(systemName: "exclamationmark.triangle.fill").font(.system(size: 20))
                VStack(alignment: .leading, spacing: 2) {
                    Text(String(format: lang.localized("rider.crewAlert.title"), alert.riderName))
                        .font(.scaled(size: 16, weight: .bold))
                    Text(RiderFormat.distance(alert.distanceM).map { String(format: lang.localized("rider.away"), $0) }
                         ?? lang.localized("rider.crewAlert.open"))
                        .font(.scaled(size: 13))
                }
                Spacer()
                Image(systemName: "chevron.right")
            }
            .foregroundStyle(.white)
            .padding(14)
            .background(RoundedRectangle(cornerRadius: 16).fill(RC.alert))
        }
        .buttonStyle(.plain)
    }

    private var shiftCard: some View {
        VStack(alignment: .leading, spacing: 10) {
            if let shift = coordinator.riderShift {
                HStack {
                    Circle().fill(RC.safe).frame(width: 10, height: 10)
                    Text(lang.localized("rider.shift.on")).font(.scaled(size: 17, weight: .semibold))
                    Text(shift.startedAt, style: .timer).font(.scaled(size: 17, weight: .semibold)).monospacedDigit()
                    Spacer()
                    Button(lang.localized("rider.shift.end")) { confirmEnd = true }
                        .font(.scaled(size: 14, weight: .semibold)).foregroundStyle(RC.alert)
                }
                let names = coordinator.watcherNames(shift.watcherIds ?? [])
                if !names.isEmpty {
                    Label(String(format: lang.localized("rider.watch.by"), names.joined(separator: ", ")), systemImage: "eye.fill")
                        .font(.scaled(size: 14, weight: .semibold)).foregroundStyle(RC.safe)
                }
                Label(String(format: lang.localized("rider.shift.sharing"), coordinator.crew?.members.count ?? 0 > 0
                             ? max(0, (coordinator.crew?.members.count ?? 1) - 1) : 0),
                      systemImage: "location.fill")
                    .font(.scaled(size: 13)).foregroundStyle(.secondary)
                if let end = shift.plannedEnd {
                    Label(String(format: lang.localized("rider.shift.check"), end.formatted(date: .omitted, time: .shortened)),
                          systemImage: "clock.badge.checkmark")
                        .font(.scaled(size: 13)).foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
            } else {
                HStack {
                    Circle().fill(.gray).frame(width: 10, height: 10)
                    Text(lang.localized("rider.shift.off")).font(.scaled(size: 17, weight: .semibold))
                    Spacer()
                }
                Button { showShiftStart = true } label: {
                    Label(lang.localized("rider.shift.start"), systemImage: "play.fill")
                        .font(.scaled(size: 16, weight: .semibold)).foregroundStyle(.white)
                        .frame(maxWidth: .infinity, minHeight: 48)
                        .background(RoundedRectangle(cornerRadius: 14).fill(RC.safe))
                }
                .buttonStyle(.plain)
                if !coordinator.riderSettings.templates.isEmpty {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 8) {
                            ForEach(coordinator.riderSettings.templates) { t in
                                Button { templateForShift = t } label: {
                                    VStack(alignment: .leading, spacing: 1) {
                                        Text(t.name).font(.scaled(size: 13, weight: .semibold))
                                        Text(t.timeRange).font(.scaled(size: 11)).foregroundStyle(.secondary)
                                    }
                                    .padding(.horizontal, 12).padding(.vertical, 8)
                                    .background(Capsule().fill(Color(.secondarySystemBackground)))
                                }
                                .buttonStyle(.plain)
                            }
                        }
                    }
                }
                Text(lang.localized("rider.shift.why")).font(.scaled(size: 12)).foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .padding(14)
        .background(RoundedRectangle(cornerRadius: 16).fill(RC.card))
    }

    private var handsFreeRow: some View {
        Button { showHandsFree = true } label: {
            HStack(spacing: 8) {
                chip("button.horizontal.top.press", lang.localized("rider.handsfree.action"))
                chip("antenna.radiowaves.left.and.right", lang.localized("rider.handsfree.handlebar"))
                chip("waveform", lang.localized("rider.handsfree.siri"))
            }
        }
        .buttonStyle(.plain)
    }

    private func chip(_ icon: String, _ label: String) -> some View {
        VStack(spacing: 4) {
            Image(systemName: icon).font(.system(size: 18)).foregroundStyle(RC.ink)
            Text(label).font(.scaled(size: 11)).foregroundStyle(.secondary).lineLimit(1).minimumScaleFactor(0.7)
        }
        .frame(maxWidth: .infinity, minHeight: 56)
        .background(RoundedRectangle(cornerRadius: 12).stroke(Color(.separator)))
    }

    private func quickAction(_ icon: String, _ title: String, _ detail: String, _ color: Color, _ tap: @escaping () -> Void) -> some View {
        Button(action: tap) {
            HStack(spacing: 12) {
                Image(systemName: icon).font(.system(size: 20)).foregroundStyle(color).frame(width: 28)
                VStack(alignment: .leading, spacing: 2) {
                    Text(title).font(.scaled(size: 15, weight: .semibold)).foregroundStyle(RC.ink)
                    Text(detail).font(.scaled(size: 12)).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                }
                Spacer()
                Image(systemName: "chevron.right").foregroundStyle(.tertiary)
            }
            .padding(12)
            .background(RoundedRectangle(cornerRadius: 14).fill(Color(.secondarySystemBackground)))
        }
        .buttonStyle(.plain)
    }
}

// MARK: - Start shift

struct ShiftStartSheet: View {
    @EnvironmentObject var coordinator: AppCoordinator
    @ObservedObject private var lang = LanguageManager.shared
    @Environment(\.dismiss) private var dismiss
    /// Started from a saved shift: its end time and watchers
    var template: ShiftTemplate? = nil
    @State private var savedAsTemplate = false
    @State private var hasEnd = true
    @State private var end = Calendar.current.date(byAdding: .hour, value: 4, to: Date()) ?? Date()
    /// Starts with last shift's watchers
    @State private var watchers: Set<String> = []
    @State private var showInviteFamily = false
    @State private var showCrewTab = false

    private var colleagues: [CrewMember] {
        (coordinator.crew?.members ?? []).filter { $0.id != coordinator.currentUser?.id }
    }
    private var family: [Guardian] { coordinator.myGuardians }
    private var hasColleague: Bool { colleagues.contains { watchers.contains($0.id) } }
    private var hasFamily: Bool { family.contains { watchers.contains($0.user.id) } }
    /// At least one colleague and one family member (where there is one to choose)
    private var canStart: Bool {
        (hasColleague || colleagues.isEmpty) && (hasFamily || family.isEmpty) && !watchers.isEmpty
    }

    var body: some View {
        NavigationStack {
            Form {
                // Who watches this shift
                Section {
                    if colleagues.isEmpty {
                        // A crew of one (just started) is not "no crew": invite riders to it
                        Label(lang.localized(coordinator.crew == nil ? "rider.watch.noCrew" : "rider.watch.noMates"), systemImage: "person.3")
                            .font(.scaled(size: 14)).foregroundStyle(.secondary)
                    }
                    ForEach(colleagues) { m in
                        watcherRow(id: m.id, name: m.name, initial: m.initial,
                                   detail: lang.localized(m.onShift ? "rider.shift.on" : "rider.shift.off"), color: RC.safe)
                    }
                } header: {
                    Text(lang.localized("rider.watch.colleagues"))
                } footer: {
                    if !colleagues.isEmpty && !hasColleague {
                        Text(lang.localized("rider.watch.needColleague")).foregroundStyle(RC.alert)
                    }
                }
                Section {
                    ForEach(family) { g in
                        watcherRow(id: g.user.id, name: g.user.displayName, initial: g.user.avatarInitial,
                                   detail: g.user.cityName, color: RC.lamp)
                    }
                    Button { showInviteFamily = true } label: {
                        Label(lang.localized("rider.watch.addFamily"), systemImage: "person.badge.plus")
                    }
                } header: {
                    Text(lang.localized("rider.watch.family"))
                } footer: {
                    if !family.isEmpty && !hasFamily {
                        Text(lang.localized("rider.watch.needFamily")).foregroundStyle(RC.alert)
                    } else {
                        Text(lang.localized("rider.watch.footer"))
                    }
                }
                Section {
                    Toggle(lang.localized("rider.shift.plannedEnd"), isOn: $hasEnd).tint(RC.safe)
                    if hasEnd {
                        DatePicker(lang.localized("rider.shift.endsAt"), selection: $end, in: Date()..., displayedComponents: .hourAndMinute)
                    }
                } footer: {
                    Text(lang.localized(hasEnd ? "rider.shift.endFooter" : "rider.shift.noEndFooter"))
                }
                Section {
                    Button {
                        let c = Calendar.current.dateComponents([.hour, .minute], from: Date())
                        let e = Calendar.current.dateComponents([.hour, .minute], from: end)
                        let t = ShiftTemplate(name: String(format: lang.localized("rider.template.defaultName"),
                                                           Date().formatted(date: .omitted, time: .shortened)),
                                              startHour: c.hour ?? 0, startMinute: c.minute ?? 0,
                                              endHour: hasEnd ? (e.hour ?? 0) : ((c.hour ?? 0) + 4) % 24, endMinute: hasEnd ? (e.minute ?? 0) : (c.minute ?? 0),
                                              weekdays: [], watcherIds: Array(watchers), remind: false)
                        coordinator.updateRiderSettings { $0.templates.append(t) }
                        savedAsTemplate = true
                    } label: {
                        Label(lang.localized(savedAsTemplate ? "rider.template.saved" : "rider.template.saveThis"),
                              systemImage: savedAsTemplate ? "checkmark" : "square.and.arrow.down")
                    }
                    .disabled(savedAsTemplate || template != nil || coordinator.riderSettings.templates.count >= RiderSettings.maxTemplates)
                }
                Section {
                    Label(lang.localized("rider.shift.shares"), systemImage: "location.fill")
                    Label(lang.localized("rider.shift.cardNote"), systemImage: "lock.rectangle.stack")
                }
                .font(.scaled(size: 14))
            }
            .navigationTitle(lang.localized("rider.shift.start"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button(lang.localized("common.cancel")) { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button(lang.localized("rider.shift.go")) {
                        let plannedEnd = hasEnd ? (end < Date() ? end.addingTimeInterval(86400) : end) : nil
                        Task { await coordinator.startShift(plannedEnd: plannedEnd, watcherIds: Array(watchers)) }
                        dismiss()
                    }
                    .bold()
                    .disabled(!canStart)
                }
            }
        }
        .presentationDetents([.large])
        .onAppear {
            if let template {
                end = template.plannedEnd()
                hasEnd = true
                let known = Set(colleagues.map(\.id) + family.map(\.user.id))
                let chosen = Set(template.watcherIds).intersection(known)
                if !chosen.isEmpty { watchers = chosen; return }
            }
            let last = Set(coordinator.crew?.myWatcherIds ?? [])
            // Last time's watchers; otherwise the nearest colleague and the on-duty family member
            watchers = last.isEmpty
                ? Set([colleagues.filter(\.onShift).min { ($0.distanceM ?? .max) < ($1.distanceM ?? .max) }?.id,
                       (family.first(where: \.isOnDuty) ?? family.first)?.user.id].compactMap { $0 })
                : last
        }
        .sheet(isPresented: $showInviteFamily) { InviteGuardianSheet(inviterRole: .protected_).environmentObject(coordinator) }
    }

    private func watcherRow(id: String, name: String, initial: String, detail: String, color: Color) -> some View {
        Button {
            if watchers.contains(id) { watchers.remove(id) } else { watchers.insert(id) }
        } label: {
            HStack(spacing: 10) {
                Text(initial).font(.system(size: 13, weight: .bold)).foregroundStyle(.white)
                    .frame(width: 30, height: 30).background(Circle().fill(color))
                VStack(alignment: .leading, spacing: 1) {
                    Text(name).font(.scaled(size: 15)).foregroundStyle(.primary)
                    if !detail.isEmpty { Text(detail).font(.scaled(size: 12)).foregroundStyle(.secondary) }
                }
                Spacer()
                Image(systemName: watchers.contains(id) ? "checkmark.circle.fill" : "circle")
                    .font(.system(size: 22)).foregroundStyle(watchers.contains(id) ? RC.safe : Color(.tertiaryLabel))
            }
        }
        .buttonStyle(.plain)
    }
}

// MARK: - Hands-free SOS help

struct HandsFreeSheet: View {
    @ObservedObject private var lang = LanguageManager.shared
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            List {
                tip("button.horizontal.top.press", "rider.handsfree.action", "rider.handsfree.action.how")
                tip("antenna.radiowaves.left.and.right", "rider.handsfree.handlebar", "rider.handsfree.handlebar.how")
                tip("waveform", "rider.handsfree.siri", "rider.handsfree.siri.how")
                tip("cross.case", "rider.handsfree.medicalId", "rider.handsfree.medicalId.how")
            }
            .navigationTitle(lang.localized("rider.handsfree.title"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button(lang.localized("common.done")) { dismiss() } } }
        }
    }

    private func tip(_ icon: String, _ title: String, _ how: String) -> some View {
        HStack(alignment: .top, spacing: 12) {
            Image(systemName: icon).font(.system(size: 20)).foregroundStyle(RC.safe).frame(width: 28)
            VStack(alignment: .leading, spacing: 4) {
                Text(lang.localized(title)).font(.scaled(size: 15, weight: .semibold))
                Text(lang.localized(how)).font(.scaled(size: 13)).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            }
        }
        .padding(.vertical, 4)
    }
}

// MARK: - Crew

struct CrewView: View {
    @EnvironmentObject var coordinator: AppCoordinator
    @ObservedObject private var lang = LanguageManager.shared
    @State private var newName = ""
    @State private var code = ""
    @State private var error: String?
    @State private var busy = false
    @State private var showInvite = false
    @State private var confirmLeave = false
    @Environment(\.horizontalSizeClass) private var sizeClass
    /// The SOS button from the tab container: under the list only, so the map runs to the bottom
    @Environment(\.tabBottomAccessory) private var sosAccessory
    @State private var reportTarget: ReportTarget?
    @State private var blockTarget: BlockTarget?
    @ObservedObject private var moderation = ContentModeration.shared

    private var myId: String? { coordinator.currentUser?.id }

    var body: some View {
        Group {
            // Open iPhone Duo with a crew: the crew map fills one side, the rest beside it
            if sizeClass == .regular, let crew = coordinator.crew {
                FoldSplitView(dividerColor: RC.ink.opacity(0.08)) {
                    CrewMapView(crew: crew, myId: coordinator.currentUser?.id ?? "",
                                // Without people this account blocked and notes it reported or hid
                                members: moderation.visibleMembers(crew.members, owner: myId),
                                cautions: moderation.visibleCautions(crew.cautions, owner: myId))
                        // The tab's SOS clearance belongs to the list, not the map
                        .contentMargins(.bottom, 0, for: .scrollContent)
                        .ignoresSafeArea(.container, edges: .bottom)
                } trailing: {
                    ScrollView { crewColumn(showMap: false).padding(16) }
                        .safeAreaInset(edge: .bottom, spacing: 0) { TabAccessoryStrip(accessory: sosAccessory) }
                }
            } else {
                ScrollView { crewColumn(showMap: true).padding(16) }
                    .safeAreaInset(edge: .bottom, spacing: 0) { TabAccessoryStrip(accessory: sosAccessory) }
            }
        }
        .background(Color(.systemBackground))
        .task {
            // Shared with the rider home's polls (a fresh answer isn't asked for again)
            async let crew: Void = coordinator.refreshCrew()
            async let alerts: Void = coordinator.refreshCrewAlerts()
            _ = await (crew, alerts)
        }
        .refreshable {
            async let crew: Void = coordinator.refreshCrew(force: true)
            async let alerts: Void = coordinator.refreshCrewAlerts(force: true)
            _ = await (crew, alerts)
        }
        .sheet(isPresented: $showInvite) {
            if let crew = coordinator.crew { CrewInviteSheet(crew: crew) }
        }
        .confirmationDialog(lang.localized("rider.crew.leaveConfirm"), isPresented: $confirmLeave, titleVisibility: .visible) {
            Button(lang.localized("rider.crew.leave"), role: .destructive) {
                Task { try? await coordinator.leaveCrew() }
            }
        }
        .contentModerationFlow(report: $reportTarget, block: $blockTarget)
    }

    private func crewColumn(showMap: Bool) -> some View {
        VStack(alignment: .leading, spacing: 14) {
            Text(lang.localized("rider.tab.crew")).font(.scaled(size: 26, weight: .bold)).foregroundStyle(RC.ink)
            ForEach(coordinator.crewAlerts) { alert in
                Button { coordinator.pendingCrewAlertId = alert.sosEventId } label: {
                    Label(String(format: lang.localized("rider.crewAlert.title"), alert.riderName), systemImage: "exclamationmark.triangle.fill")
                        .font(.scaled(size: 16, weight: .bold)).foregroundStyle(.white)
                        .frame(maxWidth: .infinity, alignment: .leading).padding(14)
                        .background(RoundedRectangle(cornerRadius: 14).fill(RC.alert))
                }
                .buttonStyle(.plain)
            }
            // Crew mates on their way somewhere (they chose "tell my crew")
            if !coordinator.crewDeparts.isEmpty {
                VStack(alignment: .leading, spacing: 8) {
                    ForEach(coordinator.crewDeparts) { d in
                        Label(departText(d), systemImage: "figure.outdoor.cycle")
                            .font(.scaled(size: 15))
                            .foregroundStyle(RC.ink)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                }
                .padding(14)
                .background(RoundedRectangle(cornerRadius: 16).fill(RC.card))
                .accessibilityIdentifier("rider.crew.departs")
            }
            // Hospital, police, pharmacy, gas near me — with or without a crew
            NearbyPlaceButtons()
                .padding(14)
                .background(RoundedRectangle(cornerRadius: 16).fill(RC.card))
            if let crew = coordinator.crew { crewContent(crew, showMap: showMap) } else { noCrew }
            if let error { Text(error).font(.scaled(size: 13)).foregroundStyle(RC.alert) }
        }
    }

    private func departText(_ d: CrewDepart) -> String {
        let place = d.destinationName ?? lang.localized("watch.trip.somewhere")
        if let eta = d.eta {
            return String(format: lang.localized("rider.crew.departEta"), d.riderName, place, WatchText.time(eta))
        }
        return String(format: lang.localized("rider.crew.depart"), d.riderName, place)
    }

    // MARK: No crew yet

    private var noCrew: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text(lang.localized("rider.crew.why")).font(.scaled(size: 14)).foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
            card {
                Text(lang.localized("rider.crew.create")).font(.scaled(size: 17, weight: .semibold))
                TextField(lang.localized("rider.crew.namePlaceholder"), text: $newName)
                    .textFieldStyle(.roundedBorder)
                primary(lang.localized("rider.crew.createButton"), disabled: newName.trimmingCharacters(in: .whitespaces).isEmpty) {
                    await run { try await coordinator.createCrew(name: newName) }
                }
            }
            card {
                Text(lang.localized("rider.crew.join")).font(.scaled(size: 17, weight: .semibold))
                TextField(lang.localized("rider.crew.codePlaceholder"), text: $code)
                    .textFieldStyle(.roundedBorder)
                    .textInputAutocapitalization(.characters)
                    .autocorrectionDisabled()
                primary(lang.localized("rider.crew.joinButton"), disabled: code.trimmingCharacters(in: .whitespaces).count < 6) {
                    await run { try await coordinator.joinCrew(code: code) }
                }
            }
        }
    }

    // MARK: In a crew

    @ViewBuilder
    private func crewContent(_ crew: Crew, showMap: Bool) -> some View {
        // Without people this account blocked and notes it reported or hid
        let members = moderation.visibleMembers(crew.members, owner: myId)
        let cautions = moderation.visibleCautions(crew.cautions, owner: myId)
        HStack {
            VStack(alignment: .leading, spacing: 2) {
                Text(crew.name).font(.scaled(size: 18, weight: .semibold))
                Text(String(format: lang.localized("rider.crew.count"), crew.members.count, crew.members.filter(\.onShift).count))
                    .font(.scaled(size: 13)).foregroundStyle(.secondary)
            }
            Spacer()
            Button { showInvite = true } label: {
                Label(lang.localized("rider.crew.invite"), systemImage: "qrcode")
                    .font(.scaled(size: 14, weight: .semibold))
                    .padding(.horizontal, 12).padding(.vertical, 8)
                    .background(Capsule().fill(RC.safe)).foregroundStyle(.white)
            }
            .buttonStyle(.plain)
        }
        if showMap {
            CrewMapView(crew: crew, myId: coordinator.currentUser?.id ?? "", members: members, cautions: cautions)
                .frame(height: 260)
                .clipShape(RoundedRectangle(cornerRadius: 16))
        }
        if !cautions.isEmpty {
            Label(String(format: lang.localized("rider.crew.cautions"), cautions.count), systemImage: "exclamationmark.triangle.fill")
                .font(.scaled(size: 13)).foregroundStyle(RC.lamp)
            VStack(spacing: 0) {
                ForEach(cautions) { caution in
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Image(systemName: "exclamationmark.triangle.fill").font(.scaled(size: 12)).foregroundStyle(RC.lamp)
                        Text(caution.note).font(.scaled(size: 14)).foregroundStyle(RC.ink)
                            .fixedSize(horizontal: false, vertical: true)
                        Spacer(minLength: 4)
                        ModerationMenu(
                            target: ReportTarget(kind: .crewCaution, contentId: caution.id, authorId: nil,
                                                 authorName: nil, excerpt: caution.note),
                            blockTarget: nil, report: $reportTarget, block: $blockTarget,
                            hideTitleKey: "moderation.hide",
                            onHide: {
                                moderation.hide(ReportTarget(kind: .crewCaution, contentId: caution.id, authorId: nil,
                                                             authorName: nil, excerpt: caution.note), owner: myId)
                            })
                    }
                    .padding(.vertical, 6)
                    Divider()
                }
            }
        }
        VStack(spacing: 0) {
            ForEach(members) { member in
                HStack(spacing: 10) {
                    Text(member.initial).font(.system(size: 14, weight: .bold)).foregroundStyle(.white)
                        .frame(width: 32, height: 32).background(Circle().fill(member.onShift ? RC.safe : .gray))
                    VStack(alignment: .leading, spacing: 1) {
                        Text(member.id == coordinator.currentUser?.id ? String(format: lang.localized("rider.crew.you"), member.name) : member.name)
                            .font(.scaled(size: 15, weight: .semibold))
                        Text(lang.localized(member.onShift ? "rider.shift.on" : "rider.shift.off"))
                            .font(.scaled(size: 12)).foregroundStyle(member.onShift ? RC.safe : .secondary)
                    }
                    Spacer()
                    VStack(alignment: .trailing, spacing: 4) {
                        if let d = RiderFormat.distance(member.distanceM) {
                            Text(d).font(.scaled(size: 13)).foregroundStyle(.secondary)
                        }
                        watchBadge(member)
                    }
                    if member.id != myId {
                        ModerationMenu(
                            target: ReportTarget(kind: .crewMember, contentId: member.id, authorId: member.id,
                                                 authorName: member.name, excerpt: "\(member.name) — \(crew.name) (\(crew.id))"),
                            blockTarget: BlockTarget(userId: member.id, name: member.name),
                            report: $reportTarget, block: $blockTarget)
                    }
                }
                .padding(.vertical, 8)
                Divider()
            }
        }
        BlockedPeopleRow(owner: myId, hiddenKinds: [.crewCaution])
        if coordinator.isDemo {
            // Demo only: see what a crew mate's SOS looks like on your phone
            Button { coordinator.demoCrewSOS() } label: {
                Label(lang.localized("rider.crew.practice"), systemImage: "play.circle")
                    .font(.scaled(size: 15, weight: .semibold)).foregroundStyle(RC.alert)
                    .frame(maxWidth: .infinity, minHeight: 44)
                    .background(RoundedRectangle(cornerRadius: 12).stroke(RC.alert))
            }
            .buttonStyle(.plain)
        }
        Button(lang.localized("rider.crew.leave"), role: .destructive) { confirmLeave = true }
            .font(.scaled(size: 14))
            .frame(maxWidth: .infinity)
            .padding(.top, 6)
    }

    /// "Watches you" / "You watch" / both, and "Watch back" when only they watch you
    @ViewBuilder
    private func watchBadge(_ member: CrewMember) -> some View {
        let watchesMe = member.watchesMe == true
        let iWatch = member.iWatch == true
        if watchesMe && iWatch {
            badge("arrow.left.arrow.right", lang.localized("rider.watch.each"), RC.safe)
        } else if iWatch {
            badge("eye", lang.localized("rider.watch.youWatch"), .secondary)
        } else if watchesMe {
            HStack(spacing: 6) {
                badge("eye.fill", lang.localized("rider.watch.watchesYou"), RC.safe)
                Button {
                    Task { await run { try await coordinator.watchBack(member) } }
                } label: {
                    Text(lang.localized("rider.watch.back"))
                        .font(.scaled(size: 12, weight: .semibold)).foregroundStyle(.white)
                        .padding(.horizontal, 8).padding(.vertical, 4)
                        .background(Capsule().fill(RC.safe))
                }
                .buttonStyle(.plain)
            }
        }
    }

    private func badge(_ icon: String, _ text: String, _ color: Color) -> some View {
        Label(text, systemImage: icon).font(.scaled(size: 11, weight: .medium)).foregroundStyle(color).lineLimit(1)
    }

    // MARK: Helpers

    private func card<C: View>(@ViewBuilder _ content: () -> C) -> some View {
        VStack(alignment: .leading, spacing: 10, content: content)
            .padding(14)
            .background(RoundedRectangle(cornerRadius: 16).fill(RC.card))
    }

    private func primary(_ title: String, disabled: Bool, action: @escaping () async -> Void) -> some View {
        Button { Task { await action() } } label: {
            Group {
                if busy { ProgressView().tint(.white) } else { Text(title) }
            }
            .font(.scaled(size: 15, weight: .semibold)).foregroundStyle(.white)
            .frame(maxWidth: .infinity, minHeight: 44)
            .background(RoundedRectangle(cornerRadius: 12).fill(disabled ? Color.gray.opacity(0.4) : RC.safe))
        }
        .buttonStyle(.plain)
        .disabled(disabled || busy)
    }

    private func run(_ work: () async throws -> Void) async {
        busy = true
        error = nil
        do { try await work() } catch {
            self.error = (error as? APIError).map { e -> String in
                switch e {
                case .notFound: return lang.localized("rider.crew.badCode")
                case .conflict: return lang.localized("rider.crew.conflict")
                default: return lang.localized("rider.crew.failed")
                }
            } ?? lang.localized("rider.crew.failed")
        }
        busy = false
    }
}

/// Crew mates on shift, caution spots, me.
struct CrewMapView: View {
    let crew: Crew
    let myId: String
    /// What to show (the crew without blocked people and hidden notes)
    var members: [CrewMember]? = nil
    var cautions: [CrewCaution]? = nil
    @State private var position: MapCameraPosition = .automatic

    var body: some View {
        Map(position: $position) {
            ForEach(members ?? crew.members) { m in
                if let c = m.coordinate {
                    Annotation(m.name, coordinate: c) {
                        Text(m.initial).font(.system(size: 13, weight: .bold)).foregroundStyle(.white)
                            .frame(width: 30, height: 30)
                            .background(Circle().fill(m.id == myId ? Color.blue : RC.safe))
                            .overlay(Circle().stroke(.white, lineWidth: 2))
                    }
                }
            }
            ForEach(cautions ?? crew.cautions) { c in
                Annotation(c.note, coordinate: c.coordinate) {
                    Image(systemName: "exclamationmark.triangle.fill").font(.system(size: 18))
                        .foregroundStyle(RC.lamp).padding(4).background(Circle().fill(.white))
                }
            }
        }
        .mapStyle(.standard(pointsOfInterest: .excludingAll))
    }
}

struct CrewInviteSheet: View {
    let crew: Crew
    @ObservedObject private var lang = LanguageManager.shared
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            VStack(spacing: 18) {
                Text(lang.localized("rider.crew.inviteHow")).font(.scaled(size: 15)).foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
                if let qr = Self.qr(crew.inviteURL.absoluteString) {
                    Image(uiImage: qr).interpolation(.none).resizable().scaledToFit().frame(width: 220, height: 220)
                }
                Text(crew.inviteCode).font(.system(size: 34, weight: .bold, design: .monospaced)).kerning(4)
                ShareLink(item: String(format: lang.localized("rider.crew.shareText"), crew.name, crew.inviteCode, crew.inviteURL.absoluteString)) {
                    Label(lang.localized("rider.crew.share"), systemImage: "square.and.arrow.up")
                        .font(.scaled(size: 16, weight: .semibold)).foregroundStyle(.white)
                        .frame(maxWidth: .infinity, minHeight: 48)
                        .background(RoundedRectangle(cornerRadius: 14).fill(RC.safe))
                }
                Spacer()
            }
            .padding(24)
            .navigationTitle(crew.name)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button(lang.localized("common.done")) { dismiss() } } }
        }
    }

    static func qr(_ text: String) -> UIImage? {
        let filter = CIFilter.qrCodeGenerator()
        filter.message = Data(text.utf8)
        guard let image = filter.outputImage?.transformed(by: CGAffineTransform(scaleX: 10, y: 10)),
              let cg = CIContext().createCGImage(image, from: image.extent) else { return nil }
        return UIImage(cgImage: cg)
    }
}

/// Opened from a crew QR code / link: confirm joining.
struct CrewJoinSheet: View {
    @EnvironmentObject var coordinator: AppCoordinator
    @ObservedObject private var lang = LanguageManager.shared
    @Environment(\.dismiss) private var dismiss
    @State var initialCode: String
    @State private var error: String?

    var body: some View {
        NavigationStack {
            VStack(spacing: 16) {
                Image(systemName: "person.3.fill").font(.system(size: 40)).foregroundStyle(RC.safe)
                Text(lang.localized("rider.crew.joinTitle")).font(.scaled(size: 20, weight: .bold))
                Text(initialCode).font(.system(size: 30, weight: .bold, design: .monospaced)).kerning(4)
                Text(lang.localized("rider.crew.joinNote")).font(.scaled(size: 14)).foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
                Button {
                    Task {
                        do {
                            try await coordinator.joinCrew(code: initialCode)
                            dismiss()
                        } catch { self.error = lang.localized("rider.crew.badCode") }
                    }
                } label: {
                    Text(lang.localized("rider.crew.joinButton")).font(.scaled(size: 16, weight: .semibold)).foregroundStyle(.white)
                        .frame(maxWidth: .infinity, minHeight: 48)
                        .background(RoundedRectangle(cornerRadius: 14).fill(RC.safe))
                }
                .buttonStyle(.plain)
                if let error { Text(error).foregroundStyle(RC.alert).font(.scaled(size: 13)) }
                Spacer()
            }
            .padding(24)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button(lang.localized("common.cancel")) { dismiss() } } }
        }
        .presentationDetents([.medium])
    }
}

// MARK: - A crew mate's SOS

struct CrewAlertView: View {
    @EnvironmentObject var coordinator: AppCoordinator
    @ObservedObject private var lang = LanguageManager.shared
    @Environment(\.dismiss) private var dismiss
    let sosEventId: String
    @State private var route: MKRoute?
    @State private var camera: MapCameraPosition = .automatic
    @State private var sending = false

    private var alert: CrewAlert? { coordinator.crewAlerts.first { $0.sosEventId == sosEventId } }
    private var me: CLLocationCoordinate2D? { coordinator.locationManager.bestAvailableLocation?.coordinate }

    var body: some View {
        NavigationStack {
            ScrollView {
                if let alert { content(alert) } else { ended }
            }
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button(lang.localized("common.close")) { dismiss() } } }
        }
        .task {
            // Answers and the rider's position keep coming in (while the app is in front)
            while !Task.isCancelled {
                if UIApplication.shared.applicationState == .active {
                    await coordinator.refreshCrewAlerts()
                    if route == nil, let target = alert?.coordinate { await loadRoute(to: target) }
                }
                try? await Task.sleep(nanoseconds: PollInterval.nanoseconds(PollInterval.jittered(10)))
            }
        }
    }

    private var ended: some View {
        VStack(spacing: 12) {
            Image(systemName: "checkmark.shield.fill").font(.system(size: 44)).foregroundStyle(RC.safe)
            Text(lang.localized("rider.crewAlert.ended")).font(.scaled(size: 18, weight: .semibold))
        }
        .frame(maxWidth: .infinity)
        .padding(.top, 80)
    }

    @ViewBuilder
    private func content(_ alert: CrewAlert) -> some View {
        VStack(alignment: .leading, spacing: 14) {
            Text(String(format: lang.localized("rider.crewAlert.title"), alert.riderName))
                .font(.scaled(size: 26, weight: .bold)).foregroundStyle(RC.alert)
            if let d = RiderFormat.distance(alert.distanceM) {
                Label(route.map { String(format: lang.localized("rider.crewAlert.walk"), d, max(1, Int($0.expectedTravelTime / 60))) }
                      ?? String(format: lang.localized("rider.away"), d), systemImage: "figure.walk")
                    .font(.scaled(size: 15))
            }
            Map(position: $camera) {
                if let c = alert.coordinate {
                    Annotation(alert.riderName, coordinate: c) {
                        Circle().fill(RC.alert).frame(width: 20, height: 20).overlay(Circle().stroke(.white, lineWidth: 2))
                    }
                }
                if let route { MapPolyline(route.polyline).stroke(RC.safe, lineWidth: 5) }
                if !coordinator.isDemo { UserAnnotation() }
                if coordinator.isDemo, let me {
                    Annotation("", coordinate: me) { Circle().fill(.blue).frame(width: 14, height: 14).overlay(Circle().stroke(.white, lineWidth: 2)) }
                }
            }
            .frame(height: 220)
            .clipShape(RoundedRectangle(cornerRadius: 16))

            Button {
                if let url = URL(string: "tel:\(coordinator.localEmergencyNumber)") { ExternalURL.open(url) }
            } label: {
                Label(String(format: lang.localized("rider.crewAlert.callFirst"), coordinator.localEmergencyNumber), systemImage: "phone.fill")
                    .font(.scaled(size: 18, weight: .bold)).foregroundStyle(.white)
                    .frame(maxWidth: .infinity, minHeight: 54)
                    .background(RoundedRectangle(cornerRadius: 14).fill(RC.alert))
            }
            .buttonStyle(.plain)

            HStack(spacing: 8) {
                answer(alert, going: true)
                answer(alert, going: false)
            }
            if let target = alert.coordinate {
                Button {
                    let item = MKMapItem(placemark: MKPlacemark(coordinate: target))
                    item.name = alert.riderName
                    item.openInMaps(launchOptions: [MKLaunchOptionsDirectionsModeKey: MKLaunchOptionsDirectionsModeWalking])
                } label: {
                    Label(lang.localized("sosmode.route.navigate"), systemImage: "location.north.line.fill")
                        .font(.scaled(size: 15, weight: .semibold))
                        .frame(maxWidth: .infinity, minHeight: 44)
                }
            }
            Label(lang.localized("rider.crewAlert.safety"), systemImage: "info.circle")
                .font(.scaled(size: 13)).foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
            if !alert.responses.isEmpty {
                VStack(alignment: .leading, spacing: 6) {
                    Text(lang.localized("rider.crew.answers")).font(.scaled(size: 12, weight: .bold)).foregroundStyle(.secondary)
                    ForEach(alert.responses) { r in
                        Text("\(r.name) · \(lang.localized(r.isGoing ? "rider.answer.going" : "rider.answer.cant"))")
                            .font(.scaled(size: 14)).foregroundStyle(r.isGoing ? RC.safe : .secondary)
                    }
                }
            }
        }
        .padding(16)
    }

    private func answer(_ alert: CrewAlert, going: Bool) -> some View {
        let chosen = alert.myResponse == (going ? "going" : "cant_help")
        let color = going ? RC.safe : Color.gray
        return Button {
            sending = true
            Task {
                try? await coordinator.respondToCrewAlert(alert, going: going)
                sending = false
            }
        } label: {
            Label(lang.localized(going ? "rider.answer.goingButton" : "rider.answer.cantButton"),
                  systemImage: chosen ? "checkmark.circle.fill" : (going ? "figure.run" : "xmark"))
                .font(.scaled(size: 16, weight: .semibold))
                .foregroundStyle(chosen ? .white : color)
                .frame(maxWidth: .infinity, minHeight: 48)
                .background(RoundedRectangle(cornerRadius: 14).fill(chosen ? color : .clear))
                .overlay(RoundedRectangle(cornerRadius: 14).stroke(color, lineWidth: 1.5))
        }
        .buttonStyle(.plain)
        .disabled(sending)
    }

    private func loadRoute(to target: CLLocationCoordinate2D) async {
        guard let me else { return }
        let request = MKDirections.Request()
        request.source = MKMapItem(placemark: MKPlacemark(coordinate: me))
        request.destination = MKMapItem(placemark: MKPlacemark(coordinate: target))
        request.transportType = .walking
        route = try? await MKDirections(request: request).calculate().routes.first
    }
}

// MARK: - Bike tampered with

/// The rider's own report types (Settings → Rider) open this with their title
struct IdentifiedReport: Identifiable {
    let title: String
    var id: String { title }
}

struct BikeReportView: View {
    @EnvironmentObject var coordinator: AppCoordinator
    @ObservedObject private var lang = LanguageManager.shared
    @Environment(\.dismiss) private var dismiss
    /// A report type the rider added (nil: "Bike tampered with?")
    var customTitle: String? = nil
    @State private var logged: Date?
    @State private var failed = false

    private var policeNumber: String? {
        RiderFormat.policeAssistanceNumber(country: coordinator.currentUser?.countryCode ?? coordinator.emergencyCountryCode)
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    HStack(alignment: .top, spacing: 10) {
                        Image(systemName: "hand.raised.slash.fill").font(.system(size: 22)).foregroundStyle(RC.alert)
                        Text(lang.localized("rider.bike.dontConfront"))
                            .font(.scaled(size: 16, weight: .semibold)).foregroundStyle(RC.alert)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    .padding(14)
                    .background(RoundedRectangle(cornerRadius: 14).fill(RC.alert.opacity(0.08)))

                    row("mappin.and.ellipse", "rider.bike.log", logged == nil ? "rider.bike.logDetail" : "rider.bike.logged") {
                        Task {
                            coordinator.addTimelineEntry(type: .arrivalReport, description: customTitle.map {
                                String(format: lang.localized("rider.report.timeline"), $0)
                            } ?? lang.localized("rider.bike.timeline"))
                            do {
                                if coordinator.crew != nil { try await coordinator.addCaution(note: customTitle ?? lang.localized("rider.bike.caution")) }
                                logged = Date()
                            } catch { failed = true; logged = Date() }
                        }
                    }
                    row("camera.fill", "rider.bike.photo", "rider.bike.photoDetail", action: nil)
                    if let number = policeNumber {
                        row("phone.fill", String(format: lang.localized("rider.bike.police"), number), "rider.bike.policeDetail", rawTitle: true) {
                            if let url = URL(string: "tel:\(number)") { ExternalURL.open(url) }
                        }
                    }
                    row("exclamationmark.triangle.fill", String(format: lang.localized("rider.bike.threat"), coordinator.localPoliceNumber),
                        "rider.bike.threatDetail", rawTitle: true) {
                        if let url = URL(string: "tel:\(coordinator.localPoliceNumber)") { ExternalURL.open(url) }
                    }
                    if failed {
                        Text(lang.localized("rider.bike.crewFailed")).font(.scaled(size: 12)).foregroundStyle(.secondary)
                    }
                }
                .padding(16)
            }
            .navigationTitle(customTitle ?? lang.localized("rider.bike.title"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button(lang.localized("common.done")) { dismiss() } } }
        }
    }

    private func row(_ icon: String, _ title: String, _ detail: String, rawTitle: Bool = false, action: (() -> Void)?) -> some View {
        Button { action?() } label: {
            HStack(spacing: 12) {
                Image(systemName: icon).font(.system(size: 20)).foregroundStyle(RC.ink).frame(width: 30)
                VStack(alignment: .leading, spacing: 2) {
                    Text(rawTitle ? title : lang.localized(title)).font(.scaled(size: 16, weight: .semibold)).foregroundStyle(RC.ink)
                    Text(lang.localized(detail)).font(.scaled(size: 12)).foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
                Spacer()
                if action != nil { Image(systemName: "chevron.right").foregroundStyle(.tertiary) }
            }
            .padding(12)
            .background(RoundedRectangle(cornerRadius: 14).fill(Color(.secondarySystemBackground)))
        }
        .buttonStyle(.plain)
        .disabled(action == nil)
    }
}

// MARK: - Rider part of the SOS screen

/// Street to read out, "say this to 000" (read aloud), bleeding control for whoever
/// is helping, crew answers. Shown in SOSActiveView when Rider mode is on.
struct RiderSOSPanel: View {
    @EnvironmentObject var coordinator: AppCoordinator
    @ObservedObject private var lang = LanguageManager.shared
    @State private var speaking = false
    @State private var synth = AVSpeechSynthesizer()

    private var address: String? { coordinator.riderSOSAddress }

    /// The emergency operator's language, from the country (default English)
    private var operatorLanguage: (code: String, voice: String) {
        switch coordinator.emergencyCountryCode.uppercased() {
        case "CN", "TW", "HK": return ("zh", "zh-CN")
        case "FR": return ("fr", "fr-FR")
        case "JP": return ("ja", "ja-JP")
        case "AU": return ("en", "en-AU")
        case "GB", "IE": return ("en", "en-GB")
        default: return ("en", "en-US")
        }
    }

    private var phrase: String {
        let place = address ?? "—"
        let me = lang.current.rawValue.hasPrefix(operatorLanguage.code) ? nil : lang.localized("rider.speak.myLanguage")
        switch operatorLanguage.code {
        case "zh": return "需要救护车。有人重伤。我们在\(place)。"
        case "fr": return "Une ambulance s'il vous plaît. Quelqu'un est gravement blessé. Nous sommes à \(place)." + (me.map { " Je parle \($0)." } ?? "")
        case "ja": return "救急車をお願いします。重傷の人がいます。場所は\(place)です。"
        default: return "Ambulance please. Someone is badly hurt. We are at \(place)." + (me.map { " I speak \($0). Interpreter, please." } ?? "")
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            VStack(alignment: .leading, spacing: 4) {
                Text(lang.localized("rider.sos.youAreAt")).font(.scaled(size: 11, weight: .bold)).foregroundStyle(.secondary)
                Text(address ?? lang.localized("rider.sos.finding")).font(.scaled(size: 22, weight: .bold)).foregroundStyle(RC.ink)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .padding(14)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(RoundedRectangle(cornerRadius: 14).fill(RC.card))

            VStack(alignment: .leading, spacing: 8) {
                HStack {
                    Text(String(format: lang.localized("rider.sos.sayThis"), coordinator.localEmergencyNumber))
                        .font(.scaled(size: 13, weight: .semibold)).foregroundStyle(.secondary)
                    Spacer()
                    Button(action: toggleSpeech) {
                        Label(lang.localized(speaking ? "rider.sos.stop" : "rider.sos.speak"),
                              systemImage: speaking ? "stop.fill" : "speaker.wave.2.fill")
                            .font(.scaled(size: 13, weight: .semibold))
                            .padding(.horizontal, 10).padding(.vertical, 6)
                            .background(Capsule().fill(Color.inkSolid)).foregroundStyle(.white)
                    }
                    .buttonStyle(.plain)
                }
                Text("\"\(phrase)\"").font(.scaled(size: 17, weight: .medium)).foregroundStyle(RC.ink)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .padding(14)
            .background(RoundedRectangle(cornerRadius: 14).stroke(Color(.separator)))

            VStack(alignment: .leading, spacing: 8) {
                Text(lang.localized("rider.sos.helping")).font(.scaled(size: 11, weight: .bold)).foregroundStyle(RC.alert)
                step("1", "hand.raised.fill", lang.localized("rider.sos.step1"))
                step("2", "phone.fill", String(format: lang.localized("rider.sos.step2"), coordinator.localEmergencyNumber))
                step("3", "heart.fill", String(format: lang.localized("rider.sos.step3"), coordinator.localEmergencyNumber))
            }
            .padding(14)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(RoundedRectangle(cornerRadius: 14).fill(RC.alert.opacity(0.08)))

            // Nothing of a hidden SOS (duress "end", silent, duress), nothing from before a reveal
            if let status = coordinator.visibleOwnSOSStatus, (status.crewNotified ?? 0) > 0 || !(status.crewResponses ?? []).isEmpty {
                VStack(alignment: .leading, spacing: 6) {
                    Text(String(format: lang.localized("rider.sos.crewAlerted"), status.crewNotified ?? 0))
                        .font(.scaled(size: 11, weight: .bold)).foregroundStyle(.secondary)
                    ForEach(status.crewResponses ?? []) { r in
                        HStack {
                            Text(r.name).font(.scaled(size: 15, weight: .semibold))
                            if let d = RiderFormat.distance(r.distanceM) { Text(d).font(.scaled(size: 13)).foregroundStyle(.secondary) }
                            Spacer()
                            Text(lang.localized(r.isGoing ? "rider.answer.going" : "rider.answer.cant"))
                                .font(.scaled(size: 13, weight: .medium)).foregroundStyle(r.isGoing ? RC.safe : .secondary)
                        }
                    }
                }
                .padding(14)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(RoundedRectangle(cornerRadius: 14).fill(Color(.secondarySystemBackground)))
            }
        }
        .onAppear { if coordinator.riderSOSAddress == nil { coordinator.updateRiderCardForSOS() } }
        .onDisappear { synth.stopSpeaking(at: .immediate) }
    }

    private func toggleSpeech() {
        if speaking {
            synth.stopSpeaking(at: .immediate)
            speaking = false
            return
        }
        try? AVAudioSession.sharedInstance().setCategory(.playback, mode: .spokenAudio, options: [.duckOthers])
        let utterance = AVSpeechUtterance(string: phrase)
        utterance.voice = AVSpeechSynthesisVoice(language: operatorLanguage.voice)
        utterance.rate = 0.45
        synth.speak(utterance)
        speaking = true
    }

    private func step(_ n: String, _ icon: String, _ text: String) -> some View {
        HStack(alignment: .top, spacing: 10) {
            Text(n).font(.system(size: 14, weight: .bold)).foregroundStyle(.white)
                .frame(width: 24, height: 24).background(Circle().fill(RC.alert))
            Image(systemName: icon).foregroundStyle(RC.alert).frame(width: 20)
            Text(text).font(.scaled(size: 15)).foregroundStyle(RC.ink).fixedSize(horizontal: false, vertical: true)
        }
    }
}

// MARK: - Family watch back

/// Person cared for: watch back each guardian (ask; they agree). Guardian: let the
/// people they look after watch them back, answer requests. The carer's plan covers it.
struct WatchBackPanel: View {
    @EnvironmentObject var coordinator: AppCoordinator
    @ObservedObject private var lang = LanguageManager.shared
    @State private var failed = false
    /// Outlined card (home); false: on a Settings card
    var framed = true

    private var isGuardian: Bool { coordinator.userRole == .guardian }
    private var entries: [WatchBackEntry] {
        (isGuardian ? coordinator.watchBack?.people : coordinator.watchBack?.guardians) ?? []
    }

    var body: some View {
        if !entries.isEmpty {
            VStack(alignment: .leading, spacing: 10) {
                Label(lang.localized("watchback.title"), systemImage: "arrow.left.arrow.right")
                    .font(.scaled(size: 13, weight: .semibold)).foregroundStyle(.secondary)
                Text(lang.localized(isGuardian ? "watchback.guardian.intro" : "watchback.person.intro"))
                    .font(.scaled(size: 13)).foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                ForEach(entries) { entry in row(entry) }
                if failed {
                    Text(lang.localized("rider.crew.failed")).font(.scaled(size: 12)).foregroundStyle(RC.alert)
                }
            }
            .padding(framed ? 12 : 14)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background {
                if framed {
                    RoundedRectangle(cornerRadius: 12).stroke(Color(.separator).opacity(0.3), lineWidth: 1)
                } else {
                    RoundedRectangle(cornerRadius: 14, style: .continuous).fill(Color(.secondarySystemGroupedBackground))
                }
            }
            // While a request waits for an answer, check again every few seconds
            .task(id: hasPending) {
                while hasPending && !Task.isCancelled {
                    try? await Task.sleep(for: .seconds(5))
                    await coordinator.fetchWatchBack()
                }
            }
        }
    }

    private var hasPending: Bool { entries.contains { $0.state == "pending" } }

    @ViewBuilder
    private func row(_ e: WatchBackEntry) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 10) {
                Text(AvatarInitial.make(for: e.name)).font(.system(size: 13, weight: .bold)).foregroundStyle(.white)
                    .frame(width: 30, height: 30).background(Circle().fill(e.state == "active" ? RC.safe : .gray))
                VStack(alignment: .leading, spacing: 1) {
                    Text(e.name).font(.scaled(size: 15, weight: .semibold))
                    Text(stateText(e)).font(.scaled(size: 12)).foregroundStyle(e.state == "active" ? RC.safe : .secondary)
                }
                Spacer()
                actions(e)
            }
            // Person cared for, watching back: the guardian's status
            if !isGuardian, e.state == "active", let p = coordinator.protectedPersons.first(where: { $0.id == e.id }) {
                watchedStatus(p)
            }
        }
        .padding(.vertical, 4)
    }

    private func stateText(_ e: WatchBackEntry) -> String {
        switch (isGuardian, e.state) {
        case (false, "active"): return String(format: lang.localized("watchback.person.active"), e.name)
        case (false, "pending"): return String(format: lang.localized("watchback.person.pending"), e.name)
        case (false, _): return lang.localized("watchback.person.none")
        case (true, "active"): return String(format: lang.localized("watchback.guardian.active"), e.name)
        case (true, "pending"): return String(format: lang.localized("watchback.guardian.pending"), e.name)
        default: return lang.localized("watchback.guardian.none")
        }
    }

    @ViewBuilder
    private func actions(_ e: WatchBackEntry) -> some View {
        Group {
            switch (isGuardian, e.state) {
            case (false, "none"):
                pill(lang.localized("rider.watch.back"), filled: true) { try await coordinator.requestWatchBack(guardianId: e.id) }
            case (true, "none"):
                pill(lang.localized("watchback.guardian.offer"), filled: true) { try await coordinator.offerWatchBack(personId: e.id) }
            case (true, "pending"):
                HStack(spacing: 6) {
                    pill(lang.localized("watchback.decline"), filled: false) { try await coordinator.respondWatchBack(personId: e.id, accept: false) }
                    pill(lang.localized("watchback.accept"), filled: true) { try await coordinator.respondWatchBack(personId: e.id, accept: true) }
                }
            case (_, "active"):
                pill(lang.localized("watchback.stop"), filled: false) { try await coordinator.stopWatchBack(otherId: e.id) }
            default:
                EmptyView()
            }
        }
    }

    private func pill(_ title: String, filled: Bool, _ work: @escaping () async throws -> Void) -> some View {
        Button {
            Task {
                failed = false
                do { try await work() } catch { failed = true }
            }
        } label: {
            Text(title).font(.scaled(size: 13, weight: .semibold))
                .foregroundStyle(filled ? .white : RC.safe)
                .padding(.horizontal, 10).padding(.vertical, 6)
                .background(Capsule().fill(filled ? RC.safe : .clear))
                .overlay(Capsule().stroke(RC.safe, lineWidth: filled ? 0 : 1))
        }
        .buttonStyle(.plain)
    }

    private func watchedStatus(_ p: ProtectedPerson) -> some View {
        let sos = coordinator.guardianSOS[p.id] != nil || p.activeSOS != nil
        return Button {
            if sos { coordinator.pendingAlertPersonId = p.id }
        } label: {
            HStack(spacing: 8) {
                Image(systemName: sos ? "exclamationmark.triangle.fill" : "location.fill")
                    .foregroundStyle(sos ? RC.alert : RC.safe)
                Text(sos ? String(format: lang.localized("status.guardian.sos"), p.user.displayName)
                         : [p.lastKnownLocation?.address ?? p.user.cityName,
                            p.batteryLevel.map { "\(Int($0 * 100))%" }].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · "))
                    .font(.scaled(size: 13, weight: sos ? .bold : .regular))
                    .foregroundStyle(sos ? RC.alert : .secondary)
                    .lineLimit(1)
                Spacer()
            }
            .padding(8)
            .background(RoundedRectangle(cornerRadius: 10).fill(sos ? RC.alert.opacity(0.1) : Color(.secondarySystemBackground)))
        }
        .buttonStyle(.plain)
        .padding(.leading, 40)
    }
}
