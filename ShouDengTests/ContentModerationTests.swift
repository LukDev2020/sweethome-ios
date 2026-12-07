import XCTest
import UIKit
@testable import ShouDeng

/// 1.0 review hardening (build 72): report / block for content other people wrote
/// (guideline 1.2), the paywall's auto-renewal line names a total (3.1.2), no copy
/// promises texts or calls that aren't switched on, no dead "Upgrade required" export
/// rows, no fall-detection copy, and the privacy manifest lists messages.
@MainActor
final class ContentModerationTests: XCTestCase {

    private static let languages = ["en", "zh-Hans", "zh-Hant", "ja", "fr"]

    private var repoRoot: URL {
        URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
    }

    private func defaults() -> UserDefaults {
        UserDefaults(suiteName: "moderation-tests-\(UUID().uuidString)")!
    }

    private func post(_ id: String, by author: String, comments: [FamilyComment] = []) -> FamilyPost {
        FamilyPost(id: id, authorId: author, authorName: author.capitalized, authorInitial: "X", authorAvatarPath: nil,
                   text: "post \(id)", mediaURLs: [], createdAt: Date(), comments: comments,
                   commentCount: comments.count + 1, latitude: nil, longitude: nil, locationName: nil)
    }

    private func comment(_ id: String, by author: String) -> FamilyComment {
        FamilyComment(id: id, authorId: author, authorName: author.capitalized, authorInitial: "X",
                      authorAvatarPath: nil, text: "reply \(id)", createdAt: Date())
    }

    private func member(_ id: String) -> CrewMember {
        CrewMember(id: id, name: id.capitalized, initial: "X", onShift: true, latitude: nil, longitude: nil,
                   locationAt: nil, distanceM: nil)
    }

    private func table(_ name: String, _ lang: String) throws -> [String: String] {
        let bundle = Bundle(for: AppCoordinator.self)
        let url = try XCTUnwrap(bundle.url(forResource: name, withExtension: "strings", subdirectory: nil, localization: lang),
                                "\(name).strings missing for \(lang)")
        return try XCTUnwrap(NSDictionary(contentsOf: url) as? [String: String])
    }

    // MARK: - Block

    func testBlockingHidesTheirPostsAndRepliesButNeverMine() {
        let m = ContentModeration(defaults: defaults(), persists: { true })
        let posts = [
            post("p1", by: "uncle", comments: [comment("c1", by: "me"), comment("c2", by: "aunt")]),
            post("p2", by: "me", comments: [comment("c3", by: "uncle"), comment("c4", by: "aunt")]),
            post("p3", by: "aunt"),
        ]
        XCTAssertEqual(m.visiblePosts(posts, owner: "me"), posts, "nothing blocked: unchanged")

        m.block(userId: "uncle", name: "Uncle", owner: "me")
        let visible = m.visiblePosts(posts, owner: "me")
        XCTAssertEqual(visible.map(\.id), ["p2", "p3"])
        let mine = visible[0]
        XCTAssertEqual(mine.comments.map(\.id), ["c4"], "the blocked person's reply under my post is hidden")
        XCTAssertEqual(mine.commentCount, 2, "count drops by the hidden reply")
        XCTAssertEqual(m.hiddenPostCount(posts, owner: "me"), 1)
        XCTAssertTrue(m.isBlocked("uncle", owner: "me"))
        XCTAssertEqual(m.blockedPeople(owner: "me").map(\.name), ["Uncle"])

        m.unblock(userId: "uncle", owner: "me")
        XCTAssertEqual(m.visiblePosts(posts, owner: "me"), posts, "unblock brings everything back")
    }

    func testCannotBlockYourselfOrNobody() {
        let m = ContentModeration(defaults: defaults(), persists: { true })
        m.block(userId: "me", name: "Me", owner: "me")
        m.block(userId: "", name: "?", owner: "me")
        m.block(userId: "uncle", name: "Uncle", owner: nil)
        XCTAssertTrue(m.blockedPeople(owner: "me").isEmpty)
        XCTAssertTrue(m.blockedPeople(owner: nil).isEmpty)
    }

    // MARK: - Report hides the item

