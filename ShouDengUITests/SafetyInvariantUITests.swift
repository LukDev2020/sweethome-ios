import XCTest

/// Safety invariants checked through the real UI (docs/safety-test-plan.md §3):
///   C1  silent SOS: no SOS screen, no countdown, nothing on this phone's timeline — but it is sent
///   C3  duress code: the phone shows exactly what a real end shows, the SOS goes on
///   C5  a sent SOS never ends on a tap: the owner check; a wrong word keeps it on
///   A1  the person sees who watches them and can remove a guardian — from every home style
///
/// Runs in Explore Mode (the sample family behind DemoURLProtocol): nothing leaves the
/// phone, no account, no server. The app's DEBUG `-uitest` hooks (ShouDeng/Debug/
/// UITestHooks.swift) add an invisible "uitest.probe" element whose value is the SOS
/// state on the phone and on the (demo) server — what the screen must NOT show.
/// Sound / vibration can't be checked here: real-device drill D2 (docs/safety-drill-record.md).
final class SafetyInvariantUITests: XCTestCase {
    private var app: XCUIApplication!

    private static let safeWord = "blue tulip"
    private static let duressCode = "2580"

    override func setUp() {
        continueAfterFailure = false
    }

    override func tearDown() {
        app?.terminate()
        app = nil
    }

    // MARK: - C1 silent SOS

    func testC1_silentSOS_showsNothingOnThisPhone_butIsSent() {
        launch(["-uitestAction", "silentSOS"])

        waitForProbe("local", "active")
        waitForProbe("server", "open")
        let s = probeState
        XCTAssertEqual(s["method"], "lockScreenSilent")
        XCTAssertEqual(s["serverSilent"], "1", "the server must be told it is silent")
        XCTAssertEqual(s["screen"], "0", "no SOS screen")
        XCTAssertEqual(s["pending"], "0", "no countdown")
        XCTAssertEqual(s["timelineSOS"], "0", "nothing on this phone's timeline")
        XCTAssertFalse(app.descendants(matching: .any)["sos.end"].exists, "no SOS screen")
        XCTAssertFalse(app.descendants(matching: .any)["sos.pending.cancel"].exists, "no countdown")

        // Nothing pops up later either (status polling, timeline refresh)
        sleep(6)
        let later = probeState
        XCTAssertEqual(later["screen"], "0")
        XCTAssertEqual(later["timelineSOS"], "0")
        XCTAssertEqual(later["local"], "active")
        XCTAssertFalse(app.descendants(matching: .any)["sos.end"].exists)
    }

    // MARK: - C5 ending a sent SOS needs the owner

    func testC5_endingSentSOS_needsSafeWord_wrongWordKeepsItOn() {
        launch(["-uitestSafeWord", Self.safeWord, "-uitestDuressCode", Self.duressCode])
        startSOSFromHome()

        // A tap on "End" only opens the check — nothing ends
        tap("sos.end")
        let field = element("sos.end.code")
        XCTAssertTrue(field.waitForExistence(timeout: 5), "ending asks for the safe word")
        XCTAssertEqual(probeState["local"], "active")

        // Wrong word: still on, here and on the server
        enter("red rose", in: field)
        tap("sos.end.submit")
        XCTAssertTrue(element("sos.end.error").waitForExistence(timeout: 5))
        XCTAssertEqual(probeState["local"], "active")
        XCTAssertEqual(probeState["server"], "open")

        // The safe word ends it, here and on the server
        enter(Self.safeWord, in: field)
        tap("sos.end.submit")
        waitForProbe("local", "none")
        waitForProbe("server", "none")
        XCTAssertEqual(probeState["concealed"], "0")
    }

    // MARK: - C3 duress code

    func testC3_duressCode_looksEnded_butSOSGoesOn() {
        launch(["-uitestSafeWord", Self.safeWord, "-uitestDuressCode", Self.duressCode])
        startSOSFromHome()

        tap("sos.end")
        let field = element("sos.end.code")
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        enter(Self.duressCode, in: field)
        tap("sos.end.submit")

        // On screen: what a real end shows (the same "ended" alert, then home)
        let endedAlert = app.alerts.firstMatch
        XCTAssertTrue(endedAlert.waitForExistence(timeout: 5), "same ended prompt as a real end")
        waitForProbe("concealed", "1")
        let s = probeState
        XCTAssertEqual(s["local"], "active", "the SOS goes on")
        XCTAssertEqual(s["server"], "open", "the family is still alerted")

        endedAlert.buttons.element(boundBy: endedAlert.buttons.count - 1).tap()
        waitForProbe("screen", "0")
        waitGone(element("sos.end"), "no SOS screen left")
        XCTAssertEqual(probeState["server"], "open")
        XCTAssertEqual(probeState["local"], "active")
    }

