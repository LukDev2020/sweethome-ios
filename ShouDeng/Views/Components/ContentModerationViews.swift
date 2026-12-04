import SwiftUI
import UIKit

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

private struct ContentModerationFlow: ViewModifier {
    @EnvironmentObject var coordinator: AppCoordinator
    @ObservedObject private var lang = LanguageManager.shared
    @Binding var report: ReportTarget?
    @Binding var block: BlockTarget?
    @State private var noMail = false
    @State private var thanks = false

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
            } message: { _ in
                Text(lang.localized("moderation.report.message"))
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
            .alert(lang.localized("moderation.noMail.title"), isPresented: $noMail) {
                Button(lang.localized("moderation.ok"), role: .cancel) {}
            } message: {
                Text(String(format: lang.localized("moderation.noMail.message"), ContentModeration.reportEmail))
            }
            .alert(lang.localized("moderation.thanks.title"), isPresented: $thanks) {
                Button(lang.localized("moderation.ok"), role: .cancel) {}
            } message: {
                Text(lang.localized("moderation.thanks.message"))
            }
    }

    private func send(_ target: ReportTarget, reason: ReportReason) {
        ContentModeration.shared.hide(target, owner: owner)
        // Explore Mode: sample content, nothing leaves the phone
        if ExploreMode.isActive {
            thanks = true
            return
        }
        let intro = lang.localized("moderation.mail.intro")
        guard let url = ContentModeration.reportMailURL(target: target, reason: reason,
                                                        reporterId: owner, intro: intro) else {
            fallBack(target, reason: reason, intro: intro)
            return
        }
        Task { @MainActor in
            let opened = await UIApplication.shared.open(url)
            if !opened { fallBack(target, reason: reason, intro: intro) }
        }
    }

    /// No Mail app: the report goes to the clipboard and the address is shown.
    private func fallBack(_ target: ReportTarget, reason: ReportReason, intro: String) {
        UIPasteboard.general.string = ContentModeration.reportBody(target: target, reason: reason,
                                                                   reporterId: owner, intro: intro)
        noMail = true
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

/// "People you blocked" with Unblock, shown under a feed or a crew when anyone is blocked.
struct BlockedPeopleRow: View {
    let owner: String?
    @ObservedObject private var moderation = ContentModeration.shared
    @ObservedObject private var lang = LanguageManager.shared

    var body: some View {
        let people = moderation.blockedPeople(owner: owner)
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
    }
}
