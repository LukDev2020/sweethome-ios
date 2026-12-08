import SwiftUI
import MapKit

// MARK: - Home map: home, a second place, the way since leaving, routes (Apple Maps)
//
// A small map card on the simple home and the rider home, a full map with directions,
// and the "My places" rows in Settings. Our points are WGS-84; everything drawn goes
// through ChinaCoordinates (GCJ-02 on Apple Maps in mainland China). MapKit's own
// results (routes) are already in map space and are drawn as they are.

enum PlacesMapStyle {
    static let secondColor = Color(red: 104/255, green: 76/255, blue: 170/255)
    static let trailColor = Color(red: 222/255, green: 120/255, blue: 30/255)
}

/// Which setup sheet is open
enum PlacesSetupTarget: String, Identifiable {
    case home, second
    var id: String { rawValue }
}

/// Words and numbers the card and the full map share
struct PlacesSummary {
    let places: [PlaceRef: HomePlace]
    let second: SecondPlace?
    let trail: DepartureTrail?
    let here: CLLocation?
    let lang: LanguageManager

    func name(_ ref: PlaceRef) -> String {
        ref == .home ? lang.localized("places.home") : second?.displayName(lang) ?? ""
    }

    /// The saved place the phone is in now (nil: away, or no position)
    var insidePlace: PlaceRef? {
        guard let here else { return nil }
        return [PlaceRef.home, .second].first { ref in
            places[ref].map { here.distance(from: $0.location) <= $0.radius } ?? false
        }
    }

    /// The way is drawn only while its place still exists
    var shownTrail: DepartureTrail? {
        guard let trail, places[trail.from] != nil, insidePlace == nil else { return nil }
        return trail
    }

    /// "Left home 35 min ago · 2.4 km walked"
    func trailLine(now: Date = Date()) -> String? {
        guard let t = shownTrail else { return nil }
        return String(format: lang.localized("places.card.trail"), name(t.from),
                      Self.duration(now.timeIntervalSince(t.leftAt), lang: lang),
                      AutoTripFormat.distance(t.travelled))
    }

    /// "You're home" / "1.8 km from home" (from the place left, else home)
    var whereLine: String? {
        if let inside = insidePlace { return String(format: lang.localized("places.card.atPlace"), name(inside)) }
        guard let here else { return nil }
        let ref = shownTrail?.from ?? (places[.home] != nil ? .home : .second)
        guard let place = places[ref] else { return nil }
        return String(format: lang.localized("places.card.distance"), name(ref),
                      AutoTripFormat.distance(here.distance(from: place.location)))
    }

    static func duration(_ seconds: TimeInterval, lang: LanguageManager) -> String {
        let f = DateComponentsFormatter()
        var calendar = Calendar.current
        calendar.locale = Locale(identifier: lang.current.rawValue)
        f.calendar = calendar
        f.unitsStyle = .short
        f.allowedUnits = seconds >= 3600 ? [.hour, .minute] : [.minute]
        f.maximumUnitCount = 2
        return f.string(from: max(60, seconds)) ?? ""
    }
}

// MARK: - Map content shared by the card and the full map

struct PlacesMapContent: MapContent {
    let summary: PlacesSummary
    var route: MKRoute?

    var body: some MapContent {
        UserAnnotation()
        if let trail = summary.shownTrail, trail.points.count > 1 {
            MapPolyline(coordinates: trail.points.map(\.coordinate).onMap)
                .stroke(PlacesMapStyle.trailColor, style: StrokeStyle(lineWidth: 4, lineCap: .round, lineJoin: .round, dash: [1, 7]))
        }
        if let route {
            // MapKit's route: already in map space
            MapPolyline(route.polyline)
                .stroke(SimpleColors.home.opacity(0.85), lineWidth: 6)
        }
        if let home = summary.places[.home] {
            pin(home, title: summary.name(.home), icon: "house.fill", color: SimpleColors.home)
        }
        if let second = summary.second {
            pin(second.place, title: second.displayName(summary.lang), icon: second.kind.icon, color: PlacesMapStyle.secondColor)
        }
    }

    @MapContentBuilder
    private func pin(_ place: HomePlace, title: String, icon: String, color: Color) -> some MapContent {
        let onMap = place.coordinate.onMap
        MapCircle(center: onMap, radius: place.radius)
            .foregroundStyle(color.opacity(0.14))
            .stroke(color, lineWidth: 1.5)
        Annotation(title, coordinate: onMap) {
            Image(systemName: icon)
                .font(.system(size: 14, weight: .bold))
                .foregroundStyle(.white)
                .padding(7)
                .background(Circle().fill(color))
                .overlay(Circle().stroke(.white, lineWidth: 2))
        }
    }
}