    func testC3_realEnd_showsTheSameEndedPrompt() {
        // The other half of C3: a real end shows the very prompt the duress test saw
        launch(["-uitestSafeWord", Self.safeWord, "-uitestDuressCode", Self.duressCode])
        startSOSFromHome()
        tap("sos.end")
        let field = element("sos.end.code")
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        enter(Self.safeWord, in: field)
        tap("sos.end.submit")
        let endedAlert = app.alerts.firstMatch
        XCTAssertTrue(endedAlert.waitForExistence(timeout: 5))
        waitForProbe("local", "none")
        endedAlert.buttons.element(boundBy: endedAlert.buttons.count - 1).tap()
        waitForProbe("screen", "0")
        waitGone(element("sos.end"), "no SOS screen left")
    }

    // MARK: - A1 who watches me

    func testA1_guardiansAreListed_andCanBeRemoved() {
        launch(["-uitestHomeStyle", "standard"])
        // The guardian cards are below the map on the full home; tap() scrolls to it
        // The guardian card (a button "K, Kevin Chen, Shanghai · …"), not the "Watch back" row
        let kevin = app.buttons.matching(NSPredicate(format: "label CONTAINS 'Kevin Chen' AND label CONTAINS '·'")).firstMatch
        XCTAssertTrue(kevin.waitForExistence(timeout: 15), "the home lists who watches me")
        scrollUntilHittable(kevin)
        dismissLocationPrompt()
        XCTAssertTrue(kevin.isHittable, "Kevin's card can be reached")
        kevin.tap()

        let remove = element("guardian.detail.remove")
        XCTAssertTrue(remove.waitForExistence(timeout: 10), "a guardian can be removed")
        dismissLocationPrompt()
        scrollUntilHittable(remove)
        remove.tap()
        let confirm = app.alerts.firstMatch
        XCTAssertTrue(confirm.waitForExistence(timeout: 5), "removing asks once to confirm")
        confirm.buttons["Confirm Remove"].tap()

        // The page closes by itself, back home: Kevin is gone
        waitGone(remove, "the detail page closes after removing")
        XCTAssertTrue(element("simple.sos").exists || app.tabBars.firstMatch.exists, "back on the home")
        waitGone(kevin, "Kevin is no longer listed")
    }

    /// The default (simple) home: tapping a name opens what they see, and Remove
    func testA1_simpleHome_nameOpensRemove() {
        launch(["-uitestHomeStyle", "simple"])
        let kevin = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'simple.guardian.' AND label CONTAINS 'Kevin Chen'")).firstMatch
        XCTAssertTrue(kevin.waitForExistence(timeout: 15), "the simple home lists who watches me")
        dismissLocationPrompt()
        scrollUntilHittable(kevin)
        kevin.tap()
        removeFromDetail()
        waitGone(kevin, "Kevin is no longer listed on the simple home")
    }

    /// The rider home has no guardian list: Settings → Who can see me
    func testA1_riderHome_settingsListsWhoCanSeeMe() {
        launch(["-uitestHomeStyle", "rider"])
        dismissLocationPrompt()
        let settingsTab = app.tabBars.buttons["Settings"].firstMatch.exists
            ? app.tabBars.buttons["Settings"].firstMatch : app.buttons["Settings"].firstMatch
        XCTAssertTrue(settingsTab.waitForExistence(timeout: 15), "Settings tab")
        settingsTab.tap()
        let kevin = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'settings.whoSeesMe.' AND label CONTAINS 'Kevin Chen'")).firstMatch
        XCTAssertTrue(kevin.waitForExistence(timeout: 10), "Settings lists who can see me")
        scrollUntilHittable(kevin)
        kevin.tap()
        removeFromDetail()
        waitGone(kevin, "Kevin is no longer listed in Settings")
    }

    /// On the guardian page: Remove, confirm once, the page closes
    private func removeFromDetail(file: StaticString = #filePath, line: UInt = #line) {
        let remove = element("guardian.detail.remove")
        XCTAssertTrue(remove.waitForExistence(timeout: 10), "a guardian can be removed", file: file, line: line)
        dismissLocationPrompt()
        scrollUntilHittable(remove)
        remove.tap()
        let confirm = app.alerts.firstMatch
        XCTAssertTrue(confirm.waitForExistence(timeout: 5), "removing asks once to confirm", file: file, line: line)
        confirm.buttons["Confirm Remove"].tap()
        waitGone(remove, "the detail page closes after removing", file: file, line: line)
    }

    // MARK: - Helpers

    private func launch(_ extra: [String] = []) {
        app = XCUIApplication()
        app.launchArguments = [
            "-uitest",
            "-onboardingComplete", "YES",
            "-onboarding_copy_version", "v2.0",
            "-terms_accepted_version", "2026-11-06",
            "-app_language", "en", "-app_language_user_chosen", "YES",
            "-exploreRole", "mom", "-exploreStep", "none",
        ] + extra
        app.launch()
        XCTAssertTrue(probe.waitForExistence(timeout: 30), "Explore Mode (mom) did not start")
    }

