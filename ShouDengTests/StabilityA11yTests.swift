import XCTest
import SwiftUI
import UIKit
import AudioToolbox
@testable import ShouDeng

// Pre-launch audit 2026-12-04, package P7: stability, UX and accessibility fixes.

// MARK: - shoudeng://checkin asks first

final class CheckInLinkTests: XCTestCase {

    @MainActor
    private func makeCoordinator() -> AppCoordinator {
        AppCoordinator(environment: .init(
            isDemo: true,
            baseURL: "https://api.test",
            sessionConfiguration: StubURLProtocol.session(),
            offlineQueue: OfflineQueue(fileURL: nil),
            defaults: UserDefaults(suiteName: "checkin-link-\(UUID().uuidString)")!
        ))
    }

    private func me() -> User {
        User(id: "u1", displayName: "Test", role: .protected_, avatarInitial: "T",
             timeZone: .current, countryCode: "CA", cityName: "Toronto", createdAt: Date())
    }

    /// Any web page or app can open shoudeng://checkin: it must not tell the family
    /// "I'm OK" on its own.
    @MainActor
    func testCheckInLinkAsksInsteadOfSending() {
        let coordinator = makeCoordinator()
        coordinator.authManager.startDemoSession(userId: "u1", role: "protected")
        coordinator.currentUser = me()

        coordinator.handleDeepLink(URL(string: "shoudeng://checkin")!)

        XCTAssertTrue(coordinator.pendingCheckInConfirmation)
        XCTAssertFalse(coordinator.timeline.contains { $0.type == .checkIn }, "nothing sent before the person confirms")
    }

    @MainActor
    func testCheckInLinkWhileSignedOutDoesNothing() {
        let coordinator = makeCoordinator()
        XCTAssertEqual(coordinator.authManager.state, .loggedOut)
        coordinator.handleDeepLink(URL(string: "shoudeng://checkin")!)
        XCTAssertFalse(coordinator.pendingCheckInConfirmation)
    }

    @MainActor
    func testConfirmingClearsTheRequestOnce() {
        let coordinator = makeCoordinator()
        coordinator.authManager.startDemoSession(userId: "u1", role: "protected")
        coordinator.currentUser = me()
        coordinator.handleDeepLink(URL(string: "shoudeng://checkin")!)
        coordinator.confirmPendingCheckIn()
        XCTAssertFalse(coordinator.pendingCheckInConfirmation)
        XCTAssertEqual(coordinator.timeline.filter { $0.type == .checkIn }.count, 1, "sent once confirmed")
        // A second confirm without a new request sends nothing more
        let count = coordinator.timeline.filter { $0.type == .checkIn }.count
        coordinator.confirmPendingCheckIn()
        XCTAssertEqual(coordinator.timeline.filter { $0.type == .checkIn }.count, count)
    }

    func testConfirmationCopyExistsInEveryLanguage() throws {
        for lang in ["en", "zh-Hans", "zh-Hant", "ja", "fr"] {
            let path = try XCTUnwrap(Bundle(for: AppCoordinator.self).path(forResource: "Localizable", ofType: "strings",
                                                                          inDirectory: nil, forLocalization: lang), lang)
            let table = try XCTUnwrap(NSDictionary(contentsOfFile: path) as? [String: String], lang)
            for key in ["checkin.confirmExternal.title", "checkin.confirmExternal.message",
                        "checkin.confirmExternal.send", "explore.banner.subtitle.rider"] {
                XCTAssertFalse(table[key, default: ""].isEmpty, "\(lang): \(key)")
            }
        }
    }
}

// MARK: - Avatar initials

final class AvatarInitialSelfLabelTests: XCTestCase {

    /// ja "Me" is 自分: the given-name rule showed 分
    func testTheMeLabelKeepsItsFirstCharacter() {
        XCTAssertEqual(AvatarInitial.make(for: "自分"), "自")
        for key in AvatarInitial.selfLabelKeys {
            let label = LanguageManager.shared.localized(key)
            XCTAssertEqual(AvatarInitial.make(for: label), String(label.first!).uppercased(), key)
        }
    }

    /// The last kana of a name means nothing on its own
    func testNamesWithKanaUseTheFirstCharacter() {
        XCTAssertEqual(AvatarInitial.make(for: "サクラ"), "サ")
        XCTAssertEqual(AvatarInitial.make(for: "さくら"), "さ")
        XCTAssertEqual(AvatarInitial.make(for: "山田さくら"), "山")
    }

