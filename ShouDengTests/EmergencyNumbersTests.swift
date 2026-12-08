import XCTest
@testable import ShouDeng

/// The number the app tells people to call in an SOS, per App Store market.
/// Mirrors shoudeng-backend services/twilio.ts getEmergencyNumber.
final class EmergencyNumbersTests: XCTestCase {

    static let primary: [String: String] = [
        "US": "911", "CA": "911", "HK": "999", "MO": "999", "TW": "119", "SG": "995",
        "AU": "000", "NZ": "111", "MY": "999", "TH": "1669", "PH": "911", "JP": "119",
    ]

    func testEveryMarketHasItsOwnPrimaryNumber() {
        for (country, number) in Self.primary {
            let info = RegionalEmergencyInfo.forCountry(country)
            XCTAssertEqual(info.numbers.first?.number, number, country)
            XCTAssertFalse(info.areaCode.isEmpty, "\(country) is not falling back to the generic entry")
            XCTAssertTrue(RegionalEmergencyInfo.supportedRegions.contains(country), country)
        }
    }

    /// "If you're in danger, also call %@": the country the phone was last located in
    /// wins over the picked hotline, the profile country and the phone's region.
    func testEmergencyCountryPrefersWhereThePhoneIs() {
        XCTAssertEqual(AppCoordinator.emergencyCountry(located: "jp", picked: "US", profile: "CN", region: "CA"), "JP")
        XCTAssertEqual(AppCoordinator.emergencyCountry(located: nil, picked: "US", profile: "CN", region: "CA"), "US")
        XCTAssertEqual(AppCoordinator.emergencyCountry(located: "", picked: nil, profile: "CN", region: "CA"), "CN")
        XCTAssertEqual(AppCoordinator.emergencyCountry(located: "not a code", picked: "", profile: "", region: "CA"), "CA")
        XCTAssertEqual(AppCoordinator.emergencyCountry(located: nil, picked: nil, profile: nil, region: nil), "")
        XCTAssertEqual(RegionalEmergencyInfo.forCountry(
            AppCoordinator.emergencyCountry(located: "JP", picked: nil, profile: "US", region: "US")).primaryNumber, "119")
    }

    /// The SOS disclosure adds "Abroad? …112…" only when the number isn't from the location.
    func testSOSDisclosureAddsTheAbroadHintOnlyWhenGiven() {
        let hint = " " + LanguageManager.shared.localized("sos.abroadHint")
        XCTAssertTrue(hint.contains("112"), hint)
        let plain = DisclaimerCopy.FeatureDisclosure.sos.body(emergencyNumber: "911")
        let abroad = DisclaimerCopy.FeatureDisclosure.sos.body(emergencyNumber: "911", abroadHint: hint)
        XCTAssertTrue(plain.contains("911"))
        XCTAssertFalse(plain.contains(hint))
        XCTAssertEqual(abroad, plain + hint)
    }

    func testUnknownRegionFallsBackTo112() {
        XCTAssertEqual(RegionalEmergencyInfo.forCountry("ZZ").numbers.first?.number, "112")
    }

    func testLabelsAreLocalizedNotRawKeys() {
        for country in RegionalEmergencyInfo.supportedRegions {
            for n in RegionalEmergencyInfo.forCountry(country).numbers {
                XCTAssertFalse(n.label.hasPrefix("emergency.svc."), "\(country): \(n.label)")
            }
        }
    }

    /// Pinning Japan used to save 110 (police) as the hotline card's red "emergency" button.
    func testConsulateEntriesUseTheAmbulanceFirstNumber() {
        for (country, number) in ["JP": "119", "TH": "1669", "SG": "995", "US": "911", "AU": "000"] {
            let entry = ConsularCountry(code: country, area: .asia, missions: [])
            XCTAssertEqual(entry.emergency, number, country)
        }
    }
}