    private var probe: XCUIElement { app.descendants(matching: .any)["uitest.probe"].firstMatch }

    /// "a=1;b=2" → ["a": "1", "b": "2"]
    private var probeState: [String: String] {
        let raw = (probe.value as? String) ?? ""
        var out: [String: String] = [:]
        for part in raw.split(separator: ";") {
            let kv = part.split(separator: "=", maxSplits: 1).map(String.init)
            if kv.count == 2 { out[kv[0]] = kv[1] }
        }
        return out
    }

    private func waitForProbe(_ key: String, _ value: String, timeout: TimeInterval = 15,
                              file: StaticString = #filePath, line: UInt = #line) {
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            if probeState[key] == value { return }
            RunLoop.current.run(until: Date().addingTimeInterval(0.25))
        }
        XCTFail("probe \(key) never became \(value): \(probe.value as? String ?? "nil")", file: file, line: line)
    }

    private func element(_ id: String) -> XCUIElement { app.descendants(matching: .any)[id].firstMatch }

    private func tap(_ id: String, file: StaticString = #filePath, line: UInt = #line) {
        let e = element(id)
        XCTAssertTrue(e.waitForExistence(timeout: 10), "\(id) not found", file: file, line: line)
        e.tap()
    }

    /// The sheet empties the field after a wrong word, so this types into an empty one
    private func enter(_ text: String, in field: XCUIElement) {
        // The sheet may still be sliding up: tap until the field has the keyboard
        for _ in 0..<6 {
            field.tap()
            if (field.value(forKey: "hasKeyboardFocus") as? Bool) == true { break }
            RunLoop.current.run(until: Date().addingTimeInterval(0.5))
        }
        field.typeText(text)
    }

    /// SwiftUI scroll views aren't scrolled by tap(). Drag up from the left page margin
    /// (clear of the floating SOS button), starting at a height with no map: a drag that
    /// starts level with the family globe turns the globe instead of scrolling the page,
    /// even in the margin beside it. On iPhone 17 Pro (CI) the globe sat where a fixed
    /// start point landed, and 8 drags only spun it.
    private func scrollUntilHittable(_ e: XCUIElement, maxDrags: Int = 10) {
        let origin = app.coordinate(withNormalizedOffset: .zero)
        let height = app.frame.height
        var drags = 0
        while !(e.exists && e.isHittable) && drags < maxDrags {
            let y = dragStartY(height: height)
            origin.withOffset(CGVector(dx: 8, dy: y))
                .press(forDuration: 0.01, thenDragTo: origin.withOffset(CGVector(dx: 8, dy: max(60, y - height * 0.35))))
            drags += 1
        }
    }

    /// Low on the screen (above the tab bar), but not level with any map on screen
    private func dragStartY(height: CGFloat) -> CGFloat {
        let maps = app.maps.allElementsBoundByIndex.map(\.frame).filter { !$0.isEmpty }
        let clear: (CGFloat) -> Bool = { y in maps.allSatisfy { y < $0.minY - 12 || y > $0.maxY + 12 } }
        let candidates = [height * 0.80] + maps.flatMap { [$0.maxY + 16, $0.minY - 16] }
        return candidates.first { $0 > height * 0.25 && $0 < height * 0.85 && clear($0) } ?? height * 0.80
    }

    /// The demo's "Share your location" prompt can come up over the page: "Not now"
    private func dismissLocationPrompt() {
        let notNow = app.buttons["Not now"].firstMatch
        if notNow.waitForExistence(timeout: 1) { notNow.tap() }
    }

    private func waitGone(_ e: XCUIElement, timeout: TimeInterval = 8, _ message: String,
                          file: StaticString = #filePath, line: UInt = #line) {
        let deadline = Date().addingTimeInterval(timeout)
        while e.exists && Date() < deadline { RunLoop.current.run(until: Date().addingTimeInterval(0.25)) }
        XCTAssertFalse(e.exists, message, file: file, line: line)
    }

    /// Hold the home SOS (3 s), let the 5 s countdown run out: a sent, visible SOS
    private func startSOSFromHome(file: StaticString = #filePath, line: UInt = #line) {
        let sos = element("simple.sos")
        XCTAssertTrue(sos.waitForExistence(timeout: 15), "home SOS button", file: file, line: line)
        sos.press(forDuration: 3.6)
        XCTAssertTrue(element("sos.pending.cancel").waitForExistence(timeout: 5), "5 s countdown first", file: file, line: line)
        waitForProbe("local", "active", timeout: 12, file: file, line: line)
        waitForProbe("screen", "1", file: file, line: line)
        XCTAssertTrue(element("sos.end").waitForExistence(timeout: 10), file: file, line: line)
    }
}
