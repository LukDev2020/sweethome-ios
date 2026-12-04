import Foundation

// MARK: - Report and block (App Store guideline 1.2)
//
// The family feed (posts, replies, photos) and rider crews (members, caution notes)
// carry content other people wrote. Anyone can:
//   - Report a post, reply, crew member or caution note. The report opens in the
//     in-app mail form, addressed to support and filled in (what, who, why); with no
//     mail account on the phone it is copied and the support address is shown.
//     A reported post, reply or caution note is hidden on this phone straight away
//     and can be shown again ("Hidden items"). A reported crew member is NOT hidden:
//     their live location matters for safety, and only blocking hides a person.
//   - Block a person: their posts, replies and crew details are hidden on this phone
//     (an SOS from them is never hidden). Blocking can be undone.
// The lists are kept per signed-in account on this phone; in Explore Mode they stay
// in memory only.

/// Something written by someone else that can be reported.
struct ReportTarget: Identifiable, Equatable {
    enum Kind: String, CaseIterable {
        case post
        case comment
        case crewMember = "crew_member"
        case crewCaution = "crew_caution"

        /// Whether reporting this hides it on this phone. A crew member stays: hiding a
        /// crew mate's live location after a mistaken tap would be unsafe, and blocking
        /// is the way to hide a person.
        var hidesOnReport: Bool { self != .crewMember }
    }

    let kind: Kind
    let contentId: String
    let authorId: String?
    let authorName: String?
    /// The text shown in the app (trimmed in the report)
    let excerpt: String

    /// Also the key under which a reported item is hidden
    var id: String { "\(kind.rawValue):\(contentId)" }
}

/// Why something is reported.
enum ReportReason: String, CaseIterable, Identifiable {
    case abuse
    case sexualOrViolent = "sexual_or_violent"
    case spam
    case other

    var id: String { rawValue }

    /// Localizable.strings key of the button
    var titleKey: String {
        switch self {
        case .abuse: return "moderation.reason.abuse"
        case .sexualOrViolent: return "moderation.reason.sexual"
        case .spam: return "moderation.reason.spam"
        case .other: return "moderation.reason.other"
        }
    }
}

@MainActor
final class ContentModeration: ObservableObject {
    static let shared = ContentModeration()

    /// Published support address (also in the Privacy Policy and Terms)
    nonisolated static let reportEmail = "omniwebb2024@gmail.com"
    nonisolated static let excerptLimit = 500

    struct Lists: Codable, Equatable {
        /// userId → name shown when blocked (for the Unblock list)
        var blocked: [String: String] = [:]
        /// ReportTarget ids hidden after a report
        var hidden: Set<String> = []
    }

    @Published private(set) var cache: [String: Lists] = [:]

    private let defaults: UserDefaults
    private let persists: () -> Bool

    init(defaults: UserDefaults = .standard, persists: @escaping () -> Bool = { !ExploreMode.isActive }) {
        self.defaults = defaults
        self.persists = persists
    }

    private static func storageKey(_ owner: String) -> String { "moderation.v1.\(owner)" }

    func lists(for owner: String?) -> Lists {
        guard let owner, !owner.isEmpty else { return Lists() }
        if let cached = cache[owner] { return cached }
        guard persists(),
              let data = defaults.data(forKey: Self.storageKey(owner)),
              let stored = try? JSONDecoder().decode(Lists.self, from: data) else { return Lists() }
        return stored
    }

    private func update(_ owner: String?, _ change: (inout Lists) -> Void) {
        guard let owner, !owner.isEmpty else { return }
        var l = lists(for: owner)
        change(&l)
        cache[owner] = l
        if persists(), let data = try? JSONEncoder().encode(l) {
            defaults.set(data, forKey: Self.storageKey(owner))
        }
    }

    // MARK: Block

    func block(userId: String, name: String, owner: String?) {
        guard !userId.isEmpty, userId != owner else { return }
        update(owner) { $0.blocked[userId] = name }
    }

    func unblock(userId: String, owner: String?) {
        update(owner) { $0.blocked[userId] = nil }
    }

    func isBlocked(_ userId: String, owner: String?) -> Bool {
        lists(for: owner).blocked[userId] != nil
    }

    /// Blocked people, by name
    func blockedPeople(owner: String?) -> [(id: String, name: String)] {
        lists(for: owner).blocked.map { (id: $0.key, name: $0.value) }
            .sorted { $0.name.localizedCaseInsensitiveCompare($1.name) == .orderedAscending }
    }