/// The embassy / consulate directory and local emergency numbers
/// (generated from docs/data/emergency-numbers.json).
final class ConsulateDirectoryTests: XCTestCase {
    private let e164 = try! NSRegularExpression(pattern: #"^\+[1-9]\d{0,2}(-\d+)+$"#)
    /// French overseas consulates (Réunion, French Polynesia) dial their own codes.
    private let extraDialCodes: [String: Set<String>] = ["FR": ["+262", "+689"]]

    private func isE164(_ number: String) -> Bool {
        let digits = number.filter(\.isNumber).count
        return e164.firstMatch(in: number, range: NSRange(number.startIndex..., in: number)) != nil
            && (8...15).contains(digits)
    }

    func testEveryMissionPhoneIsInternationalFormat() {
        for country in ConsulateDirectory.countries {
            let dial = RegionalEmergencyInfo.forCountry(country.code).areaCode
            for m in country.missions {
                XCTAssertNotNil(m.protectionPhone ?? m.generalPhone, m.id)
                for phone in [m.protectionPhone, m.generalPhone].compactMap({ $0 }) {
                    XCTAssertTrue(isE164(phone), "\(m.id): \(phone)")
                    let prefix = String(phone.prefix { $0 != "-" })
                    XCTAssertTrue(prefix == dial || extraDialCodes[country.code, default: []].contains(prefix),
                                  "\(m.id): \(phone) does not start with \(dial)")
                    let url = ConsulateDirectory.telURL(phone)
                    XCTAssertEqual(url?.absoluteString, "tel:+" + phone.filter(\.isNumber), m.id)
                }
                if let site = m.website { XCTAssertTrue(site.hasPrefix("https://"), m.id) }
            }
        }
        XCTAssertTrue(isE164(ConsulateDirectory.globalHotline))
        XCTAssertTrue(isE164(ConsulateDirectory.globalHotlineAlternate))
    }

    func testCountryCodesExistAndAreUnique() {
        let codes = ConsulateDirectory.countries.map(\.code) + Array(ConsulateDirectory.localEmergency.keys)
        let english = Locale(identifier: "en")
        for code in codes {
            let name = english.localizedString(forRegionCode: code)
            XCTAssertNotNil(name, code)
            XCTAssertNotEqual(name, code, code)
        }
        XCTAssertEqual(Set(ConsulateDirectory.countries.map(\.code)).count, ConsulateDirectory.countries.count)
        let ids = ConsulateDirectory.countries.flatMap { $0.missions.map(\.id) }
        XCTAssertEqual(Set(ids).count, ids.count, "duplicate mission")
    }

    func testEveryConsulateCountryHasLocalEmergencyNumbers() {
        for country in ConsulateDirectory.countries {
            let info = RegionalEmergencyInfo.forCountry(country.code)
            XCTAssertNotNil(ConsulateDirectory.localEmergency[country.code], country.code)
            XCTAssertFalse(info.areaCode.isEmpty, country.code)
            XCTAssertFalse(info.numbers.isEmpty, country.code)
            XCTAssertTrue(RegionalEmergencyInfo.supportedRegions.contains(country.code), country.code)
            XCTAssertEqual(country.missions.filter { $0.kind == .embassy }.count, 1, "\(country.code) has one embassy")
            XCTAssertNotNil(country.embassyPhone, country.code)
            for n in info.numbers {
                XCTAssertFalse(n.label.hasPrefix("emergency.svc."), "\(country.code): \(n.label)")
                XCTAssertTrue(n.number.hasPrefix("+") ? self.isE164(n.number) : n.number.allSatisfy { $0.isNumber || $0 == " " || $0 == "-" },
                              "\(country.code): \(n.number)")
                XCTAssertNotNil(ConsulateDirectory.telURL(n.number), n.number)
            }
        }
        for code in ["HK", "MO", "TW", "CN"] {
            XCTAssertNotNil(ConsulateDirectory.localEmergency[code], code)
        }
    }

    /// Places Chinese embassies warned citizens about, and where family members live.
    func testDirectoryCoversRequiredCountriesAndCities() {
        let required = "US CA GB AU NZ JP KR DE FR UA SG TH PH MY ID KH MM LA VN IN PK BD LK NP SA AE QA KW OM BH JO EG IL TR IR IQ ZA ZW NG KE ET TZ ZM AO MZ GH CD UG IT ES NL BE CH RU BR AR MX PE CL"
        for code in required.split(separator: " ") {
            XCTAssertNotNil(ConsulateDirectory.country(String(code)), String(code))
        }
        let cities: [String: [String]] = [
            "JP": ["Tokyo", "Osaka", "Fukuoka", "Nagoya", "Niigata", "Sapporo", "Nagasaki"],
            "TH": ["Bangkok", "Chiang Mai", "Songkhla", "Khon Kaen"],
            "SA": ["Riyadh", "Jeddah"], "AE": ["Abu Dhabi", "Dubai"],
            "ZA": ["Pretoria", "Johannesburg", "Cape Town", "Durban"], "NG": ["Abuja", "Lagos"],
            "VN": ["Hanoi", "Ho Chi Minh City"], "MY": ["Kuala Lumpur", "Kuching", "Kota Kinabalu", "Penang"],
        ]
        for (code, names) in cities {
            let have = ConsulateDirectory.country(code)?.missions.map(\.cityEn) ?? []
            for name in names { XCTAssertTrue(have.contains { $0.hasPrefix(name) }, "\(code): \(name)") }
        }
    }

    /// Numbers that were wrong before the 2026-12-06 check.
    func testCorrectedNumbers() {
        XCTAssertEqual(ConsulateDirectory.globalHotlineAlternate, "+86-10-65612308")   // 59913991 retired 2023
        XCTAssertEqual(ConsulateDirectory.embassyPhone(for: "FR"), "+33-1-5375-8840")
        let chiangMai = ConsulateDirectory.country("TH")?.missions.first { $0.cityEn == "Chiang Mai" }
        XCTAssertEqual(chiangMai?.protectionPhone, "+66-53-280-618")
        XCTAssertNil(ConsulateDirectory.country("US")?.missions.first { $0.cityEn == "Houston" })   // closed 2020
        // Review 2026-12-06: Nigeria police is 112 (911 is not a Nigerian number); Zimbabwe
        // 995 is landline-only (POTRAZ) → 112 from mobiles
        for code in ["NG", "ZW"] {
            let info = RegionalEmergencyInfo.forCountry(code)
            XCTAssertEqual(info.policeNumber, "112", code)
            XCTAssertFalse(info.numbers.contains { $0.number == "911" || $0.number == "995" }, code)
        }
        // Cited pages don't say these lines are staffed 24h
        let bangkok = ConsulateDirectory.country("TH")?.missions.first { $0.cityEn == "Bangkok" }
        let abuDhabi = ConsulateDirectory.country("AE")?.missions.first { $0.cityEn == "Abu Dhabi" }
        XCTAssertEqual(bangkok?.protection24h, false)
        XCTAssertEqual(abuDhabi?.protection24h, false)
        XCTAssertEqual(ConsulateDirectory.country("AE")?.missions.first { $0.cityEn.hasPrefix("Dubai") }?.protection24h, true)
    }

    func testSearchFindsCitiesInEnglishAndChinese() {
        XCTAssertEqual(ConsulateDirectory.search("Osaka").map(\.code), ["JP"])
        XCTAssertEqual(ConsulateDirectory.search("迪拜").map(\.code), ["AE"])
        XCTAssertTrue(ConsulateDirectory.search("zimbabwe").map(\.code).contains("ZW"))
        XCTAssertEqual(ConsulateDirectory.search("").count, ConsulateDirectory.countries.count)
        XCTAssertEqual(ConsulateDirectory.directoryCode(forRegion: "RE"), "FR")
    }

    func testTraditionalCityNames() {
        XCTAssertEqual(ConsulateDirectory.traditional("东京"), "東京")
        XCTAssertEqual(ConsulateDirectory.traditional("长崎"), "長崎")
    }

    func testEveryAreaIsListed() {
        for country in ConsulateDirectory.countries {
            XCTAssertTrue(ConsularArea.listed.contains(country.area), country.code)
        }
    }
}

/// The in-app privacy policy and terms must exist in every UI language and
/// name the local emergency number, not China's 110/119/120.
final class LegalCopyTests: XCTestCase {
    func testEveryLanguageHasPolicyTermsAndTransferSection() {
        for language in AppLanguage.allCases {
            let blocks = LegalCopy.blocks(for: language, emergencyNumber: "000")
            let text = blocks.map { block -> String in
                switch block {
                case .title(let t), .updated(let t), .header(let t), .body(let t): return t
                case .bullet(let a, let b): return a + b
                case .divider: return ""
                }
            }.joined(separator: "\n")
            let titles = blocks.filter { if case .title = $0 { return true }; return false }
            XCTAssertEqual(titles.count, 2, "\(language): privacy policy + terms")
            XCTAssertTrue(text.contains("us-central1"), "\(language): cross-border transfer section")
            XCTAssertTrue(text.contains("000"), "\(language): local emergency number")
            XCTAssertFalse(text.contains("110/119/120"), "\(language)")
        }
    }

    func testTraditionalPolicyHasNoSimplifiedOnlyCharacters() {
        let text = LegalCopy.blocks(for: .traditionalChinese, emergencyNumber: "999").compactMap { block -> String? in
            if case .body(let t) = block { return t }; return nil
        }.joined()
        for ch in ["数", "据", "护", "务", "联"] {
            XCTAssertFalse(text.contains(ch), ch)
        }
    }
}

