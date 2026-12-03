import SwiftUI
import CoreLocation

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
}

/// The exit with its actions — the person's home card and the guardian's view
struct VehicleExitCardContent: View {
    let exit: VehicleExit
    var resolvedName: String?
    /// The person's own exit: "Mark as parked" (nil for guardians)
    var onParked: ((Bool) -> Void)?
    var onTrips: (() -> Void)?
    /// The newest exit (home card, guardians, SOS) rather than one past ride
    var isLatest = true
    @ObservedObject private var lang = LanguageManager.shared

    private let tint = SettingsTint.blue

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .top, spacing: 12) {
                Image(systemName: exit.parked ? "parkingsign.circle.fill" : "car.side.fill")
                    .font(.system(size: 20))
                    .foregroundStyle(tint)
                    .frame(width: 40, height: 40)
                    .background(tint.opacity(0.12), in: Circle())
                VStack(alignment: .leading, spacing: 3) {
                    Text(AutoTripFormat.exitTitle(exit, latest: isLatest))
                        .font(.scaled(size: 15, weight: .semibold))
                        .foregroundStyle(Color.appInk)
                    Text(AutoTripFormat.place(exit, resolved: resolvedName))
                        .font(.scaled(size: 13))
                        .foregroundStyle(.secondary)
                        .lineLimit(2)
                    if exit.likelyOwnVehicle && !exit.parked, onParked != nil {
                        Text(lang.localized("autotrip.card.askParked"))
                            .font(.scaled(size: 12, weight: .medium))
                            .foregroundStyle(SettingsTint.amber)
                    }
                }
                Spacer(minLength: 0)
            }
            HStack(spacing: 8) {
                Button {
                    _ = AppleMapsLink.open(exit.coordinate, name: exit.displayName ?? resolvedName,
                                           walkingDirections: exit.precision != .coarse)
                } label: {
                    pill(exit.precision == .coarse ? "autotrip.card.showMap" : "autotrip.card.navigate",
                         icon: "arrow.triangle.turn.up.right.diamond.fill", filled: true)
                }
                .accessibilityIdentifier("autotrip.card.navigate")
                if let onParked {
                    Button { onParked(!exit.parked) } label: {
                        pill(exit.parked ? "autotrip.card.parked" : "autotrip.card.markParked",
                             icon: exit.parked ? "checkmark" : "parkingsign", filled: false)
                    }
                    .accessibilityIdentifier("autotrip.card.parked")
                }
                if let onTrips {
                    Button(action: onTrips) {
                        pill("autotrip.card.trips", icon: "clock.arrow.circlepath", filled: false)
                    }
                }
            }
        }
    }

    private func pill(_ key: String, icon: String, filled: Bool) -> some View {
        HStack(spacing: 5) {
            Image(systemName: icon).font(.system(size: 12, weight: .semibold))
            Text(lang.localized(key)).font(.scaled(size: 13, weight: .semibold)).lineLimit(1)
        }
        .padding(.horizontal, 11)
        .padding(.vertical, 8)
        .foregroundStyle(filled ? Color.white : tint)
        .background(filled ? tint : tint.opacity(0.1), in: Capsule())
    }
}

/// The person's home: "Got out 08:56 · 311 Valleymede Dr · Directions"
struct LastVehicleExitCard: View {
    @EnvironmentObject var coordinator: AppCoordinator
    @ObservedObject var engine: AutoTripEngine
    @State private var resolvedName: String?
    @State private var showHistory = false

    /// Older exits are not news
    static let maxAge: TimeInterval = 24 * 3600

    private var exit: VehicleExit? {
        guard SafetyFeatures.autoTrips, engine.settings.enabled, let e = engine.lastExit,
              Date().timeIntervalSince(e.time) <= Self.maxAge else { return nil }
        return e
    }

    var body: some View {
        // A VStack, not a Group: with no exit yet a Group has no view, and its
        // .task (which fetches the server's exit) would never run
        VStack(spacing: 0) {
            if let exit {
                VehicleExitCardContent(exit: exit, resolvedName: resolvedName,
                                       onParked: { parked in Task { await coordinator.setExitParked(exit, parked: parked) } },
                                       onTrips: { showHistory = true })
                    .padding(14)
                    .background(Color(.secondarySystemGroupedBackground), in: RoundedRectangle(cornerRadius: 16))
                    .accessibilityIdentifier("autotrip.card")
                    .task(id: exit.id) { await resolveName(exit) }
                    // Spacing lives here, so nothing is added while there is no card
                    .padding(.horizontal, 16)
                    .padding(.top, 6)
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

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(lang.localized("autotrip.guardian.title"))
                .font(.scaled(size: 15, weight: .semibold))
                .foregroundStyle(Color.appInk)
            if !loaded {
                ProgressView().frame(maxWidth: .infinity)
            } else if shared {
                if let exit, Date().timeIntervalSince(exit.time) <= LastVehicleExitCard.maxAge {
                    VehicleExitCardContent(exit: exit)
                } else {
                    Text(lang.localized("autotrip.guardian.noneYet"))
                        .font(.scaled(size: 13)).foregroundStyle(.secondary)
                }
                Button { showHistory = true } label: {
                    Label(lang.localized("autotrip.guardian.viewAll"), systemImage: "clock.arrow.circlepath")
                        .font(.scaled(size: 14, weight: .medium))
                }
                .accessibilityIdentifier("autotrip.guardian.viewAll")
            } else {
                // Off, "only me", or location hidden from this guardian: one answer for all
                Text(String(format: lang.localized("autotrip.guardian.none"), personName ?? ""))
                    .font(.scaled(size: 13)).foregroundStyle(.secondary)
                Button {
                    Task { await ask() }
                } label: {
                    Label(lang.localized("autotrip.guardian.ask"), systemImage: "hand.raised")
                        .font(.scaled(size: 14, weight: .medium))
                }
                .disabled(asking || requestResult == .sent)
                .accessibilityIdentifier("autotrip.guardian.ask")
                if let requestResult {
                    Text(lang.localized(Self.resultKey(requestResult)))
                        .font(.scaled(size: 12)).foregroundStyle(.secondary)
                }
            }
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color(.secondarySystemGroupedBackground), in: RoundedRectangle(cornerRadius: 16))
        .task(id: personId) { await load() }
        .sheet(isPresented: $showHistory) {
            TripHistoryView(targetUserId: personId, targetUserName: personName, initialFilter: .auto)
                .environmentObject(coordinator)
        }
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
