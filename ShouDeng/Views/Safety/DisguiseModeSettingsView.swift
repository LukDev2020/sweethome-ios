import SwiftUI

// MARK: - Disguise Mode Settings
//
// Hides the real app behind a calculator, weather or notes screen. Top to bottom:
// is it on, which look, how to get back in (and whether that also sends an SOS),
// then turn on (with a confirmation that repeats how to get back in) / save / turn off.
//
// Disguise comes back each time the app leaves the screen, so "turn off" lives here
// and must show whenever disguise is enabled (it used to show only while the
// disguise was covering the screen, i.e. never).

struct DisguiseModeSettingsView: View {
    @EnvironmentObject var coordinator: AppCoordinator
    @ObservedObject private var lang = LanguageManager.shared
    @ObservedObject private var disguiseService = DisguiseModeService.shared
    @Environment(\.dismiss) private var dismiss

    private let ink = Color.appInk
    private let safe = Color(red: 63/255, green: 143/255, blue: 110/255)
    private let alert = Color(red: 196/255, green: 69/255, blue: 60/255)
    private let pro = Color(red: 107/255, green: 92/255, blue: 165/255)

    @State private var selectedDisguise: DisguiseType = .calculator
    @State private var secretPhrase: String = ""
    @State private var confirmTurnOn = false

