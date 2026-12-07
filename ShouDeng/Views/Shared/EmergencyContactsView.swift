import SwiftUI
import ContactsUI

// MARK: - Emergency Contacts View
//
// Shows regional emergency numbers based on the protected person's location,
// and allows pre-entering custom local emergency contacts.
// Accessible from the guardian home / member detail.

struct EmergencyContactsView: View {
    @EnvironmentObject var coordinator: AppCoordinator
    @ObservedObject private var langManager = LanguageManager.shared

    let personName: String
    let countryCode: String  // ISO 3166-1 alpha-2 (e.g. "UA", "CN", "CA")

    private let ink = Color.appInk
    private let safe = Color(red: 63/255, green: 143/255, blue: 110/255)
    private let alert = Color(red: 196/255, green: 69/255, blue: 60/255)

    @AppStorage("custom_emergency_contacts") private var customContactsData: Data = Data()
    @State private var showAddContact = false
    @State private var customContacts: [LocalEmergencyContact] = []
    @State private var contactToDelete: LocalEmergencyContact?

    var body: some View {
        ScrollView {
            VStack(spacing: 16) {
                // Header
                VStack(spacing: 4) {
                    Image(systemName: "phone.arrow.up.right.fill")
                        .font(.scaled(size: 28))
                        .foregroundStyle(alert)
                    Text(langManager.localized("emergency.contacts.title"))
                        .font(.scaled(size: 18, weight: .bold))
                    Text(String(format: langManager.localized("emergency.contacts.regionInfo"), personName, regionInfo.regionName))
                        .font(.scaled(size: 13))
                        .foregroundStyle(.secondary)
                }
                .padding(.top, 8)

                // Regional emergency numbers
                regionalNumbersPanel

                // Custom local contacts
                localContactsPanel

                // Tip
                Text(langManager.localized("emergency.contacts.tip"))
                    .font(.scaled(size: 12))
                    .foregroundStyle(.tertiary)
                    .multilineTextAlignment(.center)
                    .padding(.horizontal, 16)
                    .padding(.bottom, 24)
            }
            .padding(.horizontal, 16)
        }
        .background(Color(.systemBackground))
        .navigationTitle(langManager.localized("emergency.contacts.navTitle"))
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button {
                    showAddContact = true
                } label: {
                    Label(LanguageManager.shared.localized("emergency.contacts.add"), systemImage: "plus")
                }
            }
        }
        .sheet(isPresented: $showAddContact) {
            AddEmergencyContactView(contacts: $customContacts, countryCode: countryCode)
        }
        .confirmDeletingContact($contactToDelete) { contact in
            customContacts.removeAll { $0.id == contact.id }
        }
        .onAppear {
            loadCustomContacts()
            Task {
                let serverContacts = await coordinator.fetchEmergencyContacts()
                if !serverContacts.isEmpty { customContacts = serverContacts }
            }
        }
        .onChange(of: customContacts) {
            saveCustomContacts()
            Task { await coordinator.saveEmergencyContacts(customContacts) }
        }
    }

    private var regionInfo: RegionalEmergencyInfo {
        RegionalEmergencyInfo.forCountry(countryCode)
    }

    // MARK: - Regional Numbers Panel

    private var regionalNumbersPanel: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text(langManager.localized("emergency.contacts.localNumbers"))
                    .font(.scaled(size: 12))
                    .foregroundStyle(.secondary)
                Spacer()
                Text(String(format: langManager.localized("emergency.contacts.areaCode"), regionInfo.areaCode))
                    .font(.scaled(size: 12, weight: .medium))
                    .foregroundStyle(ink)
            }

            ForEach(regionInfo.numbers, id: \.label) { number in
                emergencyNumberRow(
                    icon: number.icon,
                    iconColor: number.color,
                    label: number.label,
                    number: number.number,
                    note: number.note
                )
            }
            RegionalUnverifiedNote(info: regionInfo)
        }
        .padding(12)
        .background(
            RoundedRectangle(cornerRadius: 12)
                .fill(alert.opacity(0.04))
        )
        .overlay(
            RoundedRectangle(cornerRadius: 12)
                .stroke(alert.opacity(0.2), lineWidth: 1)
        )
    }

    private func emergencyNumberRow(icon: String, iconColor: Color, label: String, number: String, note: String?) -> some View {
        HStack(spacing: 10) {
            Image(systemName: icon)
                .font(.scaled(size: 14))
                .foregroundStyle(iconColor)
                .frame(width: 24)

            VStack(alignment: .leading, spacing: 1) {
                Text(label)
                    .font(.scaled(size: 13, weight: .medium))
                if let note {
                    Text(note)
                        .font(.scaled(size: 12))
                        .foregroundStyle(.secondary)
                }
            }

            Spacer()

            Button {
                callNumber(number)
            } label: {
                Text(number)
                    .font(.scaled(size: 15, weight: .bold, design: .monospaced))
                    .foregroundStyle(alert)
            }
        }
        .padding(.vertical, 4)
    }

    // MARK: - Local Contacts Panel

    private var localContactsPanel: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text(langManager.localized("emergency.contacts.customContacts"))
                    .font(.scaled(size: 12))
                    .foregroundStyle(.secondary)
                Spacer()
                Button {
                    showAddContact = true
                } label: {
                    HStack(spacing: 2) {
                        Image(systemName: "plus.circle")
                            .font(.scaled(size: 12))
                        Text(langManager.localized("emergency.contacts.add"))
                            .font(.scaled(size: 12))
                    }
                    .foregroundStyle(safe)
                }
            }

            if customContacts.isEmpty {
                HStack {
                    Spacer()
                    VStack(spacing: 6) {
                        Image(systemName: "person.crop.circle.badge.plus")
                            .font(.scaled(size: 24))
                            .foregroundStyle(.tertiary)
                        Text(langManager.localized("emergency.contacts.noContacts"))
                            .font(.scaled(size: 12))
                            .foregroundStyle(.tertiary)
                        Text(langManager.localized("emergency.contacts.noContactsHint"))
                            .font(.scaled(size: 12))
                            .foregroundStyle(.quaternary)
                    }
                    .padding(.vertical, 16)
                    Spacer()
                }
            } else {
                ForEach(Array(customContacts.enumerated()), id: \.element.id) { index, contact in
                    localContactRow(contact: contact, index: index)
                }
            }
        }
        .padding(12)
        .background(
            RoundedRectangle(cornerRadius: 12)
                .stroke(Color(.separator).opacity(0.3), lineWidth: 1)
        )
    }

    private func localContactRow(contact: LocalEmergencyContact, index: Int) -> some View {
        HStack(spacing: 10) {
            ZStack {
                Circle()
                    .fill(safe.opacity(0.12))
                    .frame(width: 32, height: 32)
                Text(AvatarInitial.make(for: contact.name))
                    .lineLimit(1).minimumScaleFactor(0.4)
                    .font(.scaled(size: 13, weight: .medium))
                    .foregroundStyle(safe)
            }

            VStack(alignment: .leading, spacing: 2) {
                Text(contact.name)
                    .font(.scaled(size: 13, weight: .medium))
                Text(contact.relationship)
                    .font(.scaled(size: 12))
                    .foregroundStyle(.secondary)
                if !contact.address.isEmpty {
                    Text(contact.address)
                        .font(.scaled(size: 12))
                        .foregroundStyle(.tertiary)
                        .lineLimit(1)
                }
            }

            Spacer()

            VStack(alignment: .trailing, spacing: 4) {
                if !contact.phone.isEmpty {
                    Button { callNumber(contact.phone) } label: {
                        HStack(spacing: 3) {
                            Image(systemName: "phone.fill")
                                .font(.scaled(size: 10))
                            Text(contact.phone)
                                .font(.scaled(size: 12, design: .monospaced))
                        }
                        .foregroundStyle(safe)
                    }
                }
                if !contact.email.isEmpty {
                    Text(contact.email)
                        .font(.scaled(size: 12))
                        .foregroundStyle(.secondary)
                }
            }
        }
        .padding(.vertical, 4)
        .contentShape(Rectangle())
        // Not in a List, so swipe actions never fired: long-press, then confirm
        .contextMenu {
            Button(role: .destructive) {
                contactToDelete = contact
            } label: {
                Label(langManager.localized("emergency.contacts.delete"), systemImage: "trash")
            }
        }
    }

    // MARK: - Helpers

    private func callNumber(_ number: String) {
        let cleaned = number.replacingOccurrences(of: " ", with: "")
        if let url = URL(string: "tel://\(cleaned)") {
            ExternalURL.open(url)
        }
    }

    private func loadCustomContacts() {
        if let decoded = try? JSONDecoder().decode([LocalEmergencyContact].self, from: customContactsData) {
            customContacts = decoded
        }
    }

    private func saveCustomContacts() {
        if let encoded = try? JSONEncoder().encode(customContacts) {
            customContactsData = encoded
        }
    }
}

