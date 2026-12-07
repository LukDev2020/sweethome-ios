import SwiftUI
import CoreLocation

// MARK: - Safety Check views (确认平安)
//
// Person:   SafetyCheckHost (banner + answer sheet, on the signed-in root),
//           SafetyCheckAnswerSheet, SafeCodewordSettingsRow / SafeCodewordSettingsView.
// Guardian: SafetyCheckGuardianSection (on the member detail screen).
// Logic and API: Services/Safety/SafetyCheckService.swift.

private enum SC {
    static let safe = Color(red: 63/255, green: 143/255, blue: 110/255)
    static let alert = Color(red: 196/255, green: 69/255, blue: 60/255)
    static let lamp = Color(red: 232/255, green: 163/255, blue: 61/255)
    static let ink = Color.appInk
    /// China's consular protection hotline (from abroad)
    static let hotline12308 = URL(string: "tel:+861012308")!

    static func time(_ date: Date?) -> String {
        guard let date else { return "" }
        let f = DateFormatter()
        f.locale = Locale(identifier: LanguageManager.shared.current.rawValue)
        f.dateStyle = Calendar.current.isDateInToday(date) ? .none : .short
        f.timeStyle = .short
        return f.string(from: date)
    }
}

// MARK: - Host (person side): banner + sheet

extension View {
    /// The incoming "Are you safe?" banner and answer sheet, on the signed-in screens.
    func safetyCheckHost(_ coordinator: AppCoordinator) -> some View {
        modifier(SafetyCheckHost(coordinator: coordinator))
    }
}

private struct SafetyCheckHost: ViewModifier {
    let coordinator: AppCoordinator
    @ObservedObject private var service = SafetyCheckService.shared
    @ObservedObject private var lang = LanguageManager.shared
    @Environment(\.scenePhase) private var scenePhase

    func body(content: Content) -> some View {
        content
            .safeAreaInset(edge: .top, spacing: 0) {
                if let check = service.pending.first, service.sheet == nil {
                    Button { service.open(checkId: check.id) } label: {
                        HStack(spacing: 10) {
                            Image(systemName: "checkmark.shield.fill")
                                .font(.scaled(size: 18, weight: .semibold))
                            VStack(alignment: .leading, spacing: 1) {
                                Text(lang.localized("safecheck.banner.title"))
                                    .font(.scaled(size: 14, weight: .semibold))
                                Text(String(format: lang.localized("safecheck.banner.body"), check.guardianName ?? ""))
                                    .font(.scaled(size: 12))
                                    .opacity(0.9)
                            }
                            Spacer()
                            Text(lang.localized("safecheck.banner.answer"))
                                .font(.scaled(size: 13, weight: .bold))
                                .padding(.horizontal, 12).padding(.vertical, 6)
                                .background(.white.opacity(0.22), in: Capsule())
                        }
                        .foregroundStyle(.white)
                        .padding(.horizontal, 14).padding(.vertical, 10)
                        .background(SC.lamp)
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("safecheck.banner")
                }
            }
            .sheet(item: $service.sheet) { request in
                SafetyCheckAnswerSheet(request: request)
                    .environmentObject(coordinator)
            }
            .onAppear {
                service.attach(coordinator)
                Task { await service.refreshPending(force: true) }
            }
            .onChange(of: scenePhase) { _, phase in
                if phase == .active { Task { await service.refreshPending() } }
            }
    }
}

// MARK: - Answer sheet (person)

struct SafetyCheckAnswerSheet: View {
    let request: SafetyCheckSheetRequest
    @ObservedObject private var lang = LanguageManager.shared
    @ObservedObject private var service = SafetyCheckService.shared
    @Environment(\.dismiss) private var dismiss

    @State private var machine: SafetyCheckAnswerMachine
    @State private var input = ""
    @State private var busy = false
    @FocusState private var focused: Bool

    private let storedCodeword = SafeCodewordStore.stored
    private let duressCode = KeychainHelper.shared.read(.duressCode)

    init(request: SafetyCheckSheetRequest) {
        self.request = request
        let tries: Int
        if case .check(let c) = request { tries = c.triesLeft } else { tries = SafetyCheckAnswerMachine.maxTries }
        _machine = State(initialValue: SafetyCheckAnswerMachine(hasCodeword: SafeCodewordStore.isSet, triesLeft: tries))
    }