    func testReportedPostOrReplyIsHiddenAlone() {
        let m = ContentModeration(defaults: defaults(), persists: { true })
        let posts = [post("p1", by: "aunt", comments: [comment("c1", by: "aunt"), comment("c2", by: "uncle")]),
                     post("p2", by: "aunt")]
        m.hide(ReportTarget(kind: .post, contentId: "p2", authorId: "aunt", authorName: "Aunt", excerpt: ""), owner: "me")
        m.hide(ReportTarget(kind: .comment, contentId: "c2", authorId: "uncle", authorName: "Uncle", excerpt: ""), owner: "me")
        let visible = m.visiblePosts(posts, owner: "me")
        XCTAssertEqual(visible.map(\.id), ["p1"])
        XCTAssertEqual(visible[0].comments.map(\.id), ["c1"])
        XCTAssertFalse(m.isBlocked("aunt", owner: "me"), "a report doesn't block the person")
    }

    func testCrewFilters() {
        let m = ContentModeration(defaults: defaults(), persists: { true })
        let members = [member("me"), member("kai"), member("lee")]
        let cautions = [CrewCaution(id: "k1", latitude: 1, longitude: 2, note: "dog", createdAt: nil),
                        CrewCaution(id: "k2", latitude: 1, longitude: 2, note: "rude text", createdAt: nil)]
        m.block(userId: "kai", name: "Kai", owner: "me")
        m.hide(ReportTarget(kind: .crewCaution, contentId: "k2", authorId: nil, authorName: nil, excerpt: "rude text"), owner: "me")
        XCTAssertEqual(m.visibleMembers(members, owner: "me").map(\.id), ["me", "lee"])
        XCTAssertEqual(m.visibleCautions(cautions, owner: "me").map(\.id), ["k1"])
        XCTAssertTrue(m.isHidden(.crewCaution, id: "k2", owner: "me"))
    }

    /// A mistaken Report on a crew mate must not take their live location off the map;
    /// only Block hides a person.
    func testReportingACrewMemberDoesNotHideThem() throws {
        let d = defaults()
        let m = ContentModeration(defaults: d, persists: { true })
        let members = [member("me"), member("kai")]
        XCTAssertFalse(ReportTarget.Kind.crewMember.hidesOnReport)
        m.hide(ReportTarget(kind: .crewMember, contentId: "kai", authorId: "kai", authorName: "Kai", excerpt: "Kai"), owner: "me")
        XCTAssertEqual(m.visibleMembers(members, owner: "me").map(\.id), ["me", "kai"])
        XCTAssertFalse(m.isHidden(.crewMember, id: "kai", owner: "me"))
        XCTAssertEqual(m.hiddenCount(kinds: Set(ReportTarget.Kind.allCases), owner: "me"), 0)

        // An earlier build stored the member as hidden: they still show
        var legacy = ContentModeration.Lists()
        legacy.hidden = ["crew_member:kai"]
        d.set(try JSONEncoder().encode(legacy), forKey: "moderation.v1.me")
        let relaunched = ContentModeration(defaults: d, persists: { true })
        XCTAssertEqual(relaunched.visibleMembers(members, owner: "me").map(\.id), ["me", "kai"])
    }

    // MARK: - Show hidden items again