// MARK: - The card on the simple and rider home

struct PlacesMapCard: View {
    enum Style { case simple, rider }
    var style: Style = .simple
    @EnvironmentObject var coordinator: AppCoordinator

    var body: some View {
        PlacesMapCardBody(style: style, homeArrival: coordinator.homeArrival, places: coordinator.places)
    }
}

private struct PlacesMapCardBody: View {
    let style: PlacesMapCard.Style
    @EnvironmentObject var coordinator: AppCoordinator
    @ObservedObject var homeArrival: HomeArrivalStore
    @ObservedObject var places: PlacesStore
    @ObservedObject private var lang = LanguageManager.shared
    @State private var openMap: PlaceRef??
    @State private var setup: PlacesSetupTarget?

    private var big: Bool { style == .simple }
    private var hasPlaces: Bool { homeArrival.settings.home != nil || places.second != nil }

    var body: some View {
        if places.mapShown {
            VStack(alignment: .leading, spacing: 10) {
                header
                if hasPlaces { filled } else { empty }
            }
            .padding(14)
            .background(RoundedRectangle(cornerRadius: 18).fill(Color(.systemBackground)))
            .overlay(RoundedRectangle(cornerRadius: 18).stroke(Color.appInk.opacity(0.08)))
            .sheet(item: $setup) { target in
                PlacesSetupSheet(target: target).environmentObject(coordinator)
            }
            .fullScreenCover(isPresented: Binding(get: { openMap != nil }, set: { if !$0 { openMap = nil } })) {
                PlacesMapSheet(initialDestination: openMap ?? nil).environmentObject(coordinator)
            }
        }
    }

    private var summary: PlacesSummary {
        PlacesSummary(places: coordinator.mapPlaces, second: places.second, trail: places.trail,
                      here: coordinator.placesHere, lang: lang)
    }

    private var header: some View {
        HStack {
            Label(lang.localized("places.card.title"), systemImage: "map.fill")
                .font(.scaled(size: big ? 20 : 17, weight: .bold))
                .foregroundStyle(Color.appInk)
            Spacer()
            Menu {
                Button { setup = .home } label: {
                    Label(lang.localized(homeArrival.settings.home == nil ? "places.card.setHome" : "places.card.editHome"),
                          systemImage: "house")
                }
                Button { setup = .second } label: {
                    Label(lang.localized(places.second == nil ? "places.card.addSecond" : "places.card.editSecond"),
                          systemImage: places.second?.kind.icon ?? "mappin.and.ellipse")
                }
            } label: {
                Image(systemName: "slider.horizontal.3")
                    .font(.system(size: big ? 20 : 17, weight: .semibold))
                    .frame(width: 44, height: 44)
            }
            .accessibilityLabel(lang.localized("places.card.settings"))
            .accessibilityIdentifier("places.card.menu")
        }
    }

    private var filled: some View {
        let s = summary
        return VStack(alignment: .leading, spacing: 10) {
            Button { openMap = .some(nil) } label: {
                Map(position: .constant(.automatic), interactionModes: []) { PlacesMapContent(summary: s) }
                    .frame(height: big ? 190 : 160)
                    .clipShape(RoundedRectangle(cornerRadius: 14))
                    .overlay(alignment: .topTrailing) {
                        Image(systemName: "arrow.up.left.and.arrow.down.right")
                            .font(.system(size: 13, weight: .bold))
                            .padding(8)
                            .background(Circle().fill(.thinMaterial))
                            .padding(8)
                    }
            }
            .buttonStyle(.plain)
            .accessibilityLabel(lang.localized("places.card.open"))
            .accessibilityIdentifier("places.card.map")

            // Read again each minute: "35 min ago" and where the phone is now
            TimelineView(.periodic(from: .now, by: 60)) { context in
                let s = summary
                VStack(alignment: .leading, spacing: 3) {
                    if let line = s.trailLine(now: context.date) {
                        Label(line, systemImage: "figure.walk.motion")
                            .font(.scaled(size: big ? 17 : 15, weight: .semibold))
                            .foregroundStyle(PlacesMapStyle.trailColor)
                    }
                    if let line = s.whereLine {
                        Text(line).font(.scaled(size: big ? 17 : 15)).foregroundStyle(Color.appInk)
                    }
                }
                .fixedSize(horizontal: false, vertical: true)
            }

            HStack(spacing: 10) {
                if homeArrival.settings.home != nil, s.insidePlace != .home {
                    routeButton(.home, title: lang.localized("places.route.home"), icon: "house.fill", color: SimpleColors.home)
                }
                if let second = places.second, s.insidePlace != .second {
                    routeButton(.second, title: String(format: lang.localized("places.route.to"), second.displayName(lang)),
                                icon: second.kind.icon, color: PlacesMapStyle.secondColor)
                } else if places.second == nil {
                    Button { setup = .second } label: {
                        Label(lang.localized("places.card.addSecond"), systemImage: "plus")
                            .font(.scaled(size: big ? 16 : 14, weight: .semibold))
                            .frame(maxWidth: .infinity, minHeight: big ? 48 : 40)
                    }
                    .buttonStyle(.bordered)
                    .tint(PlacesMapStyle.secondColor)
                }
            }
        }
    }

