import SwiftUI
import CoreLocation

// MARK: - Consulate & Emergency Contacts View
//
// Chinese embassies / consulates (consular protection lines), local emergency numbers
// by country and the 12308 global hotline. Offline: the data is compiled in
// (ConsulateDirectory.swift, generated from docs/data/emergency-numbers.json with an
// official source per number).

struct ConsulateView: View {
    @EnvironmentObject var coordinator: AppCoordinator
    @ObservedObject private var langManager = LanguageManager.shared
    @Environment(\.dismiss) private var dismiss

    private let safe = Color(red: 63/255, green: 143/255, blue: 110/255)
    private let ink = Color.appInk

    @State private var searchText = ""
    @State private var selectedCountry: ConsularCountry?
    /// Country the phone is in right now (reverse-geocoded once from the last fix).
    @State private var detectedCode: String?

    private var pinned: ConsularCountry? {
        coordinator.selectedHotline.flatMap { ConsulateDirectory.country($0.countryCode) }
    }

    var body: some View {
        NavigationStack {
            List {
                // 12308 first: it answers 24 h wherever the person is
                Section {
                    GlobalHotlineRows()
                } header: {
                    Text(langManager.localized("consulate.globalHotline"))
                }

                if searchText.isEmpty {
                    if let pinned {
                        Section {
                            Button { selectedCountry = pinned } label: { countryRow(pinned) }
                        } header: {
                            Text(langManager.localized("consulate.currentPinned"))
                        }
                    }
                    if let code = detectedCode, code != pinned?.code, let here = ConsulateDirectory.country(code) {
                        Section {
                            Button { selectedCountry = here } label: { countryRow(here) }
                        } header: {
                            Text(langManager.localized("consulate.detected"))
                        }
                    }
                    ForEach(ConsularArea.listed, id: \.self) { area in
                        Section {
                            ForEach(ConsulateDirectory.countries(in: area)) { country in
                                Button { selectedCountry = country } label: { countryRow(country) }
                            }
                        } header: {
                            Text(langManager.localized("consulate.area.\(area.rawValue)"))
                        }
                    }
                } else {
                    let results = ConsulateDirectory.search(searchText)
                    Section {
                        if results.isEmpty {
                            Text(String(format: langManager.localized("consulate.noResults"), searchText))
                                .font(.scaled(size: 13))
                                .foregroundStyle(.secondary)
                        }
                        ForEach(results) { country in
                            Button { selectedCountry = country } label: { countryRow(country) }
                        }
                    } header: {
                        Text(langManager.localized("consulate.allCountries"))
                    }
                }

                Section {
                    EmptyView()
                } footer: {
                    VStack(spacing: 4) {
                        Text(String(format: langManager.localized("consulate.checkedOn"), ConsulateDirectory.checkedOn))
                        Text(LanguageManager.shared.localized("disclaimer.reference.only"))
                    }
                    .font(.scaled(size: 11))
                    .foregroundStyle(.secondary)
                    .frame(maxWidth: .infinity)
                }
            }
            .searchable(text: $searchText, prompt: langManager.localized("consulate.search"))
            .keepsTitleWhileSearching()
            .navigationTitle(langManager.localized("consulate.title"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button { dismiss() } label: { Label(langManager.localized("consulate.close"), systemImage: "xmark") }
                }
            }
            .sheet(item: $selectedCountry) { country in
                ConsulateDetailSheet(country: country, onPin: { pinCountry(country) })
                    .environmentObject(coordinator)
            }
            .task { await detectCountry() }
        }
    }

    private func countryRow(_ country: ConsularCountry) -> some View {
        HStack(spacing: 12) {
            Text(country.flag)
                .font(.scaled(size: 24))
            VStack(alignment: .leading, spacing: 2) {
                Text(country.name)
                    .font(.scaled(size: 15, weight: .medium))
                    .foregroundStyle(ink)
                Text(String(format: langManager.localized("consulate.emergencyPhone"), country.emergency))
                    .font(.scaled(size: 12))
                    .foregroundStyle(.secondary)
                // Cities with a mission, so "Osaka" or "迪拜" is findable at a glance
                Text(country.missions.map(\.cityName).joined(separator: " · "))
                    .font(.scaled(size: 11))
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }
            Spacer()
            if coordinator.selectedHotline?.countryCode == country.code {
                Image(systemName: "pin.fill")
                    .font(.scaled(size: 11))
                    .foregroundStyle(safe)
            }
            Image(systemName: "chevron.right")
                .font(.scaled(size: 11))
                .foregroundStyle(.secondary)
        }
    }

