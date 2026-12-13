import SwiftUI
import CoreLocation
import MapKit

// MARK: - Automatic trips: cards and lists (1.1)

enum AutoTripFormat {
    static func time(_ d: Date) -> String {
        let df = DateFormatter()
        df.dateFormat = "HH:mm"
        return df.string(from: d)
    }

    /// "Got out 08:56" / "Parked 08:56"
    /// `latest`: "Got out at 08:56" on the card; a past ride's detail says "Got out 08:56"
    static func exitTitle(_ exit: VehicleExit, latest: Bool = true) -> String {
        let lang = LanguageManager.shared
        let key = exit.parked ? "autotrip.card.parkedAt" : (latest ? "autotrip.card.lastExit" : "trip.row.gotOut")
        return String(format: lang.localized(key), time(exit.time))
    }

    /// The address, "Near …" when the fix is rough
    static func place(_ exit: VehicleExit, resolved: String? = nil) -> String {
        let lang = LanguageManager.shared
        guard let name = exit.displayName ?? resolved else { return lang.localized("autotrip.card.unknownPlace") }
        return exit.precision == .coarse ? String(format: lang.localized("autotrip.card.near"), name) : name
    }

    static func range(_ v: PlaceVisit) -> String {
        guard let end = v.departureTime else {
            return String(format: LanguageManager.shared.localized("autotrip.places.since"), time(v.arrivalTime))
        }
        return "\(time(v.arrivalTime)) – \(time(end))"
    }

    /// "just now" / "12 min ago" / "3 hr ago", in the app's language
    static func ago(_ d: Date, now: Date = Date()) -> String {
        let lang = LanguageManager.shared
        let secs = now.timeIntervalSince(d)
        if secs < 60 { return lang.localized("autotrip.card.justNow") }
        let f = RelativeDateTimeFormatter()
        f.locale = Locale(identifier: lang.current.rawValue)
        f.unitsStyle = .short
        return f.localizedString(for: d, relativeTo: now)
    }

    /// "350 m" / "2.3 km" (or miles where the language's region uses them)
    static func distance(_ meters: Double) -> String {
        let f = MKDistanceFormatter()
        // The app's language, the phone's region (km in Canada and France, miles in the US)
        let region = Locale.current.region?.identifier
        f.locale = Locale(identifier: LanguageManager.shared.current.rawValue + (region.map { "_" + $0 } ?? ""))
        f.unitStyle = .abbreviated
        return f.string(fromDistance: meters)
    }

    /// Walking minutes for a straight-line distance (streets add about a quarter)
    static func walkMinutes(_ meters: Double) -> Int {
        max(1, Int((meters * 1.25 / 80).rounded(.up)))
    }

    /// Walking makes sense up to here; further away it's "Directions"
    static let walkableMeters: Double = 2000

    /// An exit this recent gets the "new" pulse
    static let freshSeconds: TimeInterval = 30 * 60

    /// "Today" / "Yesterday" / "Mon 1 Dec"
    static func day(_ d: Date) -> String {
        let df = DateFormatter()
        df.locale = Locale(identifier: LanguageManager.shared.current.rawValue)
        df.dateStyle = .medium
        df.timeStyle = .none
        df.doesRelativeDateFormatting = true
        return df.string(from: d)
    }
}

// MARK: - Drop-off pin (map marker)

/// A teardrop marker: car (got out) or P (parked), optional label above,
/// a soft pulse while the exit is fresh
struct DropOffPin: View {
    let parked: Bool
    var label: String?
    var pulsing = false
    var size: CGFloat = 38
    @State private var pulse = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    static let tint = SettingsTint.blue

    var body: some View {
        VStack(spacing: 3) {
            if let label {
                Text(label)
                    .font(.scaled(size: 11, weight: .bold))
                    .foregroundStyle(.white)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 4)
                    .background(Color.black.opacity(0.78), in: Capsule())
                    .fixedSize()
            }
            ZStack {
                if pulsing {
                    Circle()
                        .fill(Self.tint.opacity(0.35))
                        .frame(width: size, height: size)
                        .scaleEffect(pulse ? 1.9 : 1)
                        .opacity(pulse ? 0 : 1)
                }
                VStack(spacing: -3) {
                    ZStack {
                        Circle().fill(Self.tint)
                        Circle().stroke(Color.white, lineWidth: 3)
                        if parked {
                            Text("P").font(.system(size: size * 0.5, weight: .heavy, design: .rounded))
                        } else {
                            Image(systemName: "car.side.fill").font(.system(size: size * 0.4, weight: .semibold))
                        }
                    }
                    .foregroundStyle(.white)
                    .frame(width: size, height: size)
                    PinTail()
                        .fill(Self.tint)
                        .frame(width: size * 0.36, height: size * 0.28)
                }
                .shadow(color: .black.opacity(0.25), radius: 3, y: 2)
            }
        }
        .onAppear {
            guard pulsing, !reduceMotion else { return }
            withAnimation(.easeOut(duration: 1.6).repeatForever(autoreverses: false)) { pulse = true }
        }
        .accessibilityHidden(true)
    }
}

