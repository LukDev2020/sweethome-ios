import SwiftUI
import TipKit
import MapKit

// MARK: - Screen B3: Member Detail
//
// Shows real data for a specific protected person.
// Guardian navigates here by tapping a person card on the home screen.

struct GuardianMemberDetailView: View {
    @EnvironmentObject var coordinator: AppCoordinator
    @ObservedObject private var langManager = LanguageManager.shared
    let personId: String
    @State private var personTimeline: [TimelineEntry] = []
    /// The trip this person is recording right now (checked every 30 s while open)
    @State private var liveTripId: String?
    @State private var showLiveTrip = false
    @State private var showTripHistory = false
    @State private var showNoLiveTrip = false
    /// Wide (iPhone Duo open): the person's map on one side, everything else on the other
    @State private var wide = false
    /// The floating SOS button: under the details pane only, so the map reaches the bottom
    @Environment(\.tabBottomAccessory) private var sosAccessory

    private let ink = Color.appInk
    private let safe = Color(red: 63/255, green: 143/255, blue: 110/255)
    private let lamp = Color(red: 232/255, green: 163/255, blue: 61/255)
    private let alert = Color(red: 196/255, green: 69/255, blue: 60/255)

    private var person: ProtectedPerson? {
        coordinator.protectedPersons.first { $0.id == personId }
    }

