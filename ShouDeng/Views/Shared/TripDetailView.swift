import SwiftUI
import MapKit

struct TripDetailView: View {
    let tripId: String
    /// Whose trip (a guardian looking at someone's) — the PDF report's name
    var personName: String? = nil
    /// Shown beside the trip list (iPhone Duo open): no title or toolbar of its own,
    /// and deleting doesn't close anything (the list picks another trip)
    var embedded = false
    /// After a delete the server confirmed (the list drops the row and reloads)
    var onDeleted: (() -> Void)? = nil
    @EnvironmentObject var coordinator: AppCoordinator
    @ObservedObject private var lang = LanguageManager.shared
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var scenePhase

    @State private var trip: TripSummary?
    @State private var points: [TripPoint] = []
    @State private var segments: [TripRecord.TripSegment] = []
    @State private var isLoading = true
    @State private var position: MapCameraPosition = .automatic
    @State private var scrubberValue: Double = 1.0
    @State private var showExportSheet = false
    @State private var exportingPDF = false
    @State private var didFit = false
    @State private var showDeleteConfirm = false
    @State private var deleting = false
    @State private var deleteFailed = false
    /// Wide (iPhone Duo open): the map on one side, the details on the other
    @State private var twoColumns = false
    /// Height of the panel over the map: the route is fitted above it, not behind it
    @State private var panelHeight: CGFloat = 0
    /// The title bar (and the Duo outer screen's side bar): the map runs under them,
    /// the route is fitted clear of them
    @State private var chromeInsets = EdgeInsets()
    /// Where the next live poll starts (`?since=`); nil = load everything
    @State private var cursor: Date?
    /// The exact cursor (`?sinceSeq=`) from newer servers; preferred over `cursor`
    @State private var seqCursor: Int?
    @State private var pollsSinceFullLoad = 0
    /// The person's own trip (they can mark the exit, delete the trip)
    private var isMine: Bool {
        guard let trip else { return false }
        return trip.userId == (coordinator.authManager.currentUserId ?? coordinator.currentUser?.id)
    }

    /// A trip still being recorded is polled about this often (guardians watch it grow),
    /// only for the points after the newest one held, and only while the app is in front
    static let livePollSeconds: Double = 15
    /// Every so many polls everything is loaded again (a point uploaded late, out of order)
    static let fullLoadEvery = 20
    private var isLive: Bool { trip?.status == "recording" }

    private let ink = Color.appInk
    private let safe = Color(red: 63/255, green: 143/255, blue: 110/255)
    private let routeColor = Color(red: 61/255, green: 154/255, blue: 192/255)

    private var visiblePoints: [TripPoint] {
        guard !points.isEmpty else { return [] }
        let count = max(1, Int(Double(points.count) * scrubberValue))
        return Array(points.prefix(count))
    }

    private var coordinates: [CLLocationCoordinate2D] {
        visiblePoints.map { CLLocationCoordinate2D(latitude: $0.latitude, longitude: $0.longitude) }
    }

    var body: some View {
        content
            .onGeometryChange(for: Bool.self) { $0.size.width >= 600 } action: { twoColumns = $0 }
            .onGeometryChange(for: EdgeInsets.self) { $0.safeAreaInsets } action: { chromeInsets = $0 }
            .modifier(TripDetailChrome(apply: !embedded, title: lang.localized("trip.detail.title")) { toolbarContent })
            .confirmationDialog(lang.localized("trip.detail.delete"), isPresented: $showDeleteConfirm, titleVisibility: .visible) {
                Button(lang.localized("trip.detail.delete"), role: .destructive) {
                    Task { await deleteTrip() }
                }
                Button(lang.localized("common.cancel"), role: .cancel) {}
            } message: {
                Text(lang.localized("trip.detail.delete.confirm"))
            }
            .alert(lang.localized("rider.crew.failed"), isPresented: $deleteFailed) {
                Button(lang.localized("common.ok"), role: .cancel) {}
            }
            // Restarted when the app goes to the background (it stops) or comes back
            .task(id: scenePhase == .active) {
                if trip == nil {
                    await loadTrip(full: true)
                } else if scenePhase == .active, isLive {
                    // Back in front: everything once (whatever came in meanwhile)
                    await loadTrip(full: true)
                }
                // Live: keep polling while it is being recorded, this screen is open and
                // the app is in front
                while !Task.isCancelled, isLive, scenePhase == .active {
                    try? await Task.sleep(nanoseconds: PollInterval.nanoseconds(PollInterval.jittered(Self.livePollSeconds)))
                    guard !Task.isCancelled, scenePhase == .active else { break }
                    pollsSinceFullLoad += 1
                    await loadTrip(full: pollsSinceFullLoad >= Self.fullLoadEvery)
                }
            }
    }