private struct PinTail: Shape {
    func path(in r: CGRect) -> Path {
        var p = Path()
        p.move(to: CGPoint(x: r.minX, y: r.minY))
        p.addLine(to: CGPoint(x: r.maxX, y: r.minY))
        p.addLine(to: CGPoint(x: r.midX, y: r.maxY))
        p.closeSubpath()
        return p
    }
}

/// "You are here" — the phone's own position on a preview
struct HereDot: View {
    var body: some View {
        Circle()
            .fill(Color(red: 0, green: 122/255, blue: 1))
            .frame(width: 14, height: 14)
            .overlay(Circle().stroke(Color.white, lineWidth: 3))
            .shadow(color: .black.opacity(0.2), radius: 2)
            .accessibilityHidden(true)
    }
}

// MARK: - Map preview

/// A still map: the drop-off pin, the accuracy halo when the fix is rough,
/// and "you" when you're nearby (both fit in view)
struct DropOffMapPreview: View {
    let exit: VehicleExit
    var here: CLLocationCoordinate2D?
    var height: CGFloat = 160

    private var showsHere: Bool {
        guard let here else { return false }
        return Self.meters(here, exit.coordinate) <= 5000
    }

    var body: some View {
        Map(initialPosition: camera, interactionModes: []) {
            if exit.precision != .precise {
                MapCircle(center: exit.coordinate.onMap, radius: max(exit.accuracy, 40))
                    .foregroundStyle(DropOffPin.tint.opacity(0.14))
                    .stroke(DropOffPin.tint.opacity(0.5), lineWidth: 1.5)
            }
            if showsHere, let here {
                Annotation("", coordinate: here.onMap) { HereDot() }
            }
            Annotation("", coordinate: exit.coordinate.onMap, anchor: .bottom) {
                DropOffPin(parked: exit.parked,
                           pulsing: Date().timeIntervalSince(exit.time) < AutoTripFormat.freshSeconds)
            }
        }
        .mapStyle(.standard(pointsOfInterest: .excludingAll))
        .mapControlVisibility(.hidden)
        .allowsHitTesting(false)
        .frame(height: height)
        .id(exit.id + (showsHere ? "+here" : ""))
    }

    private var camera: MapCameraPosition {
        if showsHere, let here {
            // Both in view, with room for the pin above its point
            let a = MKMapPoint(exit.coordinate.onMap), b = MKMapPoint(here.onMap)
            var rect = MKMapRect(x: min(a.x, b.x), y: min(a.y, b.y), width: abs(a.x - b.x), height: abs(a.y - b.y))
            let minSide = MKMapPointsPerMeterAtLatitude(exit.latitude) * 300
            rect = rect.insetBy(dx: -max(minSide - rect.width, 0) / 2, dy: -max(minSide - rect.height, 0) / 2)
            rect = rect.insetBy(dx: -rect.width * 0.3, dy: -rect.height * 0.25)
            // The status chip covers the top: give the pin (drawn above its point) room
            // there, whichever of the two is further north
            rect.origin.y -= rect.height * 0.75
            rect.size.height *= 1.75
            return .rect(rect)
        }
        let span = exit.precision == .precise ? 450 : max(exit.accuracy * 4, 600)
        // Centre a little north of the exit, so the pin sits below the chip
        let pin = exit.coordinate.onMap
        let center = CLLocationCoordinate2D(latitude: pin.latitude + span * 0.22 / 111_000, longitude: pin.longitude)
        return .region(MKCoordinateRegion(center: center, latitudinalMeters: span, longitudinalMeters: span))
    }

