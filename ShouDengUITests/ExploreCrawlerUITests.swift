import XCTest

/// UI crawler over Explore Mode (the sample family behind DemoURLProtocol: nothing leaves
/// the phone). For each role, home style and language it taps every button it can reach,
/// a few screens deep, and checks each screen it lands on:
///
///   CRASH       the app stopped or left the foreground
///   RAW-KEY     a localization key shows instead of text ("tut.home.title")
///   PLACEHOLDER "Optional(", "nil", "NaN", "%@", "{{", "(null)", "undefined" on screen
///   ENGLISH     (Chinese runs) an English sentence left untranslated
///   NO-LABEL    a button with no accessibility label (VoiceOver reads nothing useful)
///   STUCK       a screen with no way back (no back / close / done / cancel)
///
/// Buttons that end the demo, call, send SOS, buy, share or leave the app are skipped.
/// Findings are printed as "CRAWL|kind|run|screen|detail" lines and attached as JSON.
/// Run one: TEST_RUNNER_RUN_CRAWLER=1 xcodebuild test-without-building ... -only-testing:ShouDengUITests/ExploreCrawlerUITests/testCrawl_mom_simple_en
final class ExploreCrawlerUITests: XCTestCase {

    // MARK: runs

    func testCrawl_mom_simple_en() { crawl(role: "mom", style: "simple", language: "en") }
    func testCrawl_mom_standard_en() { crawl(role: "mom", style: "standard", language: "en") }
    func testCrawl_mom_rider_en() { crawl(role: "mom", style: "rider", language: "en") }
    func testCrawl_sarah_en() { crawl(role: "sarah", style: nil, language: "en") }
    func testCrawl_mom_simple_zh() { crawl(role: "mom", style: "simple", language: "zh-Hans") }
    func testCrawl_mom_standard_zh() { crawl(role: "mom", style: "standard", language: "zh-Hans") }
    func testCrawl_sarah_zh() { crawl(role: "sarah", style: nil, language: "zh-Hans") }

    // MARK: settings

    /// Seconds per run; screens deep from the home
    private let budget: TimeInterval = 420
    private let maxDepth = 3
    private let pagesPerScreen = 3

    /// Never tapped (substring, case-insensitive; English and Chinese)
    private let skip = [
        "exit", "sign out", "log out", "delete", "remove", "erase", "leave", "block", "report",
        "sos", "hold", "emergency", "call ", "call\u{00a0}", "phone", "dial", "911", "110", "120", "000",
        "share", "open in", "directions", "apple maps", "subscribe", "buy", "purchase", "restore", "start trial", "upgrade",
        "see sarah", "see mom", "see kai", "switch to", "text size", "open settings", "privacy policy", "terms", "website", "email us",
        "record", "video", "camera", "microphone", "safe word", "duress",
        "退出", "删除", "移除", "离开", "举报", "拉黑", "紧急", "求救", "拨打", "电话", "分享", "导航", "订阅", "购买", "恢复购买", "录音", "录像", "安全词", "胁迫",
    ]
    private let backWords = ["back", "close", "done", "cancel", "not now", "dismiss", "ok", "got it", "later", "skip",
                             "返回", "关闭", "完成", "取消", "暂不", "知道了", "好", "稍后", "跳过"]

    // MARK: state

    private var app: XCUIApplication!
    private var run = ""
    private var started = Date()
    private var visited = Set<String>()
    private var tapped = Set<String>()
    private var findings: [[String: String]] = []
    private var reported = Set<String>()
    private var screensSeen = 0
    /// Set when the app was relaunched: every level returns to the tab root, which carries on from a fresh home
    private var relaunched = false
    /// Signatures of the screens on the current path, root first
    private var trail: [String] = []
    /// Set when a tap landed on a screen higher up the path (a flow that closed itself): deeper levels return
    private var unwindTo: Int?

    /// Opt-in: 7 runs of up to 7 minutes each would take CI past its time limit.
    /// Run with `TEST_RUNNER_RUN_CRAWLER=1 xcodebuild test ...` (xcodebuild passes it on as RUN_CRAWLER).
    override func setUpWithError() throws {
        continueAfterFailure = true
        try XCTSkipUnless(ProcessInfo.processInfo.environment["RUN_CRAWLER"] == "1",
                          "Crawler is opt-in: set TEST_RUNNER_RUN_CRAWLER=1")
    }
    override func tearDown() { app?.terminate(); app = nil }