    // MARK: Hide (after a report)

    /// Hides a reported (or "Hide") item on this phone. Crew members are never hidden.
    func hide(_ target: ReportTarget, owner: String?) {
        guard target.kind.hidesOnReport else { return }
        update(owner) { $0.hidden.insert(target.id) }
    }

    func isHidden(_ kind: ReportTarget.Kind, id: String, owner: String?) -> Bool {
        kind.hidesOnReport && lists(for: owner).hidden.contains("\(kind.rawValue):\(id)")
    }

    /// Number of hidden items of these kinds (for "Hidden items: n")
    func hiddenCount(kinds: Set<ReportTarget.Kind>, owner: String?) -> Int {
        let prefixes = kinds.filter(\.hidesOnReport).map { "\($0.rawValue):" }
        return lists(for: owner).hidden.filter { id in prefixes.contains { id.hasPrefix($0) } }.count
    }

    /// "Show them again": un-hides every hidden item of these kinds
    func showHidden(kinds: Set<ReportTarget.Kind>, owner: String?) {
        let prefixes = kinds.map { "\($0.rawValue):" }
        update(owner) { l in l.hidden = l.hidden.filter { id in !prefixes.contains { id.hasPrefix($0) } } }
    }

    // MARK: Filters

    /// Posts and replies without blocked people and reported items. Own posts always stay.
    func visiblePosts(_ posts: [FamilyPost], owner: String?) -> [FamilyPost] {
        let l = lists(for: owner)
        guard !l.blocked.isEmpty || !l.hidden.isEmpty else { return posts }
        return posts.compactMap { post in
            let own = post.authorId == owner
            if !own && (l.blocked[post.authorId] != nil || l.hidden.contains("post:\(post.id)")) { return nil }
            var p = post
            let kept = post.comments.filter { c in
                c.authorId == owner || (l.blocked[c.authorId] == nil && !l.hidden.contains("comment:\(c.id)"))
            }
            if kept.count != post.comments.count {
                p.comments = kept
                p.commentCount = max(0, post.commentCount - (post.comments.count - kept.count))
            }
            return p
        }
    }

    /// Number of posts hidden because of a block or a report
    func hiddenPostCount(_ posts: [FamilyPost], owner: String?) -> Int {
        posts.count - visiblePosts(posts, owner: owner).count
    }

    /// Crew without blocked people. A report alone never hides a member (an older
    /// build stored "crew_member:" ids in the hidden list; they are ignored).
    func visibleMembers(_ members: [CrewMember], owner: String?) -> [CrewMember] {
        let l = lists(for: owner)
        return members.filter { $0.id == owner || l.blocked[$0.id] == nil }
    }

    func visibleCautions(_ cautions: [CrewCaution], owner: String?) -> [CrewCaution] {
        let l = lists(for: owner)
        return cautions.filter { !l.hidden.contains("crew_caution:\($0.id)") }
    }

    // MARK: Report email

    /// Subject of the report email (English, for the support inbox)
    nonisolated static func reportSubject(target: ReportTarget, reason: ReportReason) -> String {
        "Beaconify report: \(target.kind.rawValue) (\(reason.rawValue))"
    }

    /// Report body. `intro` is the localized line the reporter sees above the details.
    nonisolated static func reportBody(target: ReportTarget, reason: ReportReason, reporterId: String?,
                           intro: String, date: Date = Date(),
                           appVersion: String = ContentModeration.appVersion) -> String {
        var excerpt = target.excerpt.trimmingCharacters(in: .whitespacesAndNewlines)
        if excerpt.count > excerptLimit { excerpt = String(excerpt.prefix(excerptLimit)) + "…" }
        let author = [target.authorName, target.authorId.map { "(\($0))" }]
            .compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " ")
        let time = ISO8601DateFormatter().string(from: date)
        return """
        \(intro)



        ----
        Type: \(target.kind.rawValue)
        Reason: \(reason.rawValue)
        Item ID: \(target.contentId)
        Author: \(author.isEmpty ? "-" : author)
        Content: \(excerpt.isEmpty ? "-" : excerpt)
        Reported by: \(reporterId ?? "-")
        Time: \(time)
        App: \(appVersion)
        """
    }

    nonisolated static var appVersion: String {
        let info = Bundle.main.infoDictionary
        let version = info?["CFBundleShortVersionString"] as? String ?? "?"
        let build = info?["CFBundleVersion"] as? String ?? "?"
        return "\(version) (\(build))"
    }
}