    static func meters(_ a: CLLocationCoordinate2D, _ b: CLLocationCoordinate2D) -> Double {
        CLLocation(latitude: a.latitude, longitude: a.longitude)
            .distance(from: CLLocation(latitude: b.latitude, longitude: b.longitude))
    }
}

// MARK: - Drop-off card

/// Where someone got out of a vehicle, with what to do about it.
/// `.card`: map on top (home, guardian). `.inline`: no map — it sits on one (ride detail).
struct VehicleExitCardContent: View {
    enum Style { case card, inline }

    let exit: VehicleExit
    var resolvedName: String?
    /// The person's own exit: "I parked here" (nil for guardians)
    var onParked: ((Bool) -> Void)?
    var onTrips: (() -> Void)?
    /// The newest exit (home card, guardians, SOS) rather than one past ride
    var isLatest = true
    var style: Style = .inline
    /// Where the viewer's phone is — "350 m from you"
    var here: CLLocationCoordinate2D?
    /// Someone else's exit (guardian): "Mom got out"
    var personName: String?
    @ObservedObject private var lang = LanguageManager.shared

    private let tint = DropOffPin.tint

    private var meters: Double? {
        here.map { DropOffMapPreview.meters($0, exit.coordinate) }
    }

    /// The card's one big button
    enum PrimaryAction: Equatable { case walkBack, directions, showMap }

    /// Walk back: my own exit, placed well enough to find, close enough to walk.
    /// A rough fix only gets "Show on map"; anything else is "Directions".
    static func primaryAction(isMine: Bool, precision: ExitPrecision, metersAway: Double?) -> PrimaryAction {
        if precision == .coarse { return .showMap }
        if isMine, let m = metersAway, m <= AutoTripFormat.walkableMeters { return .walkBack }
        return .directions
    }

    private var action: PrimaryAction {
        Self.primaryAction(isMine: onParked != nil, precision: exit.precision, metersAway: meters)
    }