    private var check: SafetyCheckIncoming? {
        if case .check(let c) = request { return c }
        return nil
    }

    /// A text field is offered when something can be typed: the codeword, or the duress code
    private var showsField: Bool { storedCodeword != nil || duressCode != nil }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(spacing: 18) {
                    switch machine.phase {
                    case .answering: answering
                    case .sent: sent
                    case .locked: locked
                    case .closed: closed
                    }
                }
                .padding(20)
            }
            .navigationTitle(lang.localized(check == nil ? "safecheck.proactive.title" : "safecheck.answer.title"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button { dismiss() } label: { Label(lang.localized("common.close"), systemImage: "xmark") }
                }
            }
        }
        .onAppear { focused = showsField }
    }

    private var header: some View {
        VStack(spacing: 8) {
            Image(systemName: "checkmark.shield.fill")
                .font(.system(size: 44))
                .foregroundStyle(SC.safe)
            if let check {
                Text(String(format: lang.localized("safecheck.answer.asked"), check.guardianName ?? "", SC.time(check.createdAt)))
                    .font(.scaled(size: 15, weight: .semibold))
                    .multilineTextAlignment(.center)
            } else {
                Text(lang.localized("safecheck.proactive.body"))
                    .font(.scaled(size: 15, weight: .semibold))
                    .multilineTextAlignment(.center)
            }
        }
    }

    @ViewBuilder
    private var answering: some View {
        header
        if showsField {
            VStack(alignment: .leading, spacing: 8) {
                Text(lang.localized("safecheck.answer.prompt"))
                    .font(.scaled(size: 13))
                    .foregroundStyle(.secondary)
                SecureField(lang.localized("safecheck.answer.placeholder"), text: $input)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .focused($focused)
                    .submitLabel(.send)
                    .onSubmit { submitTyped() }
                    .font(.scaled(size: 18))
                    .padding(14)
                    .background(RoundedRectangle(cornerRadius: 10).stroke(Color(.separator).opacity(0.5), lineWidth: 1))
                    .accessibilityIdentifier("safecheck.answer.field")
                if machine.lastWasWrong {
                    Text(String(format: lang.localized("safecheck.answer.wrong"), machine.triesLeft))
                        .font(.scaled(size: 13, weight: .medium))
                        .foregroundStyle(SC.alert)
                }
                Button { submitTyped() } label: {
                    Text(lang.localized("safecheck.answer.send"))
                        .font(.scaled(size: 16, weight: .semibold))
                        .foregroundStyle(.white)
                        .frame(maxWidth: .infinity, minHeight: 50)
                        .background(RoundedRectangle(cornerRadius: 12).fill(input.isEmpty ? SC.safe.opacity(0.4) : SC.safe))
                }
                .disabled(input.isEmpty || busy)
                .accessibilityIdentifier("safecheck.answer.send")
            }
        }
        if !machine.hasCodeword {
            VStack(spacing: 8) {
                Button { Task { await confirmWithDevice() } } label: {
                    Label(lang.localized("safecheck.answer.device"), systemImage: "faceid")
                        .font(.scaled(size: 16, weight: .semibold))
                        .foregroundStyle(SC.safe)
                        .frame(maxWidth: .infinity, minHeight: 50)
                        .background(RoundedRectangle(cornerRadius: 12).fill(SC.safe.opacity(0.1)))
                }
                .disabled(busy)
                .accessibilityIdentifier("safecheck.answer.device")
                Text(lang.localized("safecheck.answer.noCodeword"))
                    .font(.scaled(size: 12))
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
            }
        }
    }

    /// Identical for a real answer and the duress code.
    @ViewBuilder
    private var sent: some View {
        Image(systemName: "checkmark.circle.fill")
            .font(.system(size: 56))
            .foregroundStyle(SC.safe)
        Text(lang.localized("safecheck.sent.title"))
            .font(.scaled(size: 20, weight: .bold))
        Text(lang.localized("safecheck.sent.body"))
            .font(.scaled(size: 14))
            .foregroundStyle(.secondary)
            .multilineTextAlignment(.center)
        doneButton
    }

    @ViewBuilder
    private var locked: some View {
        Image(systemName: "lock.fill")
            .font(.system(size: 48))
            .foregroundStyle(SC.lamp)
        Text(lang.localized("safecheck.locked.title"))
            .font(.scaled(size: 18, weight: .bold))
        Text(lang.localized("safecheck.locked.body"))
            .font(.scaled(size: 14))
            .foregroundStyle(.secondary)
            .multilineTextAlignment(.center)
        if showsField {
            // The duress code still works here
            SecureField(lang.localized("safecheck.answer.placeholder"), text: $input)
                .onSubmit { submitTyped() }
                .padding(12)
                .background(RoundedRectangle(cornerRadius: 10).stroke(Color(.separator).opacity(0.4), lineWidth: 1))
        }
        doneButton
    }

    @ViewBuilder
    private var closed: some View {
        Image(systemName: "clock.badge.xmark")
            .font(.system(size: 48))
            .foregroundStyle(.secondary)
        Text(lang.localized("safecheck.closed.body"))
            .font(.scaled(size: 15))
            .multilineTextAlignment(.center)
        doneButton
    }

    private var doneButton: some View {
        Button { dismiss() } label: {
            Text(lang.localized("common.done"))
                .font(.scaled(size: 16, weight: .semibold))
                .frame(maxWidth: .infinity, minHeight: 48)
        }
        .buttonStyle(.bordered)
        .padding(.top, 8)
    }

    // MARK: Actions

    private func submitTyped() {
        let verdict = SafetyCheckAnswerMachine.verdict(for: input, storedCodeword: storedCodeword, duressCode: duressCode)
        guard let outcome = machine.submit(verdict) else { return }
        input = ""
        send(outcome)
    }

    /// Face ID / passcode; a phone with no passcode sends `unverified` (the guardian is
    /// told "replied, but not verified", never "confirmed with Face ID or passcode")
    private func confirmWithDevice() async {
        busy = true
        defer { busy = false }
        let result = await SafetyCheckService.confirmWithDevice(reason: lang.localized("safecheck.answer.deviceReason"))
        guard result != .failed, let outcome = machine.confirmedWithDevice(verified: result == .verified) else { return }
        send(outcome)
    }

    private func send(_ outcome: SafetyCheckOutcome) {
        let checkId = check?.id
        Task {
            let r = await service.send(outcome, checkId: checkId)
            if outcome == .wrong, let r, let left = r.triesLeft {
                machine.serverCounted(triesLeft: left, locked: r.locked == true)
            }
        }
    }
}