    func testHiddenPostsAndRepliesCanBeShownAgain() {
        let d = defaults()
        let m = ContentModeration(defaults: d, persists: { true })
        let posts = [post("p1", by: "aunt", comments: [comment("c1", by: "uncle")]), post("p2", by: "aunt")]
        m.hide(ReportTarget(kind: .post, contentId: "p2", authorId: "aunt", authorName: "Aunt", excerpt: ""), owner: "me")
        m.hide(ReportTarget(kind: .comment, contentId: "c1", authorId: "uncle", authorName: "Uncle", excerpt: ""), owner: "me")
        m.hide(ReportTarget(kind: .crewCaution, contentId: "k1", authorId: nil, authorName: nil, excerpt: ""), owner: "me")
        m.block(userId: "uncle", name: "Uncle", owner: "me")
        XCTAssertEqual(m.hiddenCount(kinds: [.post, .comment], owner: "me"), 2)
        XCTAssertEqual(m.hiddenCount(kinds: [.crewCaution], owner: "me"), 1)

        m.unblock(userId: "uncle", owner: "me")
        m.showHidden(kinds: [.post, .comment], owner: "me")
        XCTAssertEqual(m.visiblePosts(posts, owner: "me"), posts, "the feed is back as it was")
        XCTAssertEqual(m.hiddenCount(kinds: [.post, .comment], owner: "me"), 0)
        XCTAssertTrue(m.isHidden(.crewCaution, id: "k1", owner: "me"), "the feed's Show again leaves crew notes alone")

        let relaunched = ContentModeration(defaults: d, persists: { true })
        XCTAssertFalse(relaunched.isHidden(.post, id: "p2", owner: "me"), "stays shown after a relaunch")
        relaunched.showHidden(kinds: [.crewCaution], owner: "me")
        XCTAssertEqual(relaunched.hiddenCount(kinds: Set(ReportTarget.Kind.allCases), owner: "me"), 0)
        XCTAssertFalse(relaunched.isBlocked("uncle", owner: "me"))
    }

    func testBlockingStillHidesSomeoneAfterShowAgain() {
        let m = ContentModeration(defaults: defaults(), persists: { true })
        let posts = [post("p1", by: "uncle"), post("p2", by: "aunt")]
        m.block(userId: "uncle", name: "Uncle", owner: "me")
        m.hide(ReportTarget(kind: .post, contentId: "p2", authorId: "aunt", authorName: "Aunt", excerpt: ""), owner: "me")
        m.showHidden(kinds: [.post, .comment], owner: "me")
        XCTAssertEqual(m.visiblePosts(posts, owner: "me").map(\.id), ["p2"], "Show again doesn't unblock anyone")
    }

    // MARK: - Storage

    func testListsAreKeptPerAccount() {
        let d = defaults()
        let a = ContentModeration(defaults: d, persists: { true })
        a.block(userId: "uncle", name: "Uncle", owner: "me")
        a.hide(ReportTarget(kind: .post, contentId: "p9", authorId: "x", authorName: nil, excerpt: ""), owner: "me")

        let b = ContentModeration(defaults: d, persists: { true })
        XCTAssertTrue(b.isBlocked("uncle", owner: "me"), "survives a relaunch")
        XCTAssertTrue(b.isHidden(.post, id: "p9", owner: "me"))
        XCTAssertFalse(b.isBlocked("uncle", owner: "someoneElse"), "another account on this phone has its own list")
    }

    func testExploreModeKeepsNothingOnDisk() {
        let d = defaults()
        let demo = ContentModeration(defaults: d, persists: { false })
        demo.block(userId: "uncle", name: "Uncle", owner: "demo-user")
        XCTAssertTrue(demo.isBlocked("uncle", owner: "demo-user"), "works for the session")
        XCTAssertTrue(d.dictionaryRepresentation().keys.filter { $0.hasPrefix("moderation.") }.isEmpty)
    }

    // MARK: - Report email

    func testReportMailIsAddressedToSupportAndCarriesTheDetails() throws {
        let target = ReportTarget(kind: .comment, contentId: "c42", authorId: "uid-7", authorName: "Uncle Bob",
                                  excerpt: "buy now & win = ?money# " + String(repeating: "x", count: 600))
        XCTAssertEqual(ContentModeration.reportSubject(target: target, reason: .spam), "Beaconify report: comment (spam)")
        XCTAssertTrue(ContentModeration.reportEmail.contains("@"))
        let body = ContentModeration.reportBody(target: target, reason: .spam, reporterId: "uid-me", intro: "Notes:",
                                                date: Date(timeIntervalSince1970: 0), appVersion: "1.0.0 (72)")
        XCTAssertTrue(body.hasPrefix("Notes:"))
        for expected in ["Type: comment", "Reason: spam", "Item ID: c42", "Author: Uncle Bob (uid-7)",
                         "Reported by: uid-me", "Time: 1970-01-01T00:00:00Z", "App: 1.0.0 (72)",
                         "Content: buy now & win = ?money# "] {
            XCTAssertTrue(body.contains(expected), "body lacks \(expected)")
        }
        XCTAssertFalse(body.contains(String(repeating: "x", count: ContentModeration.excerptLimit)),
                       "long content is cut to the limit")
    }