    func testChineseAndKanjiNamesStillUseTheGivenName() {
        XCTAssertEqual(AvatarInitial.make(for: "陈思雅"), "思雅")
        XCTAssertEqual(AvatarInitial.make(for: "王芳"), "芳")
        XCTAssertEqual(AvatarInitial.make(for: "田中太郎"), "太郎")
        XCTAssertEqual(AvatarInitial.make(for: "김민준"), "민준")
    }
}

// MARK: - Text size follows iOS until picked in the app

final class FontScaleSystemTextSizeTests: XCTestCase {

    private func defaults() -> UserDefaults {
        let name = "fontscale-\(UUID().uuidString)"
        let d = UserDefaults(suiteName: name)!
        d.removePersistentDomain(forName: name)
        return d
    }

    func testSystemSizesMapToTheAppsSteps() {
        XCTAssertEqual(FontScaleManager.level(for: .large), .standard)
        XCTAssertEqual(FontScaleManager.level(for: .extraLarge), .standard)
        XCTAssertEqual(FontScaleManager.level(for: .extraExtraLarge), .large)
        XCTAssertEqual(FontScaleManager.level(for: .extraExtraExtraLarge), .extraLarge)
        XCTAssertEqual(FontScaleManager.level(for: .accessibilityMedium), .extraLarge)
        XCTAssertEqual(FontScaleManager.level(for: .accessibilityLarge), .huge)
        XCTAssertEqual(FontScaleManager.level(for: .accessibilityExtraExtraExtraLarge), .huge)
        XCTAssertEqual(FontScaleManager.level(for: .unspecified), .standard)
    }

    func testFirstLaunchFollowsTheSystemTextSize() {
        let d = defaults()
        var system = UIContentSizeCategory.extraExtraLarge
        let center = NotificationCenter()
        let manager = FontScaleManager(defaults: d, systemCategory: { system }, notificationCenter: center)
        XCTAssertEqual(manager.level, .large)
        XCTAssertFalse(manager.isChosenInApp)
        XCTAssertNil(d.string(forKey: FontScaleManager.storageKey), "following iOS is not a choice")

        // iOS text size changed while the app runs
        system = .accessibilityLarge
        center.post(name: UIContentSizeCategory.didChangeNotification, object: nil)
        XCTAssertEqual(manager.level, .huge)
        XCTAssertNil(d.string(forKey: FontScaleManager.storageKey))
    }

    func testAChoiceInTheAppWinsOverTheSystem() {
        let d = defaults()
        var system = UIContentSizeCategory.accessibilityLarge
        let center = NotificationCenter()
        let manager = FontScaleManager(defaults: d, systemCategory: { system }, notificationCenter: center)
        manager.level = .standard
        XCTAssertTrue(manager.isChosenInApp)
        XCTAssertEqual(d.string(forKey: FontScaleManager.storageKey), "standard")

        system = .extraExtraLarge
        manager.systemTextSizeChanged()
        XCTAssertEqual(manager.level, .standard)

        // Next launch: the saved choice, not the system size
        let again = FontScaleManager(defaults: d, systemCategory: { .accessibilityLarge }, notificationCenter: center)
        XCTAssertEqual(again.level, .standard)
        XCTAssertTrue(again.isChosenInApp)
    }
}

// MARK: - Dark mode contrast

final class DarkModeContrastTests: XCTestCase {

    private func luminance(_ color: UIColor, _ style: UIUserInterfaceStyle) -> CGFloat {
        let c = color.resolvedColor(with: UITraitCollection(userInterfaceStyle: style))
        var r: CGFloat = 0, g: CGFloat = 0, b: CGFloat = 0, a: CGFloat = 0
        c.getRed(&r, green: &g, blue: &b, alpha: &a)
        func lin(_ v: CGFloat) -> CGFloat { v <= 0.03928 ? v / 12.92 : pow((v + 0.055) / 1.055, 2.4) }
        return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b)
    }

    private func contrast(_ fg: UIColor, _ bg: UIColor, _ style: UIUserInterfaceStyle) -> CGFloat {
        let l1 = luminance(fg, style), l2 = luminance(bg, style)
        return (max(l1, l2) + 0.05) / (min(l1, l2) + 0.05)
    }

    /// "1 online" / "Online now" on the simple home's card (was 1.9:1 in dark mode)
    func testSimpleHomeGreenTextIsReadableInBothModes() {
        let card = UIColor.secondarySystemGroupedBackground
        for style in [UIUserInterfaceStyle.light, .dark] {
            XCTAssertGreaterThanOrEqual(contrast(SimpleColors.okTextUI, card, style), 4.5, "\(style.rawValue)")
            XCTAssertGreaterThanOrEqual(contrast(SimpleColors.okTextUI, SimpleColors.okBgUI, style), 4.5)
            XCTAssertGreaterThanOrEqual(contrast(SimpleColors.waitTextUI, SimpleColors.waitBgUI, style), 4.5)
        }
    }

    /// The guardian's world clock now gets Color.appInk (a fixed navy was 1.29:1 on black)
    func testAppInkIsReadableOnTheDarkBackground() {
        let ink = UIColor(Color.appInk)
        XCTAssertGreaterThanOrEqual(contrast(ink, .systemBackground, .dark), 7)
        XCTAssertGreaterThanOrEqual(contrast(ink, .systemBackground, .light), 7)
    }
}

