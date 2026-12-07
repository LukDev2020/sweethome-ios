import XCTest
@testable import ShouDeng

/// Settings → Lock screen card: templates, the person's buttons, the Dynamic Island
/// switch, and styles saved by older versions.
final class LockScreenCardStyleTests: XCTestCase {

    func testEveryTemplateFitsTheLockScreenAndIsRecognised() {
        for template in LockScreenCardStyle.Template.allCases {
            let style = LockScreenCardStyle.standard.applying(template)
            XCTAssertTrue(style.fits(style.sections), "\(template) is taller than 160 pt")
            XCTAssertEqual(style.visibleSections.count, style.sections.count, "\(template) loses a row")
            XCTAssertEqual(style.template, template)
            XCTAssertTrue(style.visibleButtons.contains(where: \.isSOS), "\(template) has no SOS")
        }
        XCTAssertEqual(LockScreenCardStyle.standard.template, .everyday)
    }

    func testTemplatesKeepColoursAndTheIslandChoice() {
        var mine = LockScreenCardStyle.standard
        mine.theme = .forest; mine.accent = .gold; mine.dynamicIsland = false; mine.note = "Insulin in bag"
        let big = mine.applying(.bigClear)
        XCTAssertEqual(big.theme, .forest)
        XCTAssertEqual(big.accent, .gold)
        XCTAssertFalse(big.dynamicIsland)
        XCTAssertEqual(big.note, "Insulin in bag")
        XCTAssertEqual(big.buttons, [.sos, .checkIn])
        XCTAssertEqual(big.buttonSize, .large)
        // Changing one thing makes it "Custom"
        var changed = big
        changed.buttons.append(.location)
        XCTAssertNil(changed.template)
    }

    func testButtonsAlwaysKeepAnSOSAndNeverPassSix() {
        var style = LockScreenCardStyle.standard
        style.buttons = [.fakeCall, .checkIn]
        XCTAssertEqual(style.visibleButtons, [.sos, .fakeCall, .checkIn])
        style.buttons = [.fakeCall, .checkIn, .location, .callFamily, .callEmergency, .record, .video]
        XCTAssertEqual(style.visibleButtons.count, 6)
        XCTAssertEqual(style.visibleButtons.first, .sos)
        style.buttons = [.silentSOS, .silentSOS, .checkIn]
        XCTAssertEqual(style.visibleButtons, [.silentSOS, .checkIn], "silent SOS counts, repeats go")
    }

    func testLargeButtonsAndExtraLargeTextDropRowsInsteadOfOverflowing() {
        var style = LockScreenCardStyle.standard.applying(.medical)
        style.textSize = .extraLarge
        style.buttonSize = .large
        XCTAssertTrue(style.fits(style.visibleSections))
        XCTAssertTrue(style.visibleSections.contains(.actions), "the buttons are the last row to go")
    }

    func testAStyleSavedBeforeTemplatesLoadsWithItsColoursAndNewDefaults() throws {
        let old = #"{"textSize":"large","theme":"plum","accent":"teal","sections":["checkIn","medical","actions"]}"#
        let style = try JSONDecoder().decode(LockScreenCardStyle.self, from: Data(old.utf8))
        XCTAssertEqual(style.textSize, .large)
        XCTAssertEqual(style.theme, .plum)
        XCTAssertEqual(style.accent, .teal)
        XCTAssertEqual(style.sections, [.checkIn, .medical, .actions])
        XCTAssertEqual(style.buttons, LockScreenCardStyle.standard.buttons)
        XCTAssertTrue(style.dynamicIsland)
        XCTAssertFalse(style.discreet)
    }

    func testOldEverydayAndWalkingCardsGetRecordAndVideoOnce() throws {
        let everyday = #"{"buttons":["sos","silentSOS","fakeCall","checkIn"]}"#
        let a = try JSONDecoder().decode(LockScreenCardStyle.self, from: Data(everyday.utf8))
        XCTAssertEqual(a.buttons, [.sos, .silentSOS, .fakeCall, .checkIn, .record, .video])
        XCTAssertEqual(a.template, .everyday)
        let walking = #"{"buttons":["sos","silentSOS","fakeCall","location"]}"#
        XCTAssertEqual(try JSONDecoder().decode(LockScreenCardStyle.self, from: Data(walking.utf8)).buttons,
                       [.sos, .silentSOS, .fakeCall, .location, .record, .video])
        // A card the person customised is left alone
        let custom = #"{"buttons":["sos","checkIn","location"]}"#
        XCTAssertEqual(try JSONDecoder().decode(LockScreenCardStyle.self, from: Data(custom.utf8)).buttons,
                       [.sos, .checkIn, .location])
        // Removed them after the upgrade: they stay removed
        var removed = a
        removed.buttons = [.sos, .silentSOS, .fakeCall, .checkIn]
        let again = try JSONDecoder().decode(LockScreenCardStyle.self, from: JSONEncoder().encode(removed))
        XCTAssertEqual(again.buttons, [.sos, .silentSOS, .fakeCall, .checkIn])
    }

    func testUnknownRowsAndButtonsFromANewerVersionAreSkipped() throws {
        let newer = #"{"sections":["checkIn","weather","actions"],"buttons":["sos","flashlight","checkIn"],"dynamicIsland":false}"#
        let style = try JSONDecoder().decode(LockScreenCardStyle.self, from: Data(newer.utf8))
        XCTAssertEqual(style.sections, [.checkIn, .actions])
        XCTAssertEqual(style.buttons, [.sos, .checkIn])
        XCTAssertFalse(style.dynamicIsland)
    }

    func testRoundTrip() throws {
        var style = LockScreenCardStyle.standard.applying(.discreet)
        style.note = "Allergic to penicillin"
        style.dynamicIsland = false
        let back = try JSONDecoder().decode(LockScreenCardStyle.self, from: JSONEncoder().encode(style))
        XCTAssertEqual(back, style)
    }

    func testCallFamilyButtonUsesTheContactsFirstName() {
        var state = ProtectedActivityAttributes.ContentState(
            status: .normal, statusText: "", guardians: [], lastCheckIn: nil, homeTimerDeadline: nil,
            homeTimerLabel: nil, emergencyPhone: "911", emergencyLabel: "911", bloodType: nil, allergies: [],
            conditions: [], emergencyNote: nil, emergencyMedications: [])
        let L: (String) -> String = { $0 == "la.rider.call" ? "Call " : $0 == "la.call.family" ? "Call family" : $0 }
        XCTAssertEqual(ProtectedLockScreenCard.callFamilyTitle(state, L: L), "Call family")
        state.familyContactName = "Sarah Chen"
        XCTAssertEqual(ProtectedLockScreenCard.callFamilyTitle(state, L: L), "Call Sarah")
    }
}

extension LockScreenCardStyleTests {
    func testAvatarLetterFitsTheSmallCircle() {
        XCTAssertEqual(ProtectedLockScreenCard.avatarLetter("思雅"), "思")
        XCTAssertEqual(ProtectedLockScreenCard.avatarLetter("SC"), "SC")
        XCTAssertEqual(ProtectedLockScreenCard.avatarLetter("S"), "S")
    }
}
