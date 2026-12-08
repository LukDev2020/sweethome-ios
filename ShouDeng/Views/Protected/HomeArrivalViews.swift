import SwiftUI
import MapKit
import CoreLocation

// MARK: - "Arrived home → tell my family" switch
//
// One control, three looks, one setting (HomeArrivalStore): the simple home (large),
// the rider home (card) and Settings (row) all show and change the same switch.

struct HomeArrivalControl: View {
    enum Style { case large, card, row }
    var style: Style
    @EnvironmentObject var coordinator: AppCoordinator

    var body: some View {
        HomeArrivalControlBody(style: style, store: coordinator.homeArrival)
    }
}

private struct HomeArrivalControlBody: View {
    let style: HomeArrivalControl.Style
    @ObservedObject var store: HomeArrivalStore
    @EnvironmentObject var coordinator: AppCoordinator
    @ObservedObject private var lang = LanguageManager.shared
    @StateObject private var permission = HomeArrivalPermission()
    @State private var showSetup = false
    /// Turn the switch on once home is saved from the sheet
    @State private var enableAfterSetup = false

    private var isLarge: Bool { style == .large }
    private var tint: Color { style == .card ? RC.safe : SimpleColors.home }

    var body: some View {
        content
            .sheet(isPresented: $showSetup, onDismiss: { enableAfterSetup = false }) {
                HomeSetupSheet(initial: store.settings.home) { home in
                    coordinator.setHome(home)
                    if home != nil, enableAfterSetup { turnOn() }
                }
                .environmentObject(coordinator)
            }
            .onAppear { permission.refresh() }
            .onReceive(NotificationCenter.default.publisher(for: UIApplication.didBecomeActiveNotification)) { _ in
                permission.refresh()
            }
            .accessibilityIdentifier("homeArrival.\(style)")
    }

    @ViewBuilder private var content: some View {
        switch style {
        case .row:
            VStack(alignment: .leading, spacing: 8) {
                toggle
                details
            }
            .padding(.vertical, 6)
        case .large, .card:
            VStack(alignment: .leading, spacing: isLarge ? 10 : 8) {
                toggle
                details
            }
            .padding(isLarge ? 16 : 14)
            .background(RoundedRectangle(cornerRadius: isLarge ? 20 : 16).fill(style == .card ? RC.card : Color(.secondarySystemGroupedBackground)))
            .overlay(RoundedRectangle(cornerRadius: isLarge ? 20 : 16).stroke(tint.opacity(store.isOn ? 0.5 : 0.15), lineWidth: isLarge ? 2 : 1))
        }
    }

    private var toggle: some View {
        Toggle(isOn: Binding(get: { store.isOn }, set: { on in on ? requestOn() : coordinator.setHomeArrivalEnabled(false) })) {
            Label {
                Text(lang.localized("homeArrival.title"))
                    .font(.scaled(size: isLarge ? 22 : 16, weight: .bold))
                    .fixedSize(horizontal: false, vertical: true)
            } icon: {
                Image(systemName: store.isOn ? "house.and.flag.fill" : "house")
                    .font(.system(size: isLarge ? 26 : 18, weight: .semibold))
                    .foregroundStyle(tint)
            }
        }
        .tint(tint)
        .accessibilityIdentifier("homeArrival.toggle")
    }

    @ViewBuilder private var details: some View {
        let small = Font.scaled(size: isLarge ? 18 : 13)
        Text(statusText)
            .font(small)
            .foregroundStyle(.secondary)
            .fixedSize(horizontal: false, vertical: true)
        if store.isOn, !permission.isAlways {
            VStack(alignment: .leading, spacing: 6) {
                Label(lang.localized("homeArrival.needsAlways"), systemImage: "exclamationmark.triangle.fill")
                    .font(small)
                    .foregroundStyle(.orange)
                    .fixedSize(horizontal: false, vertical: true)
                Button(lang.localized("homeArrival.openSettings")) { permission.openSettings() }
                    .font(.scaled(size: isLarge ? 18 : 14, weight: .semibold))
                    .buttonStyle(.bordered).tint(.orange)
            }
        }
        if store.settings.home != nil {
            Button {
                enableAfterSetup = false
                showSetup = true
            } label: {
                Label(lang.localized("homeArrival.change"), systemImage: "mappin.and.ellipse")
                    .font(.scaled(size: isLarge ? 18 : 14, weight: .semibold))
            }
            .buttonStyle(.borderless)
            .tint(tint)
            .accessibilityIdentifier("homeArrival.change")
        }
    }

    private var statusText: String {
        guard let home = store.settings.home else { return lang.localized("homeArrival.off.noHome") }
        guard store.isOn else { return lang.localized("homeArrival.off") }
        var text = String(format: lang.localized("homeArrival.on"), familyNames)
        if let label = home.label, !label.isEmpty {
            text = String(format: lang.localized("homeArrival.homeIs"), label) + "\n" + text
        }
        if let last = store.lastSentAt {
            let time = last.formatted(.relative(presentation: .named).locale(Locale(identifier: lang.current.rawValue)))
            text += "\n" + String(format: lang.localized("homeArrival.lastSent"), time)
        }
        return text
    }

