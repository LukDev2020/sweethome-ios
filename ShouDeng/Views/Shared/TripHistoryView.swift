import SwiftUI

struct TripHistoryView: View {
    @EnvironmentObject var coordinator: AppCoordinator
    @ObservedObject private var lang = LanguageManager.shared
    @Environment(\.dismiss) private var dismiss

    @State private var trips: [TripSummary] = []
    @State private var isLoading = true
    @State private var errorMessage: String?
    @State private var exportingDay = false
    /// Wide (iPhone Duo open): the list on one side, the chosen trip on the other
    @State private var wide = false
    @State private var selectedTripId: String?

    /// If set, fetch trips for this user (guardian viewing protected person)
    var targetUserId: String?
    var targetUserName: String?

    /// Automatic rides (1.1) sit next to recorded trips; places stayed get their own tab
    enum Filter: String, CaseIterable, Identifiable {
        case all, auto, manual, places
        var id: String { rawValue }
    }
    var initialFilter: Filter = .all
    @State private var filter: Filter?

    private var currentFilter: Filter { filter ?? initialFilter }
    private var showsFilters: Bool { SafetyFeatures.autoTrips }

    private var shownTrips: [TripSummary] {
        switch currentFilter {
        case .all, .places: return trips
        case .auto: return trips.filter(\.isAuto)
        case .manual: return trips.filter { !$0.isAuto }
        }
    }

    /// Newest day first; trips without a parsable start go under today
    private var tripDays: [(day: Date, trips: [TripSummary])] {
        let cal = Calendar.current
        let grouped = Dictionary(grouping: shownTrips) { cal.startOfDay(for: TripDates.parse($0.startTime) ?? Date()) }
        return grouped.keys.sorted(by: >).map { day in
            (day, grouped[day]!.sorted { (TripDates.parse($0.startTime) ?? .distantPast) > (TripDates.parse($1.startTime) ?? .distantPast) })
        }
    }

    private let ink = Color.appInk
    private let safe = Color(red: 63/255, green: 143/255, blue: 110/255)

    var body: some View {
        NavigationStack {
            Group {
                if wide, currentFilter != .places, !isLoading, let tripId = activeTripId {
                    FoldSplitView {
                        VStack(spacing: 0) {
                            filterPicker
                            tripList(selectable: true)
                        }
                    } trailing: {
                        TripDetailView(tripId: tripId, personName: targetUserName, embedded: true) {
                            selectedTripId = nil
                            tripDeleted(tripId)
                        }
                        .environmentObject(coordinator)
                        .id(tripId)
                    }
                } else {
                    VStack(spacing: 0) {
                        filterPicker
                        Group {
                            if currentFilter == .places {
                                PlaceVisitsView(targetUserId: targetUserId)
                            } else if isLoading {
                                ProgressView()
                                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                            } else if shownTrips.isEmpty {
                                emptyState
                            } else {
                                tripList(selectable: false)
                            }
                        }
                        .frame(maxHeight: .infinity)
                    }
                }
            }
            .onGeometryChange(for: Bool.self) { $0.size.width >= 600 } action: { wide = $0 }
            .navigationTitle(targetUserName != nil
                ? String(format: lang.localized("trip.history.titleFor"), targetUserName!)
                : lang.localized("trip.history.title"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button { dismiss() } label: {
                        Label(lang.localized("common.close"), systemImage: "xmark")
                    }
                }
                if SafetyFeatures.autoTrips {
                    ToolbarItem(placement: .topBarTrailing) { dayExportMenu }
                }
            }
            .task { await loadTrips() }
        }
    }

    /// Gone from the list at once (popping back must not show it, nor open a
    /// "not found" trip), then the list is fetched again
    private func tripDeleted(_ id: String) {
        trips.removeAll { $0.id == id }
        Task { await loadTrips(quietly: true) }
    }

    /// The chosen trip, or the newest one shown
    private var activeTripId: String? {
        if let selectedTripId, shownTrips.contains(where: { $0.id == selectedTripId }) { return selectedTripId }
        return tripDays.first?.trips.first?.id
    }