    private func launchApp(role: String, style: String?, language: String) {
        app = XCUIApplication()
        app.launchArguments = [
            "-uitest",
            "-onboardingComplete", "YES",
            "-onboarding_copy_version", "v2.0",
            "-terms_accepted_version", "2026-11-06",
            "-app_language", language, "-app_language_user_chosen", "YES",
            "-AppleLanguages", "(\(language))",
            "-exploreRole", role, "-exploreStep", "none",
        ] + (style.map { ["-uitestHomeStyle", $0] } ?? [])
        app.launch()
        _ = app.descendants(matching: .any)["uitest.probe"].waitForExistence(timeout: 30)
        sleep(3)  // the home style switch and the sample family's first load
        screen = app.frame
    }

    private func crawl(role: String, style: String?, language: String) {
        run = "\(role)/\(style ?? "-")/\(language)"
        started = Date()
        launchApp(role: role, style: style, language: language)
        let tabs = tabLabels()
        if tabs.isEmpty {
            explore(depth: 0, path: ["home"], language: language)
        } else {
            for tab in tabs where !outOfTime {
                tapTab(tab)
                explore(depth: 0, path: [tab], language: language)
                relaunched = false
            }
        }
        let summary = "\(run): \(screensSeen) screens, \(tapped.count) taps, \(findings.count) findings in \(Int(Date().timeIntervalSince(started)))s"
        print("CRAWL-SUMMARY|\(summary)")
        let data = (try? JSONSerialization.data(withJSONObject: findings, options: [.prettyPrinted])) ?? Data()
        let att = XCTAttachment(data: data, uniformTypeIdentifier: "public.json")
        att.name = "crawl-\(run.replacingOccurrences(of: "/", with: "_")).json"
        att.lifetime = .keepAlways
        add(att)
    }

    private var outOfTime: Bool { Date().timeIntervalSince(started) > budget }

    // MARK: screens

    private struct Node {
        let type: XCUIElement.ElementType; let label: String; let id: String; let frame: CGRect; let value: String
        /// Inside a button that has a label (SwiftUI's Menu nests an unlabeled button in the labeled one)
        let inLabeledButton: Bool
        /// A button in a navigation bar's leading edge: Back, labeled with the previous screen's title
        let navBack: Bool
    }

    /// One accessibility snapshot of the app, flattened
    private func nodes() -> [Node] {
        guard let snap = try? app.snapshot() else { return [] }
        var out: [Node] = []
        func walk(_ s: XCUIElementSnapshot, inLabeled: Bool, inNavBar: Bool) {
            let navBack = inNavBar && s.elementType == .button && s.frame.minX < 80
            out.append(Node(type: s.elementType, label: s.label, id: s.identifier, frame: s.frame, value: (s.value as? String) ?? "",
                            inLabeledButton: inLabeled, navBack: navBack))
            let labeled = inLabeled || (s.elementType == .button && !(s.label.isEmpty && s.identifier.isEmpty))
            for c in s.children { walk(c, inLabeled: labeled, inNavBar: inNavBar || s.elementType == .navigationBar) }
        }
        walk(snap, inLabeled: false, inNavBar: false)
        return out
    }

    /// Read once per launch: every XCUIApplication property is a round trip to the app
    private var screen: CGRect = .zero

    private func onScreen(_ n: Node) -> Bool {
        n.frame.width > 4 && n.frame.height > 4 && screen.insetBy(dx: 0, dy: 40).intersects(n.frame) && n.frame.midY < screen.maxY - 30
    }

    /// What identifies a screen: the nav title and the first texts, in order
    private func signature(_ ns: [Node]) -> String {
        let title = ns.first { $0.type == .navigationBar }?.id ?? ""
        let texts = ns.filter { $0.type == .staticText && onScreen($0) && !$0.label.isEmpty }
            .prefix(8).map { $0.label.prefix(30) }
        return title + "|" + texts.joined(separator: "·")
    }

    private func tabLabels() -> [String] {
        let bar = app.tabBars.firstMatch
        guard bar.waitForExistence(timeout: 3) else { return [] }
        return bar.buttons.allElementsBoundByIndex.map(\.label).filter { !$0.isEmpty }
    }

    private func tapTab(_ label: String) {
        let b = app.tabBars.firstMatch.buttons[label]
        if b.exists { b.tap(); sleep(1) }
    }

    // MARK: checks

    private func record(_ kind: String, _ where_: String, _ detail: String) {
        let key = "\(kind)|\(kind == "STUCK" || kind == "CRASH" ? where_ : "")|\(detail)"
        guard !reported.contains(key) else { return }
        reported.insert(key)
        findings.append(["kind": kind, "run": run, "screen": where_, "detail": detail])
        print("CRAWL|\(kind)|\(run)|\(where_)|\(detail)")
    }