    private var isOn: Bool { disguiseService.disguiseEnabled }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 20) {
                    statusCard

                    // Which look
                    VStack(alignment: .leading, spacing: 10) {
                        Text(lang.localized("disguise.choose"))
                            .font(.scaled(size: 13, weight: .semibold))
                            .foregroundStyle(ink)
                        disguiseOption(type: .calculator, icon: "function",
                                       name: lang.localized("disguise.calculator"),
                                       hint: lang.localized("disguise.secret.calculator"))
                        disguiseOption(type: .weather, icon: "cloud.sun.fill",
                                       name: lang.localized("disguise.weather"),
                                       hint: lang.localized("disguise.secret.weather"))
                        disguiseOption(type: .notes, icon: "note.text",
                                       name: lang.localized("disguise.notes"),
                                       hint: lang.localized("disguise.secret.notes"))
                    }

                    // Secret phrase (notes)
                    if selectedDisguise == .notes {
                        VStack(alignment: .leading, spacing: 8) {
                            Text(lang.localized("disguise.secretPhrase"))
                                .font(.scaled(size: 13, weight: .semibold))
                                .foregroundStyle(ink)
                            TextField(lang.localized("disguise.secretPhrase.placeholder"), text: $secretPhrase)
                                .font(.scaled(size: 16))
                                .textInputAutocapitalization(.never)
                                .autocorrectionDisabled()
                                .padding(14)
                                .background(
                                    RoundedRectangle(cornerRadius: 10)
                                        .stroke(Color(.separator).opacity(0.4), lineWidth: 1)
                                )
                                .onChange(of: secretPhrase) { _, newValue in
                                    disguiseService.setNotesSecretPhrase(newValue)
                                }
                                .accessibilityIdentifier("disguise.phrase")
                        }
                    }

                    // Unlock also sends a silent SOS?
                    HStack(alignment: .top) {
                        VStack(alignment: .leading, spacing: 3) {
                            Text(lang.localized("disguise.sosOnUnlock"))
                                .font(.scaled(size: 14, weight: .medium))
                                .foregroundStyle(ink)
                            Text(lang.localized("disguise.sosOnUnlock.desc"))
                                .font(.scaled(size: 12))
                                .foregroundStyle(.secondary)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                        Spacer()
                        Toggle("", isOn: Binding(
                            get: { disguiseService.silentSOSOnReveal },
                            set: { disguiseService.setSilentSOSOnReveal($0) }
                        ))
                        .labelsHidden()
                        .tint(alert)
                        .accessibilityIdentifier("disguise.sosOnUnlock")
                    }
                    .padding(12)
                    .background(
                        RoundedRectangle(cornerRadius: 12)
                            .stroke(Color(.separator).opacity(0.3), lineWidth: 1)
                    )

                    actions
                }
                .padding(16)
            }
            .background(Color(.systemBackground))
            .navigationTitle(lang.localized("disguise.title"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button { dismiss() } label: { Label(lang.localized("duress.close"), systemImage: "xmark") }
                }
            }
            .alert(lang.localized("disguise.confirm.title"), isPresented: $confirmTurnOn) {
                Button(lang.localized("disguise.activate")) {
                    disguiseService.activateDisguise(type: selectedDisguise)
                    dismiss()
                }
                Button(lang.localized("common.cancel"), role: .cancel) {}
            } message: {
                Text(lang.localized("disguise.confirm.message") + "\n\n" + unlockHint(selectedDisguise))
            }
            .onAppear {
                // The saved look (after an unlock the visible one is "none")
                let saved = disguiseService.configuredDisguise
                selectedDisguise = saved == .none ? .calculator : saved
                secretPhrase = disguiseService.notesSecretPhrase
            }
        }
    }

    // MARK: Parts

    private var statusCard: some View {
        HStack(spacing: 12) {
            Image(systemName: "eye.slash.fill")
                .font(.scaled(size: 22))
                .foregroundStyle(pro)
            VStack(alignment: .leading, spacing: 4) {
                Text(isOn
                     ? String(format: lang.localized("disguise.status.on"), name(disguiseService.configuredDisguise))
                     : lang.localized("disguise.status.off"))
                    .font(.scaled(size: 14, weight: .semibold))
                    .foregroundStyle(ink)
                    .accessibilityIdentifier("disguise.status")
                Text(lang.localized("disguise.info"))
                    .font(.scaled(size: 12))
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 0)
        }
        .padding(14)
        .background(
            RoundedRectangle(cornerRadius: 12)
                .fill(pro.opacity(0.06))
                .overlay(RoundedRectangle(cornerRadius: 12).stroke(pro.opacity(0.2), lineWidth: 1))
        )
    }

    @ViewBuilder
    private var actions: some View {
        if isOn {
            // Already on: a new look applies the next time the app leaves the screen
            if selectedDisguise != disguiseService.configuredDisguise {
                primaryButton(lang.localized("disguise.save"), icon: "checkmark") {
                    disguiseService.setDisguiseType(selectedDisguise)
                }
                .accessibilityIdentifier("disguise.save")
            }
            Button {
                disguiseService.deactivateDisguise()
            } label: {
                Text(lang.localized("disguise.deactivate"))
                    .font(.scaled(size: 16, weight: .semibold))
                    .foregroundStyle(alert)
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 14)
                    .background(RoundedRectangle(cornerRadius: 14).stroke(alert.opacity(0.5), lineWidth: 1))
            }
            .accessibilityIdentifier("disguise.deactivate")
        } else {
            primaryButton(lang.localized("disguise.activate"), icon: "eye.slash.fill") {
                confirmTurnOn = true
            }
            .accessibilityIdentifier("disguise.activate")
        }
    }

    private func primaryButton(_ title: String, icon: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 8) {
                Image(systemName: icon).font(.scaled(size: 16))
                Text(title).font(.scaled(size: 16, weight: .semibold))
            }
            .foregroundStyle(.white)
            .frame(maxWidth: .infinity)
            .padding(.vertical, 16)
            .background(RoundedRectangle(cornerRadius: 14).fill(pro))
        }
    }

    private func name(_ type: DisguiseType) -> String {
        switch type {
        case .calculator: return lang.localized("disguise.calculator")
        case .weather: return lang.localized("disguise.weather")
        case .notes: return lang.localized("disguise.notes")
        case .none: return ""
        }
    }

    private func unlockHint(_ type: DisguiseType) -> String {
        switch type {
        case .calculator: return lang.localized("disguise.secret.calculator")
        case .weather: return lang.localized("disguise.secret.weather")
        case .notes: return lang.localized("disguise.secret.notes") + " (" + disguiseService.notesSecretPhrase + ")"
        case .none: return ""
        }
    }

    private func disguiseOption(type: DisguiseType, icon: String, name: String, hint: String) -> some View {
        Button {
            selectedDisguise = type
        } label: {
            HStack(spacing: 12) {
                Image(systemName: icon)
                    .font(.scaled(size: 20))
                    .foregroundStyle(selectedDisguise == type ? .white : ink)
                    .frame(width: 28)
                VStack(alignment: .leading, spacing: 2) {
                    Text(name)
                        .font(.scaled(size: 14, weight: .medium))
                        .foregroundStyle(selectedDisguise == type ? .white : ink)
                    Text(hint)
                        .font(.scaled(size: 11))
                        .foregroundStyle(selectedDisguise == type ? .white.opacity(0.8) : .secondary)
                        .multilineTextAlignment(.leading)
                        .fixedSize(horizontal: false, vertical: true)
                }
                Spacer()
                if selectedDisguise == type {
                    Image(systemName: "checkmark.circle.fill")
                        .foregroundStyle(.white)
                }
            }
            .padding(12)
            .background(
                RoundedRectangle(cornerRadius: 10)
                    .fill(selectedDisguise == type ? pro : Color(.secondarySystemBackground))
            )
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("disguise.option.\(type.rawValue)")
    }
}