    @ViewBuilder
    private var content: some View {
        if isLoading {
            ProgressView()
                .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else if points.isEmpty {
            Text(lang.localized("trip.detail.noPoints"))
                .foregroundStyle(.secondary)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else if twoColumns {
            FoldSplitView {
                mapView
            } trailing: {
                ScrollView {
                    VStack(alignment: .leading, spacing: 14) {
                        tripHeader
                        panelContent
                    }
                    .padding(16)
                }
                .background(Color(.systemGroupedBackground))
            }
        } else {
            ZStack {
                mapView
                overlayUI
            }
        }
    }

    /// When the trip was, with the live badge and delete (in the panel when embedded,
    /// in the title bar otherwise)
    private var tripHeader: some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            VStack(alignment: .leading, spacing: 2) {
                Text(lang.localized(trip?.isAuto == true ? "trip.gpx.ride" : "trip.detail.title"))
                    .font(.scaled(size: 12, weight: .medium))
                    .foregroundStyle(.secondary)
                Text(headerDate)
                    .font(.scaled(size: 18, weight: .bold))
                    .foregroundStyle(ink)
            }
            Spacer(minLength: 0)
            if embedded {
                if isLive { liveBadge }
                if isMine, !isLive { deleteButton }
            }
        }
    }

    /// The day and time where the person was (labelled when the zone isn't this phone's)
    private var headerDate: String {
        guard let date = TripDates.parse(trip?.startTime) else { return "—" }
        let zone = trip?.zone
        let day = DateFormatter()
        day.locale = Locale(identifier: lang.current.rawValue)
        day.timeZone = zone ?? .current
        day.setLocalizedDateFormatFromTemplate("MMMEd")
        return day.string(from: date) + " " + zonedTime(date)
    }

    /// A time in the person's zone: their clock, with the zone when it isn't this
    /// phone's and the date when it isn't today there
    private func zonedTime(_ date: Date) -> String {
        ZonedTime.string(date, zone: trip?.zone)
    }

    private var liveBadge: some View {
        HStack(spacing: 5) {
            Circle().fill(Color.red).frame(width: 7, height: 7)
            Text(lang.localized("trip.detail.live"))
                .font(.scaled(size: 11, weight: .semibold))
        }
        .padding(.horizontal, 9)
        .padding(.vertical, 4)
        .background(Color.red.opacity(0.12), in: Capsule())
        .accessibilityElement(children: .combine)
    }

    private var deleteButton: some View {
        Button(role: .destructive) { showDeleteConfirm = true } label: {
            if deleting { ProgressView() } else { Image(systemName: "trash") }
        }
        .disabled(deleting)
        .accessibilityLabel(lang.localized("trip.detail.delete"))
        .accessibilityIdentifier("trip.delete")
    }

    @ToolbarContentBuilder
    private var toolbarContent: some ToolbarContent {
            if isLive {
                ToolbarItem(placement: .topBarTrailing) { liveBadge }
            }
            if isMine, !isLive {
                ToolbarItem(placement: .topBarTrailing) { deleteButton }
            }
    }

