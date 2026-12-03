import SwiftUI

struct TripHistoryView: View {
    @EnvironmentObject var coordinator: AppCoordinator
    @ObservedObject private var lang = LanguageManager.shared
    @Environment(\.dismiss) private var dismiss

    @State private var trips: [TripSummary] = []
    @State private var isLoading = true
    @State private var errorMessage: String?
    @State private var exportingDay = false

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

    private let ink = Color.appInk
    private let safe = Color(red: 63/255, green: 143/255, blue: 110/255)

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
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
            Group {
                if currentFilter == .places {
                    PlaceVisitsView(targetUserId: targetUserId)
                } else if isLoading {
                    ProgressView()
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else if shownTrips.isEmpty {
                    VStack(spacing: 12) {
                        Image(systemName: "map.fill")
                            .font(.system(size: 40))
                            .foregroundStyle(ink.opacity(0.3))
                        Text(lang.localized("trip.history.empty"))
                            .font(.scaled(size: 14))
                            .foregroundStyle(.secondary)
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else {
                    List(shownTrips) { trip in
                        NavigationLink {
                            TripDetailView(tripId: trip.id, personName: targetUserName)
                                .environmentObject(coordinator)
                        } label: {
                            tripRow(trip)
                        }
                    }
                    .listStyle(.plain)
                }
            }
            .frame(maxHeight: .infinity)
            }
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
            Image(systemName: trip.isAuto ? "car.side.fill" : transportIcon(trip.primaryTransportMode))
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
        case "cycling": return "bicycle"
        case "driving": return "car.fill"
        case "flying": return "airplane"
        default: return "mappin.and.ellipse"
        }
    }

    private func formatDate(_ isoString: String?) -> String {
        guard let isoString else { return "—" }
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        guard let date = formatter.date(from: isoString) ?? ISO8601DateFormatter().date(from: isoString) else { return isoString }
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

    private func loadTrips() async {
        isLoading = true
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