// MARK: - Add Emergency Contact Sheet

struct AddEmergencyContactView: View {
    @Binding var contacts: [LocalEmergencyContact]
    let countryCode: String
    @Environment(\.dismiss) var dismiss

    private let safe = Color(red: 63/255, green: 143/255, blue: 110/255)

    @State private var name = ""

    /// +country form, so the SOS text (Twilio) can reach it from anywhere
    private var internationalPhone: String? { CountryCode.e164(phone, isoCode: countryCode) }
    @State private var relationship = ""
    @State private var phone = ""
    @State private var email = ""
    @State private var address = ""
    @State private var showContactPicker = false

    private var relationshipOptions: [String] {
        [
            LanguageManager.shared.localized("emergency.contacts.rel.neighbor"),
            LanguageManager.shared.localized("emergency.contacts.rel.community"),
            LanguageManager.shared.localized("emergency.contacts.rel.hospital"),
            LanguageManager.shared.localized("emergency.contacts.rel.friend"),
            LanguageManager.shared.localized("emergency.contacts.rel.landlord"),
            LanguageManager.shared.localized("emergency.contacts.rel.colleague"),
            LanguageManager.shared.localized("emergency.contacts.rel.other"),
        ]
    }

    var body: some View {
        NavigationStack {
            Form {
                // Import from contacts
                Section {
                    Button {
                        showContactPicker = true
                    } label: {
                        HStack {
                            Image(systemName: "person.crop.circle.badge.plus")
                                .font(.scaled(size: 18))
                            Text(LanguageManager.shared.localized("emergency.contacts.fromContacts"))
                                .font(.scaled(size: 14, weight: .medium))
                        }
                        .foregroundStyle(safe)
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 4)
                    }
                }

                Section(LanguageManager.shared.localized("emergency.contacts.basicInfo")) {
                    TextField(LanguageManager.shared.localized("emergency.contacts.name"), text: $name)
                    Picker(LanguageManager.shared.localized("emergency.contacts.relationship"), selection: $relationship) {
                        Text(LanguageManager.shared.localized("emergency.contacts.selectRelation")).tag("")
                        ForEach(relationshipOptions, id: \.self) { option in
                            Text(option).tag(option)
                        }
                    }
                }
                Section {
                    TextField(LanguageManager.shared.localized("emergency.contacts.phone"), text: $phone)
                        .keyboardType(.phonePad)
                    TextField(LanguageManager.shared.localized("emergency.contacts.email"), text: $email)
                        .keyboardType(.emailAddress)
                        .textInputAutocapitalization(.never)
                } header: {
                    Text(LanguageManager.shared.localized("emergency.contacts.contactInfo"))
                } footer: {
                    // SOS texts go to this number when nobody else can be reached
                    if !phone.isEmpty, internationalPhone == nil {
                        Text(LanguageManager.shared.localized("emergency.contacts.phoneInvalid"))
                            .foregroundStyle(.red)
                    }
                }
                Section(LanguageManager.shared.localized("emergency.contacts.addressSection")) {
                    TextField(LanguageManager.shared.localized("emergency.contacts.address"), text: $address)
                }
            }
            .navigationTitle(LanguageManager.shared.localized("emergency.contacts.addTitle"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button { dismiss() } label: { Label(LanguageManager.shared.localized("emergency.contacts.cancel"), systemImage: "xmark") }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button {
                        let contact = LocalEmergencyContact(
                            id: UUID().uuidString,
                            name: name,
                            relationship: relationship.isEmpty ? LanguageManager.shared.localized("emergency.contacts.rel.other") : relationship,
                            phone: internationalPhone ?? phone,
                            email: email,
                            address: address,
                            countryCode: countryCode
                        )
                        contacts.append(contact)
                        dismiss()
                    } label: {
                        Label(LanguageManager.shared.localized("emergency.contacts.save"), systemImage: "checkmark")
                    }
                    .disabled(name.isEmpty || internationalPhone == nil)
                    .font(.scaled(size: 14, weight: .medium))
                    .foregroundStyle(safe)
                }
            }
            .sheet(isPresented: $showContactPicker) {
                ContactPicker { contact in
                    populateFromContact(contact)
                }
            }
        }
    }

    private func populateFromContact(_ contact: CNContact) {
        name = CNContactFormatter.string(from: contact, style: .fullName) ?? ""
        if let phoneValue = contact.phoneNumbers.first?.value {
            phone = phoneValue.stringValue
        }
        if let emailValue = contact.emailAddresses.first?.value {
            email = emailValue as String
        }
        if let postal = contact.postalAddresses.first?.value {
            let parts = [postal.street, postal.city, postal.state, postal.postalCode, postal.country]
            address = parts.filter { !$0.isEmpty }.joined(separator: ", ")
        }
    }
}