// MARK: - Codeword settings (person)

/// The Settings row next to the duress code. The safe word is the person's one safe
/// secret: it answers "Are you safe?" and ends a sent SOS (SOSEndPolicy).
struct SafeCodewordSettingsRow: View {
    @EnvironmentObject var coordinator: AppCoordinator
    @ObservedObject private var lang = LanguageManager.shared
    @State private var show = false
    @State private var isSet = SafeCodewordStore.isSet

    var body: some View {
        Button { show = true } label: {
            SettingsRow(icon: "checkmark.shield.fill", tint: SC.safe,
                        title: lang.localized("safecheck.settings.title"),
                        subtitle: lang.localized("safecheck.settings.rowDesc"),
                        value: lang.localized(isSet ? "settings.status.configured" : "settings.status.notConfigured"),
                        valueColor: isSet ? SC.safe : .secondary)
        }
        .buttonStyle(.settingsRow)
        .accessibilityIdentifier("settings.safeCodeword")
        .sheet(isPresented: $show, onDismiss: { isSet = SafeCodewordStore.isSet }) {
            SafeCodewordSettingsView().environmentObject(coordinator)
        }
    }
}

struct SafeCodewordSettingsView: View {
    @EnvironmentObject var coordinator: AppCoordinator
    @ObservedObject private var lang = LanguageManager.shared
    @ObservedObject private var service = SafetyCheckService.shared
    @Environment(\.dismiss) private var dismiss

    @State private var isSet = SafeCodewordStore.isSet
    @State private var word = ""
    @State private var confirm = ""
    @State private var error: String?
    @State private var saved = false
    /// The owner check passed in this sheet (Change, then Save, asks once)
    @State private var ownerVerified = false
    /// Changing an existing word (vs. setting the first one): what the family is told
    @State private var changing = false
    @State private var ownerAction: OwnerAction?

    private enum OwnerAction: String, Identifiable { case remove, change, save; var id: String { rawValue } }