    private func routeButton(_ ref: PlaceRef, title: String, icon: String, color: Color) -> some View {
        Button { openMap = .some(ref) } label: {
            Label(title, systemImage: icon)
                .font(.scaled(size: big ? 16 : 14, weight: .semibold))
                .lineLimit(1)
                .minimumScaleFactor(0.8)
                .frame(maxWidth: .infinity, minHeight: big ? 48 : 40)
        }
        .buttonStyle(.borderedProminent)
        .tint(color)
    }

    private var empty: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(lang.localized("places.card.empty"))
                .font(.scaled(size: big ? 17 : 15))
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
            HStack(spacing: 10) {
                Button { setup = .home } label: {
                    Label(lang.localized("places.card.setHome"), systemImage: "house.fill")
                        .font(.scaled(size: big ? 16 : 14, weight: .semibold))
                        .frame(maxWidth: .infinity, minHeight: big ? 48 : 40)
                }
                .buttonStyle(.borderedProminent)
                .tint(SimpleColors.home)
                Button { setup = .second } label: {
                    Label(lang.localized("places.card.addSecond"), systemImage: "plus")
                        .font(.scaled(size: big ? 16 : 14, weight: .semibold))
                        .frame(maxWidth: .infinity, minHeight: big ? 48 : 40)
                }
                .buttonStyle(.bordered)
                .tint(PlacesMapStyle.secondColor)
            }
        }
    }
}

// MARK: - Setup sheets (home or the second place)

struct PlacesSetupSheet: View {
    let target: PlacesSetupTarget
    @EnvironmentObject var coordinator: AppCoordinator

    var body: some View {
        switch target {
        case .home:
            HomeSetupSheet(initial: coordinator.homeArrival.settings.home) { coordinator.setHome($0) }
        case .second:
            HomeSetupSheet(second: coordinator.places.second) { coordinator.setSecondPlace($0) }
        }
    }
}

// MARK: - The full map: where I am, the way since leaving, directions

enum PlacesRouteMode: String, CaseIterable, Identifiable {
    case walk, bike, drive
    var id: String { rawValue }

    var icon: String {
        switch self {
        case .walk: return "figure.walk"
        case .bike: return "bicycle"
        case .drive: return "car.fill"
        }
    }

    var transportType: MKDirectionsTransportType {
        switch self {
        case .walk: return .walking
        case .bike: return .cycling
        case .drive: return .automobile
        }
    }

    var launchMode: String {
        switch self {
        case .walk: return MKLaunchOptionsDirectionsModeWalking
        case .bike: return MKLaunchOptionsDirectionsModeCycling
        case .drive: return MKLaunchOptionsDirectionsModeDriving
        }
    }
}

struct PlacesMapSheet: View {
    @EnvironmentObject var coordinator: AppCoordinator
    @Environment(\.dismiss) private var dismiss
    @ObservedObject private var lang = LanguageManager.shared

    @State private var destination: PlaceRef?
    @State private var mode: PlacesRouteMode = .walk
    @State private var route: MKRoute?
    @State private var routing = false
    @State private var routeFailed = false
    /// No cycling route here (not offered in every region): the walking one is shown
    @State private var walkingInstead = false
    @State private var camera: MapCameraPosition = .automatic
    @State private var setup: PlacesSetupTarget?