    private var walkBack: Bool { action == .walkBack }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if style == .card {
                ZStack(alignment: .topLeading) {
                    DropOffMapPreview(exit: exit, here: here)
                    statusChip.padding(10)
                }
                .contentShape(Rectangle())
                .onTapGesture { openMaps() }
                .accessibilityElement()
                .accessibilityLabel(statusText + ", " + AutoTripFormat.place(exit, resolved: resolvedName))
                .accessibilityAddTraits(.isButton)
                .accessibilityIdentifier("autotrip.card.map")
            }
            VStack(alignment: .leading, spacing: 10) {
                if style == .inline { statusChip }
                VStack(alignment: .leading, spacing: 4) {
                    Text(AutoTripFormat.place(exit, resolved: resolvedName))
                        .font(.scaled(size: 19, weight: .bold))
                        .foregroundStyle(Color.appInk)
                        .lineLimit(2)
                        .fixedSize(horizontal: false, vertical: true)
                    if !metaLine.isEmpty {
                        Text(metaLine)
                            .font(.scaled(size: 14))
                            .foregroundStyle(.secondary)
                            .lineLimit(2)
                    }
                }
                if exit.likelyOwnVehicle && !exit.parked, onParked != nil {
                    Label(lang.localized("autotrip.card.askParked"), systemImage: "questionmark.circle.fill")
                        .font(.scaled(size: 13, weight: .semibold))
                        .foregroundStyle(SettingsTint.amber)
                }
                primaryButton
                if onParked != nil || onTrips != nil {
                    HStack(spacing: 8) {
                        if let onParked {
                            Button { onParked(!exit.parked) } label: {
                                secondaryLabel(exit.parked ? "autotrip.card.parked" : "autotrip.card.markParked",
                                               icon: exit.parked ? "checkmark.circle.fill" : "parkingsign",
                                               on: exit.parked)
                            }
                            .accessibilityIdentifier("autotrip.card.parked")
                        }
                        if let onTrips {
                            Button(action: onTrips) {
                                secondaryLabel("autotrip.card.trips", icon: "point.topleft.down.to.point.bottomright.curvepath", on: false)
                            }
                            .accessibilityIdentifier("autotrip.card.trips")
                        }
                    }
                }
            }
            .padding(style == .card ? 14 : 0)
        }
    }

    // MARK: Parts

    private var statusText: String {
        let when = isLatest ? AutoTripFormat.ago(exit.time) : AutoTripFormat.time(exit.time)
        if let personName, !personName.isEmpty {
            return String(format: lang.localized(exit.parked ? "autotrip.card.personParked" : "autotrip.card.personGotOut"),
                          personName, when)
        }
        return String(format: lang.localized(exit.parked ? "autotrip.card.parkedAgo" : "autotrip.card.gotOutAgo"), when)
    }

    private var statusChip: some View {
        HStack(spacing: 6) {
            Image(systemName: exit.parked ? "parkingsign.circle.fill" : "car.side.fill")
                .font(.system(size: 12, weight: .bold))
            Text(statusText)
                .font(.scaled(size: 13, weight: .bold))
                .lineLimit(1)
        }
        .foregroundStyle(.white)
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .background(tint, in: Capsule())
        .shadow(color: .black.opacity(style == .card ? 0.18 : 0), radius: 3, y: 1)
        .accessibilityIdentifier("autotrip.card.status")
    }

    /// "08:56 · 350 m from you · about 5 min walk" / "08:56 · accurate to about 300 m"
    private var metaLine: String {
        // The chip already says the time on a past ride; on the latest it says "12 min ago"
        var parts = isLatest ? [AutoTripFormat.time(exit.time)] : []
        if exit.precision != .precise {
            parts.append(String(format: lang.localized("autotrip.card.within"), AutoTripFormat.distance(max(exit.accuracy, 40))))
        }
        if let meters, meters <= 50_000 {
            parts.append(String(format: lang.localized("autotrip.card.fromYou"), AutoTripFormat.distance(meters)))
            if walkBack {
                parts.append(String(format: lang.localized("autotrip.card.walkMin"), AutoTripFormat.walkMinutes(meters)))
            }
        }
        return parts.joined(separator: " · ")
    }

    private var primaryButton: some View {
        let (key, icon): (String, String) = switch action {
        case .showMap: ("autotrip.card.showMap", "map.fill")
        case .walkBack: ("autotrip.card.walkBack", "figure.walk")
        case .directions: ("autotrip.card.navigate", "arrow.triangle.turn.up.right.diamond.fill")
        }
        return Button(action: openMaps) {
            HStack(spacing: 8) {
                Image(systemName: icon).font(.system(size: 16, weight: .semibold))
                Text(lang.localized(key)).font(.scaled(size: 16, weight: .semibold)).lineLimit(1)
            }
            .foregroundStyle(.white)
            .frame(maxWidth: .infinity, minHeight: 48)
            .background(tint, in: RoundedRectangle(cornerRadius: 12))
        }
        .accessibilityIdentifier("autotrip.card.navigate")
    }

    private func secondaryLabel(_ key: String, icon: String, on: Bool) -> some View {
        HStack(spacing: 6) {
            Image(systemName: icon).font(.system(size: 13, weight: .semibold))
            Text(lang.localized(key)).font(.scaled(size: 14, weight: .semibold)).lineLimit(1).minimumScaleFactor(0.8)
        }
        .foregroundStyle(on ? Color.white : tint)
        .frame(maxWidth: .infinity, minHeight: 40)
        .background(on ? tint.opacity(0.85) : tint.opacity(0.1), in: RoundedRectangle(cornerRadius: 10))
    }

    private func openMaps() {
        // Walking when the person goes back to it; a guardian picking them up drives
        _ = AppleMapsLink.open(exit.coordinate, name: exit.displayName ?? resolvedName,
                               walkingDirections: exit.precision != .coarse && (personName == nil || walkBack))
    }
}

/// A card's frame: the drop-off is the one bold blue thing on the screen
struct DropOffCardFrame: ViewModifier {
    func body(content: Content) -> some View {
        content
            .background(Color(.secondarySystemGroupedBackground))
            .clipShape(RoundedRectangle(cornerRadius: 18, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 18, style: .continuous)
                .stroke(DropOffPin.tint.opacity(0.35), lineWidth: 1.5))
    }
}

/// The card's own frame and spacing (none inside the home map card)
private struct LastExitFrame: ViewModifier {
    let style: VehicleExitCardContent.Style
    func body(content: Content) -> some View {
        if style == .card {
            // Spacing lives here, so nothing is added while there is no card
            content.modifier(DropOffCardFrame()).padding(.horizontal, 16).padding(.top, 10)
        } else {
            content.padding(.top, 4)
        }
    }
}

