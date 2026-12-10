import SwiftUI
import MapKit

// MARK: - "My trips" map: one system for the simple home, the full home and the rider
//
// The card on every looked-after home (simple, full, rider off shift; one line on
// shift), the full map with search, nearby places and directions, the setup sheets and
// the "My places" rows in Settings all read the same PlacesStore (home, the second
// place, the next stop, the way since leaving) and use the same search (PlaceSearch).
// Family positions live on the globe, not here.
//
// Our points are WGS-84; everything drawn goes through ChinaCoordinates (GCJ-02 on
// Apple Maps in mainland China). MapKit's own results (routes) are drawn as they are.

enum PlacesMapStyle {
    static let secondColor = Color(red: 104/255, green: 76/255, blue: 170/255)
    static let trailColor = Color(red: 222/255, green: 120/255, blue: 30/255)
    static let nextColor = Color(red: 196/255, green: 60/255, blue: 90/255)
    static let foundColor = Color(red: 214/255, green: 69/255, blue: 65/255)
}

/// Which setup sheet is open
enum PlacesSetupTarget: String, Identifiable {
    case home, second
    var id: String { rawValue }
}

/// How the full map opens: towards a place, on a nearby category, or typing an address
struct PlacesMapStart: Identifiable {
    let id = UUID()
    var destination: PlaceRef?
    var category: String?
    var typing = false
}

/// Words and numbers the card and the full map share
struct PlacesSummary {
    let places: [PlaceRef: HomePlace]
    let second: SecondPlace?
    let next: NextStop?
    let trail: DepartureTrail?
    let here: CLLocation?
    let lang: LanguageManager

    init(places: [PlaceRef: HomePlace], second: SecondPlace?, next: NextStop? = nil, trail: DepartureTrail?,
         here: CLLocation?, lang: LanguageManager) {
        self.places = places
        self.second = second
        self.next = next
        self.trail = trail
        self.here = here
        self.lang = lang
    }

    func name(_ ref: PlaceRef) -> String {
        switch ref {
        case .home: return lang.localized("places.home")
        case .second: return second?.displayName(lang) ?? ""
        case .next: return next?.name ?? ""
        }
    }

    func icon(_ ref: PlaceRef) -> String {
        switch ref {
        case .home: return "house.fill"
        case .second: return second?.kind.icon ?? "mappin"
        case .next: return "flag.checkered"
        }
    }

    func color(_ ref: PlaceRef) -> Color {
        switch ref {
        case .home: return SimpleColors.home
        case .second: return PlacesMapStyle.secondColor
        case .next: return PlacesMapStyle.nextColor
        }
    }

