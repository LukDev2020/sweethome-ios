import XCTest
@testable import ShouDeng

/// Every `localized("…")` key used in the app must exist in en, zh-Hans and fr —
/// otherwise users see raw keys like `location.justUpdated` on screen.
final class LocalizationCompletenessTests: XCTestCase {

    private static let languages = ["en", "zh-Hans", "zh-Hant", "fr", "ja"]

    private var repoRoot: URL {
        URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
    }

    private func table(_ lang: String) throws -> [String: String] {
        let bundle = Bundle(for: AppCoordinator.self)
        let url = try XCTUnwrap(bundle.url(forResource: "Localizable", withExtension: "strings", subdirectory: nil, localization: lang),
                                "Localizable.strings missing for \(lang)")
        return try XCTUnwrap(NSDictionary(contentsOf: url) as? [String: String])
    }

    /// Keys passed as a literal to LanguageManager.localized (any receiver except
    /// WidgetDataStore, which has its own switch-based table).
    private func usedKeys() throws -> [String: String] {
        var keys: [String: String] = [:]
        let regex = try NSRegularExpression(pattern: #"(\w+(?:\.shared)?)\.localized\(\s*"([^"\\]+)""#)
        let dir = repoRoot.appendingPathComponent("ShouDeng")
        let files = FileManager.default.enumerator(at: dir, includingPropertiesForKeys: nil)!
            .compactMap { $0 as? URL }.filter { $0.pathExtension == "swift" }
        XCTAssertGreaterThan(files.count, 100, "source scan found too few files — wrong root?")
        for file in files {
            let text = try String(contentsOf: file, encoding: .utf8)
            for m in regex.matches(in: text, range: NSRange(text.startIndex..., in: text)) {
                let receiver = String(text[Range(m.range(at: 1), in: text)!])
                if receiver == "WidgetDataStore" { continue }
                let key = String(text[Range(m.range(at: 2), in: text)!])
                keys[key] = file.lastPathComponent
            }
        }
        return keys
    }

    func testEveryUsedKeyExistsInAllLanguages() throws {
        let used = try usedKeys()
        XCTAssertGreaterThan(used.count, 500)
        for lang in Self.languages {
            let t = try table(lang)
            let missing = used.keys.filter { t[$0] == nil }.sorted()
            XCTAssertTrue(missing.isEmpty, "\(lang) is missing \(missing.count) keys: \(missing.prefix(20).map { "\($0) (\(used[$0]!))" })")
        }
    }

    /// `Text("some.key")` looks the key up in the phone's language, not the one chosen
    /// in the app, and escapes `testEveryUsedKeyExistsInAllLanguages` (a missing key
    /// shows on screen as "some.key"). Keys must go through LanguageManager.
    func testNoLiteralKeysInSwiftUIViews() throws {
        let regex = try NSRegularExpression(
            pattern: #"\b(?:Text|Label|SecureField|TextField|Toggle|Button|navigationTitle|alert)\(\s*"([a-z][A-Za-z0-9]*(?:\.[A-Za-z0-9]+)+)""#)
        let dir = repoRoot.appendingPathComponent("ShouDeng")
        let files = FileManager.default.enumerator(at: dir, includingPropertiesForKeys: nil)!
            .compactMap { $0 as? URL }.filter { $0.pathExtension == "swift" }
        var found: [String] = []
        for file in files {
            let text = try String(contentsOf: file, encoding: .utf8)
            for m in regex.matches(in: text, range: NSRange(text.startIndex..., in: text)) {
                found.append("\(text[Range(m.range(at: 1), in: text)!]) (\(file.lastPathComponent))")
            }
        }
        XCTAssertTrue(found.isEmpty, "use LanguageManager.localized for: \(found.prefix(20))")
    }

    func testTablesHaveTheSameKeys() throws {
        let en = Set(try table("en").keys)
        for lang in ["zh-Hans", "zh-Hant", "fr", "ja"] {
            let other = Set(try table(lang).keys)
            XCTAssertEqual(en.subtracting(other).sorted(), [], "\(lang) lacks keys present in en")
            XCTAssertEqual(other.subtracting(en).sorted(), [], "\(lang) has keys missing from en")
        }
    }

    /// `String(format:)` with a translation whose placeholders differ crashes or
    /// prints garbage ("3 %d guardians").
    func testFormatPlaceholdersMatchAcrossLanguages() throws {
        let spec = try NSRegularExpression(pattern: #"%(?:\d+\$)?[-+ 0#]*\d*(?:\.\d+)?(?:ll|l|h)?([dDiuxXfFeEgGcsS@])"#)
        func placeholders(_ s: String) -> [String] {
            let cleaned = s.replacingOccurrences(of: "%%", with: "")
            return spec.matches(in: cleaned, range: NSRange(cleaned.startIndex..., in: cleaned))
                .map { String(cleaned[Range($0.range(at: 1), in: cleaned)!]) }.sorted()
        }
        let en = try table("en")
        for lang in ["zh-Hans", "zh-Hant", "fr", "ja"] {
            let t = try table(lang)
            for (key, value) in en {
                guard let other = t[key] else { continue }
                XCTAssertEqual(placeholders(value), placeholders(other), "\(lang) \(key): \"\(value)\" vs \"\(other)\"")
            }
        }
    }

    /// `String(format: localized("key"), args…)` with a translation that has no
    /// placeholder silently drops the arguments ("Seeking Help" instead of
    /// "Mom needs help").
    func testFormatCallSitesUseKeysWithPlaceholders() throws {
        let en = try table("en")
        let call = try NSRegularExpression(pattern: #"String\(format:\s*\w+(?:\.shared)?\.localized\("([^"]+)"(?:,\s*fallback:\s*"[^"]*")?\)\s*,"#)
        let spec = try NSRegularExpression(pattern: #"%(?:\d+\$)?[-+ 0#]*\d*(?:\.\d+)?(?:ll|l|h)?[dDiuxXfFeEgGcsS@]"#)
        var offenders: [String] = []
        let files = FileManager.default.enumerator(at: repoRoot.appendingPathComponent("ShouDeng"), includingPropertiesForKeys: nil)!
            .compactMap { $0 as? URL }.filter { $0.pathExtension == "swift" }
        for file in files {
            let text = try String(contentsOf: file, encoding: .utf8)
            for m in call.matches(in: text, range: NSRange(text.startIndex..., in: text)) {
                let key = String(text[Range(m.range(at: 1), in: text)!])
                guard let value = en[key] else { continue }
                let cleaned = value.replacingOccurrences(of: "%%", with: "")
                if spec.firstMatch(in: cleaned, range: NSRange(cleaned.startIndex..., in: cleaned)) == nil {
                    offenders.append("\(file.lastPathComponent): \(key) = \"\(value)\"")
                }
            }
        }
        XCTAssertEqual(offenders, [])
    }

    /// No promise words (DisclaimerCopy.bannedWords: 实时, 确保, 保证, 监控 …) in any
    /// Localizable.strings of the repo (app and lock-screen camera extension). Allowed:
    /// names that only contain one (追踪器 is the Bluetooth tracker device; 实时活动 is
    /// Apple's own name for Live Activities), negated uses, and search keywords.
    func testNoBannedWordsInAnyStringsFile() throws {
        let allowedPhrases = ["追踪器", "实时活动", "不保证", "无法保证", "不能保证"]
        let allowedKeySuffixes = [".keywords"]
        let files = FileManager.default.enumerator(at: repoRoot, includingPropertiesForKeys: nil)!
            .compactMap { $0 as? URL }
            .filter { $0.lastPathComponent == "Localizable.strings" && $0.deletingLastPathComponent().pathExtension == "lproj" }
            .filter { !$0.path.contains("/node_modules/") && !$0.path.contains("/prototype/") && !$0.path.contains("/.build/") }
        XCTAssertGreaterThanOrEqual(files.count, 5, "found too few Localizable.strings — wrong root?")
        var offenders: [String] = []
        for file in files {
            let table = try XCTUnwrap(NSDictionary(contentsOf: file) as? [String: String], file.path)
            let where_ = file.pathComponents.suffix(3).joined(separator: "/")
            for (key, value) in table where !allowedKeySuffixes.contains(where: { key.hasSuffix($0) }) {
                let checked = allowedPhrases.reduce(value) { $0.replacingOccurrences(of: $1, with: "") }
                for word in DisclaimerCopy.bannedWords where checked.contains(word) {
                    offenders.append("\(where_) \(key): \(word)")
                }
            }
        }
        XCTAssertEqual(offenders.sorted(), [])
    }

    func testFormattedKeysRenderWithoutRawPlaceholders() {
        let lm = LanguageManager.shared
        let battery = String(format: lm.localized("protected.home.battery"), 82)
        XCTAssertTrue(battery.contains("82%"), battery)
        XCTAssertFalse(battery.contains("%d"))
        let guardians = String(format: lm.localized("protected.home.guardianCount"), 3)
        XCTAssertTrue(guardians.contains("3"))
        XCTAssertFalse(guardians.contains("%d"))
        XCTAssertNotEqual(lm.localized("location.justUpdated"), "location.justUpdated")
        XCTAssertNotEqual(lm.localized("guardian.member.batteryLabel"), "guardian.member.batteryLabel")
    }
}

/// Hong Kong, Macao and Taiwan use Traditional Chinese.
final class TraditionalChineseTests: XCTestCase {

    func testTraditionalChineseIsDetectedFromSystemLanguage() {
        for preferred in ["zh-Hant-TW", "zh-Hant-HK", "zh-HK", "zh-TW", "zh-Hant-MO"] {
            XCTAssertEqual(LanguageManager.detectLanguage(preferred: preferred), .traditionalChinese, preferred)
        }
        XCTAssertEqual(LanguageManager.detectLanguage(preferred: "zh-Hans-CN"), .chinese)
        XCTAssertEqual(LanguageManager.detectLanguage(preferred: "fr-CA"), .french)
        XCTAssertEqual(LanguageManager.detectLanguage(preferred: "en-SG"), .english)
    }

    func testTraditionalTableIsInTraditionalCharacters() throws {
        let path = try XCTUnwrap(Bundle.main.path(forResource: "Localizable", ofType: "strings",
                                                  inDirectory: nil, forLocalization: "zh-Hant"))
        let table = try XCTUnwrap(NSDictionary(contentsOfFile: path) as? [String: String])
        XCTAssertEqual(table["app.name"], "守燈")
        // A few characters that only exist in Simplified must not appear.
        let simplifiedOnly = CharacterSet(charactersIn: "灯这说们设边过还")
        let offenders = table.filter { $0.value.rangeOfCharacter(from: simplifiedOnly) != nil }.map(\.key)
        XCTAssertEqual(offenders, [], "Simplified characters in zh-Hant")
    }

    func testBrandNamePerLanguage() {
        XCTAssertEqual(AppLanguage.chinese.brandName, "守灯")
        XCTAssertEqual(AppLanguage.traditionalChinese.brandName, "守燈")
        XCTAssertEqual(AppLanguage.english.brandName, "Beaconify")
    }
}

final class LanguageChoiceTests: XCTestCase {
    func testExplicitChoiceIsNotOverriddenByPhoneCountry() {
        let lm = LanguageManager.shared
        let key = "app_language_user_chosen"
        let original = lm.current
        let hadChoice = UserDefaults.standard.object(forKey: key)
        defer {
            if let hadChoice { UserDefaults.standard.set(hadChoice, forKey: key) } else { UserDefaults.standard.removeObject(forKey: key) }
            lm.current = original
        }
        UserDefaults.standard.removeObject(forKey: key)
        lm.suggest(.english)                  // +1 number, no choice yet → follows the country
        XCTAssertEqual(lm.current, .english)
        lm.choose(.traditionalChinese)        // person taps 繁
        lm.suggest(.english)                  // screen rebuilt / country re-applied
        XCTAssertEqual(lm.current, .traditionalChinese)
    }
}

/// Japanese for the Japan market.
final class JapaneseTests: XCTestCase {

    func testJapaneseIsDetectedFromSystemLanguage() {
        for preferred in ["ja", "ja-JP", "ja-Jpan-JP"] {
            XCTAssertEqual(LanguageManager.detectLanguage(preferred: preferred), .japanese, preferred)
        }
    }

    func testJapaneseTableIsMostlyJapanese() throws {
        let path = try XCTUnwrap(Bundle.main.path(forResource: "Localizable", ofType: "strings",
                                                  inDirectory: nil, forLocalization: "ja"))
        let table = try XCTUnwrap(NSDictionary(contentsOfFile: path) as? [String: String])
        // Kana or kanji; the rest are brand names, "OK", "SOS", numbers
        let japanese = table.values.filter {
            $0.unicodeScalars.contains { (0x3040...0x30FF).contains($0.value) || (0x4E00...0x9FFF).contains($0.value) }
        }
        XCTAssertGreaterThan(Double(japanese.count) / Double(table.count), 0.95)
    }

    func testVoiceSOSListensInTheAppLanguage() {
        XCTAssertEqual(VoiceCommandService.recognitionLocale(for: .japanese).identifier, "ja-JP")
        XCTAssertEqual(VoiceCommandService.recognitionLocale(for: .english).identifier, "en-US")
        XCTAssertEqual(VoiceCommandService.recognitionLocale(for: .traditionalChinese).identifier, "zh-TW")
    }

    func testOnboardingDisclaimerNamesJapaneseNumbers() {
        let screens = DisclaimerCopy.Onboarding.screens(for: .japanese)
        XCTAssertEqual(screens.count, 3)
        XCTAssertTrue(screens[0].body.contains("119"))
    }
}

/// Keys built at runtime (`localized("prefix.\(value)")`) are invisible to the
/// literal-key scan above; a mismatch shows the raw key on screen (the guardian
/// Records tabs showed "guardian.records.tab.timeline").
final class DynamicLocalizationKeyTests: XCTestCase {
    /// NSLocalizedString reads the phone's language, not the app's, and its keys escape
    /// the checks above — Fake Call, the safety timer and route risk showed raw keys
    /// like "dms.notification.expired.title". Everything goes through LanguageManager.
    func testNoNSLocalizedStringInTheApp() throws {
        let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
        let dir = root.appendingPathComponent("ShouDeng")
        let files = FileManager.default.enumerator(at: dir, includingPropertiesForKeys: nil)!
            .compactMap { $0 as? URL }.filter { $0.pathExtension == "swift" }
        XCTAssertGreaterThan(files.count, 100)
        let offenders: [String] = try files.filter { try String(contentsOf: $0, encoding: .utf8).contains("NSLocalizedString(") }
            .map { $0.lastPathComponent }
        XCTAssertEqual(offenders, [])
    }

    func testEveryRuntimeBuiltKeyExistsInEveryLanguage() throws {
        var keys: [String] = []
        keys += ["timeline", "schedule", "contacts"].map { "guardian.records.tab.\($0)" }
        keys += ["clear", "partlyCloudy", "cloudy", "fog", "wind", "rain", "heavyRain", "storm", "snow",
                 "heavySnow", "sleet", "hot", "cold", "hurricane", "unknown"].map { "weather.condition.\($0)" }
        keys += ["primary", "backup", "observer"].map { "member.role.\($0)" }
        keys += ["active", "pending", "declined"].map { "member.status.\($0)" }
        keys += ["sms", "wechat", "link"].map { "invite.method.\($0)" }
        keys += ["walking", "cycling", "driving", "transit"].map { "map.route.\($0)" }
        keys += ["walking", "cycling", "driving", "flying", "stationary", "unknown", "running"].map { "trip.mode.\($0)" }
        keys += ["offlineMaps", "findMy", "satelliteSOS", "carrierSatellite"].flatMap { ["preflight.\($0).title", "preflight.\($0).detail"] }
        keys += ["standard", "large", "extraLarge", "huge"].map { "fontScale.\($0)" }
        // In-app tips (read through AppTips.text, which the literal scan does not see)
        keys += ["sos", "homeSafe", "inviteGuardian", "memberCard", "statusBar", "inviteCode"]
            .flatMap { ["tip.\($0).title", "tip.\($0).message"] } + ["tip.inviteGuardian.action"]
        keys += ["section", "show", "reset", "resetDone"].map { "settings.tips.\($0)" }
        // SOS mode map (enum raw values) and home style
        keys += ["hospital", "pharmacy", "police", "fire", "consulate", "staffed", "transit"].map { "sosmode.cat.\($0)" }
        keys += ["standard", "satellite", "hybrid", "night"].map { "sosmode.style.\($0)" }
        keys += ["followMe", "showAll"].map { "sosmode.camera.\($0)" }
        keys += LockScreenCardStyle.TextSize.allCases.map { "lsc.textSize.\($0.rawValue)" }
        keys += LockScreenCardStyle.Theme.allCases.map { "lsc.theme.\($0.rawValue)" }
        keys += LockScreenCardStyle.Accent.allCases.map { "lsc.accent.\($0.rawValue)" }
        keys += LockScreenCardStyle.Section.allCases.map { "lsc.row.\($0.rawValue)" }
        keys += LockScreenCardStyle.Action.allCases.flatMap { ["lsc.button.\($0.rawValue)", "lsc.button.\($0.rawValue).desc"] }
        keys += LockScreenCardStyle.ButtonSize.allCases.map { "lsc.buttonSize.\($0.rawValue)" }
        keys += (LockScreenCardStyle.Template.allCases.map(\.rawValue) + ["custom"])
            .flatMap { ["lsc.template.\($0)", "lsc.template.\($0).desc"] }
        keys += HomeStyle.allCases.flatMap { ["homeStyle.\($0.rawValue)", "homeStyle.\($0.rawValue).desc"] }
        // Simple ⇄ Full switch (only these two styles have it)
        keys += [HomeStyle.simple, .standard].flatMap { ["homeStyle.short.\($0.rawValue)", "homeStyle.switchTo.\($0.rawValue)", "homeStyle.switchHint.\($0.rawValue)"] }
        // Nearby alerts: every kind the server sends, each category's states
        keys += ["earthquake", "cyclone", "flood", "volcano", "wildfire", "drought", "tsunami", "weather",
                 "accident", "closure", "roadworks", "jam", "hazard"].map { "nearby.kind.\($0)" }
        keys += NearbyCategory.allCases.flatMap { ["nearby.cat.\($0.rawValue)", "nearby.clear.\($0.rawValue)", "nearby.noData.\($0.rawValue)"] }
        keys += ["online.count", "online.minutes", "online.hours", "online.days", "nearby.crime.summary"].flatMap { [$0, "\($0).one"] }
        keys += ["morning", "afternoon", "evening"].flatMap { ["simple.greeting.\($0)", "simple.greeting.\($0).plain"] }
        for language in ["en", "zh-Hans", "zh-Hant", "fr", "ja"] {
            let path = try XCTUnwrap(Bundle.main.path(forResource: "Localizable", ofType: "strings",
                                                      inDirectory: nil, forLocalization: language), language)
            let table = try XCTUnwrap(NSDictionary(contentsOfFile: path) as? [String: String], language)
            let missing = keys.filter { table[$0]?.isEmpty ?? true }
            XCTAssertEqual(missing, [], language)
        }
    }
}

/// The lock-screen cards use the widget's own text table (WidgetDataStore), which
/// returns the key itself when a text is missing — a card would show "la.latest".
final class LockScreenCardTextTests: XCTestCase {
    func testEveryCardTextExistsInEveryLanguage() throws {
        let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
        var keys = Set<String>()
        for file in ["Shared/LockScreenCards.swift", "ShouDengWidgets/ProtectedLiveActivity.swift", "ShouDengWidgets/GuardianLiveActivity.swift"] {
            let text = try String(contentsOf: root.appendingPathComponent(file), encoding: .utf8)
            let regex = try NSRegularExpression(pattern: #"L\("([a-z.]+)"\)"#)
            for m in regex.matches(in: text, range: NSRange(text.startIndex..., in: text)) {
                keys.insert(String(text[Range(m.range(at: 1), in: text)!]))
            }
        }
        XCTAssertGreaterThan(keys.count, 15)
        let saved = WidgetDataStore.currentLanguage
        defer { WidgetDataStore.writeLanguage(saved) }
        for lang in ["en", "zh-Hans", "zh-Hant", "fr", "ja"] {
            WidgetDataStore.writeLanguage(lang)
            let missing = keys.filter { WidgetDataStore.localized($0) == $0 }.sorted()
            XCTAssertTrue(missing.isEmpty, "\(lang) is missing \(missing)")
        }
    }

    func testFontSizeButtonIsWrittenOut() {
        for level in FontScaleLevel.allCases {
            let title = FontSizeSheet.buttonTitle(lang: .shared, level: level)
            XCTAssertTrue(title.contains(level.label), title)
            XCTAssertFalse(title.contains("%@") || title.contains("fontScale."), title)
        }
    }
}

/// The how-to guides read their texts through keys built at runtime ("tut.<id>.s1")
/// and through the mock screens, which the literal scan does not see.
final class TutorialGuideTests: XCTestCase {
    func testEveryGuideTextExistsInEveryLanguage() throws {
        let keys = Set(TutorialCatalog.all.flatMap(\.allKeys) + TutorialCategory.allCases.map(\.titleKey))
        XCTAssertGreaterThan(keys.count, 150)
        for language in ["en", "zh-Hans", "zh-Hant", "fr", "ja"] {
            let path = try XCTUnwrap(Bundle.main.path(forResource: "Localizable", ofType: "strings",
                                                      inDirectory: nil, forLocalization: language), language)
            let table = try XCTUnwrap(NSDictionary(contentsOfFile: path) as? [String: String], language)
            XCTAssertEqual(keys.filter { table[$0]?.isEmpty ?? true }.sorted(), [], language)
        }
    }

    func testEveryRoleHasGuidesInEachPartAndIdsAreUnique() {
        XCTAssertEqual(Set(TutorialCatalog.all.map(\.id)).count, TutorialCatalog.all.count)
        for role in TutorialRole.allCases {
            let guides = TutorialCatalog.guides(for: role)
            XCTAssertTrue(guides.contains { $0.category == .emergency }, "\(role) has no emergency guide")
            XCTAssertTrue(guides.contains { $0.category == .people || role == .guardian && $0.id == "addPerson" }, "\(role)")
        }
    }

    /// A gesture must point at something on its screen, or the finger never shows
    func testEveryGestureTargetIsOnItsScreen() {
        for guide in TutorialCatalog.all {
            for (i, step) in guide.steps.enumerated() {
                guard let target = step.gesture.target else { continue }
                let s = step.screen
                var ids = Set((s.items + (s.sheet?.items ?? [])).map(\.id))
                if let banner = s.banner { ids.insert(banner.id) }
                if let tabs = s.tabs, s.sheet == nil { ids.formUnion(tabs.icons.indices.map { "tab.\($0)" }) }
                let base = target.split(separator: ".").first.map(String.init) ?? target
                XCTAssertTrue(ids.contains(target) || (!target.hasPrefix("tab.") && ids.contains(base)),
                              "\(guide.id) step \(i + 1): nothing called \(target)")
            }
        }
    }

    func testSearchFindsGuidesByEverydayWords() {
        let saved = LanguageManager.shared.current
        LanguageManager.shared.current = .english
        defer { LanguageManager.shared.current = saved }
        let protected = TutorialCatalog.guides(for: .protected)
        XCTAssertTrue(protected.filter { $0.matches("hospital") }.contains { $0.id == "nearby" })
        // Fall detection is not offered in 1.0: no guide for it
        XCTAssertEqual(protected.contains { $0.id == "fall" }, SafetyFeatures.fallDetection)
        XCTAssertTrue(protected.filter { $0.matches("invite") }.contains { $0.id == "inviteGuardian" })
        XCTAssertTrue(protected.filter { $0.matches("") }.count == protected.count)
        XCTAssertTrue(protected.filter { $0.matches("zzzz") }.isEmpty)
    }
}