    private var mapView: some View {
        Map(position: $position) {
            // Route, coloured by speed (same bands as the live track and the PDF)
            ForEach(Array(TrackRun.runs(visiblePoints).enumerated()), id: \.offset) { _, run in
                MapPolyline(coordinates: run.coordinates)
                    .stroke(Color(uiColor: run.band.uiColor),
                            style: StrokeStyle(lineWidth: 4, lineCap: .round, lineJoin: .round))
            }

            // Start pin — an automatic ride says when they got in
            if let first = coordinates.first {
                if trip?.isAuto == true, let start = TripDates.parse(trip?.startTime) {
                    Annotation("", coordinate: first, anchor: .bottom) {
                        VStack(spacing: 3) {
                            Text(String(format: lang.localized("trip.detail.gotIn"), AutoTripFormat.time(start)))
                                .font(.scaled(size: 11, weight: .bold))
                                .foregroundStyle(.white)
                                .padding(.horizontal, 8)
                                .padding(.vertical, 4)
                                .background(SettingsTint.safe, in: Capsule())
                                .fixedSize()
                            Circle()
                                .fill(SettingsTint.safe)
                                .frame(width: 16, height: 16)
                                .overlay(Circle().stroke(.white, lineWidth: 3))
                                .shadow(radius: 2)
                        }
                    }
                } else {
                    Annotation(lang.localized("trip.detail.start"), coordinate: first) {
                        Circle()
                            .fill(.green)
                            .frame(width: 14, height: 14)
                            .overlay(Circle().stroke(.white, lineWidth: 2))
                    }
                }
            }

            // Where the person got out (automatic rides): the same pin as Home
            if let exit = trip?.exit {
                if exit.precision != .precise {
                    MapCircle(center: exit.coordinate, radius: max(exit.accuracy, 40))
                        .foregroundStyle(DropOffPin.tint.opacity(0.14))
                        .stroke(DropOffPin.tint.opacity(0.5), lineWidth: 1.5)
                }
                Annotation("", coordinate: exit.coordinate, anchor: .bottom) {
                    DropOffPin(parked: exit.parked, label: AutoTripFormat.exitTitle(exit, latest: false), size: 40)
                }
                .annotationTitles(.hidden)
            }

            // Current position (scrubber); at the very end a ride shows its drop-off pin instead
            if let last = coordinates.last, coordinates.count > 1, !(scrubberValue >= 1.0 && trip?.exit != nil) {
                Annotation("", coordinate: last) {
                    Circle()
                        .fill(routeColor)
                        .frame(width: 16, height: 16)
                        .overlay(Circle().stroke(.white, lineWidth: 2))
                        .shadow(radius: 3)
                }
            }

            // End pin (only when fully scrubbed; a ride's end is its drop-off pin)
            if scrubberValue >= 1.0, trip?.exit == nil, let last = coordinates.last, coordinates.count > 1 {
                Annotation(lang.localized("trip.detail.end"), coordinate: last) {
                    Image(systemName: "flag.fill")
                        .font(.system(size: 14))
                        .foregroundStyle(.red)
                }
            }
        }
        .mapStyle(.standard)
        // The pages' SOS clearance margin reaches this sheet; on a map it only lifts the Apple logo
        .contentMargins(.bottom, 0, for: .scrollContent)
        .safeAreaPadding(.top, chromeInsets.top)
        .safeAreaPadding(.leading, chromeInsets.leading)
        .safeAreaPadding(.trailing, twoColumns ? 0 : chromeInsets.trailing)
        // The panel sits above the home indicator; the map runs beneath both
        .safeAreaPadding(.bottom, twoColumns ? 0 : panelHeight + chromeInsets.bottom)
        .ignoresSafeArea()
    }

    private var overlayUI: some View {
        VStack {
            Spacer()

            VStack(spacing: 10) {
                if embedded { tripHeader }
                panelContent
            }
            .padding(16)
            .background(.ultraThinMaterial)
            .clipShape(RoundedRectangle(cornerRadius: 16))
            .padding(.horizontal, 16)
            .padding(.bottom, 16)
            .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { panelHeight = $0 }
        }
    }