    /// One reverse-geocode of the last known fix; nothing is asked of the person.
    private func detectCountry() async {
        guard detectedCode == nil, let coordinate = coordinator.locationService.currentLocation else { return }
        let location = CLLocation(latitude: coordinate.latitude, longitude: coordinate.longitude)
        guard let code = try? await CLGeocoder().reverseGeocodeLocation(location).first?.isoCountryCode else { return }
        detectedCode = ConsulateDirectory.directoryCode(forRegion: code)
    }

    private func pinCountry(_ country: ConsularCountry) {
        let hotline = SelectedHotline(
            countryCode: country.code,
            countryName: country.name,
            flag: country.flag,
            emergency: country.emergency,
            embassy: country.embassyPhone ?? ConsulateDirectory.globalHotline,
            selectedPhone: nil,
            selectedLabel: nil
        )
        coordinator.saveSelectedHotline(hotline)
    }
}

// MARK: - 12308 rows

/// The MFA's 24 h Global Consular Protection and Services hotline and its alternate.
struct GlobalHotlineRows: View {
    @ObservedObject private var lang = LanguageManager.shared
    private let ink = Color.appInk

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            row(lang.localized("consulate.hotline12308"), ConsulateDirectory.globalHotline, prominent: true)
            Text(lang.localized("consulate.hotline24h"))
                .font(.scaled(size: 11))
                .foregroundStyle(.secondary)
            row(lang.localized("consulate.backupNumber"), ConsulateDirectory.globalHotlineAlternate, prominent: false)
        }
        .padding(.vertical, 2)
    }

    private func row(_ label: String, _ number: String, prominent: Bool) -> some View {
        HStack {
            Image(systemName: "globe")
                .foregroundStyle(.blue)
            Text(label)
                .font(.scaled(size: prominent ? 15 : 13, weight: prominent ? .semibold : .regular))
                .foregroundStyle(prominent ? ink : .secondary)
            Spacer()
            PhoneLink(number: number, size: prominent ? 15 : 13)
        }
    }
}

/// A tappable `tel:` number in the consulate screens' monospaced style.
struct PhoneLink: View {
    let number: String
    var size: CGFloat = 15

    var body: some View {
        if let url = ConsulateDirectory.telURL(number) {
            Link(number, destination: url)
                .font(.scaled(size: size, weight: .medium, design: .monospaced))
                .foregroundStyle(Color.appInk)
        } else {
            Text(number)
                .font(.scaled(size: size, weight: .medium, design: .monospaced))
        }
    }
}

// MARK: - Data Model

enum ConsularArea: String, CaseIterable {
    case asia, middleEast, africa, europe, americas, oceania, greaterChina

    /// Areas that have Chinese missions (Mainland China, Hong Kong, Macao and Taiwan
    /// only have local emergency numbers).
    static let listed: [ConsularArea] = [.asia, .middleEast, .africa, .europe, .americas, .oceania]
}

/// A Chinese embassy, consulate(-general) or consular office.
struct ConsularMission: Identifiable, Hashable {
    enum Kind: String { case embassy, consulate, office }

    let country: String
    let kind: Kind
    let cityEn: String
    let cityZh: String
    let address: String?
    /// 领事保护与协助 line published by the mission.
    let protectionPhone: String?
    /// The mission says the line is answered 24 h (or forwards to 12308 after hours).
    let protection24h: Bool
    let generalPhone: String?
    let website: String?
    /// Read on the mission's official page on ConsulateDirectory.checkedOn.
    let verified: Bool

    var id: String { "\(country)-\(cityEn)" }

    /// City in the app's language: Chinese for zh, kanji for Japanese cities in ja, else English.
    var cityName: String {
        switch LanguageManager.shared.current {
        case .chinese: return cityZh
        case .traditionalChinese: return ConsulateDirectory.traditional(cityZh)
        case .japanese where country == "JP": return ConsulateDirectory.traditional(cityZh)
        default: return cityEn
        }
    }

    var kindLabel: String {
        let lm = LanguageManager.shared
        switch kind {
        case .embassy: return lm.localized("consulate.embassy")
        case .consulate: return lm.localized("consulate.consulate")
        case .office: return lm.localized("consulate.kind.office")
        }
    }
}

struct ConsularCountry: Identifiable {
    let code: String
    let area: ConsularArea
    let missions: [ConsularMission]

    var id: String { code }
    var flag: String { ConsulateDirectory.flag(code) }