    /// A mailto: link "opens" even with no mail account (Mail's setup screen), so the
    /// report would go nowhere: the flow must check for an account and use the in-app form.
    func testReportUsesTheInAppMailFormNotAMailtoLink() throws {
        let file = repoRoot.appendingPathComponent("ShouDeng/Views/Components/ContentModerationViews.swift")
        let text = try String(contentsOf: file, encoding: .utf8)
        XCTAssertTrue(text.contains("MFMailComposeViewController.canSendMail()"))
        XCTAssertFalse(text.contains("mailto:"))
        XCTAssertFalse(text.contains("UIApplication.shared.open("))
    }

    func testEveryReportKindAndReasonHasAStableCode() {
        XCTAssertEqual(ReportTarget.Kind.allCases.map(\.rawValue), ["post", "comment", "crew_member", "crew_caution"])
        XCTAssertEqual(ReportReason.allCases.map(\.rawValue), ["abuse", "sexual_or_violent", "spam", "other"])
    }

    // MARK: - Strings

    /// Keys built at run time (reasons) escape LocalizationCompletenessTests.
    func testModerationStringsExistInEveryLanguageWithMatchingPlaceholders() throws {
        let en = try table("Localizable", "en")
        let keys = en.keys.filter { $0.hasPrefix("moderation.") } + ReportReason.allCases.map(\.titleKey) + ["seats.legal.planName"]
        XCTAssertGreaterThanOrEqual(keys.count, 20)
        func specifiers(_ s: String) -> [String] {
            let regex = try! NSRegularExpression(pattern: "%(?:\\d\\$)?[@d]")
            return regex.matches(in: s, range: NSRange(s.startIndex..., in: s)).map { String(s[Range($0.range, in: s)!]) }.sorted()
        }
        for lang in Self.languages {
            let t = try table("Localizable", lang)
            for key in keys {
                let value = try XCTUnwrap(t[key], "\(lang) is missing \(key)")
                XCTAssertEqual(specifiers(value), specifiers(en[key] ?? ""), "\(lang) \(key)")
            }
        }
    }

    /// "Per person: $6.99 per month" read as a price per head; the line names the total.
    func testPaywallDisclosureNamesTheTotal() throws {
        let config = SeatConfig(protected: 2, guardians: 1, dual: false)
        for lang in Self.languages {
            let t = try table("Localizable", lang)
            let breakdown = [String(format: try XCTUnwrap(t["seats.breakdown.protected"]), config.protected),
                             String(format: try XCTUnwrap(t["seats.breakdown.guardians"]), config.guardians)]
                .joined(separator: " · ")
            let name = String(format: try XCTUnwrap(t["seats.legal.planName"]), breakdown)
            let line = String(format: try XCTUnwrap(t["store.legal.renewal"]), name, "$6.99")
            XCTAssertTrue(line.contains(breakdown), "\(lang): \(line)")
            XCTAssertFalse(line.contains(try XCTUnwrap(t["guardian.billing.plan.seats"])), "\(lang) still says per person: \(line)")
        }
        let shared = SeatPaywallView.legalPlanName(SeatPaywallView.breakdownText(config))
        XCTAssertTrue(shared.contains("2"), shared)
    }