    /// Exit card / Apple Maps, scrubber, stats, export — over the map, or its own pane
    private var panelContent: some View {
            VStack(spacing: 10) {
                if let exit = trip?.exit {
                    VehicleExitCardContent(exit: exit, onParked: isMine ? { parked in
                        Task {
                            await coordinator.setExitParked(exit, parked: parked)
                            await loadTrip(full: true)
                        }
                    } : nil, isLatest: false)
                } else if let last = coordinates.last {
                    OpenInAppleMapsButton(coordinate: last, name: lang.localized("trip.detail.end"))
                }

                // Scrubber
                if points.count > 1 {
                    VStack(spacing: 4) {
                        Slider(value: $scrubberValue, in: 0.01...1.0)
                            .tint(routeColor)
                        HStack {
                            Text(formatPointTime(visiblePoints.first))
                                .font(.scaled(size: 11))
                                .foregroundStyle(.secondary)
                            Spacer()
                            Text(formatPointTime(visiblePoints.last))
                                .font(.scaled(size: 11))
                                .foregroundStyle(.secondary)
                        }
                    }
                }

                // Stats
                if let trip {
                    if let line = trip.nextStopLine(lang.localized, time: zonedTime) {
                        Label(line, systemImage: "mappin.and.ellipse")
                            .font(.scaled(size: 13, weight: .medium))
                            .foregroundStyle(.secondary)
                            .lineLimit(2)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    HStack(spacing: 16) {
                        statItem(icon: "arrow.triangle.swap", value: formatDistance(trip.totalDistanceMeters))
                        statItem(icon: "clock", value: formatDuration(trip.durationSeconds))
                        statItem(icon: "location.fill", value: String(format: lang.localized("trip.points.count"), trip.pointCount))
                        if let key = trip.modeKey {
                            statItem(icon: TripTransport.icon(key), value: lang.localized("trip.mode.\(key)"))
                        }
                    }
                }

                // Export: PDF report and GPX
                HStack(spacing: 10) {
                    Button {
                        Task { await exportPDF() }
                    } label: {
                        HStack(spacing: 6) {
                            if exportingPDF { ProgressView().tint(.white) } else {
                                Image(systemName: "doc.richtext").font(.scaled(size: 13))
                            }
                            Text(lang.localized("report.trip.export"))
                        }
                        .font(.scaled(size: 14, weight: .medium))
                        .foregroundStyle(.white)
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 12)
                        .background(Color.inkSolid)
                        .clipShape(RoundedRectangle(cornerRadius: 10))
                    }
                    .disabled(exportingPDF)
                    .accessibilityIdentifier("trip.exportPDF")

                    Button {
                        exportGPX()
                    } label: {
                        HStack(spacing: 6) {
                            Image(systemName: "square.and.arrow.up")
                                .font(.scaled(size: 13))
                            Text(lang.localized("trip.export.gpx"))
                        }
                        .font(.scaled(size: 14, weight: .medium))
                        .foregroundStyle(Color.inkSolid)
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 12)
                        .background(Color.inkSolid.opacity(0.1))
                        .clipShape(RoundedRectangle(cornerRadius: 10))
                    }
                }
            }
    }

    private func statItem(icon: String, value: String) -> some View {
        VStack(spacing: 2) {
            Image(systemName: icon)
                .font(.scaled(size: 14))
                .foregroundStyle(safe)
            Text(value)
                .font(.scaled(size: 12, weight: .medium))
                .foregroundStyle(ink)
        }
    }

    private func formatDistance(_ meters: Double) -> String {
        meters >= 1000 ? String(format: "%.1f km", meters / 1000) : String(format: "%.0f m", meters)
    }

    private func formatDuration(_ seconds: Double) -> String {
        let h = Int(seconds) / 3600
        let m = (Int(seconds) % 3600) / 60
        if h > 0 { return String(format: "%dh %dm", h, m) }
        return String(format: "%dm", max(m, 1))
    }

    private func formatPointTime(_ point: TripPoint?) -> String {
        guard let point else { return "" }
        return zonedTime(point.timestamp)
    }

    /// Only what the server confirmed leaves the screen; a failure says so (it used to do nothing)
    private func deleteTrip() async {
        deleting = true
        let ok = await coordinator.deleteTrip(tripId)
        deleting = false
        guard ok else { deleteFailed = true; return }
        onDeleted?()
        if !embedded { dismiss() }
    }

    /// `full`: every point; otherwise only those after the cursor, merged in —
    /// `?sinceSeq` (write order: a batch uploaded late is still picked up) when the
    /// server gives one, else `?since` (time).
    private func loadTrip(full: Bool = false) async {
        let seq = full ? nil : seqCursor
        let since = full || seq != nil ? nil : cursor
        let incremental = seq != nil || since != nil
        do {
            let response: TripDetailResponse = try await coordinator.apiClient.get(
                TripPointMerge.path(tripId: tripId, sinceSeq: seq, since: since))
            await MainActor.run {
                trip = response.trip
                points = incremental ? TripPointMerge.merge(points, response.points)
                                     : TripPointMerge.merge([], response.points)
                cursor = TripPointMerge.cursor(points: points, latestPointAt: response.latestPointAt)
                seqCursor = response.latestSeq
                // With the exact cursor no full reload is needed to catch late batches
                if !incremental || seqCursor != nil { pollsSinceFullLoad = 0 }
                segments = response.segments
                isLoading = false

                // Fit map to route — once: a live reload must not undo the person's panning
                if !coordinates.isEmpty, !didFit {
                    didFit = true
                    let region = regionForCoordinates(coordinates)
                    position = .region(region)
                }
            }
        } catch {
            await MainActor.run { isLoading = false }
        }
    }

    private func regionForCoordinates(_ coords: [CLLocationCoordinate2D]) -> MKCoordinateRegion {
        guard !coords.isEmpty else {
            return MKCoordinateRegion(center: CLLocationCoordinate2D(latitude: 39.9, longitude: 116.4),
                                      span: MKCoordinateSpan(latitudeDelta: 0.05, longitudeDelta: 0.05))
        }
        let lats = coords.map(\.latitude)
        let lons = coords.map(\.longitude)
        let center = CLLocationCoordinate2D(
            latitude: (lats.min()! + lats.max()!) / 2,
            longitude: (lons.min()! + lons.max()!) / 2
        )
        let span = MKCoordinateSpan(
            latitudeDelta: max((lats.max()! - lats.min()!) * 1.3, 0.005),
            longitudeDelta: max((lons.max()! - lons.min()!) * 1.3, 0.005)
        )
        return MKCoordinateRegion(center: center, span: span)
    }

    @MainActor
    private func exportPDF() async {
        exportingPDF = true
        defer { exportingPDF = false }
        var input = TripReportInput(personName: personName ?? coordinator.currentUser?.displayName ?? "",
                                    points: points, inProgress: isLive)
        input.exit = trip?.exit
        input.start = trip?.start
        input.segments = segments
        input.destination = trip?.destination
        input.eta = trip?.eta.flatMap(ISODates.parse)
        input.arrivedAt = trip?.arrivedAt.flatMap(ISODates.parse)
        // The person's zone (the server's), not this phone's; nil: looked up from the start
        input.timeZone = trip?.zone
        // The figures the list and this screen show (one definition, the server's)
        if let trip, !isLive {
            input.serverDistanceMeters = trip.totalDistanceMeters
            input.serverDurationSeconds = trip.durationSeconds
        }
        if !isMine { input.exportedBy = coordinator.currentUser?.displayName }
        let data = await TripReportPDF.render(input)
        guard let url = try? TripReportPDF.write(data, input: input) else { return }
        TripReportShare.present(url)
    }

    private func exportGPX() {
        let gpx = TripGPX.build(name: trip?.isAuto == true ? lang.localized("trip.gpx.ride") : (trip?.destination?.name ?? "Trip"),
                                points: points, auto: trip?.isAuto == true, exit: trip?.exit, visits: [])

        // Share via UIActivityViewController. Named by the date where the person was
        // and where they went: every export used to be "trip.gpx" and overwrite the last
        let start = TripDates.parse(trip?.startTime) ?? points.first?.timestamp ?? Date()
        let fileName = TripFileName.gpx(kind: trip?.isAuto == true ? "ride" : "trip", start: start,
                                        zone: trip?.zone, destination: trip?.destination?.name)
        let tempURL = FileManager.default.temporaryDirectory.appendingPathComponent(fileName)
        try? gpx.write(to: tempURL, atomically: true, encoding: .utf8)

        // Present from the top-most controller: this screen is itself inside a
        // sheet, and the root (already presenting it) would refuse
        guard let scene = UIApplication.shared.connectedScenes
                .compactMap({ $0 as? UIWindowScene })
                .first(where: { $0.activationState == .foregroundActive })
                ?? UIApplication.shared.connectedScenes.first as? UIWindowScene,
              let window = scene.windows.first(where: \.isKeyWindow) ?? scene.windows.first,
              var top = window.rootViewController else { return }
        while let presented = top.presentedViewController { top = presented }
        let ac = UIActivityViewController(activityItems: [tempURL], applicationActivities: nil)
        if let popover = ac.popoverPresentationController {
            popover.sourceView = window
            popover.sourceRect = CGRect(x: window.bounds.midX, y: window.bounds.maxY - 100, width: 0, height: 0)
        }
        top.present(ac, animated: true)
    }
}

/// Title and toolbar for the trip screen on its own; none when it sits beside the list
private struct TripDetailChrome<T: ToolbarContent>: ViewModifier {
    let apply: Bool
    let title: String
    @ToolbarContentBuilder let toolbar: () -> T

    func body(content: Content) -> some View {
        if apply {
            content
                .navigationTitle(title)
                .navigationBarTitleDisplayMode(.inline)
                .toolbar { toolbar() }
        } else {
            content
        }
    }
}