    init(initialDestination: PlaceRef?) {
        _destination = State(initialValue: initialDestination)
    }

    private var summary: PlacesSummary {
        PlacesSummary(places: coordinator.mapPlaces, second: coordinator.places.second, trail: coordinator.places.trail,
                      here: coordinator.placesHere, lang: lang)
    }

    var body: some View {
        let s = summary
        NavigationStack {
            VStack(spacing: 0) {
                Map(position: $camera) { PlacesMapContent(summary: s, route: route) }
                    .mapControls {
                        MapUserLocationButton()
                        MapCompass()
                        MapScaleView()
                    }
                panel(s)
            }
            .navigationTitle(lang.localized("places.sheet.title"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(lang.localized("common.close")) { dismiss() }
                }
                ToolbarItem(placement: .primaryAction) {
                    Menu {
                        Button(lang.localized(coordinator.homeArrival.settings.home == nil ? "places.card.setHome" : "places.card.editHome")) { setup = .home }
                        Button(lang.localized(coordinator.places.second == nil ? "places.card.addSecond" : "places.card.editSecond")) { setup = .second }
                    } label: {
                        Image(systemName: "slider.horizontal.3")
                    }
                    .accessibilityLabel(lang.localized("places.card.settings"))
                }
            }
            .sheet(item: $setup) { target in
                PlacesSetupSheet(target: target).environmentObject(coordinator)
            }
            .task(id: "\(destination?.rawValue ?? "-")|\(mode.rawValue)") { await calculate() }
        }
    }

    private func panel(_ s: PlacesSummary) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            if let line = s.trailLine() {
                Label(line, systemImage: "figure.walk.motion")
                    .font(.scaled(size: 16, weight: .semibold))
                    .foregroundStyle(PlacesMapStyle.trailColor)
            }
            if let line = s.whereLine {
                Text(line).font(.scaled(size: 16)).foregroundStyle(Color.appInk)
            }

            let targets = [PlaceRef.home, .second].filter { s.places[$0] != nil }
            if !targets.isEmpty {
                Picker(lang.localized("places.route.destination"), selection: $destination) {
                    Text(lang.localized("places.route.none")).tag(PlaceRef?.none)
                    ForEach(targets, id: \.self) { ref in
                        Text(s.name(ref)).tag(PlaceRef?.some(ref))
                    }
                }
                .pickerStyle(.segmented)
            }

            if destination != nil {
                Picker(lang.localized("places.route.mode"), selection: $mode) {
                    ForEach(PlacesRouteMode.allCases) { m in
                        Label(lang.localized("places.mode.\(m.rawValue)"), systemImage: m.icon).tag(m)
                    }
                }
                .pickerStyle(.segmented)
                routeLine
            }