    /// No setting, changing or removing during an SOS or while a check waits for my
    /// answer (whoever holds the phone could set a word, then end the SOS / "confirm safe")
    private var locked: Bool {
        SafeCodewordStore.isLocked(activeSOS: coordinator.activeSOSEvent != nil, safetyCheck: service)
    }

    /// Setting, changing or removing needs the owner (OwnerCheck). The sample family's
    /// Explore Mode never touches the real keychain, so it isn't asked there.
    private func requireOwner(_ action: OwnerAction) {
        if ownerVerified || coordinator.isDemo { perform(action) } else { ownerAction = action }
    }

    private func perform(_ action: OwnerAction) {
        guard !locked else { return }
        switch action {
        case .remove:
            SafeCodewordStore.remove()
            isSet = false
            service.reportSafeWordChange(.removed)
        case .change:
            changing = true
            isSet = false
        case .save:
            SafeCodewordStore.save(word)
            service.reportSafeWordChange(changing ? .changed : .set)
            word = ""
            confirm = ""
            error = nil
            saved = true
            isSet = true
        }
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    Text(lang.localized("safecheck.settings.explain"))
                        .font(.scaled(size: 14))
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)

                    if locked {
                        // A hidden SOS (duress "end", silent, duress) must not show through here
                        Label(lang.localized(coordinator.isSOSHidden ? "safecheck.settings.lockedNow"
                                                                     : "safecheck.settings.locked"),
                              systemImage: "lock.fill")
                            .font(.scaled(size: 14))
                            .foregroundStyle(.secondary)
                            .fixedSize(horizontal: false, vertical: true)
                            .accessibilityIdentifier("safecheck.settings.locked")
                    } else if isSet && !saved {
                        HStack(spacing: 8) {
                            Image(systemName: "checkmark.shield.fill").foregroundStyle(SC.safe)
                            Text(lang.localized("safecheck.settings.isSet"))
                                .font(.scaled(size: 15, weight: .semibold))
                                .foregroundStyle(SC.safe)
                        }
                        HStack(spacing: 12) {
                            Button(role: .destructive) {
                                guard !locked else { return }
                                requireOwner(.remove)
                            } label: {
                                Text(lang.localized("safecheck.settings.remove")).frame(maxWidth: .infinity)
                            }
                            .buttonStyle(.bordered)
                            .accessibilityIdentifier("safecheck.settings.remove")
                            Button {
                                guard !locked else { return }
                                requireOwner(.change)
                            } label: {
                                Text(lang.localized("safecheck.settings.change")).frame(maxWidth: .infinity)
                            }
                            .buttonStyle(.bordered)
                        }
                    } else if saved {
                        Label(lang.localized("safecheck.settings.saved"), systemImage: "checkmark.circle.fill")
                            .font(.scaled(size: 15, weight: .semibold))
                            .foregroundStyle(SC.safe)
                    } else {
                        SecureField(lang.localized("safecheck.settings.new"), text: $word)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .padding(14)
                            .background(RoundedRectangle(cornerRadius: 10).stroke(Color(.separator).opacity(0.4), lineWidth: 1))
                        SecureField(lang.localized("safecheck.settings.confirm"), text: $confirm)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .padding(14)
                            .background(RoundedRectangle(cornerRadius: 10).stroke(Color(.separator).opacity(0.4), lineWidth: 1))
                        if let error {
                            Text(error).font(.scaled(size: 12)).foregroundStyle(SC.alert)
                        }
                        Button { save() } label: {
                            Text(lang.localized("safecheck.settings.save"))
                                .font(.scaled(size: 15, weight: .semibold))
                                .foregroundStyle(.white)
                                .frame(maxWidth: .infinity, minHeight: 48)
                                .background(RoundedRectangle(cornerRadius: 12).fill(word.isEmpty ? SC.safe.opacity(0.4) : SC.safe))
                        }
                        .disabled(word.isEmpty)
                    }

