import SwiftUI

// MARK: - Settings → Lock screen card → Customize
//
// Live preview of the real card (same view the widget draws) with the 160 pt line the
// lock screen cuts at. The protected person starts from a template, then picks the
// buttons (which, in what order, how big), the rows, low-key mode, the Dynamic Island,
// text size and colours. Guardians have size, colours and the Dynamic Island. Rows that
// would not fit at the chosen size are switched off.

struct LockScreenCardSettingsView: View {
    @EnvironmentObject var coordinator: AppCoordinator
    @ObservedObject private var lang = LanguageManager.shared
    @State private var style = LockScreenCardStyle.stored
    /// "Turned off … to make room"
    @State private var roomNote: String?
    /// "Record" / "Video" was added before the recording consent
    @State private var showRecordConsent = false
    @State private var addAfterConsent: LockScreenCardStyle.Action = .record

    private var isGuardian: Bool { coordinator.userRole == .guardian }
    private let safe = Color(red: 63/255, green: 143/255, blue: 110/255)
    private typealias Action = LockScreenCardStyle.Action

    var body: some View {
        VStack(spacing: 0) {
            // Pinned, so every change below can be seen on the card
            LockScreenCardPreview(style: style, showsTitle: true)
                .padding(.horizontal, 16)
                .padding(.top, 8)
                .padding(.bottom, 6)
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                if !isGuardian {
                    templatesSection
                    buttonsSection
                    section(lang.localized("lsc.rows")) {
                        ForEach(LockScreenCardStyle.Section.allCases, id: \.self) { row in
                            rowToggle(row)
                            if row == .note && style.sections.contains(.note) { noteField }
                        }
                        Text(roomNote ?? lang.localized("lsc.rows.hint"))
                            .font(.scaled(size: 12))
                            .foregroundStyle(roomNote == nil ? .secondary : Color.orange)
                    }
                    section(lang.localized("lsc.privacy")) {
                        toggle(lang.localized("lsc.discreet"), lang.localized("lsc.discreet.desc"),
                               icon: "eye.slash", isOn: $style.discreet)
                    }
                }

                section(lang.localized("lsc.island.section")) {
                    toggle(lang.localized("lsc.island"), lang.localized("lsc.island.desc"),
                           icon: "capsule.fill", isOn: $style.dynamicIsland)
                }

                section(lang.localized("lsc.textSize")) {
                    Picker("", selection: $style.textSize) {
                        ForEach(LockScreenCardStyle.TextSize.allCases, id: \.self) { size in
                            Text(lang.localized("lsc.textSize.\(size.rawValue)")).tag(size)
                        }
                    }
                    .pickerStyle(.segmented)
                    if !isGuardian {
                        Text(lang.localized("lsc.textSize.hint"))
                            .font(.scaled(size: 12))
                            .foregroundStyle(.secondary)
                    } else if style.guardianPersonRows < 3 {
                        Text(String(format: lang.localized("lsc.guardianRows"), style.guardianPersonRows))
                            .font(.scaled(size: 12))
                            .foregroundStyle(.secondary)
                    }
                }

                section(lang.localized("lsc.background")) {
                    swatches(LockScreenCardStyle.Theme.allCases, selected: style.theme,
                             color: { $0.background }, label: { lang.localized("lsc.theme.\($0.rawValue)") }) {
                        style.theme = $0
                    }
                }

                section(lang.localized("lsc.accent")) {
                    swatches(LockScreenCardStyle.Accent.allCases, selected: style.accent,
                             color: { $0.color }, label: { lang.localized("lsc.accent.\($0.rawValue)") }) {
                        style.accent = $0
                    }
                }

                Button(lang.localized("lsc.reset")) { roomNote = nil; style = .standard }
                    .font(.scaled(size: 14))
                    .frame(maxWidth: .infinity)
                    .padding(.top, 4)
            }
            .padding(16)
            .padding(.bottom, 80) // clear of the floating SOS button
        }
        }
        .background(Color(.systemGroupedBackground))
        .navigationTitle(lang.localized("lsc.title"))
        .sheet(isPresented: $showRecordConsent) {
            EmergencyRecordingConsentView(forVideo: addAfterConsent == .video) { agreed in
                showRecordConsent = false
                if agreed { add(addAfterConsent) }
            }
        }
        .navigationBarTitleDisplayMode(.inline)
        .onChange(of: style) { _, new in
            // A row that no longer fits at a bigger text / button size is switched off
            var fitted = new
            fitted.sections = new.visibleSections
            if fitted != new { style = fitted; return }
            new.save()
            if coordinator.liveActivityManager.isRunning {
                coordinator.liveActivityManager.restyle()
            } else if UserDefaults.standard.bool(forKey: "lockscreen_card_enabled") {
                // Not on the lock screen yet (e.g. the demo): put it there to see the style
                coordinator.startLiveActivityIfNeeded()
            }
        }
    }

    // MARK: Templates

    private var templatesSection: some View {
        section(lang.localized("lsc.templates")) {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 10) {
                    ForEach(LockScreenCardStyle.Template.allCases, id: \.self) { t in
                        templateTile(t)
                    }
                }
                .padding(.vertical, 4)
                .padding(.horizontal, 4)
            }
            .padding(.horizontal, -4)
            Text(style.template.map { lang.localized("lsc.template.\($0.rawValue).desc") }
                 ?? lang.localized("lsc.template.custom.desc"))
                .font(.scaled(size: 12))
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    private func templateTile(_ t: LockScreenCardStyle.Template) -> some View {
        let selected = style.template == t
        return Button {
            roomNote = nil
            style = style.applying(t)
        } label: {
            VStack(spacing: 6) {
                Image(systemName: t.icon)
                    .font(.scaled(size: 20, weight: .semibold))
                    .frame(width: 52, height: 40)
                    .background(RoundedRectangle(cornerRadius: 10).fill(selected ? safe.opacity(0.18) : Color(.tertiarySystemFill)))
                    .foregroundStyle(selected ? safe : .primary)
                Text(lang.localized("lsc.template.\(t.rawValue)"))
                    .font(.scaled(size: 12, weight: selected ? .semibold : .regular))
                    .foregroundStyle(selected ? .primary : .secondary)
                    .lineLimit(2)
                    .multilineTextAlignment(.center)
                    .frame(width: 76)
            }
            .padding(.vertical, 4)
            .overlay(RoundedRectangle(cornerRadius: 12).stroke(selected ? safe : .clear, lineWidth: 2).padding(-2))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(selected ? .isSelected : [])
        .accessibilityIdentifier("lsc.template.\(t.rawValue)")
    }

    // MARK: Buttons

    private var buttonsSection: some View {
        section(lang.localized("lsc.buttons")) {
            let chosen = style.visibleButtons
            VStack(spacing: 0) {
                ForEach(Array(chosen.enumerated()), id: \.element) { i, action in
                    chosenRow(action, index: i, all: chosen)
                    if i < chosen.count - 1 { Divider().padding(.leading, 40) }
                }
            }
            .background(RoundedRectangle(cornerRadius: 10).fill(Color(.tertiarySystemFill).opacity(0.5)))

            let unused = Action.allCases.filter { !chosen.contains($0) }
            if !unused.isEmpty {
                Text(lang.localized(chosen.count >= LockScreenCardStyle.maxButtons ? "lsc.buttons.full" : "lsc.buttons.add"))
                    .font(.scaled(size: 12, weight: .semibold))
                    .foregroundStyle(.secondary)
                    .padding(.top, 2)
                FlowLayout(spacing: 8) {
                    ForEach(unused, id: \.self) { action in
                    Button { add(action) } label: {
                        Label(lang.localized("lsc.button.\(action.rawValue)"), systemImage: "plus")
                            .font(.scaled(size: 13, weight: .medium))
                            .padding(.horizontal, 10)
                            .padding(.vertical, 7)
                            .background(Capsule().fill(Color(.tertiarySystemFill)))
                    }
                    .buttonStyle(.plain)
                    .disabled(chosen.count >= LockScreenCardStyle.maxButtons)
                    .opacity(chosen.count >= LockScreenCardStyle.maxButtons ? 0.4 : 1)
                    .accessibilityIdentifier("lsc.add.\(action.rawValue)")
                    }
                }
            }

            HStack {
                Text(lang.localized("lsc.buttonSize")).font(.scaled(size: 15))
                Spacer()
                Picker("", selection: $style.buttonSize) {
                    ForEach(LockScreenCardStyle.ButtonSize.allCases, id: \.self) { size in
                        Text(lang.localized("lsc.buttonSize.\(size.rawValue)")).tag(size)
                    }
                }
                .pickerStyle(.segmented)
                .frame(maxWidth: 190)
            }
            .padding(.top, 4)
            Text(lang.localized("lsc.buttons.hint"))
                .font(.scaled(size: 12))
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    private func chosenRow(_ action: Action, index: Int, all: [Action]) -> some View {
        // The last SOS kind can't go: the card always has a way to call for help
        let lastSOS = action.isSOS && all.filter(\.isSOS).count == 1
        return HStack(spacing: 10) {
            Image(systemName: action.icon)
                .font(.scaled(size: 14, weight: .semibold))
                .foregroundStyle(action.isSOS ? Color.red : safe)
                .frame(width: 22)
            VStack(alignment: .leading, spacing: 1) {
                Text(lang.localized("lsc.button.\(action.rawValue)")).font(.scaled(size: 15))
                Text(lang.localized("lsc.button.\(action.rawValue).desc"))
                    .font(.scaled(size: 11))
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 4)
            iconButton("chevron.up", label: "lsc.move.up", enabled: index > 0) { move(index, by: -1) }
            iconButton("chevron.down", label: "lsc.move.down", enabled: index < all.count - 1) { move(index, by: 1) }
            iconButton("minus.circle.fill", label: "lsc.remove", enabled: !lastSOS && all.count > 1, tint: .red) {
                remove(action)
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 8)
        .accessibilityIdentifier("lsc.button.\(action.rawValue)")
    }

    private func iconButton(_ icon: String, label: String, enabled: Bool, tint: Color = .secondary,
                            action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: icon)
                .font(.scaled(size: 15, weight: .semibold))
                .foregroundStyle(enabled ? tint : Color(.quaternaryLabel))
                .frame(width: 32, height: 36)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(!enabled)
        .accessibilityLabel(lang.localized(label))
    }

    private func add(_ action: Action) {
        // Recording needs the person's consent first (recording laws differ by country)
        if action == .record || action == .video, !EmergencyRecordingService.shared.hasConsent {
            addAfterConsent = action
            showRecordConsent = true
            return
        }
        var buttons = style.visibleButtons
        guard buttons.count < LockScreenCardStyle.maxButtons, !buttons.contains(action) else { return }
        buttons.append(action)
        setButtons(buttons)
        // The lock screen can't show a permission prompt: ask now, in the app
        if action == .record {
            Task { await EmergencyRecordingService.requestMicrophone() }
        } else if action == .video {
            Task { await EmergencyRecordingService.requestCameraAndMicrophone() }
        }
    }

    private func remove(_ action: Action) {
        var buttons = style.visibleButtons
        buttons.removeAll { $0 == action }
        guard buttons.contains(where: \.isSOS) else { return }
        setButtons(buttons)
    }

    private func move(_ index: Int, by delta: Int) {
        var buttons = style.visibleButtons
        let to = index + delta
        guard buttons.indices.contains(index), buttons.indices.contains(to) else { return }
        buttons.swapAt(index, to)
        setButtons(buttons)
    }

    /// Editing the buttons puts the button row on the card if it was off
    private func setButtons(_ buttons: [Action]) {
        var new = style
        new.buttons = buttons
        if !new.sections.contains(.actions) {
            new.sections.append(.actions)
            new.sections = madeRoom(for: .actions, in: new)
        }
        style = new
    }

    // MARK: Note

    private var noteField: some View {
        VStack(alignment: .trailing, spacing: 2) {
            TextField(lang.localized("lsc.note.placeholder"), text: Binding(
                get: { style.note },
                set: { style.note = String($0.prefix(LockScreenCardStyle.noteLimit)) }
            ))
            .font(.scaled(size: 15))
            .textFieldStyle(.roundedBorder)
            .submitLabel(.done)
            .accessibilityIdentifier("lsc.note")
            Text("\(style.note.count)/\(LockScreenCardStyle.noteLimit)")
                .font(.scaled(size: 11))
                .foregroundStyle(.secondary)
        }
        .padding(.leading, 4)
    }

    // MARK: Controls

    private func section<C: View>(_ title: String, @ViewBuilder content: () -> C) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(title)
                .font(.scaled(size: 13, weight: .semibold))
                .foregroundStyle(.secondary)
            content()
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: 14).fill(Color(.secondarySystemGroupedBackground)))
    }

    private func toggle(_ title: String, _ detail: String, icon: String, isOn: Binding<Bool>) -> some View {
        Toggle(isOn: isOn) {
            VStack(alignment: .leading, spacing: 2) {
                Label(title, systemImage: icon).font(.scaled(size: 15))
                Text(detail)
                    .font(.scaled(size: 12))
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .tint(safe)
    }

    private func swatches<T: Hashable>(_ items: [T], selected: T, color: @escaping (T) -> Color,
                                       label: @escaping (T) -> String, pick: @escaping (T) -> Void) -> some View {
        HStack(spacing: 0) {
            ForEach(items, id: \.self) { item in
                Button { pick(item) } label: {
                    VStack(spacing: 6) {
                        Circle()
                            .fill(color(item))
                            .overlay(Circle().stroke(Color(.separator), lineWidth: 1))
                            .overlay(Circle().stroke(safe, lineWidth: item == selected ? 3 : 0).padding(-4))
                            .frame(width: 34, height: 34)
                        Text(label(item))
                            .font(.scaled(size: 11))
                            .foregroundStyle(item == selected ? .primary : .secondary)
                            .lineLimit(1)
                            .minimumScaleFactor(0.7)
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 4)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityAddTraits(item == selected ? .isSelected : [])
            }
        }
    }

    /// The rows with `row` kept, turning off the least important others until they fit
    private func madeRoom(for row: LockScreenCardStyle.Section, in candidate: LockScreenCardStyle) -> [LockScreenCardStyle.Section] {
        var rows = candidate.sections
        var dropped: [LockScreenCardStyle.Section] = []
        for other in LockScreenCardStyle.dropOrder where other != row && rows.contains(other) && !candidate.fits(rows) {
            rows.removeAll { $0 == other }
            dropped.append(other)
        }
        roomNote = dropped.isEmpty ? nil
            : String(format: lang.localized("lsc.row.madeRoom"),
                     dropped.map { lang.localized("lsc.row.\($0.rawValue)") }.joined(separator: ", "))
        return rows
    }

    private func rowToggle(_ row: LockScreenCardStyle.Section) -> some View {
        Toggle(isOn: Binding(
            get: { style.sections.contains(row) },
            set: { on in
                roomNote = nil
                guard on else { style.sections.removeAll { $0 == row }; return }
                // No room for one more row: turn off the least important other row
                var candidate = style
                candidate.sections.append(row)
                style.sections = madeRoom(for: row, in: candidate)
            }
        )) {
            Text(lang.localized("lsc.row.\(row.rawValue)"))
                .font(.scaled(size: 15))
        }
        .tint(safe)
    }
}

extension LockScreenCardStyle {
    /// Settings switch for the Dynamic Island: saves it and redraws a running card
    @MainActor
    static func setDynamicIsland(_ on: Bool, manager: GuardianActivityManager) {
        var style = stored
        guard style.dynamicIsland != on else { return }
        style.dynamicIsland = on
        style.save()
        if manager.isRunning { manager.restyle() }
    }
}

// MARK: - Preview

/// The real card (the view the widget draws) on a lock-screen backdrop, with the line
/// where the lock screen cuts it off. Customize pins it on top; Settings shows it as
/// the lock screen card's tile.
struct LockScreenCardPreview: View {
    @EnvironmentObject var coordinator: AppCoordinator
    @ObservedObject private var lang = LanguageManager.shared
    let style: LockScreenCardStyle
    var showsTitle = false

    private var isGuardian: Bool { coordinator.userRole == .guardian }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if showsTitle {
                Text(lang.localized("lsc.preview"))
                    .font(.scaled(size: 12))
                    .foregroundStyle(.secondary)
            }
            GeometryReader { geo in
                let width = geo.size.width - 20
                ZStack(alignment: .top) {
                    Group {
                        if isGuardian {
                            GuardianLockScreenCard(state: guardianSample, style: style)
                        } else {
                            ProtectedLockScreenCard(state: protectedSample, style: style)
                        }
                    }
                    .frame(width: width)
                    .background(style.theme.background)
                    .clipShape(RoundedRectangle(cornerRadius: 22, style: .continuous))
                    // Where the lock screen cuts the card off
                    RoundedRectangle(cornerRadius: 22, style: .continuous)
                        .stroke(Color.red.opacity(0.5), style: StrokeStyle(lineWidth: 1, dash: [4, 3]))
                        .frame(width: width, height: LockScreenCardStyle.heightLimit)
                }
                .frame(maxWidth: .infinity)
                .padding(.vertical, 14)
                .background(
                    LinearGradient(colors: [Color(white: 0.3), Color(white: 0.12)], startPoint: .top, endPoint: .bottom)
                )
                .clipShape(RoundedRectangle(cornerRadius: 18))
            }
            .frame(height: LockScreenCardStyle.heightLimit + 28)
            .allowsHitTesting(false)
            Text(lang.localized("lsc.preview.hint"))
                .font(.scaled(size: 11))
                .foregroundStyle(.secondary)
        }
    }

    /// The person's own card data where there is some, sample text where there isn't
    private var protectedSample: ProtectedActivityAttributes.ContentState {
        var state = ProtectedActivityAttributes.ContentState(
            status: .normal,
            statusText: WidgetDataStore.localized("la.normal"),
            guardians: coordinator.myGuardians.prefix(3).map {
                .init(name: $0.user.displayName, initial: $0.user.avatarInitial, isOnDuty: $0.isOnDuty, isOnline: $0.isOnDuty)
            },
            lastCheckIn: WidgetDataStore.read().lastCheckInDate ?? Date().addingTimeInterval(-25 * 60),
            homeTimerDeadline: nil,
            homeTimerLabel: nil,
            emergencyPhone: coordinator.localEmergencyNumber,
            emergencyLabel: coordinator.localEmergencyNumber,
            // The demo never shows the real person's medical card
            bloodType: coordinator.isDemo ? nil : MedicalCardCache.load()?.bloodType,
            allergies: coordinator.isDemo ? [] : MedicalCardCache.load()?.allergies ?? [],
            conditions: [],
            emergencyNote: nil,
            emergencyMedications: []
        )
        state.familyContactName = coordinator.familyContactForCard?.name ?? lang.localized("lsc.sample.contact")
        state.familyContactPhone = coordinator.isDemo ? nil : coordinator.familyContactForCard?.phone
        state.latestUpdate = lang.localized("lsc.sample.latest")
        state.latestUpdateAt = Date().addingTimeInterval(-6 * 60)
        return state
    }

    private var guardianSample: GuardianActivityAttributes.ContentState {
        let persons = coordinator.protectedPersons.prefix(3).map { pp in
            GuardianActivityAttributes.PersonInfo(
                id: pp.id, displayName: pp.user.displayName, initial: pp.user.avatarInitial,
                status: .normal, cityName: pp.user.cityName,
                lastCheckIn: pp.lastCheckIn, batteryLevel: pp.batteryLevel)
        }
        return GuardianActivityAttributes.ContentState(
            overallStatus: .allSafe,
            overallStatusText: WidgetDataStore.localized("la.all.safe"),
            persons: Array(persons),
            priorityPersonName: persons.first?.displayName ?? "",
            priorityPersonPhone: persons.isEmpty ? "" : "+1",
            updatedAt: Date())
    }
}