            Text(lang.localized("places.trail.privacy"))
                .font(.scaled(size: 13))
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
        }
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(.bar)
    }

    @ViewBuilder private var routeLine: some View {
        HStack(alignment: .center, spacing: 10) {
            Group {
                if routing {
                    ProgressView()
                } else if let route {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(String(format: lang.localized("places.route.summary"),
                                    AutoTripFormat.distance(route.distance),
                                    PlacesSummary.duration(route.expectedTravelTime, lang: lang)))
                            .font(.scaled(size: 18, weight: .bold))
                        if walkingInstead {
                            Text(lang.localized("places.route.walkingInstead")).font(.scaled(size: 13)).foregroundStyle(.secondary)
                        }
                    }
                } else if routeFailed {
                    Text(failureText)
                        .font(.scaled(size: 15))
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            Spacer()
            Button { openInAppleMaps() } label: {
                Label(lang.localized("places.route.openMaps"), systemImage: "arrow.triangle.turn.up.right.diamond.fill")
                    .font(.scaled(size: 15, weight: .semibold))
            }
            .buttonStyle(.borderedProminent)
            .tint(SimpleColors.home)
        }
    }

    /// No route (Apple has no routing for some regions, e.g. mainland China on a phone
    /// set to another region): still say how far it is in a straight line.
    private var failureText: String {
        let s = summary
        guard let here = s.here else { return lang.localized("places.route.noLocation") }
        guard let dest = destination, let place = s.places[dest] else { return lang.localized("places.route.notFound") }
        return String(format: lang.localized("places.route.notFoundStraight"),
                      AutoTripFormat.distance(here.distance(from: place.location)))
    }

    // MARK: Directions

    static func mapItem(_ wgs: CLLocationCoordinate2D, name: String?) -> MKMapItem {
        let onMap = wgs.onMap
        let item: MKMapItem
        if #available(iOS 26, *) {
            item = MKMapItem(location: CLLocation(latitude: onMap.latitude, longitude: onMap.longitude), address: nil)
        } else {
            item = MKMapItem(placemark: MKPlacemark(coordinate: onMap))
        }
        item.name = name
        return item
    }

    private func calculate() async {
        route = nil
        routeFailed = false
        walkingInstead = false
        guard let dest = destination, let place = summary.places[dest] else {
            camera = .automatic
            return
        }
        guard let here = summary.here else {
            routeFailed = true
            return
        }
        routing = true
        defer { routing = false }
        let request = MKDirections.Request()
        request.source = Self.mapItem(here.coordinate, name: nil)
        request.destination = Self.mapItem(place.coordinate, name: summary.name(dest))
        request.transportType = mode.transportType
        var found = await Self.firstRoute(request)
        if found == nil, mode == .bike {
            request.transportType = .walking
            found = await Self.firstRoute(request)
            walkingInstead = found != nil
        }
        guard !Task.isCancelled else { return }
        route = found
        routeFailed = found == nil
        if let found {
            withAnimation { camera = .rect(found.polyline.boundingMapRect.insetBy(dx: -400, dy: -400)) }
        }
    }

    private static func firstRoute(_ request: MKDirections.Request) async -> MKRoute? {
        do {
            return try await MKDirections(request: request).calculate().routes.first
        } catch {
            #if DEBUG
            print("[Places] directions failed:", error)
            #endif
            return nil
        }
    }

    private func openInAppleMaps() {
        let s = summary
        if let dest = destination, let place = s.places[dest] {
            Self.mapItem(place.coordinate, name: s.name(dest))
                .openInMaps(launchOptions: [MKLaunchOptionsDirectionsModeKey: mode.launchMode])
        } else if let here = s.here {
            Self.mapItem(here.coordinate, name: nil).openInMaps()
        }
    }
}

// MARK: - Settings › My places

struct PlacesSettingsRows: View {
    @EnvironmentObject var coordinator: AppCoordinator

    var body: some View {
        PlacesSettingsRowsBody(homeArrival: coordinator.homeArrival, places: coordinator.places)
    }
}

private struct PlacesSettingsRowsBody: View {
    @EnvironmentObject var coordinator: AppCoordinator
    @ObservedObject var homeArrival: HomeArrivalStore
    @ObservedObject var places: PlacesStore
    @ObservedObject private var lang = LanguageManager.shared
    @State private var setup: PlacesSetupTarget?

    var body: some View {
        VStack(spacing: 0) {
            Toggle(isOn: Binding(get: { places.mapShown }, set: { places.setMapShown($0) })) {
                Label(lang.localized("places.settings.showMap"), systemImage: "map.fill")
                    .font(.scaled(size: 16))
            }
            .padding(.vertical, 10)
            .accessibilityIdentifier("places.settings.showMap")
            Divider()
            row(icon: "house.fill", color: SimpleColors.home, title: lang.localized("places.settings.home"),
                value: homeArrival.settings.home.map { HomeSetupSheet.displayLabel($0, lang: lang) }) { setup = .home }
            Divider()
            row(icon: places.second?.kind.icon ?? "mappin.and.ellipse", color: PlacesMapStyle.secondColor,
                title: lang.localized("places.settings.second"), value: places.second?.displayName(lang)) { setup = .second }
                .accessibilityIdentifier("places.settings.second")
        }
        .sheet(item: $setup) { target in
            PlacesSetupSheet(target: target).environmentObject(coordinator)
        }
    }

    private func row(icon: String, color: Color, title: String, value: String?, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 12) {
                Image(systemName: icon)
                    .font(.system(size: 15, weight: .semibold))
                    .foregroundStyle(.white)
                    .frame(width: 32, height: 32)
                    .background(RoundedRectangle(cornerRadius: 8).fill(color))
                Text(title).font(.scaled(size: 16)).foregroundStyle(Color.appInk)
                Spacer()
                Text(value ?? lang.localized("places.settings.notSet"))
                    .font(.scaled(size: 15))
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                Image(systemName: "chevron.right").font(.system(size: 13, weight: .semibold)).foregroundStyle(.tertiary)
            }
            .padding(.vertical, 10)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }
}