                    VStack(alignment: .leading, spacing: 8) {
                        Text(lang.localized("safecheck.settings.tipsTitle"))
                            .font(.scaled(size: 13, weight: .semibold))
                        Text(lang.localized("safecheck.settings.tips"))
                            .font(.scaled(size: 12))
                            .foregroundStyle(.secondary)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    .padding(14)
                    .background(RoundedRectangle(cornerRadius: 12).stroke(Color(.separator).opacity(0.3), lineWidth: 1))

                    // "I'm safe" without being asked
                    Button {
                        dismiss()
                        DispatchQueue.main.asyncAfter(deadline: .now() + 0.4) { service.openProactive() }
                    } label: {
                        Label(lang.localized("safecheck.proactive.button"), systemImage: "hand.wave.fill")
                            .font(.scaled(size: 15, weight: .semibold))
                            .foregroundStyle(SC.safe)
                            .frame(maxWidth: .infinity, minHeight: 48)
                            .background(RoundedRectangle(cornerRadius: 12).fill(SC.safe.opacity(0.1)))
                    }
                    .accessibilityIdentifier("safecheck.proactive")
                }
                .padding(16)
            }
            .navigationTitle(lang.localized("safecheck.settings.title"))
            .navigationBarTitleDisplayMode(.inline)
            .task { await service.refreshPending() }
            .sheet(item: $ownerAction) { action in
                OwnerCheckSheet(purpose: action == .remove ? .removeSafeWord : .safeWord) {
                    ownerVerified = true
                    perform(action)
                }
                .presentationDetents([.medium, .large])
            }
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button { dismiss() } label: { Label(lang.localized("common.close"), systemImage: "xmark") }
                }
            }
        }
    }

    private func save() {
        guard !locked else { return }
        switch SafeCodewordStore.validate(word, confirm: confirm, duressCode: KeychainHelper.shared.read(.duressCode)) {
        case .tooShort: error = lang.localized("safecheck.settings.error.short")
        case .mismatch: error = lang.localized("safecheck.settings.error.mismatch")
        case .sameAsDuressCode:
            // Only ever after the owner check (this field is behind it when changing)
            error = lang.localized(ownerVerified || coordinator.isDemo ? "safecheck.settings.error.duress" : "sfa.code.invalid")
        case nil:
            requireOwner(.save)
        }
    }
}

// MARK: - Guardian section

/// On the member detail screen: ask "Are you safe?", see the answer, what to do next.
struct SafetyCheckGuardianSection: View {
    @EnvironmentObject var coordinator: AppCoordinator
    @ObservedObject private var lang = LanguageManager.shared
    @ObservedObject private var service = SafetyCheckService.shared
    let personId: String
    let personName: String
    let phone: String?