// MARK: - Demo banner

final class DemoBannerCopyTests: XCTestCase {
    /// Kai the rider isn't one of the Chens
    func testKaiHasHisOwnBannerLine() {
        XCTAssertEqual(DemoBannerView.subtitleKey(for: .kai), "explore.banner.subtitle.rider")
        XCTAssertEqual(DemoBannerView.subtitleKey(for: .mom), "explore.banner.subtitle")
        XCTAssertEqual(DemoBannerView.subtitleKey(for: .sarah), "explore.banner.subtitle")
    }
}

// MARK: - Threading: dead-man switch haptics, fake call audio session

final class SafetyThreadingTests: XCTestCase {

    /// The critical-vibration loop runs on the main thread and stops when the timer ends
    func testCriticalVibrationRunsOnMainAndStops() {
        let service = DeadManSwitchService.shared
        XCTAssertFalse(service.isActive, "no timer running in tests")
        let originalHaptic = service.playHaptic
        var calls = 0
        var offMain = 0
        // Waits for the loop's own haptics, not for a fixed time: on a loaded CI machine
        // the 0.5 s steps can land after a 1.2 s timer set at the start
        let twoMore = expectation(description: "the loop keeps going while active")
        service.playHaptic = { _ in
            calls += 1
            if !Thread.isMainThread { offMain += 1 }
            if calls == 3 { twoMore.fulfill() }
        }
        defer {
            service.playHaptic = originalHaptic
            service.isActive = false
        }
        service.isActive = true
        service.startCriticalVibration()
        XCTAssertEqual(calls, 1, "the first one at once")

        wait(for: [twoMore], timeout: 20)
        XCTAssertGreaterThanOrEqual(calls, 3)

        service.isActive = false
        let stopped = calls
        // Watch for a while: a slow machine can only make extra calls less likely
        let later = expectation(description: "stopped")
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.2) { later.fulfill() }
        wait(for: [later], timeout: 20)
        XCTAssertLessThanOrEqual(calls, stopped + 1, "stops once the timer is no longer active")
        XCTAssertEqual(offMain, 0, "haptics and state reads stay on the main thread")
    }

    /// Activating the audio session blocks: a fake call does it off the main thread
    @MainActor
    func testFakeCallActivatesTheAudioSessionOffTheMainThread() async {
        ExploreModeController.shared.exit()
        let service = FakeCallService.shared
        let had = (service.selectedDelay, service.triggerSilentSOSOnEnd, FakeCallService.activateAudioSession,
                   FakeCallService.deactivateAudioSessionWork)
        defer {
            service.selectedDelay = had.0
            service.triggerSilentSOSOnEnd = had.1
            FakeCallService.activateAudioSession = had.2
            FakeCallService.deactivateAudioSessionWork = had.3
        }
        service.triggerSilentSOSOnEnd = false
        service.selectedDelay = .instant

        let activated = expectation(description: "activated")
        let deactivated = expectation(description: "deactivated")
        var activatedOnMain = true
        var deactivatedOnMain = true
        // Held until the call has ended: the late activation must not start audio
        // (and the test doesn't wait for the simulator's speech voices to load)
        let gate = DispatchSemaphore(value: 0)
        FakeCallService.activateAudioSession = { _ in
            activatedOnMain = Thread.isMainThread
            activated.fulfill()
            gate.wait()
        }
        FakeCallService.deactivateAudioSessionWork = {
            deactivatedOnMain = Thread.isMainThread
            deactivated.fulfill()
        }

        service.scheduleCall()
        service.answerInApp()
        XCTAssertEqual(service.callState, .active)
        await fulfillment(of: [activated], timeout: 20)
        service.endCall()
        gate.signal()
        await fulfillment(of: [deactivated], timeout: 20)
        XCTAssertFalse(activatedOnMain)
        XCTAssertFalse(deactivatedOnMain)
    }
}
