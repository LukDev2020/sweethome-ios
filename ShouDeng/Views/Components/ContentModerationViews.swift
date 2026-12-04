import SwiftUI
import UIKit
import MessageUI

// MARK: - Report / Block flow (see ContentModeration)
//
// Attach `.contentModerationFlow(report: $reportTarget, block: $blockTarget)` to a
// screen; set `reportTarget` to ask why and send a report, `blockTarget` to confirm
// a block.

/// A person to block.
struct BlockTarget: Identifiable, Equatable {
    let userId: String
    let name: String
    var id: String { userId }
}

/// The report email, filled in; the person taps Send in the mail form.
struct ReportMailDraft: Identifiable, Equatable {
    let id = UUID()
    let recipient: String
    let subject: String
    let body: String
}

private struct ContentModerationFlow: ViewModifier {
    @EnvironmentObject var coordinator: AppCoordinator
    @ObservedObject private var lang = LanguageManager.shared
    @Binding var report: ReportTarget?
    @Binding var block: BlockTarget?
    @State private var noMail = false
    @State private var mailDraft: ReportMailDraft?
    @State private var mailResult: MFMailComposeResult?
    /// Message of the "Thanks for telling us" alert (nil = not shown)
    @State private var thanks: String?

    private var owner: String? { coordinator.currentUser?.id }

    func body(content: Content) -> some View {
        content
            .confirmationDialog(
                lang.localized("moderation.report.title"),
                isPresented: Binding(get: { report != nil }, set: { if !$0 { report = nil } }),
                titleVisibility: .visible,
                presenting: report
            ) { target in
                ForEach(ReportReason.allCases) { reason in
                    Button(lang.localized(reason.titleKey)) { send(target, reason: reason) }
                }
                Button(lang.localized("moderation.cancel"), role: .cancel) {}
            } message: { target in
                Text(lang.localized(target.kind.hidesOnReport ? "moderation.report.message"
                                                              : "moderation.report.messageMember"))
            }
            .alert(
                String(format: lang.localized("moderation.block.title"), block?.name ?? ""),
                isPresented: Binding(get: { block != nil }, set: { if !$0 { block = nil } }),
                presenting: block
            ) { target in
                Button(lang.localized("moderation.block"), role: .destructive) {
                    ContentModeration.shared.block(userId: target.userId, name: target.name, owner: owner)
                }
                Button(lang.localized("moderation.cancel"), role: .cancel) {}
            } message: { _ in
                Text(lang.localized("moderation.block.message"))
            }
            .sheet(item: $mailDraft, onDismiss: {
                // Thank only for a report that actually left the phone
                if mailResult == .sent { thanks = lang.localized("moderation.sent.message") }
                mailResult = nil
            }) { draft in
                ReportMailComposer(draft: draft) { result in
                    mailResult = result
                    mailDraft = nil
                }
                .ignoresSafeArea()
            }
            .alert(lang.localized("moderation.noMail.title"), isPresented: $noMail) {
                Button(lang.localized("moderation.ok"), role: .cancel) {}
            } message: {
                Text(String(format: lang.localized("moderation.noMail.message"), ContentModeration.reportEmail))
            }
            .alert(lang.localized("moderation.thanks.title"),
                   isPresented: Binding(get: { thanks != nil }, set: { if !$0 { thanks = nil } })) {
                Button(lang.localized("moderation.ok"), role: .cancel) {}
            } message: {
                Text(thanks ?? "")
            }
    }

    private func send(_ target: ReportTarget, reason: ReportReason) {
        // Posts, replies and notes go away at once; a crew member stays (block to hide them)
        ContentModeration.shared.hide(target, owner: owner)
        // Explore Mode: sample content, nothing leaves the phone
        if ExploreMode.isActive {
            present {
                thanks = lang.localized(target.kind.hidesOnReport ? "moderation.thanks.message"
                                                                  : "moderation.thanks.messageMember")
            }
            return
        }
        let intro = lang.localized("moderation.mail.intro")
        let body = ContentModeration.reportBody(target: target, reason: reason, reporterId: owner, intro: intro)
        // With no mail account, opening a mail link still "succeeds" (on Mail's account setup)
        // and the report would go nowhere, so check for an account first.
        if MFMailComposeViewController.canSendMail() {
            let draft = ReportMailDraft(recipient: ContentModeration.reportEmail,
                                        subject: ContentModeration.reportSubject(target: target, reason: reason),
                                        body: body)
            present { mailDraft = draft }
        } else {
            // No mail account: the report goes to the clipboard and the address is shown.
            UIPasteboard.general.string = body
            present { noMail = true }
        }
    }