    /// "Siya and Kevin" / "your family"
    private var familyNames: String {
        let names = coordinator.myGuardians.map(\.user.displayName).filter { !$0.isEmpty }
        guard !names.isEmpty else { return lang.localized("homeArrival.family") }
        let list = ListFormatter()
        list.locale = Locale(identifier: lang.current.rawValue)
        return list.string(from: Array(names.prefix(3))) ?? names.prefix(3).joined(separator: ", ")
    }

    private func requestOn() {
        guard store.settings.home != nil else {
            enableAfterSetup = true
            showSetup = true
            return
        }
        turnOn()
    }

    private func turnOn() {
        coordinator.setHomeArrivalEnabled(true)
        guard !coordinator.isDemo else { return }
        // Without "Always", iOS can't tell the app it reached home while it isn't open
        Task { await permission.requestAlways() }
    }
}

// MARK: - Location "Always"

final class HomeArrivalPermission: NSObject, ObservableObject, CLLocationManagerDelegate, @unchecked Sendable {
    @Published private(set) var isAlways = true
    private let manager = CLLocationManager()
    private var waiter: CheckedContinuation<Void, Never>?

    override init() {
        super.init()
        manager.delegate = self
        refresh()
    }

    func refresh() {
        isAlways = manager.authorizationStatus == .authorizedAlways
    }

    @MainActor
    func requestAlways() async {
        switch manager.authorizationStatus {
        case .notDetermined, .authorizedWhenInUse:
            // The prompt may not appear at all (already answered): don't wait forever
            await withCheckedContinuation { (c: CheckedContinuation<Void, Never>) in
                waiter = c
                manager.requestAlwaysAuthorization()
                DispatchQueue.main.asyncAfter(deadline: .now() + 20) { [weak self] in self?.resume() }
            }
        default: break
        }
        refresh()
    }

    private func resume() {
        waiter?.resume()
        waiter = nil
    }

    func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
        DispatchQueue.main.async {
            self.refresh()
            // The first callback arrives at once with the current status: only an answer ends the wait
            if manager.authorizationStatus != .notDetermined,
               manager.authorizationStatus != .authorizedWhenInUse || self.waiter == nil {
                self.resume()
            } else if manager.authorizationStatus == .authorizedWhenInUse {
                DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) { self.resume() }
            }
        }
    }

    func openSettings() {
        if let url = URL(string: UIApplication.openSettingsURLString) { UIApplication.shared.open(url) }
    }
}

// MARK: - Set my home

/// Where home is: my location now, an address search, or a tap on the map. The point
/// is kept in WGS-84 (Core Location); the map and MapKit search work in map space
/// (GCJ-02 in mainland China), so everything drawn or picked goes through ChinaCoordinates.
struct HomeSetupSheet: View {
    let initial: HomePlace?
    let onSave: (HomePlace?) -> Void
    @EnvironmentObject var coordinator: AppCoordinator
    @Environment(\.dismiss) private var dismiss
    @ObservedObject private var lang = LanguageManager.shared

    @State private var home: HomePlace?
    @State private var camera: MapCameraPosition = .automatic
    @State private var query = ""
    @State private var results: [MKMapItem] = []
    @State private var searching = false
    @State private var confirmRemove = false

    static let radii: [Double] = [100, 150, 250]

    init(initial: HomePlace?, onSave: @escaping (HomePlace?) -> Void) {
        self.initial = initial
        self.onSave = onSave
        _home = State(initialValue: initial)
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    Text(lang.localized("homeArrival.setup.explain"))
                        .font(.scaled(size: 15))
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)

                    Button { useMyLocation() } label: {
                        Label(lang.localized("homeArrival.setup.here"), systemImage: "location.fill")
                            .font(.scaled(size: 17, weight: .semibold))
                            .frame(maxWidth: .infinity, minHeight: 50)
                    }
                    .buttonStyle(.borderedProminent)
                    .tint(SimpleColors.home)
                    .accessibilityIdentifier("homeArrival.setup.here")

                    searchField
                    ForEach(results, id: \.self) { item in
                        Button { pick(item) } label: {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(item.name ?? "").font(.scaled(size: 15, weight: .semibold))
                                if let address = item.homeAddress {
                                    Text(address).font(.scaled(size: 13)).foregroundStyle(.secondary)
                                }
                            }
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        Divider()
                    }

                    map
                    if home != nil { radiusPicker }