    private static let rawKey = try! NSRegularExpression(pattern: "^[a-z][a-z0-9_]*(\\.[A-Za-z0-9_]+){1,}$")
    private static let placeholder = try! NSRegularExpression(pattern: "Optional\\(|\\bnil\\b|\\bNaN\\b|\\binf\\b|%@|%(\\d\\$)?[dfs@]|%lld|\\{\\{|\\}\\}|\\(null\\)|\\bundefined\\b|\\\\n")
    private static let englishSentence = try! NSRegularExpression(pattern: "^[A-Za-z][A-Za-z,'’ ]{3,}( [A-Za-z,'’]+){3,}[.!?]?$")
    /// English that may stay in a Chinese UI (names, brands, units, sample data)
    private let englishOK = ["Beaconify", "Sarah", "Kevin", "Lucy", "Kai", "Xiulan", "Chen", "Toronto", "Shanghai", "Chengdu", "Melbourne", "Paris", "Apple", "Maps", "Legal", "Face ID", "Touch ID", "iPhone", "Apple Watch", "GPS", "SOS", "AirTag", "DEMO", "Wi-Fi", "Bluetooth"]

    private func check(_ ns: [Node], at path: [String], language: String) {
        let where_ = path.joined(separator: " › ")
        for n in ns where onScreen(n) {
            for text in [n.label, n.value] where !text.isEmpty {
                let r = NSRange(text.startIndex..., in: text)
                if Self.rawKey.firstMatch(in: text, range: r) != nil { record("RAW-KEY", where_, text) }
                if Self.placeholder.firstMatch(in: text, range: r) != nil { record("PLACEHOLDER", where_, String(text.prefix(120))) }
                if language.hasPrefix("zh"), n.type == .staticText || n.type == .button,
                   Self.englishSentence.firstMatch(in: text, range: r) != nil,
                   !englishOK.contains(where: { text.contains($0) }) {
                    record("ENGLISH", where_, String(text.prefix(120)))
                }
            }
            if n.type == .button, n.label.trimmingCharacters(in: .whitespaces).isEmpty, n.id.isEmpty, !n.inLabeledButton {
                record("NO-LABEL", where_, "button at \(Int(n.frame.midX)),\(Int(n.frame.midY)) \(Int(n.frame.width))×\(Int(n.frame.height))")
            }
        }
    }

    // MARK: exploring

    private func skipped(_ label: String) -> Bool {
        let l = label.lowercased()
        return skip.contains { l.contains($0) }
    }

    private func tapTargets(_ ns: [Node]) -> [Node] {
        let tabBar = ns.first { $0.type == .tabBar }?.frame ?? .null
        return ns.filter { n in
            [.button, .cell, .link, .switch, .segmentedControl].contains(n.type) && onScreen(n) && !n.navBack && !n.inLabeledButton
                && !tabBar.contains(CGPoint(x: n.frame.midX, y: n.frame.midY))
                && !n.label.isEmpty && !skipped(n.label) && !skipped(n.id)
                && !backWords.contains(n.label.lowercased())
        }
    }