    /// Shows the next sheet or alert once the reasons dialog has gone away.
    private func present(_ show: @escaping @MainActor () -> Void) {
        Task { @MainActor in
            try? await Task.sleep(for: .milliseconds(350))
            show()
        }
    }
}

/// Mail form with the report filled in
private struct ReportMailComposer: UIViewControllerRepresentable {
    let draft: ReportMailDraft
    let onFinish: (MFMailComposeResult) -> Void

    func makeUIViewController(context: Context) -> MFMailComposeViewController {
        let vc = MFMailComposeViewController()
        vc.setToRecipients([draft.recipient])
        vc.setSubject(draft.subject)
        vc.setMessageBody(draft.body, isHTML: false)
        vc.mailComposeDelegate = context.coordinator
        return vc
    }

    func updateUIViewController(_ vc: MFMailComposeViewController, context: Context) {}

    func makeCoordinator() -> Delegate { Delegate(onFinish: onFinish) }

    final class Delegate: NSObject, MFMailComposeViewControllerDelegate {
        let onFinish: (MFMailComposeResult) -> Void
        init(onFinish: @escaping (MFMailComposeResult) -> Void) { self.onFinish = onFinish }

        func mailComposeController(_ controller: MFMailComposeViewController,
                                   didFinishWith result: MFMailComposeResult, error: Error?) {
            onFinish(result)
        }
    }
}

extension View {
    func contentModerationFlow(report: Binding<ReportTarget?>, block: Binding<BlockTarget?>) -> some View {
        modifier(ContentModerationFlow(report: report, block: block))
    }
}

/// "…" menu with Report and Block, for content someone else wrote.
struct ModerationMenu: View {
    let target: ReportTarget
    /// nil = no Block item (e.g. a caution note, whose author isn't known)
    let blockTarget: BlockTarget?
    @Binding var report: ReportTarget?
    @Binding var block: BlockTarget?
    var hideTitleKey: String? = nil
    var onHide: (() -> Void)? = nil
    @ObservedObject private var lang = LanguageManager.shared

    var body: some View {
        Menu {
            Button {
                report = target
            } label: {
                Label(lang.localized("moderation.report"), systemImage: "flag")
            }
            if let hideTitleKey, let onHide {
                Button {
                    onHide()
                } label: {
                    Label(lang.localized(hideTitleKey), systemImage: "eye.slash")
                }
            }
            if let blockTarget {
                Button(role: .destructive) {
                    block = blockTarget
                } label: {
                    Label(String(format: lang.localized("moderation.blockPerson"), blockTarget.name), systemImage: "hand.raised")
                }
            }
        } label: {
            Image(systemName: "ellipsis")
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(.secondary)
                .frame(width: 32, height: 28)
                .contentShape(Rectangle())
        }
        .accessibilityLabel(lang.localized("moderation.more"))
        .accessibilityIdentifier("moderation.menu.\(target.id)")
    }
}

/// "Blocked people" with Unblock, and "Hidden items" with Show them again, shown under
/// a feed or a crew when anyone is blocked or anything is hidden.
struct BlockedPeopleRow: View {
    let owner: String?
    /// Which hidden items this screen can show again (feed: posts and replies; crew: notes)
    var hiddenKinds: Set<ReportTarget.Kind> = []
    @ObservedObject private var moderation = ContentModeration.shared
    @ObservedObject private var lang = LanguageManager.shared

    var body: some View {
        let people = moderation.blockedPeople(owner: owner)
        let hidden = moderation.hiddenCount(kinds: hiddenKinds, owner: owner)
        if !people.isEmpty || hidden > 0 {
            HStack(spacing: 16) {
                if !people.isEmpty {
                    Menu {
                        ForEach(people, id: \.id) { person in
                            Button(String(format: lang.localized("moderation.unblockPerson"), person.name)) {
                                moderation.unblock(userId: person.id, owner: owner)
                            }
                        }
                    } label: {
                        Label(String(format: lang.localized("moderation.blockedCount"), people.count), systemImage: "hand.raised")
                            .font(.scaled(size: 12))
                            .foregroundStyle(.secondary)
                    }
                    .accessibilityIdentifier("moderation.blockedPeople")
                }
                if hidden > 0 {
                    Menu {
                        Button {
                            moderation.showHidden(kinds: hiddenKinds, owner: owner)
                        } label: {
                            Label(lang.localized("moderation.showHidden"), systemImage: "eye")
                        }
                    } label: {
                        Label(String(format: lang.localized("moderation.hiddenCount"), hidden), systemImage: "eye.slash")
                            .font(.scaled(size: 12))
                            .foregroundStyle(.secondary)
                    }
                    .accessibilityIdentifier("moderation.hiddenItems")
                }
            }
        }
    }
}