    /// Emergency numbers and country name come from the single source so the
    /// pinned hotline card never shows a police-only number as "emergency".
    var name: String { RegionalEmergencyInfo.regionName(code) }
    var emergencyInfo: RegionalEmergencyInfo { RegionalEmergencyInfo.forCountry(code) }
    var emergencyNumbers: [EmergencyNumber] { emergencyInfo.numbers }
    var emergency: String { emergencyInfo.primaryNumber }

    /// The embassy's consular protection line (else its switchboard).
    var embassyPhone: String? {
        let embassy = missions.first { $0.kind == .embassy } ?? missions.first
        return embassy?.protectionPhone ?? embassy?.generalPhone
    }
}

struct EmergencyLine {
    let key: String
    let number: String
    init(_ key: String, _ number: String) { self.key = key; self.number = number }
}

struct LocalEmergencyTable {
    let dial: String
    let lines: [EmergencyLine]
    let verified: Bool
}

/// Lookups over the generated data in Models/ConsulateDirectory.swift.
enum ConsulateDirectory {
    static func country(_ code: String) -> ConsularCountry? {
        let c = directoryCode(forRegion: code)
        return countries.first { $0.code == c }
    }

    /// Overseas departments use the French missions (Réunion → Saint-Denis consulate…).
    static func directoryCode(forRegion code: String) -> String {
        let c = code.uppercased()
        switch c {
        case "UK": return "GB"
        case "RE", "PF", "GP", "MQ", "GF", "YT", "NC": return "FR"
        default: return c
        }
    }

    /// Countries of an area, by name in the app's language.
    static func countries(in area: ConsularArea) -> [ConsularCountry] {
        let locale = Locale(identifier: LanguageManager.shared.current.rawValue)
        return countries.filter { $0.area == area }
            .sorted { $0.name.compare($1.name, locale: locale) == .orderedAscending }
    }

    /// Matches country names (app language, English, Chinese), ISO code and city names.
    static func search(_ text: String) -> [ConsularCountry] {
        let q = text.trimmingCharacters(in: .whitespaces)
        guard !q.isEmpty else { return countries }
        let en = Locale(identifier: "en"), zh = Locale(identifier: "zh-Hans")
        return countries.filter { c in
            let names = [c.name, c.code, en.localizedString(forRegionCode: c.code) ?? "",
                         zh.localizedString(forRegionCode: c.code) ?? ""]
                + c.missions.flatMap { [$0.cityEn, $0.cityZh, $0.cityName] }
            return names.contains { $0.localizedCaseInsensitiveContains(q) || $0.folding(options: .diacriticInsensitive, locale: nil).localizedCaseInsensitiveContains(q) }
        }
    }

    static func embassyPhone(for code: String) -> String? { country(code)?.embassyPhone }

    /// `tel:` URL: keeps a leading + and the digits ("+81-3-6450-2195" → tel:+81364502195).
    static func telURL(_ number: String) -> URL? {
        let digits = number.filter(\.isNumber)
        guard !digits.isEmpty else { return nil }
        return URL(string: "tel:" + (number.hasPrefix("+") ? "+" : "") + digits)
    }

    static func flag(_ code: String) -> String {
        code.unicodeScalars.compactMap { UnicodeScalar(127397 + $0.value) }.map(String.init).joined()
    }

    /// Simplified → Traditional (东京 → 東京) for zh-Hant and Japanese city names.
    static func traditional(_ text: String) -> String {
        text.applyingTransform(StringTransform("Hans-Hant"), reverse: false) ?? text
    }
}

// MARK: - Detail Sheet

struct ConsulateDetailSheet: View {
    @EnvironmentObject var coordinator: AppCoordinator
    let country: ConsularCountry
    var onPin: (() -> Void)?
    @Environment(\.dismiss) private var dismiss

    private let alert = Color(red: 196/255, green: 69/255, blue: 60/255)
    private let safe = Color(red: 63/255, green: 143/255, blue: 110/255)
    private let ink = Color.appInk
    private var lm: LanguageManager { LanguageManager.shared }