/// The person's home: map, "Got out · 12 min ago", the address, "Walk back"
struct LastVehicleExitCard: View {
    @EnvironmentObject var coordinator: AppCoordinator
    @ObservedObject var engine: AutoTripEngine
    /// `.inline`: inside the home map card (the exit is a pin on that map, no map here)
    var style: VehicleExitCardContent.Style = .card
    @State private var resolvedName: String?
    @State private var showHistory = false

    /// Older exits are not news
    static let maxAge: TimeInterval = 24 * 3600

    private var exit: VehicleExit? { Self.recentExit(engine) }

    /// The exit worth showing now (the home map card also pins it)
    static func recentExit(_ engine: AutoTripEngine, now: Date = Date()) -> VehicleExit? {
        guard SafetyFeatures.autoTrips, engine.settings.enabled, let e = engine.lastExit,
              now.timeIntervalSince(e.time) <= maxAge else { return nil }
        return e
    }

    /// The phone's own position (none in the demo: its family lives elsewhere)
    private var here: CLLocationCoordinate2D? {
        guard !coordinator.isDemo else { return nil }
        return coordinator.locationService.currentLocation ?? coordinator.locationManager.lastReportedLocation?.coordinate
    }

    var body: some View {
        // A VStack, not a Group: with no exit yet a Group has no view, and its
        // .task (which fetches the server's exit) would never run
        VStack(spacing: 0) {
            if let exit {
                // TimelineView keeps "12 min ago" current while Home is open
                TimelineView(.periodic(from: .now, by: 60)) { _ in
                    VehicleExitCardContent(exit: exit, resolvedName: resolvedName,
                                           onParked: { parked in Task { await coordinator.setExitParked(exit, parked: parked) } },
                                           onTrips: { showHistory = true },
                                           style: style, here: here)
                }
                .modifier(LastExitFrame(style: style))
                .accessibilityIdentifier("autotrip.card")
                .task(id: exit.id) { await resolveName(exit) }
            }
        }
        .task {
            guard SafetyFeatures.autoTrips, engine.settings.enabled else { return }
            // Another phone, a reinstall, the demo: the server's newest exit
            let server = await coordinator.fetchLastExit()
            engine.adoptServerExit(server)
        }
        .sheet(isPresented: $showHistory) {
            TripHistoryView(initialFilter: .auto).environmentObject(coordinator)
        }
    }

    private func resolveName(_ exit: VehicleExit) async {
        guard exit.displayName == nil, !coordinator.isDemo else { return }
        let n = await MapKitPlaceNamer().name(for: exit.coordinate)
        resolvedName = n.placeName ?? n.address
    }
}

// MARK: - Guardian: rides & places of someone they look after

struct MemberAutoTripSection: View {
    @EnvironmentObject var coordinator: AppCoordinator
    @ObservedObject private var lang = LanguageManager.shared
    let personId: String
    let personName: String?

    @State private var loaded = false
    @State private var shared = false
    @State private var exit: VehicleExit?
    @State private var showHistory = false
    @State private var requestResult: AppCoordinator.AutoTripRequestResult?
    @State private var asking = false

    /// The guardian's own phone — "2.3 km from you" (none in the demo)
    private var here: CLLocationCoordinate2D? {
        guard !coordinator.isDemo else { return nil }
        return coordinator.locationService.currentLocation ?? coordinator.locationManager.lastReportedLocation?.coordinate
    }