    @ViewBuilder
    private var filterPicker: some View {
        if showsFilters {
            Picker("", selection: Binding(get: { currentFilter }, set: { filter = $0 })) {
                ForEach(Filter.allCases) { f in
                    Text(lang.localized("trip.filter.\(f.rawValue)")).tag(f)
                }
            }
            .pickerStyle(.segmented)
            .padding(.horizontal, 16)
            .padding(.vertical, 8)
            .accessibilityIdentifier("trip.filter")
        }
    }

    private var emptyState: some View {
        VStack(spacing: 12) {
            Image(systemName: "map.fill")
                .font(.system(size: 40))
                .foregroundStyle(ink.opacity(0.3))
            Text(lang.localized("trip.history.empty"))
                .font(.scaled(size: 14))
                .foregroundStyle(.secondary)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    /// Narrow: rows open the trip. Wide: rows choose the trip shown beside the list.
    private func tripList(selectable: Bool) -> some View {
        List {
            ForEach(tripDays, id: \.day) { group in
                Section {
                    ForEach(group.trips) { trip in
                        Group {
                            if selectable {
                                Button { selectedTripId = trip.id } label: {
                                    HStack {
                                        tripLabel(trip)
                                        Image(systemName: "chevron.right")
                                            .font(.system(size: 12, weight: .semibold))
                                            .foregroundStyle(.tertiary)
                                    }
                                    .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                                .listRowBackground(trip.id == activeTripId
                                                   ? safe.opacity(0.14)
                                                   : Color(.secondarySystemGroupedBackground))
                                .accessibilityAddTraits(trip.id == activeTripId ? .isSelected : [])
                            } else {
                                NavigationLink {
                                    TripDetailView(tripId: trip.id, personName: targetUserName,
                                                   onDeleted: { tripDeleted(trip.id) })
                                        .environmentObject(coordinator)
                                } label: {
                                    tripLabel(trip)
                                }
                            }
                        }
                        .accessibilityIdentifier(trip.isAuto ? "trip.row.auto" : "trip.row.manual")
                    }
                } header: {
                    Text(AutoTripFormat.day(group.day))
                        .font(.scaled(size: 15, weight: .bold))
                        .foregroundStyle(Color.appInk)
                        .textCase(nil)
                }
            }
        }
        .listStyle(.insetGrouped)
    }

    @ViewBuilder
    private func tripLabel(_ trip: TripSummary) -> some View {
        if trip.isAuto { RideRouteRow(trip: trip) } else { tripRow(trip) }
    }

    /// A day's rides, exits and places as a PDF or GPX (the last 7 days)
    private var dayExportMenu: some View {
        Menu {
            ForEach(0..<7, id: \.self) { back in
                let day = Calendar.current.date(byAdding: .day, value: -back, to: Date()) ?? Date()
                Menu(day.formatted(date: .abbreviated, time: .omitted)) {
                    Button { export(day, .pdf) } label: { Label(lang.localized("report.trip.export"), systemImage: "doc.richtext") }
                    Button { export(day, .gpx) } label: { Label(lang.localized("trip.export.gpx"), systemImage: "square.and.arrow.up") }
                }
            }
        } label: {
            if exportingDay { ProgressView() } else { Image(systemName: "square.and.arrow.up") }
        }
        .disabled(exportingDay)
        .accessibilityLabel(lang.localized("trip.export.day"))
        .accessibilityIdentifier("trip.exportDay")
    }

    private func export(_ day: Date, _ format: AppCoordinator.DayExportFormat) {
        exportingDay = true
        Task {
            let name = targetUserName ?? coordinator.currentUser?.displayName ?? ""
            let url = await coordinator.exportAutoTripDay(day, of: targetUserId, personName: name, format: format)
            exportingDay = false
            if let url { TripReportShare.present(url) }
        }
    }

    private func tripRow(_ trip: TripSummary) -> some View {
        HStack(spacing: 12) {
            // Transport icon
            Image(systemName: trip.isAuto ? "car.side.fill" : transportIcon(trip.modeKey))
                .font(.system(size: 18))
                .foregroundStyle(safe)
                .frame(width: 36, height: 36)
                .background(safe.opacity(0.1))
                .clipShape(Circle())

            VStack(alignment: .leading, spacing: 3) {
                // Date + time
                Text(formatDate(trip.startTime))
                    .font(.scaled(size: 14, weight: .medium))
                    .foregroundStyle(ink)

                // Distance + duration
                HStack(spacing: 8) {
                    Text(formatDistance(trip.totalDistanceMeters))
                        .font(.scaled(size: 12))
                        .foregroundStyle(.secondary)
                    Text(formatDuration(trip.durationSeconds))
                        .font(.scaled(size: 12))
                        .foregroundStyle(.secondary)
                    if trip.pointCount > 0, !trip.isAuto {
                        Text(String(format: lang.localized("trip.points.count"), trip.pointCount))
                            .font(.scaled(size: 11))
                            .foregroundStyle(.tertiary)
                    }
                }
                // Next stop: where they went and when they got there
                if let line = trip.nextStopLine(lang.localized, time: AutoTripFormat.time) {
                    Text(line)
                        .font(.scaled(size: 12))
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
                // Automatic ride: where the person got out
                if let exit = trip.exit {
                    Text(String(format: lang.localized("trip.row.gotOut"), AutoTripFormat.time(exit.time))
                         + " · " + AutoTripFormat.place(exit))
                        .font(.scaled(size: 12))
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
            }

            Spacer()

            if trip.status == "recording" {
                Text(lang.localized("trip.status.recording"))
                    .font(.scaled(size: 11, weight: .medium))
                    .foregroundStyle(.white)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3)
                    .background(Color.red)
                    .clipShape(Capsule())
            }
        }
        .padding(.vertical, 4)
    }

    private func transportIcon(_ mode: String?) -> String {
        switch mode {
        case "walking": return "figure.walk"
        case "running": return "figure.run"
        case "cycling": return "bicycle"
        case "driving": return "car.fill"
        case "flying": return "airplane"
        default: return "mappin.and.ellipse"
        }
    }

    private func formatDate(_ isoString: String?) -> String {
        guard let isoString else { return "—" }
        guard let date = TripDates.parse(isoString) else { return isoString }
        let df = DateFormatter()
        df.locale = Locale(identifier: lang.current.rawValue)
        df.setLocalizedDateFormatFromTemplate("MMMd HH:mm")
        return df.string(from: date)
    }

    private func formatDistance(_ meters: Double) -> String {
        if meters >= 1000 {
            return String(format: "%.1f km", meters / 1000)
        }
        return String(format: "%.0f m", meters)
    }

    private func formatDuration(_ seconds: Double) -> String {
        let h = Int(seconds) / 3600
        let m = (Int(seconds) % 3600) / 60
        if h > 0 { return String(format: "%dh %dm", h, m) }
        return String(format: "%dm", max(m, 1))
    }

    /// `quietly`: the list stays on screen while it is fetched again
    private func loadTrips(quietly: Bool = false) async {
        if !quietly { isLoading = true }
        do {
            var path = "/v1/trip/list"
            if let uid = targetUserId { path += "?userId=\(uid)" }
            let response: TripListResponse = try await coordinator.apiClient.get(path)
            await MainActor.run {
                trips = response.trips
                isLoading = false
            }
        } catch {
            await MainActor.run {
                errorMessage = error.localizedDescription
                isLoading = false
            }
        }
    }
}

/// ISO dates from the server, with or without fractional seconds
enum TripDates {
    static func parse(_ iso: String?) -> Date? {
        guard let iso else { return nil }
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f.date(from: iso) ?? ISO8601DateFormatter().date(from: iso)
    }

    static func distance(_ meters: Double) -> String {
        meters >= 1000 ? String(format: "%.1f km", meters / 1000) : String(format: "%.0f m", meters)
    }

    /// "18 min" / "18分钟" / "1 h 5 min", in the app's language
    static func duration(_ seconds: Double) -> String {
        let f = DateComponentsFormatter()
        f.unitsStyle = .short
        f.allowedUnits = seconds >= 3600 ? [.hour, .minute] : [.minute]
        var cal = Calendar.current
        cal.locale = Locale(identifier: LanguageManager.shared.current.rawValue)
        f.calendar = cal
        return f.string(from: max(seconds, 60)) ?? ""
    }
}

/// An automatic ride as a route: got in (green) — the ride — got out (the drop-off pin)
struct RideRouteRow: View {
    let trip: TripSummary
    @ObservedObject private var lang = LanguageManager.shared

    private var start: Date? { TripDates.parse(trip.startTime) }
    private var end: Date? { trip.exit?.time ?? TripDates.parse(trip.endTime) }

    private var startName: String? { trip.start.flatMap { $0.placeName ?? $0.address } }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            // Got in — the line runs on under the start's name
            row(leading: VStack(spacing: 0) {
                Circle()
                    .fill(SettingsTint.safe)
                    .frame(width: 12, height: 12)
                    .overlay(Circle().stroke(Color.white, lineWidth: 2))
                    .padding(.top, 4)
                dashes
            }) {
                stop(time: start, title: lang.localized("trip.row.gotIn"), place: startName, strong: false)
                    .padding(.bottom, 8)
            }
            // The ride
            row(leading: dashes) {
                HStack(spacing: 6) {
                    Image(systemName: "car.side.fill").font(.system(size: 11, weight: .semibold))
                    Text("\(TripDates.duration(trip.durationSeconds)) · \(TripDates.distance(trip.totalDistanceMeters))")
                        .font(.scaled(size: 12, weight: .medium).monospacedDigit())
                }
                .foregroundStyle(.secondary)
                .padding(.horizontal, 8)
                .padding(.vertical, 4)
                .background(Color.secondary.opacity(0.1), in: Capsule())
                .padding(.bottom, 8)
            }
            // Got out — the drop-off pin on the same line as its time
            row(leading: VStack(spacing: 0) { endMarker; Spacer(minLength: 0) }) {
                if let exit = trip.exit {
                    stop(time: exit.time, title: lang.localized(exit.parked ? "autotrip.card.parked" : "trip.row.gotOutPlain"),
                         place: AutoTripFormat.place(exit), strong: true)
                } else {
                    stop(time: end, title: lang.localized("trip.detail.end"), place: nil, strong: true)
                }
            }
        }
        .padding(.vertical, 6)
        .accessibilityElement(children: .combine)
    }

    private func row<L: View, C: View>(leading: L, @ViewBuilder content: () -> C) -> some View {
        HStack(alignment: .top, spacing: 12) {
            leading.frame(width: 26)
            content()
            Spacer(minLength: 0)
        }
        .fixedSize(horizontal: false, vertical: true)
    }

    private var dashes: some View {
        Rectangle()
            .fill(DropOffPin.tint.opacity(0.45))
            .frame(width: 3)
            .frame(maxHeight: .infinity)
            .mask(VStack(spacing: 3) { ForEach(0..<12, id: \.self) { _ in Rectangle().frame(height: 4) } }
                .frame(maxHeight: .infinity, alignment: .top))
            .clipped()
    }

    private var endMarker: some View {
        ZStack {
            Circle().fill(DropOffPin.tint)
            if trip.exit?.parked == true {
                Text("P").font(.system(size: 12, weight: .heavy, design: .rounded))
            } else {
                Image(systemName: "car.side.fill").font(.system(size: 10, weight: .bold))
            }
        }
        .foregroundStyle(.white)
        .frame(width: 24, height: 24)
        .overlay(Circle().stroke(Color.white, lineWidth: 2))
    }

    private func stop(time: Date?, title: String, place: String?, strong: Bool) -> some View {
        VStack(alignment: .leading, spacing: 1) {
            HStack(spacing: 6) {
                Text(time.map(AutoTripFormat.time) ?? "—")
                    .font(.scaled(size: strong ? 15 : 14, weight: strong ? .bold : .semibold).monospacedDigit())
                    .foregroundStyle(Color.appInk)
                Text(title)
                    .font(.scaled(size: 13, weight: .semibold))
                    .foregroundStyle(strong ? DropOffPin.tint : .secondary)
            }
            if let place {
                Text(place)
                    .font(.scaled(size: strong ? 15 : 13, weight: strong ? .semibold : .regular))
                    .foregroundStyle(strong ? Color.appInk : .secondary)
                    .lineLimit(2)
            }
        }
    }
}