    /// Twilio is off: nothing may promise automatic texts or calls, or a plan that adds them.
    func testNoCopyPromisesTextsOrCallsWhileTheyAreOff() throws {
        XCTAssertFalse(DisclaimerCopy.EscalationChannels.phoneEnabled, "update these checks when Twilio goes live")
        let banned: [String: [String]] = [
            "en": ["SOS texts", "voice call", "higher plan"],
            "zh-Hans": ["求助短信", "语音外呼", "升级"],
            "zh-Hant": ["求助短信", "語音外撥", "升級"],
            "ja": ["SOS の SMS", "SOSのSMS", "音声電話", "上位プラン"],
            "fr": ["SMS et appels SOS", "SMS de SOS", "appels vocaux", "formule supérieure"],
        ]
        for lang in Self.languages {
            let t = try table("Localizable", lang)
            let info = try table("InfoPlist", lang)
            let texts = [t["auth.methods.phoneWhy"], t["degradation.noGuardian.detail"], info["NSContactsUsageDescription"]]
            for text in texts {
                let text = try XCTUnwrap(text, lang)
                for word in banned[lang] ?? [] {
                    XCTAssertFalse(text.contains(word), "\(lang): \"\(word)\" in \(text)")
                }
            }
            XCTAssertFalse(try XCTUnwrap(t["seats.safetyFloor"]).contains("SMS"), "\(lang) billing header falls back to this line")
        }
        let base = try XCTUnwrap(Bundle(for: AppCoordinator.self).object(forInfoDictionaryKey: "NSContactsUsageDescription") as? String)
        XCTAssertFalse(base.contains("SOS texts"), base)
    }

    /// Fall detection is off in 1.0, so the police report doesn't list falls.
    func testReportSubtitleDoesNotMentionFalls() throws {
        let words = ["en": "fall", "zh-Hans": "跌倒", "zh-Hant": "跌倒", "ja": "転倒", "fr": "chute"]
        for lang in Self.languages {
            let subtitle = try XCTUnwrap(try table("Localizable", lang)["report.entry.subtitle"])
            XCTAssertFalse(subtitle.lowercased().contains(words[lang]!), "\(lang): \(subtitle)")
        }
    }

    /// The Records screens showed "Export PDF / GPX — Upgrade required" rows that did nothing.
    func testRecordsHaveNoDeadUpgradeRows() throws {
        for file in ["ShouDeng/Views/Guardian/GuardianRecordsView.swift", "ShouDeng/Views/Protected/ProtectedRecordsView.swift"] {
            let text = try String(contentsOf: repoRoot.appendingPathComponent(file), encoding: .utf8)
            for key in ["guardian.records.export.upgrade", "protected.records.needUpgrade"] {
                XCTAssertFalse(text.contains(key), "\(file) still shows \(key)")
            }
        }
    }

    /// Legacy plan table: the plan names and day counts fit their column at the
    /// standard text size in every language (they broke mid-word at 40 pt).
    func testPlanTableLabelsFitTheirColumns() throws {
        let font = UIFont.systemFont(ofSize: 12, weight: .medium)
        let keys = ["guardian.billing.free", "guardian.billing.single", "guardian.billing.family",
                    "guardian.billing.7days", "guardian.billing.90days", "guardian.billing.180days"]
        for lang in Self.languages {
            let t = try table("Localizable", lang)
            for key in keys {
                let text = try XCTUnwrap(t[key])
                let width = (text as NSString).size(withAttributes: [.font: font]).width
                XCTAssertLessThanOrEqual(width, GuardianPlanBillingView.planColumnWidth, "\(lang) \(key) \"\(text)\" is \(width) pt")
            }
        }
    }

    // MARK: - Privacy manifest

    func testPrivacyManifestListsMessages() throws {
        let url = repoRoot.appendingPathComponent("ShouDeng/PrivacyInfo.xcprivacy")
        let plist = try XCTUnwrap(NSDictionary(contentsOf: url) as? [String: Any])
        let types = try XCTUnwrap(plist["NSPrivacyCollectedDataTypes"] as? [[String: Any]])
        let messages = try XCTUnwrap(types.first { $0["NSPrivacyCollectedDataType"] as? String == "NSPrivacyCollectedDataTypeEmailsOrTextMessages" })
        XCTAssertEqual(messages["NSPrivacyCollectedDataTypeLinked"] as? Bool, true)
        XCTAssertEqual(messages["NSPrivacyCollectedDataTypeTracking"] as? Bool, false)
        XCTAssertEqual(messages["NSPrivacyCollectedDataTypePurposes"] as? [String], ["NSPrivacyCollectedDataTypePurposeAppFunctionality"])
        XCTAssertEqual(Set(types.compactMap { $0["NSPrivacyCollectedDataType"] as? String }).count, types.count, "no duplicates")
    }
}