    @State private var windowMinutes = 10
    @State private var check: SafetyCheckStatus?
    @State private var asking = false
    @State private var message: String?
    @State private var escalateNote: String?
    @State private var escalating = false
    @State private var showGuide = false
    /// The person turned my "Are you safe?" requests off
    @State private var requestsOff = false

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 8) {
                Image(systemName: "checkmark.shield.fill")
                    .font(.system(size: 13, weight: .bold))
                    .foregroundStyle(.white)
                    .frame(width: 26, height: 26)
                    .background(SC.safe, in: RoundedRectangle(cornerRadius: 7))
                Text(lang.localized("safecheck.guardian.title"))
                    .font(.scaled(size: 17, weight: .bold))
                    .foregroundStyle(SC.ink)
                Spacer()
                Button { withAnimation { showGuide.toggle() } } label: {
                    Image(systemName: showGuide ? "info.circle.fill" : "info.circle")
                        .font(.scaled(size: 17))
                        .foregroundStyle(SC.lamp)
                }
                .accessibilityLabel(lang.localized("safecheck.guide.title"))
            }

            if showGuide || check?.isOverdue == true { guideCard }

            if let check { statusCard(check) }

            if requestsOff {
                Label(String(format: lang.localized("sfa.guardian.turnedOff"), personName), systemImage: "bell.slash")
                    .font(.scaled(size: 13))
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("safecheck.guardian.turnedOff")
            } else if check?.isPending != true {
                Picker(lang.localized("safecheck.guardian.window"), selection: $windowMinutes) {
                    ForEach([5, 10, 30], id: \.self) { m in
                        Text(String(format: lang.localized("safecheck.guardian.minutes"), m)).tag(m)
                    }
                }
                .pickerStyle(.segmented)

                Button { Task { await ask() } } label: {
                    HStack {
                        if asking { ProgressView().tint(.white) }
                        Text(String(format: lang.localized("safecheck.guardian.ask"), personName))
                    }
                    .font(.scaled(size: 15, weight: .semibold))
                    .foregroundStyle(.white)
                    .frame(maxWidth: .infinity, minHeight: 46)
                    .background(SC.safe, in: RoundedRectangle(cornerRadius: 12))
                }
                .disabled(asking)
                .accessibilityIdentifier("safecheck.guardian.ask")
            }
            if let message {
                Text(message).font(.scaled(size: 12)).foregroundStyle(.secondary)
            }
        }
        .padding(14)
        .background(Color(.secondarySystemGroupedBackground), in: RoundedRectangle(cornerRadius: 18, style: .continuous))
        .task(id: personId) {
            // The latest check; every ~15 s while one is waiting for an answer
            while !Task.isCancelled {
                if UIApplication.shared.applicationState == .active, let latest = await service.latestInfo(personId: personId) {
                    check = latest.check
                    requestsOff = latest.requestsOff == true
                }
                let waiting = check?.isPending == true
                try? await Task.sleep(nanoseconds: PollInterval.nanoseconds(PollInterval.jittered(waiting ? 15 : 60)))
            }
        }
    }

    private var guideCard: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(lang.localized("safecheck.guide.title"))
                .font(.scaled(size: 13, weight: .bold))
                .foregroundStyle(SC.ink)
            ForEach(["safecheck.guide.1", "safecheck.guide.2", "safecheck.guide.3", "safecheck.guide.4"], id: \.self) { key in
                HStack(alignment: .top, spacing: 6) {
                    Text("•").font(.scaled(size: 12, weight: .bold))
                    Text(String(format: lang.localized(key), personName))
                        .font(.scaled(size: 12))
                        .fixedSize(horizontal: false, vertical: true)
                }
                .foregroundStyle(SC.ink.opacity(0.85))
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(SC.lamp.opacity(0.1), in: RoundedRectangle(cornerRadius: 12))
        .accessibilityIdentifier("safecheck.guide")
    }

    @ViewBuilder
    private func statusCard(_ c: SafetyCheckStatus) -> some View {
        let (icon, tint, title) = headline(c)
        VStack(alignment: .leading, spacing: 8) {
            Label {
                Text(title).font(.scaled(size: 15, weight: .semibold))
            } icon: {
                Image(systemName: icon)
            }
            .foregroundStyle(tint)
            if let detail = detail(c) {
                Text(detail).font(.scaled(size: 12)).foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if let place = c.location {
                HStack(spacing: 6) {
                    Image(systemName: "mappin.and.ellipse").foregroundStyle(.secondary)
                    Text(String(format: lang.localized(place.source == "answer" ? "safecheck.place.answer" : "safecheck.place.lastKnown"),
                                SC.time(place.at)))
                        .font(.scaled(size: 12))
                        .foregroundStyle(.secondary)
                    Spacer()
                }
                OpenInAppleMapsButton(coordinate: CLLocationCoordinate2D(latitude: place.latitude, longitude: place.longitude),
                                      name: personName)
            }
            if c.isOverdue { overdueActions(c) }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(tint.opacity(0.08), in: RoundedRectangle(cornerRadius: 12))
        .accessibilityIdentifier("safecheck.status.\(c.status)")
    }

    private func headline(_ c: SafetyCheckStatus) -> (String, Color, String) {
        switch c.status {
        case "confirmed":
            return ("checkmark.seal.fill", SC.safe, String(format: lang.localized("safecheck.status.confirmed"), SC.time(c.respondedAt)))
        case "confirmed_no_codeword":
            return ("checkmark.circle", SC.safe, String(format: lang.localized("safecheck.status.noCodeword"), SC.time(c.respondedAt)))
        case "confirmed_unverified":
            return ("questionmark.circle", SC.lamp, String(format: lang.localized("sfa.status.unverified"), personName, SC.time(c.respondedAt)))
        case "confirmed_recent_word":
            return ("checkmark.circle", SC.lamp, String(format: lang.localized("sfa.status.recentWord"), SC.time(c.respondedAt)))
        case "duress":
            return ("exclamationmark.triangle.fill", SC.alert, String(format: lang.localized("safecheck.status.duress"), SC.time(c.respondedAt)))
        case "no_response":
            return ("questionmark.circle.fill", SC.lamp, lang.localized("safecheck.status.noResponse"))
        case "failed":
            return ("xmark.shield.fill", SC.alert, lang.localized("safecheck.status.failed"))
        default:
            return ("hourglass", SC.lamp, String(format: lang.localized("safecheck.status.pending"), personName, SC.time(c.dueAt)))
        }
    }

    private func detail(_ c: SafetyCheckStatus) -> String? {
        switch c.status {
        case "confirmed": return lang.localized(c.proactive ? "safecheck.detail.proactive" : "safecheck.detail.confirmed")
        case "confirmed_no_codeword": return lang.localized("safecheck.detail.noCodeword")
        case "confirmed_unverified": return lang.localized("sfa.detail.unverified")
        case "confirmed_recent_word": return lang.localized("sfa.detail.recentWord")
        case "duress": return lang.localized("safecheck.detail.duress")
        case "no_response", "failed": return lang.localized("safecheck.detail.overdue")
        default: return nil
        }
    }

    @ViewBuilder
    private func overdueActions(_ c: SafetyCheckStatus) -> some View {
        VStack(spacing: 8) {
            HStack(spacing: 8) {
                if let phone, let url = URL(string: "tel://\(phone.filter { $0.isNumber || $0 == "+" })") {
                    actionButton(String(format: lang.localized("safecheck.action.call"), personName), icon: "phone.fill", tint: SC.safe) {
                        ExternalURL.open(url)
                    }
                }
                actionButton(lang.localized("safecheck.action.call12308"), icon: "building.columns.fill", tint: SC.ink) {
                    ExternalURL.open(SC.hotline12308)
                }
            }
            if c.escalatedAt == nil {
                actionButton(lang.localized("safecheck.action.escalate"), icon: "bell.and.waves.left.and.right.fill", tint: SC.alert) {
                    Task { await escalate(c) }
                }
                .disabled(escalating)
                .accessibilityIdentifier("safecheck.escalate")
            }
            if let escalateNote {
                Text(escalateNote).font(.scaled(size: 12)).foregroundStyle(.secondary)
            } else if c.escalatedAt != nil {
                Text(lang.localized("safecheck.escalate.done")).font(.scaled(size: 12)).foregroundStyle(.secondary)
            }
        }
    }

    private func actionButton(_ title: String, icon: String, tint: Color, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Label(title, systemImage: icon)
                .font(.scaled(size: 13, weight: .semibold))
                .lineLimit(2)
                .multilineTextAlignment(.center)
                .foregroundStyle(tint)
                .frame(maxWidth: .infinity, minHeight: 44)
                .background(tint.opacity(0.1), in: RoundedRectangle(cornerRadius: 10))
        }
        .buttonStyle(.plain)
    }

    // MARK: Actions

    private func ask() async {
        asking = true
        defer { asking = false }
        message = nil
        switch await service.ask(personId: personId, windowMinutes: windowMinutes) {
        case .success(let c):
            check = c
            message = String(format: lang.localized("safecheck.guardian.sent"), personName)
        case .failure(.rateLimited):
            message = lang.localized("safecheck.guardian.rateLimited")
        case .failure(.dailyLimit):
            message = lang.localized("sfa.guardian.dailyLimit")
        case .failure(.turnedOff):
            requestsOff = true
        case .failure(.notLinked):
            message = lang.localized("safecheck.guardian.notLinked")
        case .failure(.demo):
            break
        case .failure(.failed):
            message = lang.localized("safecheck.guardian.failed")
        }
    }

    private func escalate(_ c: SafetyCheckStatus) async {
        escalating = true
        defer { escalating = false }
        let r: SafetyCheckService.EscalateResult
        switch await service.escalate(checkId: c.id) {
        case .done(let result): r = result
        case .limited:
            escalateNote = lang.localized("sfa.escalate.limited")
            return
        case .failed:
            escalateNote = lang.localized("safecheck.guardian.failed")
            return
        }
        escalateNote = r.otherGuardians > 0
            ? String(format: lang.localized("safecheck.escalate.sent"), r.otherGuardians)
            : lang.localized("safecheck.escalate.nobody")
        if let latest = await service.latest(personId: personId) { check = latest }
    }
}

