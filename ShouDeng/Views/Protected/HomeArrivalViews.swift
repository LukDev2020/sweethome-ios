import SwiftUI
import MapKit
import CoreLocation

// MARK: - "Arrived home → tell my family" switch
//
// One control, four looks, one setting (HomeArrivalStore): the simple home (compact),
// the rider home (card), Settings (row) and the old large card all show and change the
// same switch.

struct HomeArrivalControl: View {
    enum Style { case large, card, row, compact }
    var style: Style
    /// Just after a manual "I'm home": ask whether to do it by itself next time
    var offerSetup = false
    @EnvironmentObject var coordinator: AppCoordinator

    var body: some View {
        HomeArrivalControlBody(style: style, offerSetup: offerSetup, store: coordinator.homeArrival)
    }
}

private struct HomeArrivalControlBody: View {
    let style: HomeArrivalControl.Style
    let offerSetup: Bool
    @ObservedObject var store: HomeArrivalStore
    @EnvironmentObject var coordinator: AppCoordinator
    @ObservedObject private var lang = LanguageManager.shared
    @StateObject private var permission = HomeArrivalPermission()
    @State private var showSetup = false
    @State private var showInvite = false
    /// Turn the switch on once home is saved from the sheet
    @State private var enableAfterSetup = false

    private var isLarge: Bool { style == .large }
    private var isCompact: Bool { style == .compact }
    /// Adaptive (readable on dark cards); the rider home keeps its own green
    private var tint: Color { style == .card ? RC.safe : SimpleColors.homeText }

    // The simple home's sizes: 17 pt and up
    private var titleSize: CGFloat { isLarge ? 22 : isCompact ? 20 : 16 }
    private var smallSize: CGFloat { isLarge ? 18 : isCompact ? 17 : 13 }
    private var buttonSize: CGFloat { isLarge ? 18 : isCompact ? 17 : 14 }
    private var iconSize: CGFloat { isLarge ? 26 : isCompact ? 24 : 18 }