// MARK: - CNContactPicker SwiftUI Wrapper

struct ContactPicker: UIViewControllerRepresentable {
    let onSelect: (CNContact) -> Void

    func makeUIViewController(context: Context) -> CNContactPickerViewController {
        let picker = CNContactPickerViewController()
        picker.delegate = context.coordinator
        return picker
    }

    func updateUIViewController(_ uiViewController: CNContactPickerViewController, context: Context) {}

    func makeCoordinator() -> Coordinator {
        Coordinator(onSelect: onSelect)
    }

    class Coordinator: NSObject, CNContactPickerDelegate {
        let onSelect: (CNContact) -> Void

        init(onSelect: @escaping (CNContact) -> Void) {
            self.onSelect = onSelect
        }

        func contactPicker(_ picker: CNContactPickerViewController, didSelect contact: CNContact) {
            onSelect(contact)
        }
    }
}

// MARK: - Delete confirmation

extension View {
    /// Asks before an emergency contact is deleted (one tap used to remove it for good).
    func confirmDeletingContact(_ pending: Binding<LocalEmergencyContact?>,
                                onDelete: @escaping (LocalEmergencyContact) -> Void) -> some View {
        let lm = LanguageManager.shared
        return alert(String(format: lm.localized("emergencyContact.delete.title"), pending.wrappedValue?.name ?? ""),
                     isPresented: Binding(get: { pending.wrappedValue != nil },
                                          set: { if !$0 { pending.wrappedValue = nil } }),
                     presenting: pending.wrappedValue) { contact in
            Button(lm.localized("emergencyContact.delete.confirm"), role: .destructive) { onDelete(contact) }
            Button(lm.localized("emergencyContact.delete.cancel"), role: .cancel) {}
        } message: { _ in
            Text(lm.localized("emergencyContact.delete.message"))
        }
    }
}

