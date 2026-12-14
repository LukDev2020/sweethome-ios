import SwiftUI
import MessageUI

// MARK: - Settings → About → Diagnostics
//
// What the app did on this phone in the last 7 days (DiagnosticLog): SOS sent and
// confirmed, uploads, permission and GPS changes. No locations, no messages.
// It leaves the phone only when the person taps "Send to support".

struct DiagnosticsView: View {
    @EnvironmentObject var coordinator: AppCoordinator
    @ObservedObject private var lang = LanguageManager.shared

    /// Same address the sign-in and plan screens use for support
    static let supportEmail = "omniwebb2024@gmail.com"
    /// The screen shows the newest this many; the export has everything
    static let shownLimit = 500

    var log: DiagnosticLog = .shared

    @State private var entries: [DiagnosticEntry] = []
    @State private var filter: DiagnosticCategory?
    @State private var exportURL: URL?
    @State private var showMail = false
    @State private var showShare = false
    @State private var confirmClear = false

    private func L(_ key: String) -> String { lang.localized(key) }

    private var shown: [DiagnosticEntry] {
        let list = filter.map { f in entries.filter { $0.category == f } } ?? entries
        return Array(list.prefix(Self.shownLimit))
    }

    var body: some View {
        List {
            Section {
                Button {
                    send()
                } label: {
                    Label(L("settings.diagnostics.send"), systemImage: "envelope.fill")
                }
                .disabled(entries.isEmpty)
                Button(role: .destructive) {
                    confirmClear = true
                } label: {
                    Label(L("settings.diagnostics.clear"), systemImage: "trash")
                }
                .disabled(entries.isEmpty)
            } footer: {
                Text(L("settings.diagnostics.privacy"))
            }

            Section {
                Picker(L("settings.diagnostics.filter"), selection: $filter) {
                    Text(L("settings.diagnostics.filter.all")).tag(DiagnosticCategory?.none)
                    ForEach(DiagnosticCategory.allCases, id: \.self) { c in
                        Text(Self.label(c, lang: lang)).tag(DiagnosticCategory?.some(c))
                    }
                }
                if shown.isEmpty {
                    Text(L("settings.diagnostics.empty"))
                        .foregroundStyle(.secondary)
                } else {
                    ForEach(Array(shown.enumerated()), id: \.offset) { _, e in
                        DiagnosticRow(entry: e, categoryLabel: Self.label(e.category, lang: lang))
                    }
                }
            } header: {
                Text(String(format: L("settings.diagnostics.count"), entries.count))
            }
        }
        .navigationTitle(L("settings.diagnostics.title"))
        .navigationBarTitleDisplayMode(.inline)
        .onAppear(perform: reload)
        .refreshable { reload() }
        .confirmationDialog(L("settings.diagnostics.clear.confirm"), isPresented: $confirmClear, titleVisibility: .visible) {
            Button(L("settings.diagnostics.clear"), role: .destructive) {
                log.clear()
                reload()
            }
            Button(L("settings.action.cancel"), role: .cancel) {}
        } message: {
            Text(L("settings.diagnostics.clear.message"))
        }
        .sheet(isPresented: $showMail) {
            if let exportURL {
                DiagnosticsMailView(fileURL: exportURL, recipient: Self.supportEmail,
                                    subject: "Beaconify diagnostics \(AppVersion.display)")
                    .ignoresSafeArea()
            }
        }
        .sheet(isPresented: $showShare) {
            if let exportURL { ShareSheet(items: [exportURL]) }
        }
    }

    private func reload() {
        log.waitForWrites()
        entries = log.entries()
    }

    /// Mail with the file attached when Mail is set up; otherwise the share sheet
    private func send() {
        guard let url = log.exportFile(header: exportHeader()) else { return }
        exportURL = url
        if MFMailComposeViewController.canSendMail() { showMail = true } else { showShare = true }
    }

    /// Who and what this came from, so support can match it to the server log
    private func exportHeader() -> [String] { Self.header(coordinator: coordinator, lang: lang) }