// MARK: - Owner check sheet

/// "Confirm it's you" before the safe word or the duress code can be touched
/// (OwnerCheck): Face ID / passcode right away; on a phone with no passcode, the current
/// safe word, or — none set yet — typing the confirmation word. Wrong answers lock it
/// for a while (its own counter, uptime clock).
struct OwnerCheckSheet: View {
    enum Purpose { case safeWord, removeSafeWord, duressCode }
    let purpose: Purpose
    let onVerified: () -> Void

    @Environment(\.dismiss) private var dismiss
    @ObservedObject private var lang = LanguageManager.shared
    @State private var policy = OwnerCheck.makePolicy()
    @State private var check: SOSOwnerCheck = .deviceAuth
    @State private var input = ""
    @State private var error: String?
    @State private var busy = false
    @State private var started = false

    private var confirmWord: String { lang.localized("sosend.confirmWord") }

    var body: some View {
        NavigationStack {
            VStack(alignment: .leading, spacing: 14) {
                Text(message)
                    .font(.scaled(size: 15))
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                switch check {
                case .deviceAuth:
                    Button { authenticate() } label: { primary(lang.localized("sfa.owner.verify")) }
                        .buttonStyle(.plain)
                        .disabled(busy)
                        .accessibilityIdentifier("owner.verify")
                case .code:
                    SecureField(lang.localized("sfa.owner.currentWord"), text: $input)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .onSubmit { handle(policy.submitCode(input)) }
                        .padding(12)
                        .background(RoundedRectangle(cornerRadius: 12).stroke(Color(.separator)))
                        .accessibilityIdentifier("owner.field")
                    Button { handle(policy.submitCode(input)) } label: { primary(lang.localized("settings.action.confirm")) }
                        .buttonStyle(.plain)
                        .disabled(input.isEmpty)
                case .typedConfirmation:
                    TextField(String(format: lang.localized("sosend.typed.placeholder"), confirmWord), text: $input)
                        .textInputAutocapitalization(.characters)
                        .autocorrectionDisabled()
                        .padding(12)
                        .background(RoundedRectangle(cornerRadius: 12).stroke(Color(.separator)))
                        .accessibilityIdentifier("owner.field")
                    Button { handle(policy.submitConfirmation(input, expected: confirmWord)) } label: {
                        primary(lang.localized("settings.action.confirm"))
                    }
                    .buttonStyle(.plain)
                    .disabled(input.isEmpty)
                }
                if let error {
                    Text(error).font(.scaled(size: 13)).foregroundStyle(.red)
                }
                Spacer(minLength: 0)
            }
            .padding(20)
            .navigationTitle(lang.localized("sfa.owner.title"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button { dismiss() } label: { Label(lang.localized("common.close"), systemImage: "xmark") }
                }
            }
        }
        .onAppear {
            guard !started else { return }
            started = true
            check = policy.primaryCheck
            if check == .deviceAuth { authenticate() }
        }
    }