    var body: some View {
        content
            .sheet(isPresented: $showSetup, onDismiss: { enableAfterSetup = false }) {
                HomeSetupSheet(initial: store.settings.home) { home in
                    coordinator.setHome(home)
                    if home != nil, enableAfterSetup { turnOn() }
                }
                .environmentObject(coordinator)
            }
            .sheet(isPresented: $showInvite) {
                InviteGuardianSheet(inviterRole: .protected_).environmentObject(coordinator)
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
        case .compact:
            // One row and one short line: it sits under I'm OK / I'm home and must not
            // push the page into its scrolling layout
            VStack(alignment: .leading, spacing: 6) {
                toggle
                compactDetails
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 10)
            .background(RoundedRectangle(cornerRadius: 16).fill(Color(.secondarySystemGroupedBackground)))
            .overlay(RoundedRectangle(cornerRadius: 16).stroke(tint.opacity(store.isOn ? 0.5 : 0.2), lineWidth: 1.5))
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
                    .font(.scaled(size: titleSize, weight: .bold))
                    .foregroundStyle(isLarge || isCompact ? Color.appInk : Color.primary)
                    .fixedSize(horizontal: false, vertical: true)
            } icon: {
                Image(systemName: store.isOn ? "house.and.flag.fill" : "house")
                    .font(.system(size: iconSize, weight: .semibold))
                    .foregroundStyle(tint)
            }
        }
        .tint(tint)
        .accessibilityIdentifier("homeArrival.toggle")
    }

    @ViewBuilder private var details: some View {
        Text(statusText)
            .font(.scaled(size: smallSize))
            // The main on/off signal: full contrast on the simple home
            .foregroundStyle(isLarge ? Color.appInk : Color.secondary)
            .fixedSize(horizontal: false, vertical: true)
        problems
        if store.settings.home != nil {
            Button {
                enableAfterSetup = false
                showSetup = true
            } label: {
                Label(lang.localized("homeArrival.change"), systemImage: "mappin.and.ellipse")
                    .font(.scaled(size: buttonSize, weight: .semibold))
            }
            // Borderless: in a Settings Form row only the button itself is tappable
            .buttonStyle(.borderless)
            .tint(tint)
            .accessibilityIdentifier("homeArrival.change")
        }
    }

    @ViewBuilder private var compactDetails: some View {
        if store.isOn {
            if !coordinator.myGuardians.isEmpty {
                Text(lang.localized("homeArrival.compact.on", count: coordinator.myGuardians.count))
                    .font(.scaled(size: smallSize, weight: .semibold))
                    .foregroundStyle(SimpleColors.okText)
                    .fixedSize(horizontal: false, vertical: true)
            }
            problems
        } else if offerSetup {
            // Right after a manual "I'm home"
            Text(lang.localized("homeArrival.offerAfterHome"))
                .font(.scaled(size: smallSize + 1, weight: .semibold))
                .foregroundStyle(Color.appInk)
                .fixedSize(horizontal: false, vertical: true)
            Button {
                enableAfterSetup = true
                showSetup = true
            } label: {
                Text(lang.localized("homeArrival.offerButton"))
                    .font(.scaled(size: buttonSize + 1, weight: .bold))
                    .frame(maxWidth: .infinity, minHeight: 48)
            }
            .buttonStyle(.borderedProminent)
            .tint(SimpleColors.home)
            .accessibilityIdentifier("homeArrival.offer")
        } else {
            Text(lang.localized("homeArrival.compact.off"))
                .font(.scaled(size: smallSize))
                .foregroundStyle(Color.appInk)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    /// What stops it from working right now, each with the way out
    @ViewBuilder private var problems: some View {
        if store.isOn {
            if coordinator.myGuardians.isEmpty {
                warning(lang.localized("homeArrival.noFamily"), icon: "person.crop.circle.badge.exclamationmark")
                Button(lang.localized("homeArrival.invite")) { showInvite = true }
                    .font(.scaled(size: buttonSize, weight: .semibold))
                    .buttonStyle(.bordered).tint(tint)
                    .accessibilityIdentifier("homeArrival.invite")
            }
            if let held = heldKey {
                warning(lang.localized(held), icon: "pause.circle.fill")
            }
            if !permission.isAlways || !permission.isPrecise {
                // Precise first only when Always is already there: one step at a time
                warning(lang.localized(permission.isAlways ? "homeArrival.needsPrecise" : "homeArrival.needsAlways"),
                        icon: "exclamationmark.triangle.fill")
                Button(lang.localized("homeArrival.openSettings")) { permission.openSettings() }
                    .font(.scaled(size: buttonSize, weight: .semibold))
                    .buttonStyle(.bordered).tint(.orange)
            }
        }
    }

    private func warning(_ text: String, icon: String) -> some View {
        Label(text, systemImage: icon)
            .font(.scaled(size: smallSize))
            .foregroundStyle(.orange)
            .fixedSize(horizontal: false, vertical: true)
    }

    /// Held for a while (the arrival is kept and sent after): say why
    private var heldKey: String? {
        switch coordinator.homeArrivalHeldReason {
        case "paused": return "homeArrival.held.paused"
        case "shift": return "homeArrival.held.shift"
        case "role": return "homeArrival.held.role"
        default: return nil
        }
    }

    private var statusText: String {
        guard let home = store.settings.home else { return lang.localized("homeArrival.off.noHome") }
        guard store.isOn else { return lang.localized("homeArrival.off") }
        var lines: [String] = []
        if let label = home.label, !label.isEmpty {
            lines.append(String(format: lang.localized("homeArrival.homeIs"), label))
        }
        // Nobody to tell: `problems` says so (with Invite) instead of "your family"
        if !coordinator.myGuardians.isEmpty {
            lines.append(String(format: lang.localized("homeArrival.on"), familyNames))
        }
        if let last = store.lastSentAt {
            let time = last.formatted(.relative(presentation: .named).locale(Locale(identifier: lang.current.rawValue)))
            lines.append(String(format: lang.localized("homeArrival.lastSent"), time))
        }
        return lines.joined(separator: "\n")
    }

    /// "Siya and Kevin"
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

// MARK: - Location "Always" + Precise

final class HomeArrivalPermission: NSObject, ObservableObject, CLLocationManagerDelegate, @unchecked Sendable {
    @Published private(set) var isAlways = true
    /// Approximate location: no region monitoring and fixes kilometres off
    @Published private(set) var isPrecise = true
    private let manager = CLLocationManager()
    private var waiter: CheckedContinuation<Void, Never>?

    override init() {
        super.init()
        manager.delegate = self
        refresh()
    }

    func refresh() {
        isAlways = manager.authorizationStatus == .authorizedAlways
        isPrecise = manager.accuracyAuthorization == .fullAccuracy
    }

    @MainActor
    func requestAlways() async {
        // Already asking (switch flipped on, off, on): the first request's wait covers it.
        // Replacing the waiter would leave the first one never resumed.
        guard waiter == nil else { return }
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

    func openSettings() { Self.openSettings() }

    static func openSettings() {
        if let url = URL(string: UIApplication.openSettingsURLString) { UIApplication.shared.open(url) }
    }
}

// MARK: - One fresh fix for "I'm at home now"

/// The app's own position reports are throttled (minutes, or never in safe mode) and
/// can be from somewhere else, so "use this spot" asks Core Location for its own fix:
/// taken in the last minute and within 100 m, or it keeps waiting (up to 15 s).
@MainActor
final class HomeSetupLocator: NSObject, ObservableObject, CLLocationManagerDelegate {
    enum Phase: Equatable { case idle, locating, denied, imprecise, failed }
    @Published private(set) var phase: Phase = .idle
    /// A fix good enough for home; the sheet takes it
    @Published private(set) var found: CLLocation?

    static let timeout: Duration = .seconds(15)

    private let manager = CLLocationManager()
    private var timeoutTask: Task<Void, Never>?
    /// Waiting for the answer to the When In Use prompt (no timer while it is on screen)
    private var awaitingAuth = false

    override init() {
        super.init()
        manager.delegate = self
        manager.desiredAccuracy = kCLLocationAccuracyBest
    }

    /// Taken in the last minute and within 100 m
    nonisolated static func isGood(_ fix: CLLocation, now: Date = Date()) -> Bool {
        fix.horizontalAccuracy >= 0 && fix.horizontalAccuracy <= 100
            && now.timeIntervalSince(fix.timestamp) <= 60
    }

    func start() {
        guard phase != .locating else { return }
        found = nil
        switch manager.authorizationStatus {
        case .denied, .restricted:
            phase = .denied
        case .notDetermined:
            phase = .locating
            awaitingAuth = true
            manager.requestWhenInUseAuthorization()
        default:
            begin()
        }
    }

    func stop() {
        timeoutTask?.cancel()
        timeoutTask = nil
        manager.stopUpdatingLocation()
    }

    private func begin() {
        guard manager.accuracyAuthorization == .fullAccuracy else {
            phase = .imprecise
            return
        }
        // The system's last fix may already do (taken a moment ago, close enough)
        if let last = manager.location, Self.isGood(last) {
            finish(last)
            return
        }
        phase = .locating
        timeoutTask?.cancel()
        timeoutTask = Task { [weak self] in
            try? await Task.sleep(for: Self.timeout)
            guard !Task.isCancelled, let self, self.phase == .locating else { return }
            self.stop()
            self.phase = .failed
        }
        manager.startUpdatingLocation()
    }

    private func finish(_ fix: CLLocation) {
        stop()
        phase = .idle
        found = fix
    }

    private func authorizationChanged() {
        guard awaitingAuth else { return }
        switch manager.authorizationStatus {
        case .notDetermined:
            return
        case .denied, .restricted:
            awaitingAuth = false
            phase = .denied
        default:
            awaitingAuth = false
            begin()
        }
    }

    nonisolated func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
        Task { @MainActor in self.authorizationChanged() }
    }

    nonisolated func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
        guard let good = locations.last(where: { Self.isGood($0) }) else { return }   // keep waiting
        Task { @MainActor in
            if self.phase == .locating { self.finish(good) }
        }
    }

    nonisolated func locationManager(_ manager: CLLocationManager, didFailWithError error: Error) {
        // "Location unknown" passes; only a refusal ends the wait early
        guard (error as? CLError)?.code == .denied else { return }
        Task { @MainActor in
            self.stop()
            self.phase = .denied
        }
    }
}

// MARK: - Set my home

/// Where home is: my location now, an address search, or a tap on the map. The point
/// is kept in WGS-84 (Core Location); the map and MapKit search work in map space
/// (GCJ-02 in mainland China), so everything drawn or picked goes through ChinaCoordinates.
struct HomeSetupSheet: View {
    /// Home, or the second place on the home map (same picking, plus a type and a name)
    enum Purpose { case home, second }

    let purpose: Purpose
    let initial: HomePlace?
    let onSave: (HomePlace?) -> Void
    /// .second: the place with its type and name (nil = removed)
    private var onSaveSecond: ((SecondPlace?) -> Void)?
    @EnvironmentObject var coordinator: AppCoordinator
    @Environment(\.dismiss) private var dismiss
    @ObservedObject private var lang = LanguageManager.shared
    @StateObject private var locator = HomeSetupLocator()

    @State private var home: HomePlace?
    @State private var camera: MapCameraPosition = .automatic
    @State private var query = ""
    @State private var results: [MKMapItem] = []
    @State private var searching = false
    /// The last search found nothing (cleared when the text changes)
    @State private var noResults = false
    @State private var confirmRemove = false
    @State private var kind: PlaceKind = .work
    @State private var name = ""

    static let radii: [Double] = [100, 150, 250]

    init(initial: HomePlace?, onSave: @escaping (HomePlace?) -> Void) {
        self.purpose = .home
        self.initial = initial
        self.onSave = onSave
        _home = State(initialValue: initial)
    }

    init(second: SecondPlace?, onSave: @escaping (SecondPlace?) -> Void) {
        self.purpose = .second
        self.initial = second?.place
        self.onSave = { _ in }
        self.onSaveSecond = onSave
        _home = State(initialValue: second?.place)
        _kind = State(initialValue: second?.kind ?? .work)
        _name = State(initialValue: second?.name ?? "")
    }

    /// The text for this purpose: homeArrival.setup.* or places.setup.*
    private func text(_ key: String) -> String {
        lang.localized((purpose == .home ? "homeArrival.setup." : "places.setup.") + key)
    }

    private var pinIcon: String { purpose == .home ? "house.fill" : kind.icon }
    private var pinColor: Color { purpose == .home ? SimpleColors.home : PlacesMapStyle.secondColor }
    private var pinTitle: String {
        purpose == .home ? lang.localized("homeArrival.zoneName")
            : SecondPlace(place: HomePlace(latitude: 0, longitude: 0), kind: kind, name: name).displayName(lang)
    }

    /// "Here" and map points are saved without a label (it would stay in the language
    /// of the day it was set); they are named at display time
    static func displayLabel(_ home: HomePlace, lang: LanguageManager) -> String {
        if let label = home.label, !label.isEmpty { return label }
        return lang.localized("homeArrival.setup.hereLabel")
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    Text(text("explain"))
                        .font(.scaled(size: 18))
                        .foregroundStyle(Color.appInk)
                        .fixedSize(horizontal: false, vertical: true)

                    if purpose == .second { kindAndName }
                    hereButton
                    locatorMessage
                    if let home { chosenRow(home) }

                    searchField
                    if noResults {
                        Text(lang.localized("homeArrival.setup.noResults"))
                            .font(.scaled(size: 15))
                            .foregroundStyle(.secondary)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    ForEach(results, id: \.self) { item in
                        Button { pick(item) } label: {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(item.name ?? "").font(.scaled(size: 16, weight: .semibold))
                                if let address = item.homeAddress {
                                    Text(address).font(.scaled(size: 14)).foregroundStyle(.secondary)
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

                    Text(text("privacy"))
                        .font(.scaled(size: 15))
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)

                    if initial != nil {
                        Button(role: .destructive) { confirmRemove = true } label: {
                            Text(text("remove")).font(.scaled(size: 16))
                        }
                    }
                }
                .padding(16)
            }
            // A big Save at the thumb, not only the small one at the top
            .safeAreaInset(edge: .bottom, spacing: 0) { bottomSave }
            .navigationTitle(text("title"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(lang.localized("common.cancel")) { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(lang.localized("homeArrival.setup.save")) { save() }
                        .disabled(home == nil)
                        .accessibilityIdentifier("homeArrival.setup.save")
                }
            }
            .confirmationDialog(text("remove"), isPresented: $confirmRemove, titleVisibility: .visible) {
                Button(text("remove"), role: .destructive) {
                    if purpose == .second { onSaveSecond?(nil) } else { onSave(nil) }
                    dismiss()
                }
                Button(lang.localized("common.cancel"), role: .cancel) {}
            }
            .onAppear { centre() }
            .onDisappear { locator.stop() }
            .onReceive(locator.$found) { fix in
                if let fix { useHere(fix) }
            }
            .onChange(of: query) { _, _ in noResults = false }
        }
    }

    // MARK: Parts

    private var hereButton: some View {
        let locating = locator.phase == .locating
        return Button { useMyLocation() } label: {
            HStack(spacing: 10) {
                if locating {
                    ProgressView().tint(.white)
                } else {
                    Image(systemName: "location.fill")
                }
                Text(locating ? lang.localized("homeArrival.setup.locating") : text("here"))
                    .multilineTextAlignment(.center)
            }
            .font(.scaled(size: 18, weight: .semibold))
            .frame(maxWidth: .infinity, minHeight: 56)
        }
        .buttonStyle(.borderedProminent)
        .tint(SimpleColors.home)
        .accessibilityIdentifier("homeArrival.setup.here")
    }

    /// Never a silent tap: say why no spot came back, and the way out
    @ViewBuilder private var locatorMessage: some View {
        switch locator.phase {
        case .denied, .imprecise:
            VStack(alignment: .leading, spacing: 8) {
                Label(lang.localized(locator.phase == .denied ? "homeArrival.setup.locationOff" : "homeArrival.needsPrecise"),
                      systemImage: "location.slash.fill")
                    .font(.scaled(size: 16))
                    .foregroundStyle(.orange)
                    .fixedSize(horizontal: false, vertical: true)
                Button(lang.localized("homeArrival.openSettings")) { HomeArrivalPermission.openSettings() }
                    .font(.scaled(size: 16, weight: .semibold))
                    .buttonStyle(.bordered).tint(.orange)
            }
        case .failed:
            Label(lang.localized("homeArrival.setup.notFound"), systemImage: "exclamationmark.triangle.fill")
                .font(.scaled(size: 16))
                .foregroundStyle(.orange)
                .fixedSize(horizontal: false, vertical: true)
        case .idle, .locating:
            EmptyView()
        }
    }

    /// "✓ Home set: …" so it is clear the tap worked (the map is further down)
    private func chosenRow(_ home: HomePlace) -> some View {
        Label {
            Text(String(format: text("chosen"), Self.displayLabel(home, lang: lang)))
                .font(.scaled(size: 17, weight: .semibold))
                .fixedSize(horizontal: false, vertical: true)
        } icon: {
            Image(systemName: "checkmark.circle.fill")
        }
        .foregroundStyle(SimpleColors.okText)
        .accessibilityIdentifier("homeArrival.setup.chosen")
    }

    private var bottomSave: some View {
        Button { save() } label: {
            Text(lang.localized("homeArrival.setup.save"))
                .font(.scaled(size: 20, weight: .bold))
                .frame(maxWidth: .infinity, minHeight: 56)
        }
        .buttonStyle(.borderedProminent)
        .tint(SimpleColors.home)
        .disabled(home == nil)
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
        .background(.bar)
        .accessibilityIdentifier("homeArrival.setup.saveBottom")
    }

    private var searchField: some View {
        HStack {
            Image(systemName: "magnifyingglass").foregroundStyle(.secondary)
            TextField(lang.localized("homeArrival.setup.search"), text: $query)
                .font(.scaled(size: 17))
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
                        .foregroundStyle(pinColor.opacity(0.18))
                        .stroke(pinColor, lineWidth: 2)
                    Annotation(pinTitle, coordinate: onMap) {
                        Image(systemName: pinIcon)
                            .font(.system(size: 16, weight: .bold))
                            .foregroundStyle(.white)
                            .padding(8)
                            .background(Circle().fill(pinColor))
                    }
                }
            }
            .onTapGesture { point in
                // A tap on the map moves home there (map space → WGS-84)
                guard let tapped = proxy.convert(point, from: .local) else { return }
                let wgs = ChinaCoordinates.fromMap(tapped)
                home = HomePlace(latitude: wgs.latitude, longitude: wgs.longitude,
                                 radius: home?.radius ?? HomePlace.defaultRadius,
                                 label: nil)
            }
        }
        .frame(height: 260)
        .clipShape(RoundedRectangle(cornerRadius: 14))
        .overlay(alignment: .bottom) {
            Text(text("tapHint"))
                .font(.scaled(size: 15))
                .padding(.horizontal, 10).padding(.vertical, 4)
                .background(Capsule().fill(.thinMaterial))
                .padding(8)
        }
        .accessibilityLabel(text("title"))
    }

    private var radiusPicker: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(text("radius")).font(.scaled(size: 15, weight: .semibold)).foregroundStyle(.secondary)
            Picker(text("radius"), selection: Binding(
                get: { home?.radius ?? HomePlace.defaultRadius },
                set: { home?.radius = $0 }
            )) {
                ForEach(Self.radii, id: \.self) { r in Text("\(Int(r)) m").tag(r) }
            }
            .pickerStyle(.segmented)
        }
    }

    // MARK: Actions

    /// .second: what kind of place, and an optional name of the person's own
    private var kindAndName: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(lang.localized("places.setup.kind")).font(.scaled(size: 15, weight: .semibold)).foregroundStyle(.secondary)
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    ForEach(PlaceKind.allCases) { k in
                        Button { kind = k } label: {
                            Label(lang.localized(k.nameKey), systemImage: k.icon)
                                .font(.scaled(size: 16, weight: kind == k ? .semibold : .regular))
                                .padding(.horizontal, 12).padding(.vertical, 8)
                                .foregroundStyle(kind == k ? .white : Color.appInk)
                                .background(Capsule().fill(kind == k ? pinColor : Color(.secondarySystemBackground)))
                        }
                        .buttonStyle(.plain)
                        .accessibilityAddTraits(kind == k ? .isSelected : [])
                    }
                }
            }
            TextField(lang.localized("places.setup.name"), text: $name)
                .font(.scaled(size: 17))
                .padding(12)
                .background(RoundedRectangle(cornerRadius: 12).fill(Color(.secondarySystemBackground)))
                .accessibilityIdentifier("places.setup.name")
        }
    }

    private func save() {
        if purpose == .second {
            let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
            onSaveSecond?(home.map { SecondPlace(place: $0, kind: kind, name: trimmed.isEmpty ? nil : trimmed) })
        } else {
            onSave(home)
        }
        dismiss()
    }

    private func useMyLocation() {
        // The demo's made-up position when it has one (its home is thrown away anyway);
        // otherwise ask for a fix, so the tap is never silent
        if coordinator.isDemo, let here = coordinator.currentHomeArrivalFix {
            useHere(here)
            return
        }
        locator.start()
    }

    /// A Core Location fix: already WGS-84
    private func useHere(_ here: CLLocation) {
        home = HomePlace(latitude: here.coordinate.latitude, longitude: here.coordinate.longitude,
                         radius: home?.radius ?? HomePlace.defaultRadius,
                         label: nil)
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
        noResults = false
        defer { searching = false }
        let request = MKLocalSearch.Request()
        request.naturalLanguageQuery = text
        request.resultTypes = [.address, .pointOfInterest]
        if let near = coordinator.currentHomeArrivalFix?.coordinate {
            request.region = MKCoordinateRegion(center: ChinaCoordinates.toMap(near),
                                                latitudinalMeters: 50_000, longitudinalMeters: 50_000)
        }
        results = Array(((try? await MKLocalSearch(request: request).start())?.mapItems ?? []).prefix(5))
        noResults = results.isEmpty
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