    /// The export's first lines (also sent with Settings → Feedback)
    @MainActor static func header(coordinator: AppCoordinator, lang: LanguageManager) -> [String] {
        let role = coordinator.isRiderMode ? "rider" : coordinator.userRole.rawValue
        var lines = [
            "Beaconify diagnostics",
            "App \(AppVersion.display) · iOS \(UIDevice.current.systemVersion) · \(deviceModel())",
            "Language \(lang.current.rawValue) · Role \(role)",
        ]
        if let id = coordinator.authManager.currentUserId { lines.append("Account \(id)") }
        lines.append("No locations or messages are recorded in this log.")
        return lines
    }

    /// Hardware model ("iPhone18,1")
    static func deviceModel() -> String {
        var machine = utsname()
        uname(&machine)
        return withUnsafePointer(to: &machine.machine) {
            $0.withMemoryRebound(to: CChar.self, capacity: 1) { String(cString: $0) }
        }
    }

    static func label(_ c: DiagnosticCategory, lang: LanguageManager) -> String {
        lang.localized("settings.diagnostics.cat.\(c.rawValue)")
    }

    static func icon(_ c: DiagnosticCategory) -> (String, Color) {
        switch c {
        case .sos: return ("sos", SettingsTint.sos)
        case .upload: return ("arrow.up.circle.fill", SettingsTint.blue)
        case .permission: return ("hand.raised.fill", SettingsTint.amber)
        case .gps: return ("location.fill", SettingsTint.safe)
        case .push: return ("bell.fill", SettingsTint.pro)
        case .auth: return ("person.crop.circle.fill", SettingsTint.gray)
        case .app: return ("app.badge", SettingsTint.gray)
        case .network: return ("network", SettingsTint.blue)
        }
    }
}

private struct DiagnosticRow: View {
    let entry: DiagnosticEntry
    let categoryLabel: String

    var body: some View {
        let (icon, tint) = DiagnosticsView.icon(entry.category)
        HStack(alignment: .top, spacing: 10) {
            Image(systemName: icon)
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(tint)
                .frame(width: 20)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                HStack {
                    Text(categoryLabel).font(.scaled(size: 12, weight: .semibold)).foregroundStyle(tint)
                    Spacer()
                    Text(entry.ts, format: .dateTime.month(.abbreviated).day().hour().minute().second())
                        .font(.scaled(size: 11))
                        .foregroundStyle(.secondary)
                        .monospacedDigit()
                }
                Text(entry.summary)
                    .font(.system(size: 13, design: .monospaced))
                    .fixedSize(horizontal: false, vertical: true)
                    .textSelection(.enabled)
            }
        }
        .padding(.vertical, 2)
        .accessibilityElement(children: .combine)
    }
}

/// Mail compose with the diagnostics file attached
private struct DiagnosticsMailView: UIViewControllerRepresentable {
    let fileURL: URL
    let recipient: String
    let subject: String
    @Environment(\.dismiss) private var dismiss

    func makeUIViewController(context: Context) -> MFMailComposeViewController {
        let vc = MFMailComposeViewController()
        vc.mailComposeDelegate = context.coordinator
        vc.setToRecipients([recipient])
        vc.setSubject(subject)
        if let data = try? Data(contentsOf: fileURL) {
            vc.addAttachmentData(data, mimeType: "text/plain", fileName: fileURL.lastPathComponent)
        }
        return vc
    }

    func updateUIViewController(_ vc: MFMailComposeViewController, context: Context) {}

    func makeCoordinator() -> Coordinator { Coordinator(dismiss: { dismiss() }) }

    final class Coordinator: NSObject, MFMailComposeViewControllerDelegate {
        let dismiss: () -> Void
        init(dismiss: @escaping () -> Void) { self.dismiss = dismiss }
        func mailComposeController(_ controller: MFMailComposeViewController,
                                   didFinishWith result: MFMailComposeResult, error: Error?) {
            if result == .sent { Diag.log(.app, "diagnosticsSent") }
            dismiss()
        }
    }
}
