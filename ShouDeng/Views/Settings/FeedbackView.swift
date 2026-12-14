import SwiftUI
import PhotosUI

// MARK: - Settings → Feedback (问题反馈)
//
// A short form: what kind (problem, idea, payment, other), what happened, an optional
// screenshot and, on by default, the phone's diagnostic log (DiagnosticLog: no
// locations, no messages). Sent to POST /v1/feedback, kept with the account (deleted
// with it). Nothing needs Mail to be set up. On a failed send the text stays.

struct FeedbackView: View {
    @EnvironmentObject var coordinator: AppCoordinator
    @ObservedObject private var lang = LanguageManager.shared
    @Environment(\.dismiss) private var dismiss

    enum Category: String, CaseIterable { case bug, idea, payment, other }

    /// Same limits as the server (routes/feedback.ts)
    static let maxMessage = 5000
    static let maxDiagnostics = 190 * 1024
    static let maxScreenshotBytes = 2 * 1024 * 1024

    @State private var category: Category = .bug
    @State private var message = ""
    @State private var includeDiagnostics = true
    @State private var photoItem: PhotosPickerItem?
    @State private var screenshot: UIImage?
    @State private var sending = false
    @State private var error: String?
    @State private var sent = false
    @FocusState private var editing: Bool

    private func L(_ key: String) -> String { lang.localized(key) }

    private var trimmed: String { message.trimmingCharacters(in: .whitespacesAndNewlines) }
    private var canSend: Bool { !sending && !trimmed.isEmpty && trimmed.count <= Self.maxMessage }

    var body: some View {
        Form {
            Section {
                Picker(L("settings.feedback.category"), selection: $category) {
                    ForEach(Category.allCases, id: \.self) { c in
                        Text(L("settings.feedback.cat.\(c.rawValue)")).tag(c)
                    }
                }
                .pickerStyle(.segmented)
                .accessibilityIdentifier("feedback.category")
            }

            Section {
                ZStack(alignment: .topLeading) {
                    if message.isEmpty {
                        Text(L("settings.feedback.message.placeholder"))
                            .foregroundStyle(.secondary)
                            .padding(.top, 8)
                            .padding(.leading, 5)
                            .accessibilityHidden(true)
                    }
                    TextEditor(text: $message)
                        .frame(minHeight: 140)
                        .focused($editing)
                        .accessibilityLabel(L("settings.feedback.message.placeholder"))
                        .accessibilityIdentifier("feedback.message")
                }
            } footer: {
                if trimmed.count > Self.maxMessage {
                    Text("\(trimmed.count) / \(Self.maxMessage)").foregroundStyle(.red)
                }
            }

            Section {
                if let screenshot {
                    HStack(spacing: 12) {
                        Image(uiImage: screenshot)
                            .resizable()
                            .scaledToFit()
                            .frame(height: 90)
                            .clipShape(RoundedRectangle(cornerRadius: 8))
                        Spacer()
                        Button(role: .destructive) {
                            self.screenshot = nil
                            photoItem = nil
                        } label: {
                            Label(L("settings.feedback.screenshot.remove"), systemImage: "xmark.circle.fill")
                        }
                    }
                } else {
                    PhotosPicker(selection: $photoItem, matching: .images) {
                        Label(L("settings.feedback.screenshot.add"), systemImage: "photo.badge.plus")
                    }
                    .accessibilityIdentifier("feedback.screenshot")
                }
                Toggle(L("settings.feedback.diagnostics"), isOn: $includeDiagnostics)
                    .accessibilityIdentifier("feedback.diagnostics")
            } footer: {
                Text(L("settings.feedback.diagnostics.footer"))
            }

            Section {
                Button {
                    Task { await send() }
                } label: {
                    HStack {
                        Spacer()
                        if sending { ProgressView() } else { Text(L("settings.feedback.send")).bold() }
                        Spacer()
                    }
                }
                .disabled(!canSend)
                .accessibilityIdentifier("feedback.send")
            } footer: {
                VStack(alignment: .leading, spacing: 6) {
                    if let error {
                        Text(error).foregroundStyle(.red).accessibilityIdentifier("feedback.error")
                    }
                    Text(L("settings.feedback.footer"))
                }
            }
        }
        .navigationTitle(L("settings.feedback.title"))
        .navigationBarTitleDisplayMode(.inline)
        .scrollDismissesKeyboard(.interactively)
        .onChange(of: photoItem) { _, item in
            Task { await loadScreenshot(item) }
        }
        .alert(L("settings.feedback.sent.title"), isPresented: $sent) {
            Button(L("common.ok")) { dismiss() }
        } message: {
            Text(L("settings.feedback.sent.message"))
        }
    }

    // MARK: Sending

    private struct Payload: Encodable {
        let category: String
        let message: String
        let context: [String: String]
        let diagnostics: String?
        let screenshot: String?
    }

    private struct Sent: Decodable { let id: String }

    private func send() async {
        editing = false
        sending = true
        error = nil
        defer { sending = false }
        let jpeg = screenshot.flatMap(Self.jpeg)
        if screenshot != nil && jpeg == nil {
            error = L("settings.feedback.tooLarge")
            return
        }
        let body = Payload(category: category.rawValue,
                        message: trimmed,
                        context: context(),
                        diagnostics: includeDiagnostics ? diagnosticsText() : nil,
                        screenshot: jpeg?.base64EncodedString())
        do {
            let _: Sent = try await coordinator.apiClient.post("/v1/feedback", body: body)
            DiagnosticLog.shared.log(.app, "feedback sent", ["category": category.rawValue])
            sent = true
        } catch APIError.serverError(413) {
            error = L("settings.feedback.tooLarge")
        } catch {
            self.error = L("settings.feedback.failed")
        }
    }

    /// Which app, phone and screen this came from
    private func context() -> [String: String] {
        [
            "appVersion": AppVersion.display,
            "os": "iOS \(UIDevice.current.systemVersion)",
            "device": DiagnosticsView.deviceModel(),
            "language": lang.current.rawValue,
            "role": coordinator.isRiderMode ? "rider" : coordinator.userRole.rawValue,
        ]
    }

    /// The diagnostic log, newest end kept when it is too long for one send
    private func diagnosticsText() -> String? {
        let text = DiagnosticLog.shared.exportText(header: DiagnosticsView.header(coordinator: coordinator, lang: lang))
        guard text.utf8.count > Self.maxDiagnostics else { return text }
        return String(text.suffix(Self.maxDiagnostics / 2))
    }

    private func loadScreenshot(_ item: PhotosPickerItem?) async {
        guard let item, let data = try? await item.loadTransferable(type: Data.self),
              let image = UIImage(data: data) else { return }
        screenshot = image
    }

    /// At most 1600 px on the long side, as a JPEG under the server's 2 MB
    static func jpeg(_ image: UIImage) -> Data? {
        let longSide = max(image.size.width, image.size.height)
        let scale = min(1, 1600 / max(longSide, 1))
        let size = CGSize(width: image.size.width * scale, height: image.size.height * scale)
        let format = UIGraphicsImageRendererFormat.default()
        format.scale = 1
        let resized = UIGraphicsImageRenderer(size: size, format: format).image { _ in
            image.draw(in: CGRect(origin: .zero, size: size))
        }
        for quality in [0.7, 0.5, 0.3] as [CGFloat] {
            if let data = resized.jpegData(compressionQuality: quality), data.count <= maxScreenshotBytes { return data }
        }
        return nil
    }
}