    private var recentExit: VehicleExit? {
        guard let exit, Date().timeIntervalSince(exit.time) <= LastVehicleExitCard.maxAge else { return nil }
        return exit
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                Image(systemName: "car.side.fill")
                    .font(.system(size: 13, weight: .bold))
                    .foregroundStyle(.white)
                    .frame(width: 26, height: 26)
                    .background(DropOffPin.tint, in: RoundedRectangle(cornerRadius: 7))
                Text(lang.localized("autotrip.guardian.title"))
                    .font(.scaled(size: 17, weight: .bold))
                    .foregroundStyle(Color.appInk)
                Spacer()
                if loaded, shared {
                    Button { showHistory = true } label: {
                        HStack(spacing: 3) {
                            Text(lang.localized("autotrip.guardian.viewAll"))
                            Image(systemName: "chevron.right").font(.system(size: 11, weight: .bold))
                        }
                        .font(.scaled(size: 14, weight: .semibold))
                        .foregroundStyle(DropOffPin.tint)
                    }
                    .accessibilityIdentifier("autotrip.guardian.viewAll")
                }
            }
            Group {
                if !loaded {
                    ProgressView().frame(maxWidth: .infinity, minHeight: 80)
                } else if shared, let exit = recentExit {
                    TimelineView(.periodic(from: .now, by: 60)) { _ in
                        VehicleExitCardContent(exit: exit, style: .card, here: here,
                                               personName: personName)
                    }
                    .modifier(DropOffCardFrame())
                    .accessibilityIdentifier("autotrip.guardian.card")
                } else if shared {
                    emptyState(icon: "car.side", text: lang.localized("autotrip.guardian.noneYet"))
                        .padding(14)
                        .background(Color(.secondarySystemGroupedBackground), in: RoundedRectangle(cornerRadius: 18, style: .continuous))
                } else {
                    // Off, "only me", or location hidden from this guardian: one answer for all
                    VStack(alignment: .leading, spacing: 10) {
                        emptyState(icon: "eye.slash",
                                   text: String(format: lang.localized("autotrip.guardian.none"), personName ?? ""))
                        Button {
                            Task { await ask() }
                        } label: {
                            Label(lang.localized("autotrip.guardian.ask"), systemImage: "hand.raised.fill")
                                .font(.scaled(size: 15, weight: .semibold))
                                .foregroundStyle(DropOffPin.tint)
                                .frame(maxWidth: .infinity, minHeight: 44)
                                .background(DropOffPin.tint.opacity(0.1), in: RoundedRectangle(cornerRadius: 12))
                        }
                        .disabled(asking || requestResult == .sent)
                        .accessibilityIdentifier("autotrip.guardian.ask")
                        if let requestResult {
                            Text(lang.localized(Self.resultKey(requestResult)))
                                .font(.scaled(size: 13)).foregroundStyle(.secondary)
                        }
                    }
                    .padding(14)
                    .background(Color(.secondarySystemGroupedBackground), in: RoundedRectangle(cornerRadius: 18, style: .continuous))
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .task(id: personId) { await load() }
        .sheet(isPresented: $showHistory) {
            TripHistoryView(targetUserId: personId, targetUserName: personName, initialFilter: .auto)
                .environmentObject(coordinator)
        }
    }

    private func emptyState(icon: String, text: String) -> some View {
        HStack(spacing: 12) {
            Image(systemName: icon)
                .font(.system(size: 18, weight: .medium))
                .foregroundStyle(.secondary)
                .frame(width: 36, height: 36)
                .background(Color.secondary.opacity(0.12), in: Circle())
            Text(text)
                .font(.scaled(size: 14))
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
        }
        .padding(.vertical, 2)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    static func resultKey(_ r: AppCoordinator.AutoTripRequestResult) -> String {
        switch r {
        case .sent: return "autotrip.guardian.ask.sent"
        case .alreadyAsked: return "autotrip.guardian.ask.already"
        case .failed: return "autotrip.guardian.ask.failed"
        }
    }

    private func load() async {
        let isShared = await coordinator.fetchAutoTripsShared(by: personId)
        let last = isShared ? await coordinator.fetchLastExit(of: personId) : nil
        shared = isShared
        exit = last
        loaded = true
    }

    private func ask() async {
        asking = true
        requestResult = await coordinator.requestAutoTrips(from: personId)
        asking = false
    }
}

// MARK: - Places stayed

struct PlaceVisitsView: View {
    @EnvironmentObject var coordinator: AppCoordinator
    @ObservedObject private var lang = LanguageManager.shared
    /// nil = mine (can hide / delete)
    var targetUserId: String?

    @State private var visits: [PlaceVisit] = []
    @State private var loading = true
    @State private var failed = false

    private var isMine: Bool { targetUserId == nil }

    private var days: [(day: Date, visits: [PlaceVisit])] {
        let cal = Calendar.current
        let grouped = Dictionary(grouping: visits) { cal.startOfDay(for: $0.arrivalTime) }
        return grouped.keys.sorted(by: >).map { ($0, grouped[$0]!.sorted { $0.arrivalTime > $1.arrivalTime }) }
    }

    var body: some View {
        Group {
            if loading {
                ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if visits.isEmpty {
                VStack(spacing: 10) {
                    Image(systemName: "mappin.slash").font(.system(size: 36)).foregroundStyle(.secondary)
                    Text(lang.localized(failed ? "autotrip.places.failed" : "autotrip.places.empty"))
                        .font(.scaled(size: 14)).foregroundStyle(.secondary).multilineTextAlignment(.center)
                }
                .padding()
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                List {
                    ForEach(days, id: \.day) { group in
                        Section(header: Text(group.day.formatted(date: .complete, time: .omitted))) {
                            ForEach(group.visits) { v in
                                row(v)
                                    .swipeActions {
                                        if isMine {
                                            Button(role: .destructive) { Task { await delete(v) } } label: {
                                                Label(lang.localized("autotrip.places.delete"), systemImage: "trash")
                                            }
                                            Button { Task { await toggleHidden(v) } } label: {
                                                Label(lang.localized(v.hidden ? "autotrip.places.unhide" : "autotrip.places.hide"),
                                                      systemImage: v.hidden ? "eye" : "eye.slash")
                                            }
                                            .tint(.gray)
                                        }
                                    }
                            }
                        }
                    }
                }
                .listStyle(.insetGrouped)
            }
        }
        .task { await load() }
        .refreshable { await load() }
    }

    private func row(_ v: PlaceVisit) -> some View {
        Button {
            _ = AppleMapsLink.open(v.coordinate, name: v.displayName)
        } label: {
            HStack(spacing: 12) {
                Image(systemName: v.safeZoneId != nil ? "house.fill" : "mappin.circle.fill")
                    .foregroundStyle(SettingsTint.safe)
                    .font(.system(size: 20))
                VStack(alignment: .leading, spacing: 2) {
                    Text(v.displayName ?? lang.localized("autotrip.places.unnamed"))
                        .font(.scaled(size: 14, weight: .medium)).foregroundStyle(Color.appInk)
                    Text(AutoTripFormat.range(v))
                        .font(.scaled(size: 12)).foregroundStyle(.secondary)
                }
                Spacer()
                if v.hidden {
                    Text(lang.localized("autotrip.places.hidden"))
                        .font(.scaled(size: 11)).foregroundStyle(.secondary)
                }
            }
        }
        .accessibilityIdentifier("autotrip.place.row")
    }

    private func load() async {
        let to = Date()
        let from = to.addingTimeInterval(-7 * 24 * 3600)
        if let result = await coordinator.fetchPlaceVisits(of: targetUserId, from: from, to: to) {
            visits = result
            failed = false
        } else {
            failed = true
        }
        loading = false
    }

    private func toggleHidden(_ v: PlaceVisit) async {
        guard await coordinator.updatePlaceVisit(v.id, hidden: !v.hidden),
              let i = visits.firstIndex(where: { $0.id == v.id }) else { return }
        visits[i].hidden.toggle()
    }

    private func delete(_ v: PlaceVisit) async {
        guard await coordinator.deletePlaceVisit(v.id) else { return }
        visits.removeAll { $0.id == v.id }
    }
}

// MARK: - A guardian asked (person side)

struct AutoTripRequestNotice: Identifiable, Equatable {
    let guardianName: String
    var id: String { guardianName }
}

struct AutoTripRequestSheet: View {
    @EnvironmentObject var coordinator: AppCoordinator
    @ObservedObject private var lang = LanguageManager.shared
    @Environment(\.dismiss) private var dismiss
    let notice: AutoTripRequestNotice
    @State private var showSettings = false

    var body: some View {
        NavigationStack {
            VStack(spacing: 18) {
                Image(systemName: "car.side.fill").font(.system(size: 40)).foregroundStyle(SettingsTint.blue)
                Text(lang.localized("autotrip.request.title")).font(.scaled(size: 20, weight: .bold))
                Text(String(format: lang.localized("autotrip.request.body"), notice.guardianName))
                    .font(.scaled(size: 15)).multilineTextAlignment(.center)
                    .fixedSize(horizontal: false, vertical: true)
                NavigationLink {
                    AutoTripSettingsView().environmentObject(coordinator)
                } label: {
                    Text(lang.localized("autotrip.request.open"))
                        .font(.scaled(size: 15, weight: .semibold))
                        .frame(maxWidth: .infinity).padding(.vertical, 13)
                        .foregroundStyle(.white)
                        .background(SettingsTint.blue, in: RoundedRectangle(cornerRadius: 12))
                }
                Button(lang.localized("autotrip.request.later")) { dismiss() }
                Spacer()
            }
            .padding(24)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button(lang.localized("common.close")) { dismiss() }
                }
            }
        }
    }
}