    /// The saved place the phone is in now (nil: away, or no position)
    var insidePlace: PlaceRef? {
        guard let here else { return nil }
        return PlaceRef.allCases.first { ref in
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

    /// "Next stop: City Hospital · 1.2 km" / "Arrived at City Hospital"
    var nextLine: String? {
        guard let next else { return nil }
        if next.arrivedAt != nil { return String(format: lang.localized("places.next.arrived"), next.name) }
        guard let here else { return String(format: lang.localized("places.next.line"), next.name) }
        return String(format: lang.localized("places.next.lineDistance"), next.name,
                      AutoTripFormat.distance(here.distance(from: next.location)))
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
    /// Where the person last got out of a vehicle (full home)
    var exit: VehicleExit?
    /// Search or nearby results (the full map)
    var found: [ResolvedPlace] = []
    var selected: ResolvedPlace?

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
        ForEach(PlaceRef.allCases.filter { summary.places[$0] != nil }, id: \.self) { ref in
            if let place = summary.places[ref] {
                pin(place, title: summary.name(ref), icon: summary.icon(ref), color: summary.color(ref))
            }
        }
        if let exit {
            Annotation("", coordinate: exit.coordinate.onMap) {
                Image(systemName: "car.fill")
                    .font(.system(size: 12, weight: .bold))
                    .foregroundStyle(.white)
                    .padding(6)
                    .background(Circle().fill(DropOffPin.tint))
                    .overlay(Circle().stroke(.white, lineWidth: 2))
            }
        }
        ForEach(found) { place in
            Annotation(place.name, coordinate: place.coordinate.onMap) {
                Image(systemName: "mappin.circle.fill")
                    .font(.system(size: place == selected ? 30 : 22))
                    .foregroundStyle(.white, place == selected ? PlacesMapStyle.nextColor : PlacesMapStyle.foundColor)
            }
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

// MARK: - The card: simple, full and rider home (one line on shift)

struct PlacesMapCard: View {
    enum Style { case simple, full, rider, shift }
    var style: Style = .simple
    @EnvironmentObject var coordinator: AppCoordinator

    var body: some View {
        PlacesMapCardBody(style: style, homeArrival: coordinator.homeArrival, places: coordinator.places,
                          engine: coordinator.autoTripEngine)
    }
}

private struct PlacesMapCardBody: View {
    let style: PlacesMapCard.Style
    @EnvironmentObject var coordinator: AppCoordinator
    @ObservedObject var homeArrival: HomeArrivalStore
    @ObservedObject var places: PlacesStore
    @ObservedObject var engine: AutoTripEngine
    @ObservedObject private var lang = LanguageManager.shared
    @State private var openMap: PlacesMapStart?
    @State private var setup: PlacesSetupTarget?

    private var big: Bool { style == .simple }
    private var hasPlaces: Bool { homeArrival.settings.home != nil || places.second != nil || places.next != nil }
    private var exit: VehicleExit? { style == .full ? LastVehicleExitCard.recentExit(engine) : nil }

    var body: some View {
        Group {
            if style == .shift {
                shiftRow
            } else if places.mapShown {
                VStack(alignment: .leading, spacing: 10) {
                    header
                    if hasPlaces { filled } else { empty }
                    if style == .full {
                        // Where I got out of a vehicle: a pin on the map above, its words here
                        LastVehicleExitCard(engine: engine, style: .inline)
                    }
                }
                .padding(14)
                .background(RoundedRectangle(cornerRadius: 18).fill(Color(.systemBackground)))
                .overlay(RoundedRectangle(cornerRadius: 18).stroke(Color.appInk.opacity(0.08)))
            }
        }
        .sheet(item: $setup) { target in
            PlacesSetupSheet(target: target).environmentObject(coordinator)
        }
        .fullScreenCover(item: $openMap) { start in
            PlacesMapSheet(start: start).environmentObject(coordinator)
        }
    }

    private var summary: PlacesSummary {
        PlacesSummary(places: coordinator.mapPlaces, second: places.second, next: places.next, trail: places.trail,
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
                Button { openMap = PlacesMapStart(typing: true) } label: {
                    Label(lang.localized("places.next.set"), systemImage: "flag.checkered")
                }
                if places.next != nil {
                    Button(role: .destructive) { coordinator.setNextStop(nil) } label: {
                        Label(lang.localized("places.next.clear"), systemImage: "xmark")
                    }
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
            Button { openMap = PlacesMapStart() } label: {
                Map(position: .constant(.automatic), interactionModes: []) { PlacesMapContent(summary: s, exit: exit) }
                    .frame(height: big ? 190 : 170)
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
                    if let line = s.nextLine {
                        Label(line, systemImage: "flag.checkered")
                            .font(.scaled(size: big ? 17 : 15, weight: .semibold))
                            .foregroundStyle(PlacesMapStyle.nextColor)
                    }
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

            quickButtons(s)
        }
    }

    /// Home and the next stop first (the two "where am I going" answers), then the
    /// second place, then search. Two per row so the words stay large.
    private func quickButtons(_ s: PlacesSummary) -> some View {
        LazyVGrid(columns: [GridItem(.flexible(), spacing: 10), GridItem(.flexible(), spacing: 10)], spacing: 10) {
            if homeArrival.settings.home != nil, s.insidePlace != .home {
                routeButton(lang.localized("places.route.home"), icon: "house.fill", color: SimpleColors.home) {
                    openMap = PlacesMapStart(destination: .home)
                }
            } else if homeArrival.settings.home == nil {
                plainButton(lang.localized("places.card.setHome"), icon: "house", color: SimpleColors.home) { setup = .home }
            }
            if let next = places.next, next.arrivedAt == nil {
                routeButton(String(format: lang.localized("places.route.to"), next.name), icon: "flag.checkered",
                            color: PlacesMapStyle.nextColor) {
                    openMap = PlacesMapStart(destination: .next)
                }
            } else {
                plainButton(lang.localized("places.next.add"), icon: "plus", color: PlacesMapStyle.nextColor) {
                    openMap = PlacesMapStart(typing: true)
                }
                .accessibilityIdentifier("places.next.add")
            }
            if let second = places.second, s.insidePlace != .second {
                routeButton(String(format: lang.localized("places.route.to"), second.displayName(lang)), icon: second.kind.icon,
                            color: PlacesMapStyle.secondColor) {
                    openMap = PlacesMapStart(destination: .second)
                }
            } else if places.second == nil {
                plainButton(lang.localized("places.card.addSecond"), icon: "plus", color: PlacesMapStyle.secondColor) { setup = .second }
            }
            plainButton(lang.localized("places.search.address"), icon: "magnifyingglass", color: Color.appInk) {
                openMap = PlacesMapStart(typing: true)
            }
            .accessibilityIdentifier("places.card.search")
        }
    }

    private func routeButton(_ title: String, icon: String, color: Color, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Label(title, systemImage: icon)
                .font(.scaled(size: big ? 16 : 14, weight: .semibold))
                .lineLimit(1)
                .minimumScaleFactor(0.75)
                .frame(maxWidth: .infinity, minHeight: big ? 48 : 40)
        }
        .buttonStyle(.borderedProminent)
        .tint(color)
    }

    private func plainButton(_ title: String, icon: String, color: Color, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Label(title, systemImage: icon)
                .font(.scaled(size: big ? 16 : 14, weight: .semibold))
                .lineLimit(1)
                .minimumScaleFactor(0.75)
                .frame(maxWidth: .infinity, minHeight: big ? 48 : 40)
        }
        .buttonStyle(.bordered)
        .tint(color)
    }

    private var empty: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(lang.localized("places.card.empty"))
                .font(.scaled(size: big ? 17 : 15))
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
            quickButtons(summary)
        }
    }

    /// On shift: one line, so SOS and the shift stay high on the screen
    private var shiftRow: some View {
        let s = summary
        return HStack(spacing: 10) {
            Image(systemName: "flag.checkered")
                .font(.system(size: 15, weight: .bold))
                .foregroundStyle(.white)
                .frame(width: 32, height: 32)
                .background(RoundedRectangle(cornerRadius: 8).fill(PlacesMapStyle.nextColor))
            Text(s.nextLine ?? lang.localized("places.next.none"))
                .font(.scaled(size: 15, weight: .semibold))
                .foregroundStyle(Color.appInk)
                .lineLimit(2)
                .minimumScaleFactor(0.8)
            Spacer(minLength: 4)
            Button {
                openMap = places.next.map { $0.arrivedAt == nil ? PlacesMapStart(destination: .next) : PlacesMapStart(typing: true) }
                    ?? PlacesMapStart(typing: true)
            } label: {
                Text(lang.localized(places.next == nil ? "places.next.add" : "places.next.go"))
                    .font(.scaled(size: 14, weight: .semibold))
                    .padding(.horizontal, 12).padding(.vertical, 8)
            }
            .buttonStyle(.borderedProminent)
            .tint(PlacesMapStyle.nextColor)
            .accessibilityIdentifier("places.shift.next")
        }
        .padding(12)
        .background(RoundedRectangle(cornerRadius: 14).fill(Color(.systemBackground)))
        .overlay(RoundedRectangle(cornerRadius: 14).stroke(Color.appInk.opacity(0.08)))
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

// MARK: - Route modes

enum PlacesRouteMode: String, CaseIterable, Identifiable {
    case walk, bike, drive
    var id: String { rawValue }

    static let storageKey = "places_route_mode"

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

    /// Rough speed for a guess when Apple has no route (m/s)
    var roughSpeed: Double {
        switch self {
        case .walk: return 1.3
        case .bike: return 4.0
        case .drive: return 8.0
        }
    }

    /// Apple Maps URL `dirflg`
    var urlFlag: String {
        switch self {
        case .walk: return "w"
        case .bike: return "b"
        case .drive: return "d"
        }
    }
}

/// Where the full map is taking the person: a saved place or something just found
enum PlacesTarget: Equatable {
    case saved(PlaceRef)
    case found(ResolvedPlace)
}

// MARK: - The full map: search, nearby places, directions, go and share

struct PlacesMapSheet: View {
    @EnvironmentObject var coordinator: AppCoordinator
    @Environment(\.dismiss) private var dismiss
    @ObservedObject private var lang = LanguageManager.shared
    @AppStorage(PlacesRouteMode.storageKey) private var modeStored = PlacesRouteMode.walk.rawValue

    let start: PlacesMapStart
    @State private var target: PlacesTarget?
    @State private var category: String?
    @State private var found: [ResolvedPlace] = []
    @State private var loadingNearby = false
    @State private var showSearch = false
    @State private var route: MKRoute?
    @State private var routing = false
    @State private var routeFailed = false
    /// No cycling route here (not offered in every region): the walking one is shown
    @State private var walkingInstead = false
    @State private var camera: MapCameraPosition = .automatic
    @State private var setup: PlacesSetupTarget?
    @State private var going = false
    @State private var goMessage: String?

    init(start: PlacesMapStart = PlacesMapStart()) {
        self.start = start
        _target = State(initialValue: start.destination.map { .saved($0) })
        _category = State(initialValue: start.category)
        _showSearch = State(initialValue: start.typing)
    }

    /// Older callers: open towards a saved place
    init(initialDestination: PlaceRef?) {
        self.init(start: PlacesMapStart(destination: initialDestination))
    }

    private var mode: PlacesRouteMode { PlacesRouteMode(rawValue: modeStored) ?? .walk }

    private var summary: PlacesSummary {
        PlacesSummary(places: coordinator.mapPlaces, second: coordinator.places.second, next: coordinator.places.next,
                      trail: coordinator.places.trail, here: coordinator.placesHere, lang: lang)
    }

    /// The target as a place to route to (WGS-84), with its name
    private var destination: (name: String, address: String?, coordinate: CLLocationCoordinate2D)? {
        switch target {
        case .saved(let ref):
            guard let place = summary.places[ref] else { return nil }
            let address = ref == .next ? coordinator.places.next?.address : place.label
            return (summary.name(ref), address, place.coordinate)
        case .found(let place):
            return (place.name, place.address, place.coordinate)
        case nil:
            return nil
        }
    }

    private var selectedFound: ResolvedPlace? {
        if case .found(let p) = target { return p }
        return nil
    }

    var body: some View {
        let s = summary
        NavigationStack {
            VStack(spacing: 0) {
                Map(position: $camera) {
                    PlacesMapContent(summary: s, route: route, found: found, selected: selectedFound)
                }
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
                        if coordinator.places.next != nil {
                            Button(lang.localized("places.next.clear"), role: .destructive) {
                                coordinator.setNextStop(nil)
                                if target == .saved(.next) { target = nil }
                            }
                        }
                    } label: {
                        Image(systemName: "slider.horizontal.3")
                    }
                    .accessibilityLabel(lang.localized("places.card.settings"))
                }
            }
            .sheet(item: $setup) { target in
                PlacesSetupSheet(target: target).environmentObject(coordinator)
            }
            .sheet(isPresented: $going) {
                if let d = destination {
                    PlacesGoSheet(name: d.name, address: d.address, coordinate: d.coordinate, mode: mode,
                                  eta: eta(to: d.coordinate)) { message in
                        goMessage = message
                    }
                    .environmentObject(coordinator)
                    .presentationDetents([.medium, .large])
                }
            }
            .onAppear {
                // Nothing chosen yet: start around the person, not wherever the map was
                if target == nil, let here = summary.here {
                    camera = .region(MKCoordinateRegion(center: here.coordinate.onMap, latitudinalMeters: 3000, longitudinalMeters: 3000))
                }
            }
            .task(id: "\(targetKey)|\(mode.rawValue)") { await calculate() }
            .task(id: category ?? "-") { await loadNearby() }
        }
    }

    private var targetKey: String {
        switch target {
        case .saved(let ref): return ref.rawValue
        case .found(let p): return "\(p.latitude),\(p.longitude)"
        case nil: return "-"
        }
    }

    // MARK: Panel

    private func panel(_ s: PlacesSummary) -> some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                if showSearch {
                    PlaceSearchField(prompt: lang.localized("places.search.prompt"), near: s.here?.coordinate,
                                     autofocus: start.typing) { place in
                        category = nil
                        found = [place]
                        target = .found(place)
                        showSearch = false
                    }
                }
                chips(s)
                if !found.isEmpty, selectedFound == nil || category != nil { foundList(s) }
                if loadingNearby { ProgressView().frame(maxWidth: .infinity) }

                if let line = s.trailLine() {
                    Label(line, systemImage: "figure.walk.motion")
                        .font(.scaled(size: 16, weight: .semibold))
                        .foregroundStyle(PlacesMapStyle.trailColor)
                }
                if let line = s.whereLine {
                    Text(line).font(.scaled(size: 16)).foregroundStyle(Color.appInk)
                }

                if let d = destination { targetBlock(d) }

                if let goMessage {
                    Label(goMessage, systemImage: "checkmark.circle.fill")
                        .font(.scaled(size: 15, weight: .semibold))
                        .foregroundStyle(SimpleColors.okText)
                        .fixedSize(horizontal: false, vertical: true)
                }

                Text(lang.localized("places.trail.privacy"))
                    .font(.scaled(size: 13))
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .padding(16)
        }
        .frame(maxHeight: showSearch || !found.isEmpty ? 460 : 400)
        .background(.bar)
    }

    /// Home, the next stop, the second place, search, then nearby help and everyday places
    private func chips(_ s: PlacesSummary) -> some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(PlaceRef.allCases.filter { s.places[$0] != nil }, id: \.self) { ref in
                    chip(s.name(ref), icon: s.icon(ref), color: s.color(ref), selected: target == .saved(ref)) {
                        category = nil
                        found = []
                        target = .saved(ref)
                    }
                }
                chip(lang.localized("places.search.address"), icon: "magnifyingglass", color: Color.appInk, selected: showSearch) {
                    showSearch.toggle()
                }
                .accessibilityIdentifier("places.map.search")
                ForEach(Self.nearbyCategories) { cat in
                    chip(lang.localized(cat.labelKey), icon: cat.icon, color: cat.color, selected: category == cat.id) {
                        category = category == cat.id ? nil : cat.id
                        if category == nil { found = [] }
                    }
                }
            }
        }
    }

    static let nearbyCategories: [MapPlaceCategory] = ["hospital", "police", "pharmacy", "gas", "food", "transit"]
        .compactMap { id in (MapPlaceCategory.emergency + MapPlaceCategory.daily).first { $0.id == id } }

    private func chip(_ title: String, icon: String, color: Color, selected: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Label(title, systemImage: icon)
                .font(.scaled(size: 15, weight: .semibold))
                .lineLimit(1)
                .padding(.horizontal, 12).padding(.vertical, 8)
                .foregroundStyle(selected ? .white : color)
                .background(Capsule().fill(selected ? color : color.opacity(0.12)))
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(selected ? .isSelected : [])
    }

    private func foundList(_ s: PlacesSummary) -> some View {
        VStack(spacing: 0) {
            ForEach(found) { place in
                Button { target = .found(place) } label: {
                    HStack(alignment: .top, spacing: 10) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(place.name).font(.scaled(size: 16, weight: .semibold)).foregroundStyle(Color.appInk)
                            if let address = place.address {
                                Text(address).font(.scaled(size: 13)).foregroundStyle(.secondary).lineLimit(1)
                            }
                        }
                        Spacer()
                        if let here = s.here {
                            Text(AutoTripFormat.distance(here.distance(from: place.location)))
                                .font(.scaled(size: 14, weight: .semibold)).foregroundStyle(.secondary)
                        }
                    }
                    .padding(.vertical, 8)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                Divider()
            }
        }
    }

    /// The chosen place: its name, the route, and what to do
    private func targetBlock(_ d: (name: String, address: String?, coordinate: CLLocationCoordinate2D)) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            VStack(alignment: .leading, spacing: 2) {
                Text(d.name).font(.scaled(size: 18, weight: .bold)).foregroundStyle(Color.appInk)
                if let address = d.address, address != d.name {
                    Text(address).font(.scaled(size: 14)).foregroundStyle(.secondary)
                }
            }
            Picker(lang.localized("places.route.mode"), selection: $modeStored) {
                ForEach(PlacesRouteMode.allCases) { m in
                    Label(lang.localized("places.mode.\(m.rawValue)"), systemImage: m.icon).tag(m.rawValue)
                }
            }
            .pickerStyle(.segmented)
            routeLine(to: d.coordinate)

            HStack(spacing: 10) {
                Button { openInAppleMaps(d.coordinate, name: d.name) } label: {
                    Label(lang.localized("places.route.openMaps"), systemImage: "arrow.triangle.turn.up.right.diamond.fill")
                        .font(.scaled(size: 15, weight: .semibold))
                        .frame(maxWidth: .infinity, minHeight: 44)
                }
                .buttonStyle(.borderedProminent)
                .tint(SimpleColors.home)
                Button { going = true } label: {
                    Label(lang.localized("places.go.button"), systemImage: "record.circle")
                        .font(.scaled(size: 15, weight: .semibold))
                        .frame(maxWidth: .infinity, minHeight: 44)
                }
                .buttonStyle(.borderedProminent)
                .tint(PlacesMapStyle.nextColor)
                .disabled(coordinator.tripRecordingService.isRecording)
                .accessibilityIdentifier("places.go")
            }
            HStack(spacing: 10) {
                ShareLink(item: shareText(name: d.name, coordinate: d.coordinate)) {
                    Label(lang.localized("places.share"), systemImage: "square.and.arrow.up")
                        .font(.scaled(size: 15, weight: .semibold))
                        .frame(maxWidth: .infinity, minHeight: 40)
                }
                .buttonStyle(.bordered)
                if let place = selectedFound {
                    Button {
                        coordinator.setNextStop(place.asNextStop())
                        target = .saved(.next)
                        found = []
                        category = nil
                    } label: {
                        Label(lang.localized("places.next.setThis"), systemImage: "flag.checkered")
                            .font(.scaled(size: 15, weight: .semibold))
                            .frame(maxWidth: .infinity, minHeight: 40)
                    }
                    .buttonStyle(.bordered)
                    .tint(PlacesMapStyle.nextColor)
                    .accessibilityIdentifier("places.next.setThis")
                }
            }
            if coordinator.tripRecordingService.isRecording {
                Text(lang.localized("places.go.alreadyRecording"))
                    .font(.scaled(size: 13)).foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .padding(12)
        .background(RoundedRectangle(cornerRadius: 14).fill(Color(.secondarySystemBackground)))
    }

    @ViewBuilder private func routeLine(to coordinate: CLLocationCoordinate2D) -> some View {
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
                Text(failureText(to: coordinate))
                    .font(.scaled(size: 15))
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    /// No route (Apple has no routing for some regions, e.g. mainland China on a phone
    /// set to another region): still say how far it is in a straight line.
    private func failureText(to coordinate: CLLocationCoordinate2D) -> String {
        guard let here = summary.here else { return lang.localized("places.route.noLocation") }
        let meters = here.distance(from: CLLocation(latitude: coordinate.latitude, longitude: coordinate.longitude))
        return String(format: lang.localized("places.route.notFoundStraight"), AutoTripFormat.distance(meters))
    }

    /// When the person would arrive: the route's time, else a rough guess from the
    /// straight line, else none
    private func eta(to coordinate: CLLocationCoordinate2D, now: Date = Date()) -> Date? {
        if let route { return now.addingTimeInterval(route.expectedTravelTime) }
        guard let here = summary.here else { return nil }
        let meters = here.distance(from: CLLocation(latitude: coordinate.latitude, longitude: coordinate.longitude))
        return now.addingTimeInterval(meters * 1.3 / mode.roughSpeed)
    }

    private func shareText(name: String, coordinate: CLLocationCoordinate2D) -> String {
        let onMap = coordinate.onMap
        let link = "https://maps.apple.com/?daddr=\(onMap.latitude),\(onMap.longitude)&dirflg=\(mode.urlFlag)"
        if let eta = eta(to: coordinate) {
            let f = DateFormatter()
            f.locale = Locale(identifier: lang.current.rawValue)
            f.timeStyle = .short
            return String(format: lang.localized("places.share.textEta"), name, f.string(from: eta), link)
        }
        return String(format: lang.localized("places.share.text"), name, link)
    }

    // MARK: Nearby

    private func loadNearby() async {
        guard let id = category, let cat = Self.nearbyCategories.first(where: { $0.id == id }) else { return }
        guard let here = summary.here?.coordinate else { return }
        loadingNearby = true
        defer { loadingNearby = false }
        let results = await PlaceSearch.nearby(cat, near: here)
        guard !Task.isCancelled, category == id else { return }
        found = results
        target = results.first.map { .found($0) }
    }

    // MARK: Directions

    private func calculate() async {
        route = nil
        routeFailed = false
        walkingInstead = false
        guard let d = destination else { return }
        guard let here = summary.here else {
            routeFailed = true
            camera = .region(MKCoordinateRegion(center: d.coordinate.onMap, latitudinalMeters: 1500, longitudinalMeters: 1500))
            return
        }
        routing = true
        defer { routing = false }
        let request = MKDirections.Request()
        request.source = PlaceSearch.mapItem(here.coordinate, name: nil)
        request.destination = PlaceSearch.mapItem(d.coordinate, name: d.name)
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
        } else {
            // Both ends in view
            let a = here.coordinate.onMap, b = d.coordinate.onMap
            let center = CLLocationCoordinate2D(latitude: (a.latitude + b.latitude) / 2, longitude: (a.longitude + b.longitude) / 2)
            let span = MKCoordinateSpan(latitudeDelta: abs(a.latitude - b.latitude) * 1.6 + 0.005,
                                        longitudeDelta: abs(a.longitude - b.longitude) * 1.6 + 0.005)
            withAnimation { camera = .region(MKCoordinateRegion(center: center, span: span)) }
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

    private func openInAppleMaps(_ coordinate: CLLocationCoordinate2D, name: String) {
        PlaceSearch.mapItem(coordinate, name: name)
            .openInMaps(launchOptions: [MKLaunchOptionsDirectionsModeKey: mode.launchMode])
    }
}

// MARK: - "Go and record": who to tell, then start

struct PlacesGoSheet: View {
    let name: String
    let address: String?
    let coordinate: CLLocationCoordinate2D
    let mode: PlacesRouteMode
    let eta: Date?
    let onStarted: (String) -> Void

    @EnvironmentObject var coordinator: AppCoordinator
    @Environment(\.dismiss) private var dismiss
    @ObservedObject private var lang = LanguageManager.shared
    @AppStorage("places_go_tell_family") private var tellFamily = true
    @AppStorage("places_go_tell_crew") private var tellCrew = false
    @State private var starting = false
    @State private var failed = false

    private var etaText: String? {
        eta.map {
            let f = DateFormatter()
            f.locale = Locale(identifier: lang.current.rawValue)
            f.timeStyle = .short
            return f.string(from: $0)
        }
    }

    var body: some View {
        NavigationStack {
            VStack(alignment: .leading, spacing: 14) {
                Label(name, systemImage: "flag.checkered")
                    .font(.scaled(size: 20, weight: .bold))
                    .foregroundStyle(PlacesMapStyle.nextColor)
                if let etaText {
                    Text(String(format: lang.localized("places.go.eta"), etaText))
                        .font(.scaled(size: 16)).foregroundStyle(Color.appInk)
                }
                Text(lang.localized("places.go.explain"))
                    .font(.scaled(size: 15)).foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)

                Toggle(isOn: $tellFamily) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(lang.localized("places.go.tellFamily")).font(.scaled(size: 17, weight: .semibold))
                        Text(lang.localized("places.go.tellFamilyDetail")).font(.scaled(size: 13)).foregroundStyle(.secondary)
                    }
                }
                .accessibilityIdentifier("places.go.tellFamily")
                if coordinator.isOnShift {
                    Toggle(isOn: $tellCrew) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(lang.localized("places.go.tellCrew")).font(.scaled(size: 17, weight: .semibold))
                            Text(lang.localized("places.go.tellCrewDetail")).font(.scaled(size: 13)).foregroundStyle(.secondary)
                        }
                    }
                }
                if coordinator.isDemo {
                    Text(lang.localized("places.go.demo"))
                        .font(.scaled(size: 13)).foregroundStyle(.orange)
                        .fixedSize(horizontal: false, vertical: true)
                }
                if failed {
                    Text(lang.localized("places.go.failed"))
                        .font(.scaled(size: 14)).foregroundStyle(.red)
                        .fixedSize(horizontal: false, vertical: true)
                }
                Spacer(minLength: 0)
                Button { Task { await go() } } label: {
                    HStack {
                        if starting { ProgressView().tint(.white) }
                        Text(lang.localized("places.go.start"))
                    }
                    .font(.scaled(size: 18, weight: .bold))
                    .frame(maxWidth: .infinity, minHeight: 52)
                }
                .buttonStyle(.borderedProminent)
                .tint(PlacesMapStyle.nextColor)
                .disabled(starting)
                .accessibilityIdentifier("places.go.start")
            }
            .padding(16)
            .navigationTitle(lang.localized("places.go.title"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(lang.localized("common.cancel")) { dismiss() }
                }
            }
        }
    }

    private func go() async {
        starting = true
        defer { starting = false }
        let stop = NextStop(name: name, address: address, latitude: coordinate.latitude, longitude: coordinate.longitude,
                            setAt: Date())
        let ok = await coordinator.startTrip(to: stop, mode: mode, eta: eta, tellFamily: tellFamily,
                                             tellCrew: tellCrew)
        guard ok else {
            failed = true
            return
        }
        // Hand the turn-by-turn to Apple Maps; we keep recording in the background
        PlaceSearch.mapItem(coordinate, name: name)
            .openInMaps(launchOptions: [MKLaunchOptionsDirectionsModeKey: mode.launchMode])
        onStarted(lang.localized(coordinator.isDemo ? "places.go.startedDemo"
                                 : tellFamily ? "places.go.startedTold" : "places.go.started"))
        dismiss()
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