// MARK: - Data Models

struct LocalEmergencyContact: Codable, Identifiable, Equatable {
    let id: String
    var name: String
    var relationship: String
    var phone: String
    var email: String
    var address: String
    var countryCode: String
}

struct EmergencyNumber {
    let label: String
    let number: String
    let icon: String
    let color: Color
    let note: String?
    /// Which service ("police", "ambulance", "all", …)
    var key: String? = nil
}

/// "Not confirmed on an official page — check locally": shown under a country's
/// emergency numbers where official sources disagree (RegionalEmergencyInfo.verified
/// false), on every screen that lists them (same note as ConsulateView's missions).
struct RegionalUnverifiedNote: View {
    let info: RegionalEmergencyInfo
    @ObservedObject private var lm = LanguageManager.shared

    var body: some View {
        if !info.verified {
            Label(lm.localized("consulate.unverified"), systemImage: "exclamationmark.triangle.fill")
                .font(.scaled(size: 11))
                .foregroundStyle(.orange)
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityIdentifier("emergency.unverified")
        }
    }
}

struct RegionalEmergencyInfo {
    let regionName: String
    let areaCode: String
    /// The first number is the one the app tells people to call in an SOS
    /// (ambulance first where ambulance and police differ).
    let numbers: [EmergencyNumber]
    /// False where official sources disagree (e.g. Iraq): the UI says so.
    var verified: Bool = true

