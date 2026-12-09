import XCTest

/// App Store screenshots (not a test of behaviour): Explore Mode with the DEBUG
/// `-shotsGlobal` family (London, Toronto, Sydney, New York) and no DEMO bar.
/// Each shot is written to $SHOTS_DIR (default /tmp/shots/ui) as <name>.png.
final class StoreShotsUITests: XCTestCase {
    private var app: XCUIApplication!

    override func setUp() { continueAfterFailure = true }
    override func tearDown() { app?.terminate() }

    private func launch(_ role: String, _ extra: [String] = []) {
        app = XCUIApplication()
        app.launchArguments = [
            "-onboardingComplete", "YES", "-onboarding_copy_version", "v2.0",
            "-terms_accepted_version", "2026-11-06",
            "-app_language", "en", "-app_language_user_chosen", "YES",
            "-AppleLanguages", "(en)", "-AppleLocale", "en_US",
            "-shotsGlobal", "YES", "-storeShots", "-exploreRole", role,
        ] + extra
        app.launch()
        sleep(7)
        dismissPrompts()
    }

    private func dismissPrompts() {
        for label in ["Not now", "Not Now", "Allow While Using App", "Allow", "OK"] {
            let b = app.buttons[label].firstMatch
            if b.exists && b.isHittable { b.tap(); sleep(1) }
        }
    }

    private func shot(_ name: String) {
        let dir = ProcessInfo.processInfo.environment["SHOTS_DIR"] ?? "/tmp/shots/ui"
        try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
        let png = XCUIScreen.main.screenshot().pngRepresentation
        try? png.write(to: URL(fileURLWithPath: "\(dir)/\(name).png"))
        let a = XCTAttachment(data: png, uniformTypeIdentifier: "public.png")
        a.name = name; a.lifetime = .keepAlways
        add(a)
    }

    private func tapTab(_ label: String) {
        let b = app.tabBars.buttons[label].firstMatch
        if b.exists { b.tap() } else { app.buttons[label].firstMatch.tap() }
        sleep(2)
    }

    private func scrollTo(_ e: XCUIElement, max: Int = 10) {
        var n = 0
        while !(e.exists && e.isHittable) && n < max {
            app.coordinate(withNormalizedOffset: CGVector(dx: 0.3, dy: 0.72))
                .press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.3, dy: 0.35)))
            n += 1
        }
    }

    private func slowDrag(from: CGFloat, to: CGFloat) {
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.3, dy: from))
            .press(forDuration: 0.2, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.3, dy: to)),
                   withVelocity: .slow, thenHoldForDuration: 0.5)
        sleep(1)
    }

    // 1. Her home: I'm OK sent, family listed, SOS
    func test1_simpleHome() {
        launch("mom", ["-exploreStep", "none", "-protected_home_style", "simple"])
        let ok = app.descendants(matching: .any)["simple.ok"].firstMatch
        if ok.waitForExistence(timeout: 10) { ok.tap(); sleep(7) }
        // The demo's "sent" banner goes away first
        sleep(8)
        shot("01-simple-home")
    }

    // 2. The family's phone: the SOS alert with where she is
    func test2_alert() {
        launch("mom", ["-exploreStep", "respond"])
        let open = app.buttons["Open alert"].firstMatch
        if open.waitForExistence(timeout: 5) { open.tap(); sleep(4) }
        else {
            // No tip card (-storeShots): open her row under Needs Attention
            let row = app.buttons.matching(NSPredicate(format: "label CONTAINS 'Helen Carter' AND label CONTAINS 'SOS'")).firstMatch
            if row.waitForExistence(timeout: 5) { row.tap(); sleep(4) }
        }
        let hide = app.buttons["Hide tips"].firstMatch
        if hide.exists && hide.isHittable { hide.tap(); sleep(2) }
        shot("02-sos-alert")
    }

    // 3. Guardian's home: the family on the globe
    func test3_guardianHome() {
        launch("sarah", ["-exploreStep", "none"])
        shot("03-guardian-home")
    }

    // 4. Lock-screen card with Silent SOS
    func test4_lockCard() {
        launch("mom", ["-exploreStep", "none", "-protected_home_style", "simple"])
        tapTab("Settings")
        let custom = app.buttons.matching(NSPredicate(format: "label CONTAINS 'Customize the card'")).firstMatch
        scrollTo(custom)
        if custom.exists { custom.tap(); sleep(3) }
        shot("04-lock-card")
    }

    // 5. Who can see me
    func test5_whoCanSeeMe() {
        launch("mom", ["-exploreStep", "none", "-protected_home_style", "simple"])
        tapTab("Settings")
        let header = app.staticTexts["Who can see me"].firstMatch
        // Slow drags (no momentum) until the section header sits near the top
        for _ in 0..<12 {
            guard header.exists else { slowDrag(from: 0.75, to: 0.45); continue }
            let y = header.frame.minY / app.frame.height
            if y < 0.32 { break }
            slowDrag(from: min(0.85, y + 0.05), to: max(0.2, y + 0.05 - (y - 0.18)))
        }
        shot("05-who-can-see-me")
    }

    // 6. Family feed
    func test6_family() {
        launch("mom", ["-exploreStep", "none", "-protected_home_style", "simple"])
        tapTab("Family")
        sleep(2)
        shot("06-family")
    }
}