    private func tap(_ n: Node) {
        app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: n.frame.midX, dy: n.frame.midY)).tap()
    }

    private func alive() -> Bool { app.state == .runningForeground }

    private func explore(depth: Int, path: [String], language: String) {
        guard !outOfTime else { return }
        var ns = nodes()
        var sig = signature(ns)
        trail = Array(trail.prefix(depth)) + [sig]
        if !visited.contains(sig) { visited.insert(sig); screensSeen += 1 }
        check(ns, at: path, language: language)
        guard depth < maxDepth else { return }

        for page in 0..<pagesPerScreen {
            if page > 0 {
                scrollPage(ns)
                ns = nodes()
                check(ns, at: path, language: language)
            }
            for target in tapTargets(ns) where !outOfTime {
                let key = "\(sig)|\(target.label)|\(target.id)"
                guard !tapped.contains(key) else { continue }
                tapped.insert(key)
                tap(target)
                usleep(900_000)
                guard alive() else {
                    record("CRASH", (path + [target.label]).joined(separator: " › "), "app state \(app.state.rawValue) after tapping \"\(target.label)\"")
                    relaunch()
                    if depth == 0 { relaunched = false; tapTab(path[0]); ns = nodes(); continue }
                    return
                }
                dismissAlert(at: path + [target.label])
                let now = nodes()
                let newSig = signature(now)
                guard newSig != sig else { continue }
                if let k = trail.prefix(depth).firstIndex(of: newSig) {
                    // The tap closed this screen and more: carry on from that level
                    unwindTo = k
                    return
                }
                if inPlace(ns, now) {
                    // Same screen, changed in place (a step, a choice, a tip): not a new screen to leave
                    sig = newSig
                    trail[depth] = sig
                    if !visited.contains(sig) { visited.insert(sig); screensSeen += 1 }
                    check(now, at: path, language: language)
                    ns = now
                    continue
                }
                if !visited.contains(newSig) {
                    explore(depth: depth + 1, path: path + [String(target.label.prefix(40))], language: language)
                }
                if let k = unwindTo {
                    guard k == depth else { return }
                    unwindTo = nil
                    ns = nodes()
                    continue
                }
                if relaunched || !goBack(to: sig, from: path + [target.label]) {
                    // Fresh app on its home: only the tab root carries on, from there
                    guard depth == 0 else { return }
                    relaunched = false
                    tapTab(path[0])
                    ns = nodes()
                    guard signature(ns) == sig else { return }
                    continue
                }
                ns = nodes()
            }
        }
    }

    /// Same nav title and at least half the texts in common
    private func inPlace(_ a: [Node], _ b: [Node]) -> Bool {
        func title(_ ns: [Node]) -> String { ns.first { $0.type == .navigationBar }?.id ?? "" }
        func texts(_ ns: [Node]) -> Set<String> {
            Set(ns.filter { $0.type == .staticText && onScreen($0) && !$0.label.isEmpty }.map(\.label))
        }
        guard title(a) == title(b) else { return false }
        let ta = texts(a), tb = texts(b)
        guard !ta.isEmpty, !tb.isEmpty else { return false }
        return Double(ta.intersection(tb).count) / Double(min(ta.count, tb.count)) >= 0.5
    }

    private func dismissAlert(at path: [String]) {
        let alert = app.alerts.firstMatch
        guard alert.exists else { return }
        check(nodes().filter { alert.frame.contains(CGPoint(x: $0.frame.midX, y: $0.frame.midY)) }, at: path + ["alert"], language: run.hasSuffix("zh-Hans") ? "zh" : "en")
        let buttons = alert.buttons.allElementsBoundByIndex
        let safe = buttons.first { b in backWords.contains(b.label.lowercased()) } ?? buttons.first { !skipped($0.label) }
        safe?.tap()
        usleep(500_000)
    }

    /// Back to the screen with signature `sig`; false when that failed (the caller stops)
    private func goBack(to sig: String, from path: [String]) -> Bool {
        for attempt in 0..<4 {
            if signature(nodes()) == sig { return true }
            if !alive() { return false }
            let ns = nodes()
            if attempt == 0, let back = app.navigationBars.buttons.allElementsBoundByIndex.first(where: { $0.frame.minX < 80 && $0.isHittable }) {
                back.tap()
            } else if let close = ns.first(where: { n in
                [.button].contains(n.type) && onScreen(n) && (backWords.contains(n.label.lowercased()) || ["xmark", "close", "xmark.circle.fill", "chevron.left", "chevron.backward"].contains(n.id) || n.label == "Close" || n.label == "关闭")
            }) {
                tap(close)
            } else if attempt < 3 {
                // A sheet: drag it down
                let start = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.12))
                start.press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.95)))
            }
            usleep(800_000)
        }
        if signature(nodes()) == sig { return true }
        record("STUCK", path.joined(separator: " › "), "no way back found (back / close / done / swipe down)")
        relaunch()
        return false
    }

    /// Start over from the home of this run. Kept rare: a launch can hang in XCUITest's own session setup
    private func relaunch() {
        let parts = run.split(separator: "/").map(String.init)
        app.terminate()
        launchApp(role: parts[0], style: parts[1] == "-" ? nil : parts[1], language: parts[2])
        relaunched = true
        unwindTo = nil
    }

    /// One page down, starting the drag clear of any map (a drag level with the globe turns it)
    private func scrollPage(_ ns: [Node]) {
        let h = screen.height
        let maps = ns.filter { $0.type == .map }.map(\.frame)
        let clear: (CGFloat) -> Bool = { y in maps.allSatisfy { y < $0.minY - 12 || y > $0.maxY + 12 } }
        var candidates: [CGFloat] = [h * 0.78]
        for m in maps { candidates.append(m.maxY + 16); candidates.append(m.minY - 16) }
        let low: CGFloat = h * 0.3
        let high: CGFloat = h * 0.85
        let y: CGFloat = candidates.first { $0 > low && $0 < high && clear($0) } ?? h * 0.78
        let endY: CGFloat = max(80, y - h * 0.45)
        let o = app.coordinate(withNormalizedOffset: .zero)
        o.withOffset(CGVector(dx: 8, dy: y)).press(forDuration: 0.02, thenDragTo: o.withOffset(CGVector(dx: 8, dy: endY)))
        usleep(600_000)
    }
}