    private var isPinned: Bool {
        coordinator.selectedHotline?.countryCode == country.code
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(spacing: 16) {
                    // Country header
                    HStack {
                        Text(country.flag)
                            .font(.scaled(size: 40))
                        Text(country.name)
                            .font(.scaled(size: 24, weight: .bold))
                        Spacer()
                    }
                    .padding(.bottom, 8)

                    // Pin button
                    Button {
                        if isPinned {
                            coordinator.removeSelectedHotline()
                        } else {
                            onPin?()
                        }
                    } label: {
                        HStack(spacing: 6) {
                            Image(systemName: isPinned ? "pin.slash.fill" : "pin.fill")
                                .font(.scaled(size: 13))
                            Text(isPinned ? lm.localized("consulate.unpin") : lm.localized("consulate.pin"))
                                .font(.scaled(size: 14, weight: .medium))
                        }
                        .foregroundStyle(.white)
                        .frame(maxWidth: .infinity)
                        .frame(height: 44)
                        .background(isPinned ? Color.secondary : safe)
                        .clipShape(RoundedRectangle(cornerRadius: 12))
                    }

                    // Local emergency numbers
                    sectionCard(title: lm.localized("consulate.emergencyNumbers"), icon: "phone.fill", color: alert) {
                        ForEach(Array(country.emergencyNumbers.enumerated()), id: \.offset) { _, number in
                            phoneRow(number.label, number: number.number)
                        }
                        if !country.emergencyInfo.verified { unverifiedNote }
                    }

                    // Chinese embassy and consulates — consular protection lines
                    HStack(spacing: 6) {
                        Image(systemName: "building.columns.fill")
                            .foregroundStyle(safe)
                        Text(lm.localized("consulate.embassySection"))
                            .font(.scaled(size: 14, weight: .semibold))
                        Spacer()
                    }
                    .padding(.top, 4)
                    ForEach(country.missions) { mission in
                        missionCard(mission)
                    }

                    // Global consular protection hotline
                    sectionCard(title: lm.localized("consulate.globalHotline"), icon: "globe", color: .blue) {
                        GlobalHotlineRows()
                    }

                    Text(lm.localized("consulate.footer"))
                        .font(.scaled(size: 12))
                        .foregroundStyle(.secondary.opacity(0.7))
                        .multilineTextAlignment(.center)
                        .padding(.top, 8)
                    Text(String(format: lm.localized("consulate.checkedOn"), ConsulateDirectory.checkedOn))
                        .font(.scaled(size: 11))
                        .foregroundStyle(.secondary.opacity(0.7))
                }
                .padding(16)
            }
            .navigationTitle(country.name)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button { dismiss() } label: { Label(lm.localized("consulate.close"), systemImage: "xmark") }
                }
            }
        }
    }

    private func missionCard(_ mission: ConsularMission) -> some View {
        sectionCard(title: "\(mission.cityName) · \(mission.kindLabel)", icon: "mappin.and.ellipse", color: safe) {
            if let phone = mission.protectionPhone {
                phoneRow(lm.localized("consulate.protectionLine"), number: phone)
                HStack(spacing: 4) {
                    if mission.protection24h {
                        Text(lm.localized("consulate.badge24h"))
                            .font(.scaled(size: 10, weight: .semibold))
                            .foregroundStyle(.white)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background(safe, in: Capsule())
                    } else {
                        Text(lm.localized("consulate.afterHours"))
                            .font(.scaled(size: 11))
                            .foregroundStyle(.secondary)
                    }
                }
            }
            if let general = mission.generalPhone, general != mission.protectionPhone {
                phoneRow(lm.localized("consulate.switchboard"), number: general)
            }
            if let address = mission.address {
                Text(address)
                    .font(.scaled(size: 11))
                    .foregroundStyle(.secondary)
                    .textSelection(.enabled)
            }
            if let site = mission.website, let url = URL(string: site) {
                Link(destination: url) {
                    Label(lm.localized("consulate.website"), systemImage: "safari")
                        .font(.scaled(size: 12))
                }
            }
            if !mission.verified { unverifiedNote }
        }
    }

    private var unverifiedNote: some View {
        Label(lm.localized("consulate.unverified"), systemImage: "exclamationmark.triangle.fill")
            .font(.scaled(size: 11))
            .foregroundStyle(.orange)
    }

    private func sectionCard<Content: View>(
        title: String, icon: String, color: Color,
        @ViewBuilder content: () -> Content
    ) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 6) {
                Image(systemName: icon)
                    .foregroundStyle(color)
                Text(title)
                    .font(.scaled(size: 14, weight: .semibold))
            }
            content()
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: 14)
                .stroke(Color(.separator).opacity(0.3), lineWidth: 1)
        )
    }

    private func phoneRow(_ label: String, number: String) -> some View {
        HStack {
            Text(label)
                .font(.scaled(size: 13))
                .foregroundStyle(.secondary)
            Spacer()
            PhoneLink(number: number)
        }
    }
}