    var body: some View {
        Group {
            if wide, let person {
                FoldSplitView {
                    mapPane(person)
                } trailing: {
                    ScrollView { infoColumn(person, showMap: false).padding(.bottom, 12) }
                        .background(Color(.systemBackground))
                        .safeAreaInset(edge: .bottom, spacing: 0) { TabAccessoryStrip(accessory: sosAccessory) }
                }
            } else {
                ScrollView {
                    if let person {
                        infoColumn(person, showMap: true)
                    } else {
                        ContentUnavailableView(
                            langManager.localized("guardian.member.not.found"),
                            systemImage: "person.slash",
                            description: Text(langManager.localized("guardian.member.may.removed"))
                        )
                    }
                }
                .background(Color(.systemBackground))
                .safeAreaInset(edge: .bottom, spacing: 0) { TabAccessoryStrip(accessory: sosAccessory) }
            }
        }
        .onGeometryChange(for: Bool.self) { $0.size.width >= 600 } action: { wide = $0 }
        .navigationTitle(langManager.localized("guardian.member.detail.title"))
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Text(langManager.localized("guardian.member.on.duty"))
                    .font(.scaled(size: 12))
                    .foregroundStyle(safe)
            }
        }
        .task(id: personId) {
            while !Task.isCancelled {
                // Only while the app is in front: no requests from the background
                if UIApplication.shared.applicationState == .active { await refreshLiveTrip() }
                // ~30 s, jittered: guardians who opened the screen together drift apart
                try? await Task.sleep(nanoseconds: PollInterval.nanoseconds(PollInterval.jittered(30)))
            }
        }
        .sheet(isPresented: $showLiveTrip) {
            if let liveTripId {
                NavigationStack {
                    TripDetailView(tripId: liveTripId)
                        .environmentObject(coordinator)
                        .toolbar {
                            ToolbarItem(placement: .topBarLeading) {
                                Button { showLiveTrip = false } label: {
                                    Label(langManager.localized("common.close"), systemImage: "xmark")
                                }
                            }
                        }
                }
            }
        }
        .sheet(isPresented: $showTripHistory) {
            TripHistoryView(targetUserId: personId, targetUserName: person?.user.displayName)
                .environmentObject(coordinator)
        }
        .alert(langManager.localized("guardian.member.liveTrack.none.title"), isPresented: $showNoLiveTrip) {
            Button(langManager.localized("trip.history.title")) { showTripHistory = true }
            Button(langManager.localized("common.ok"), role: .cancel) {}
        } message: {
            Text(String(format: langManager.localized("guardian.member.liveTrack.none.body"),
                        person?.user.displayName ?? ""))
        }
    }

    private func infoColumn(_ person: ProtectedPerson, showMap: Bool) -> some View {
        VStack(spacing: 12) {
                // Header
                VStack(spacing: 2) {
                    Text(person.user.displayName)
                        .font(.scaled(size: 20, weight: .bold))
                    Text(headerSubtitle(person))
                        .font(.scaled(size: 13))
                        .foregroundStyle(.secondary)
                }
                .padding(.top, 8)

                // Map with real location (wide: it has its own pane; the Apple Maps button stays here)
                if showMap {
                    locationMapSection(person)
                } else if let loc = person.lastKnownLocation {
                    OpenInAppleMapsButton(coordinate: CLLocationCoordinate2D(latitude: loc.latitude, longitude: loc.longitude),
                                          name: person.user.displayName)
                }

                // Phone offline / no activity / late on a shared trip, with who takes it
                MemberWatchSection(person: person)

                // Live track + trip history: big, always visible
                tripButtons(person)

                // "Are you safe?" (确认平安): answered with their safe codeword
                SafetyCheckGuardianSection(personId: personId, personName: person.user.displayName, phone: person.user.phone)

                // Automatic trips: where they last got out, if they share it
                if SafetyFeatures.autoTrips {
                    MemberAutoTripSection(personId: personId, personName: person.user.displayName)
                }

                // Status panel
                statusPanel(person)

                // Timeline
                timelineSection
                    // Again when they check in or get home (push, pull to refresh)
                    .task(id: "\(personId)-\(person.lastCheckIn?.timeIntervalSince1970 ?? 0)-\(coordinator.personStatusVersion)") {
                        MemberCardTip().invalidate(reason: .actionPerformed)
                        personTimeline = await coordinator.fetchTimeline(of: personId)
                    }

                // Emergency contacts
                NavigationLink {
                    EmergencyContactsView(
                        personName: person.user.displayName,
                        countryCode: person.user.countryCode.isEmpty ? "CN" : person.user.countryCode
                    )
                    .environmentObject(coordinator)
                } label: {
                    HStack(spacing: 8) {
                        Image(systemName: "phone.arrow.up.right.fill")
                            .font(.scaled(size: 14))
                            .foregroundStyle(.red)
                        Text(langManager.localized("guardian.member.emergency.phone"))
                            .font(.scaled(size: 13, weight: .medium))
                            .foregroundStyle(ink)
                        Spacer()
                        Image(systemName: "chevron.right")
                            .font(.scaled(size: 11))
                            .foregroundStyle(.secondary)
                    }
                    .padding(12)
                    .background(
                        RoundedRectangle(cornerRadius: 12)
                            .fill(Color.red.opacity(0.05))
                    )
                    .overlay(
                        RoundedRectangle(cornerRadius: 12)
                            .stroke(Color.red.opacity(0.15), lineWidth: 1)
                    )
                }

                // Emergency recordings (only if the person lets me hear emergency audio;
                // otherwise the list says so)
                NavigationLink {
                    EmergencyRecordingListView(personId: personId, personName: person.user.displayName)
                } label: {
                    HStack(spacing: 8) {
                        Image(systemName: "waveform")
                            .font(.scaled(size: 14))
                            .foregroundStyle(ink)
                        Text(langManager.localized("guardian.member.recordings"))
                            .font(.scaled(size: 13, weight: .medium))
                            .foregroundStyle(ink)
                        Spacer()
                        Image(systemName: "chevron.right")
                            .font(.scaled(size: 11))
                            .foregroundStyle(.secondary)
                    }
                    .padding(12)
                    .background(
                        RoundedRectangle(cornerRadius: 12)
                            .stroke(Color(.separator).opacity(0.3), lineWidth: 1)
                    )
                }
                .accessibilityIdentifier("guardian.member.recordings")

                // Action buttons
                HStack(spacing: 8) {
                    actionButton(langManager.localized("guardian.member.send.message"), icon: "message.fill") {
                        if let phone = person.user.phone,
                           let url = URL(string: "sms:\(phone)") {
                            ExternalURL.open(url)
                        }
                    }
                    actionButton(langManager.localized("guardian.member.call"), icon: "phone.fill") {
                        if let phone = person.user.phone,
                           let url = URL(string: "tel://\(phone)") {
                            ExternalURL.open(url)
                        }
                    }
                }
        }
        .padding(.horizontal, 16)
    }

    /// Wide: the person's last known place, full height
    @ViewBuilder
    private func mapPane(_ person: ProtectedPerson) -> some View {
        if let loc = person.lastKnownLocation {
            // Their WGS-84 fix where Apple Maps draws it (GCJ-02 in mainland China)
            let coord = CLLocationCoordinate2D(latitude: loc.latitude, longitude: loc.longitude).onMap
            Map(initialPosition: .region(MKCoordinateRegion(
                center: coord,
                span: MKCoordinateSpan(latitudeDelta: 0.01, longitudeDelta: 0.01)
            ))) {
                if !ExploreMode.isActive { UserAnnotation() }
                Annotation(person.user.displayName, coordinate: coord) {
                    ZStack {
                        Circle().fill(lamp.opacity(0.25)).frame(width: 36, height: 36)
                        Circle().fill(lamp).frame(width: 18, height: 18)
                            .overlay(Circle().stroke(.white, lineWidth: 2.5))
                    }
                }
            }
            .mapStyle(.standard(pointsOfInterest: .excludingAll))
            .mapControls { MapCompass(); MapScaleView() }
            // The SOS clearance margin is for scrolling pages; on a map it lifts the Apple logo
            .contentMargins(.bottom, 0, for: .scrollContent)
            .overlay(alignment: .topLeading) {
                if let addr = loc.address, !addr.isEmpty {
                    Text(addr)
                        .font(.scaled(size: 13, weight: .medium))
                        .foregroundStyle(.white)
                        .lineLimit(2)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 5)
                        .background(Color.inkSolid.opacity(0.75), in: Capsule())
                        .padding(12)
                }
            }
            .id("\(personId)-\(loc.latitude)-\(loc.longitude)")
            .clipped()
            .ignoresSafeArea(.container, edges: .bottom)
        } else {
            VStack(spacing: 6) {
                Image(systemName: "mappin.slash")
                    .font(.scaled(size: 34))
                    .foregroundStyle(.secondary)
                Text(langManager.localized("guardian.member.no.location"))
                    .font(.scaled(size: 13))
                    .foregroundStyle(.secondary)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(Color(.systemGray6))
        }
    }

    // MARK: - Trips

    private func tripButtons(_ person: ProtectedPerson) -> some View {
        let live = liveTripId != nil
        return HStack(spacing: 10) {
            Button {
                if live { showLiveTrip = true } else { showNoLiveTrip = true }
            } label: {
                tripBlock(title: langManager.localized("live.title"),
                          subtitle: langManager.localized(live ? "guardian.member.liveTrack.on" : "guardian.member.liveTrack.off"),
                          icon: "location.north.line.fill",
                          background: live ? Color(red: 214/255, green: 69/255, blue: 65/255)
                                           : Color(red: 47/255, green: 133/255, blue: 98/255),
                          pulsing: live)
            }
            .accessibilityIdentifier("member.liveTrack")
            Button {
                showTripHistory = true
            } label: {
                tripBlock(title: langManager.localized("trip.history.title"),
                          subtitle: langManager.localized("guardian.member.tripHistory.sub"),
                          icon: "clock.arrow.circlepath",
                          background: Color(red: 33/255, green: 104/255, blue: 166/255),
                          pulsing: false)
            }
            .accessibilityIdentifier("member.tripHistory")
        }
    }

    private func tripBlock(title: String, subtitle: String, icon: String, background: Color, pulsing: Bool) -> some View {
        VStack(spacing: 4) {
            HStack(spacing: 6) {
                if pulsing {
                    Circle().fill(.white).frame(width: 8, height: 8)
                }
                Image(systemName: icon)
                    .font(.scaled(size: 20, weight: .semibold))
            }
            Text(title)
                .font(.scaled(size: 16, weight: .semibold))
                .lineLimit(1)
                .minimumScaleFactor(0.8)
            Text(subtitle)
                .font(.scaled(size: 12, weight: .medium))
                .opacity(0.85)
                .lineLimit(1)
                .minimumScaleFactor(0.8)
        }
        .foregroundStyle(.white)
        .frame(maxWidth: .infinity, minHeight: 82)
        .padding(.vertical, 6)
        .background(background, in: RoundedRectangle(cornerRadius: 14))
        .contentShape(RoundedRectangle(cornerRadius: 14))
    }

    /// Asks the server whether this person is recording a trip now
    private func refreshLiveTrip() async {
        guard !coordinator.isDemo else { return }
        guard let response: TripListResponse = try? await coordinator.apiClient.get("/v1/trip/list?userId=\(personId)") else { return }
        let recording = response.trips.first { $0.status == "recording" }?.id
        await MainActor.run { liveTripId = recording }
    }

    // MARK: - Header

    private func headerSubtitle(_ person: ProtectedPerson) -> String {
        var parts: [String] = []
        if !person.user.cityName.isEmpty {
            parts.append(person.user.cityName)
        }
        let formatter = DateFormatter()
        formatter.dateFormat = "HH:mm"
        formatter.timeZone = person.user.timeZone
        parts.append(String(format: langManager.localized("guardian.member.local.time"), formatter.string(from: Date())))
        parts.append(String(format: langManager.localized("guardian.member.layers"), person.protectionLayers))
        return parts.joined(separator: " · ")
    }

    // MARK: - Location Map

    private func locationMapSection(_ person: ProtectedPerson) -> some View {
        Group {
            if let loc = person.lastKnownLocation {
                // Their WGS-84 fix where Apple Maps draws it (GCJ-02 in mainland China)
                let coord = CLLocationCoordinate2D(latitude: loc.latitude, longitude: loc.longitude).onMap
                Map(initialPosition: .region(MKCoordinateRegion(
                    center: coord,
                    span: MKCoordinateSpan(latitudeDelta: 0.01, longitudeDelta: 0.01)
                ))) {
                    // Explore Mode: MapKit draws the device's real position — hide it in the demo.
                    if !ExploreMode.isActive { UserAnnotation() }
                    Annotation(person.user.displayName, coordinate: coord) {
                        ZStack {
                            Circle().fill(lamp.opacity(0.25)).frame(width: 28, height: 28)
                            Circle().fill(lamp).frame(width: 14, height: 14)
                        }
                    }
                }
                .mapStyle(.standard(pointsOfInterest: .excludingAll))
                .frame(height: 160)
                .clipShape(RoundedRectangle(cornerRadius: 12))
                // Top-leading: the Apple Maps logo and Legal link sit bottom-leading and must stay visible.
                .overlay(alignment: .topLeading) {
                    if let addr = loc.address, !addr.isEmpty {
                        Text(addr)
                            .font(.scaled(size: 12))
                            .foregroundStyle(.white)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 3)
                            .background(Color.inkSolid.opacity(0.7))
                            .clipShape(Capsule())
                            .padding(6)
                    }
                }
                // WGS-84 like every other Apple Maps hand-off (unverified in mainland China: field test)
                OpenInAppleMapsButton(coordinate: CLLocationCoordinate2D(latitude: loc.latitude, longitude: loc.longitude),
                                      name: person.user.displayName)
            } else {
                ZStack {
                    RoundedRectangle(cornerRadius: 12)
                        .fill(Color(.systemGray6))
                        .frame(height: 160)
                    VStack(spacing: 4) {
                        Image(systemName: "mappin.slash")
                            .font(.scaled(size: 28))
                            .foregroundStyle(.secondary)
                        Text(langManager.localized("guardian.member.no.location"))
                            .font(.scaled(size: 12))
                            .foregroundStyle(.secondary)
                    }
                }
            }
        }
    }

    // MARK: - Status Panel

    private func statusPanel(_ person: ProtectedPerson) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(langManager.localized("guardian.member.now"))
                .font(.scaled(size: 12))
                .foregroundStyle(.secondary)
            statusRow(langManager.localized("guardian.member.status"), value: statusText(person.status), isOk: person.status == .normal)
            if let battery = person.batteryLevel {
                statusRow(langManager.localized("guardian.member.batteryLabel"), value: "\(Int(battery * 100))%", isOk: battery > 0.2)
            } else {
                statusRow(langManager.localized("guardian.member.batteryLabel"), value: langManager.localized("guardian.member.unknown"), isOk: false)
            }
            if let lastActivity = person.lastPhoneActivity {
                let minutes = Int(Date().timeIntervalSince(lastActivity) / 60)
                statusRow(langManager.localized("guardian.member.phone"), value: minutes < 5 ? String(format: langManager.localized("guardian.member.online.minutes"), minutes) : String(format: langManager.localized("guardian.member.active.minutes"), minutes), isOk: minutes < 30)
            } else {
                statusRow(langManager.localized("guardian.member.phone"), value: langManager.localized("guardian.member.unknown"), isOk: false)
            }
            if let checkIn = person.lastCheckIn {
                let minutes = Int(Date().timeIntervalSince(checkIn) / 60)
                let text = minutes < 60 ? String(format: langManager.localized("guardian.member.minutes.ago"), minutes) : String(format: langManager.localized("guardian.member.hours.ago"), minutes / 60)
                statusRow(langManager.localized("guardian.member.last.checkin"), value: text, isOk: !person.isOverdue)
            } else {
                statusRow(langManager.localized("guardian.member.last.checkin"), value: langManager.localized("guardian.member.never"), isOk: false)
            }
        }
        .padding(12)
        .background(
            RoundedRectangle(cornerRadius: 12)
                .stroke(Color(.separator).opacity(0.3), lineWidth: 1)
        )
    }

    private func statusText(_ status: SafetyStatus) -> String {
        switch status {
        case .normal: return langManager.localized("guardian.member.status.normal")
        case .pendingCheckIn: return langManager.localized("guardian.member.status.pending")
        case .overdue: return langManager.localized("guardian.member.status.overdue")
        case .alert: return langManager.localized("guardian.member.status.alert")
        case .unreachable: return langManager.localized("guardian.member.status.unreachable")
        }
    }

    private func statusRow(_ label: String, value: String, isOk: Bool) -> some View {
        HStack {
            Text(label).font(.scaled(size: 13))
            Spacer()
            Text(value)
                .font(.scaled(size: 12))
                .foregroundStyle(isOk ? safe : .primary)
        }
        .padding(.vertical, 2)
    }

    // MARK: - Timeline

    private var timelineSection: some View {
        // This person's own timeline — the guardian's local timeline mixes everyone
        let personEntries = personTimeline.prefix(10)

        return Group {
            if personEntries.isEmpty {
                Color.clear.frame(height: 0) // not EmptyView: .task must still run
            } else {
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(Array(personEntries)) { entry in
                        // A home arrival is worded here, in my language: the server's text isn't
                        timelineRow(time: formatTime(entry.timestamp),
                                    event: entry.isHomeArrival ? langManager.localized("homeArrival.guardian.timeline") : entry.displayText,
                                    icon: entry.isHomeArrival ? "house.fill" : nil)
                    }
                }
                .clipShape(RoundedRectangle(cornerRadius: 12))
                .overlay(
                    RoundedRectangle(cornerRadius: 12)
                        .stroke(Color(.separator).opacity(0.3), lineWidth: 1)
                )
            }
        }
    }

    private func formatTime(_ date: Date) -> String {
        let formatter = DateFormatter()
        formatter.dateFormat = "HH:mm"
        return formatter.string(from: date)
    }

    private func timelineRow(time: String, event: String, icon: String? = nil) -> some View {
        HStack {
            Text(time)
                .font(.scaled(size: 12, weight: .medium, design: .monospaced))
                .foregroundStyle(.secondary)
                .frame(width: 44, alignment: .trailing)
            if let icon {
                Image(systemName: icon)
                    .font(.scaled(size: 11))
                    .foregroundStyle(safe)
                    .accessibilityHidden(true)
            }
            Text(event)
                .font(.scaled(size: 12.5))
            Spacer()
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 9)
        .overlay(
            Rectangle()
                .fill(Color(.separator).opacity(0.2))
                .frame(height: 1),
            alignment: .bottom
        )
    }

    private func actionButton(_ title: String, icon: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 6) {
                Image(systemName: icon)
                    .font(.scaled(size: 12))
                Text(title)
            }
            .font(.scaled(size: 14, weight: .medium))
            .foregroundStyle(ink)
            .frame(maxWidth: .infinity)
            .padding(.vertical, 12)
            .background(
                RoundedRectangle(cornerRadius: 10)
                    .stroke(ink.opacity(0.2), lineWidth: 1)
            )
        }
    }
}
