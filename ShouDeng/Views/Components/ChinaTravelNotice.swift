import SwiftUI
import CoreLocation
import Combine

// MARK: - "You're in mainland China" notice (overseas edition)
//
// The overseas edition's servers are not reachable from mainland China networks, so maps,
// location sharing and alerts to family may not work there. When the phone is in mainland
// China (not Hong Kong, Macau or Taiwan) this card says so and gives the local emergency
// numbers. An edition served from mainland servers sets SERVES_MAINLAND_CHINA = YES in
// Info.plist and never shows it. Closing it hides it for 7 days.

enum AppEdition {
    /// The build talks to servers inside mainland China (China edition)
    static var servesMainlandChina: Bool {
        Bundle.main.object(forInfoDictionaryKey: "SERVES_MAINLAND_CHINA") as? Bool ?? false
    }
}

@MainActor
final class MainlandChinaDetector: ObservableObject {
    static let shared = MainlandChinaDetector()

    /// nil = not known yet
    @Published private(set) var inMainlandChina: Bool?
    private var lastChecked: CLLocation?
    private var checking = false
    private var watching: AnyCancellable?

    /// Follows the phone's location from the first home screen on (an empty card has
    /// no onAppear, so the card itself can't start the check)
    func watch(_ service: ReactiveLocationService) {
        guard watching == nil else { return }
        update(service.currentLocation)
        watching = service.$currentLocation
            .receive(on: RunLoop.main)
            .sink { [weak self] coordinate in self?.update(coordinate) }
    }

    /// Looks the country up again only after moving 20 km (one geocoder call, not per fix)
    func update(_ coordinate: CLLocationCoordinate2D?) {
        // DEBUG / screenshots: launch with -simulateMainlandChina YES
        if UserDefaults.standard.bool(forKey: "simulateMainlandChina") { inMainlandChina = true; return }
        guard let coordinate, !checking else { return }
        let location = CLLocation(latitude: coordinate.latitude, longitude: coordinate.longitude)
        if let lastChecked, inMainlandChina != nil, location.distance(from: lastChecked) < 20_000 { return }
        // Far outside China's bounding box: no lookup needed
        guard (17.0...54.0).contains(coordinate.latitude), (73.0...136.0).contains(coordinate.longitude) else {
            lastChecked = location
            inMainlandChina = false
            return
        }
        checking = true
        Task {
            let marks = try? await CLGeocoder().reverseGeocodeLocation(location)
            checking = false
            guard let code = marks?.first?.isoCountryCode else { return }
            lastChecked = location
            // Hong Kong, Macau and Taiwan have their own codes (HK, MO, TW)
            inMainlandChina = code == "CN"
        }
    }
}

struct ChinaTravelNotice: View {
    private let location: ReactiveLocationService
    @ObservedObject private var detector = MainlandChinaDetector.shared
    @ObservedObject private var lang = LanguageManager.shared
    @AppStorage("chinaNotice.hiddenUntil") private var hiddenUntil: Double = 0

    init(location: ReactiveLocationService) {
        self.location = location
        MainlandChinaDetector.shared.watch(location)
    }

    private let amber = Color(red: 196/255, green: 120/255, blue: 20/255)

    private var shows: Bool {
        !AppEdition.servesMainlandChina
            // Explore Mode needs no server; the simulate switch (screenshots) shows it anyway
            && (!ExploreMode.isActive || UserDefaults.standard.bool(forKey: "simulateMainlandChina"))
            && detector.inMainlandChina == true
            && Date().timeIntervalSince1970 >= hiddenUntil
    }

    var body: some View {
        if shows {
            card
        }
    }

    private var card: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .top, spacing: 10) {
                Image(systemName: "exclamationmark.triangle.fill")
                    .font(.system(size: 18, weight: .semibold))
                    .foregroundStyle(amber)
                VStack(alignment: .leading, spacing: 4) {
                    Text(lang.localized("china.notice.title"))
                        .font(.scaled(size: 15, weight: .bold))
                        .foregroundStyle(Color.appInk)
                    Text(lang.localized("china.notice.body"))
                        .font(.scaled(size: 13))
                        .foregroundStyle(Color.appInk.opacity(0.8))
                        .fixedSize(horizontal: false, vertical: true)
                }
                Spacer(minLength: 0)
                Button {
                    hiddenUntil = Date().addingTimeInterval(7 * 24 * 3600).timeIntervalSince1970
                } label: {
                    Image(systemName: "xmark")
                        .font(.system(size: 12, weight: .bold))
                        .foregroundStyle(.secondary)
                        .frame(width: 30, height: 30)
                        .contentShape(Rectangle())
                }
                .accessibilityLabel(lang.localized("common.close"))
                .accessibilityIdentifier("chinaNotice.close")
            }
            HStack(spacing: 8) {
                emergencyButton("110", label: lang.localized("china.notice.police"))
                emergencyButton("120", label: lang.localized("china.notice.ambulance"))
            }
        }
        .padding(14)
        .background(amber.opacity(0.10), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).stroke(amber.opacity(0.35), lineWidth: 1))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("chinaNotice")
    }

    private func emergencyButton(_ number: String, label: String) -> some View {
        Button {
            if let url = URL(string: "tel://\(number)") { ExternalURL.open(url) }
        } label: {
            HStack(spacing: 5) {
                Image(systemName: "phone.fill").font(.system(size: 12, weight: .semibold))
                Text("\(label) \(number)").font(.scaled(size: 13, weight: .semibold))
            }
            .foregroundStyle(.white)
            .padding(.horizontal, 12)
            .frame(minHeight: 36)
            .background(Color(red: 214/255, green: 69/255, blue: 65/255), in: Capsule())
        }
    }
}