    private var message: String {
        switch check {
        case .deviceAuth: return lang.localized("sfa.owner.device")
        case .code: return lang.localized("sfa.owner.code")
        case .typedConfirmation: return String(format: lang.localized("sfa.owner.typed"), confirmWord)
        }
    }

    private func primary(_ title: String) -> some View {
        Text(title)
            .font(.scaled(size: 16, weight: .semibold))
            .foregroundStyle(.white)
            .frame(maxWidth: .infinity, minHeight: 50)
            .background(RoundedRectangle(cornerRadius: 12).fill(SC.safe))
    }

    private func authenticate() {
        busy = true
        Task { @MainActor in
            let outcome = await policy.authenticate(reason: lang.localized("sfa.owner.reason"),
                                                    passcodeTitle: lang.localized("sosend.usePasscode"))
            busy = false
            handle(outcome)
        }
    }

    private func handle(_ outcome: SOSEndPolicy.Outcome) {
        input = ""
        if OwnerCheck.passed(outcome) {
            dismiss()
            // After the sheet is gone (the next step may present its own)
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.35) { onVerified() }
            return
        }
        switch outcome {
        case .cancelled, .end:
            break
        case .unavailable:
            // The passcode was turned off: the safe word or the typed word
            let next = policy.primaryCheck
            check = next == .deviceAuth ? .typedConfirmation : next
        case .lockedOut:
            error = lang.localized("sfa.owner.locked")
        case .rejected, .conceal:
            // The duress code is simply wrong here
            error = lang.localized(check == .deviceAuth ? "sosmode.end.failed" : "sfa.owner.wrong")
        }
    }
}