                    Text(lang.localized("homeArrival.setup.privacy"))
                        .font(.scaled(size: 12))
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)

                    if initial != nil {
                        Button(role: .destructive) { confirmRemove = true } label: {
                            Text(lang.localized("homeArrival.setup.remove")).font(.scaled(size: 15))
                        }
                    }
                }
                .padding(16)
            }
            .navigationTitle(lang.localized("homeArrival.setup.title"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(lang.localized("common.cancel")) { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(lang.localized("homeArrival.setup.save")) {
                        onSave(home)
                        dismiss()
                    }
                    .disabled(home == nil)
                    .accessibilityIdentifier("homeArrival.setup.save")
                }
            }
            .confirmationDialog(lang.localized("homeArrival.setup.remove"), isPresented: $confirmRemove, titleVisibility: .visible) {
                Button(lang.localized("homeArrival.setup.remove"), role: .destructive) {
                    onSave(nil)
                    dismiss()
                }
                Button(lang.localized("common.cancel"), role: .cancel) {}
            }
            .onAppear { centre() }
        }
    }

    private var searchField: some View {
        HStack {
            Image(systemName: "magnifyingglass").foregroundStyle(.secondary)
            TextField(lang.localized("homeArrival.setup.search"), text: $query)
                .textContentType(.fullStreetAddress)
                .submitLabel(.search)
                .onSubmit { Task { await search() } }
            if searching { ProgressView() }
        }
        .padding(12)
        .background(RoundedRectangle(cornerRadius: 12).fill(Color(.secondarySystemBackground)))
    }

    private var map: some View {
        MapReader { proxy in
            Map(position: $camera) {
                UserAnnotation()
                if let home {
                    let onMap = ChinaCoordinates.toMap(home.coordinate)
                    MapCircle(center: onMap, radius: home.radius)
                        .foregroundStyle(SimpleColors.home.opacity(0.18))
                        .stroke(SimpleColors.home, lineWidth: 2)
                    Annotation(lang.localized("homeArrival.zoneName"), coordinate: onMap) {
                        Image(systemName: "house.fill")
                            .font(.system(size: 16, weight: .bold))
                            .foregroundStyle(.white)
                            .padding(8)
                            .background(Circle().fill(SimpleColors.home))
                    }
                }
            }
            .onTapGesture { point in
                // A tap on the map moves home there
                guard let tapped = proxy.convert(point, from: .local) else { return }
                let wgs = ChinaCoordinates.fromMap(tapped)
                home = HomePlace(latitude: wgs.latitude, longitude: wgs.longitude,
                                 radius: home?.radius ?? HomePlace.defaultRadius,
                                 label: lang.localized("homeArrival.setup.pinned"))
            }
        }
        .frame(height: 260)
        .clipShape(RoundedRectangle(cornerRadius: 14))
        .overlay(alignment: .bottom) {
            Text(lang.localized("homeArrival.setup.tapHint"))
                .font(.scaled(size: 12))
                .padding(.horizontal, 10).padding(.vertical, 4)
                .background(Capsule().fill(.thinMaterial))
                .padding(8)
        }
        .accessibilityLabel(lang.localized("homeArrival.setup.title"))
    }

    private var radiusPicker: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(lang.localized("homeArrival.setup.radius")).font(.scaled(size: 13, weight: .semibold)).foregroundStyle(.secondary)
            Picker(lang.localized("homeArrival.setup.radius"), selection: Binding(
                get: { home?.radius ?? HomePlace.defaultRadius },
                set: { home?.radius = $0 }
            )) {
                ForEach(Self.radii, id: \.self) { r in Text("\(Int(r)) m").tag(r) }
            }
            .pickerStyle(.segmented)
        }
    }

    // MARK: Actions

    private func useMyLocation() {
        guard let here = coordinator.currentHomeArrivalFix else { return }
        home = HomePlace(latitude: here.coordinate.latitude, longitude: here.coordinate.longitude,
                         radius: home?.radius ?? HomePlace.defaultRadius,
                         label: lang.localized("homeArrival.setup.hereLabel"))
        centre()
    }

    private func pick(_ item: MKMapItem) {
        // MapKit results are in map space: back to WGS-84 for storing
        let wgs = ChinaCoordinates.fromMap(item.homeCoordinate)
        home = HomePlace(latitude: wgs.latitude, longitude: wgs.longitude,
                         radius: home?.radius ?? HomePlace.defaultRadius,
                         label: item.homeAddress ?? item.name)
        results = []
        centre()
    }

    private func centre() {
        guard let target = home?.coordinate ?? coordinator.currentHomeArrivalFix?.coordinate else { return }
        camera = .region(MKCoordinateRegion(center: ChinaCoordinates.toMap(target),
                                            latitudinalMeters: 800, longitudinalMeters: 800))
    }

    private func search() async {
        let text = query.trimmingCharacters(in: .whitespaces)
        guard !text.isEmpty else { return }
        searching = true
        defer { searching = false }
        let request = MKLocalSearch.Request()
        request.naturalLanguageQuery = text
        request.resultTypes = [.address, .pointOfInterest]
        if let near = coordinator.currentHomeArrivalFix?.coordinate {
            request.region = MKCoordinateRegion(center: ChinaCoordinates.toMap(near),
                                                latitudinalMeters: 50_000, longitudinalMeters: 50_000)
        }
        results = Array(((try? await MKLocalSearch(request: request).start())?.mapItems ?? []).prefix(5))
    }
}

private extension MKMapItem {
    var homeCoordinate: CLLocationCoordinate2D {
        if #available(iOS 26, *) { return location.coordinate }
        return placemark.coordinate
    }

    var homeAddress: String? {
        if #available(iOS 26, *) { return address?.shortAddress ?? address?.fullAddress }
        return placemark.title
    }
}