    /// The number shown on SOS screens and the hotline card.
    var primaryNumber: String { numbers.first?.number ?? "112" }

    /// "If you're in danger / threatened": the police where they have their own
    /// number (China 110, Japan 110, France 17…), else the one emergency number.
    var policeNumber: String {
        numbers.first { $0.key == "police" || $0.key == "ambulancePolice" }?.number ?? primaryNumber
    }

    /// Markets the app is offered in (App Store availability) and places family members
    /// often are first, then every other country in the consulate directory.
    /// Unknown regions fall back to 112 (works from most mobiles).
    static let supportedRegions: [String] = {
        let first = ["US", "CA", "HK", "MO", "TW", "SG", "AU", "NZ", "MY", "TH", "PH", "JP",
                     "CN", "GB", "FR", "DE", "KR", "UA"]
        return first + ConsulateDirectory.localEmergency.keys.filter { !first.contains($0) }.sorted()
    }()

    private static let all = "staroflife.fill", amb = "cross.case.fill", pol = "shield.fill",
                       fire = "flame.fill", line = "phone.fill"

    /// Icon and colour per service; numbers themselves live in ConsulateDirectory
    /// (generated from docs/data/emergency-numbers.json, with sources).
    private static func n(_ key: String, _ number: String) -> EmergencyNumber {
        let style: (String, Color)
        switch key {
        case "all", "ambulancePolice", "european", "international": style = (all, .red)
        case "ambulance", "ambulanceFire": style = (amb, .red)
        case "police", "policeNonEmergency": style = (pol, .blue)
        case "fire": style = (fire, .orange)
        case "touristPolice": style = (pol, .teal)
        case "coastGuard": style = (line, .teal)
        case "traffic": style = ("car.fill", .gray)
        case "poison": style = ("cross.vial.fill", .purple)
        case "healthLine": style = (line, .blue)
        case "airRescue": style = ("airplane", .red)
        default: style = (line, .gray)
        }
        return EmergencyNumber(label: LanguageManager.shared.localized("emergency.svc.\(key)"), number: number,
                               icon: style.0, color: style.1, note: nil, key: key)
    }

    /// Country name in the app's language (e.g. 香港 / Hong Kong / Hong Kong).
    static func regionName(_ code: String) -> String {
        Locale(identifier: LanguageManager.shared.current.rawValue).localizedString(forRegionCode: code) ?? code
    }

    static func forCountry(_ code: String) -> RegionalEmergencyInfo {
        let c = code.uppercased() == "UK" ? "GB" : code.uppercased()
        guard let table = ConsulateDirectory.localEmergency[c] else {
            return RegionalEmergencyInfo(regionName: regionName(c), areaCode: "",
                                         numbers: [n("international", "112")])
        }
        return RegionalEmergencyInfo(regionName: regionName(c), areaCode: table.dial,
                                     numbers: table.lines.map { n($0.key, $0.number) },
                                     verified: table.verified)
    }
}
