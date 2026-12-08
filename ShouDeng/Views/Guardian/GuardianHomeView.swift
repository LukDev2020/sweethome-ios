import SwiftUI
import TipKit
import MapKit

// MARK: - Screen B1: Guardian Home
//
// Design from shoudeng-full-design.html:
//   - Globe showing family locations (placeholder)
//   - World clocks row (me, the people I look after, cities I added — tap to choose)
//   - "Needs attention" section with warning cards
//   - "All normal" section with status cards
//   - "Add protected person" button

struct GuardianHomeView: View {
    @EnvironmentObject var coordinator: AppCoordinator
    @ObservedObject private var lang = LanguageManager.shared
    @State private var showFamilyMap = false
    @State private var mapFocusId: String?
    /// Person cards push explicitly (a NavigationLink with a context menu and tip
    /// in this scroll view often ignored taps on iOS 27)
    @State private var navPath = NavigationPath()
    /// GuardianTabView's tab (Home is 0)
    @AppStorage("guardian_selected_tab") private var selectedTab = 0
    @State private var showInviteSheet = false
    /// The "Protecting N" pill: everyone I protect, who else guards them, and adding someone
    @State private var showFamilySheet = false
    /// Chosen in the family sheet: opened once the sheet has gone
    @State private var familySheetNext: FamilySheetNext?
    @State private var showMedicalCard = false
    @State private var showEmergencyText = false
    @State private var showConsulate = false
    @State private var showOrgDashboard = false
    @State private var showInsuranceReport = false
    @State private var showTripHistory = false
    @State private var tripHistoryUserId: String?
    @State private var tripHistoryUserName: String?
    @Environment(\.horizontalSizeClass) private var sizeClass
    /// The SOS button from the tab container: along the bottom on one phone screen,
    /// under the people pane only on an open iPhone Duo (the map runs to the bottom)
    @Environment(\.tabBottomAccessory) private var sosAccessory

    private let ink = Color.appInk
    private let inkDeep = Color(red: 8/255, green: 15/255, blue: 27/255)
    private let lamp = Color(red: 232/255, green: 163/255, blue: 61/255)
    private let safe = Color(red: 63/255, green: 143/255, blue: 110/255)
    private let alert = Color(red: 196/255, green: 69/255, blue: 60/255)
    private let pro = Color(red: 107/255, green: 92/255, blue: 165/255)
    private let creamBg = Color.paper(254, 252, 247)
    private let offWhiteBg = Color.paper(251, 248, 241, elevated: true)
    private let paneBorder = Color(red: 1/255, green: 69/255, blue: 129/255).opacity(0.13)

    var body: some View {
        NavigationStack(path: $navPath) {
            Group {
                if sizeClass == .regular {
                    duoPaneLayout
                } else {
                    compactLayout
                }
            }
            .toolbar(sizeClass == .regular ? .hidden : .visible, for: .navigationBar)
            .navigationTitle(lang.localized("nav.title"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbarBackground(pro.opacity(0.06), for: .navigationBar)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    // Name and place when they fit, else fewer parts — never an
                    // empty-looking bar with just the avatar and the eye
                    // Fixed size, so the bar keeps it (it dropped the name and place in
                    // English and French); the place goes at the largest text sizes
                    toolbarIdentity(name: true, place: FontScaleManager.shared.scale < 1.5)
                }
                ToolbarItem(placement: .topBarTrailing) {
                    TutorialHelpButton(role: .guardian, tint: pro)
                }
                ToolbarItem(placement: .topBarTrailing) {
                    // Tappable: the family page (who I protect, their guardians, add someone)
                    Button { showFamilySheet = true } label: {
                        // "Guarding 2 people" is also the globe's title just below: here
                        // the icon and the number are enough, which leaves the bar room
                        // for my name and place (English and French lost them)
                        HStack(spacing: 4) {
                            Image(systemName: coordinator.protectedPersons.isEmpty ? "person.badge.plus" : "person.2.fill")
                                .font(.scaled(size: 11))
                            Text(coordinator.protectedPersons.isEmpty
                                 ? lang.localized("guardian.home.add.person")
                                 : "\(coordinator.protectedPersons.count)")
                                .font(.scaled(size: 12, weight: .medium))
                                .lineLimit(1)
                            Image(systemName: "chevron.right")
                                .font(.scaled(size: 9, weight: .semibold))
                        }
                        .foregroundStyle(safe)
                        .accessibilityElement(children: .ignore)
                        .accessibilityLabel(coordinator.protectedPersons.isEmpty
                                            ? lang.localized("guardian.home.add.person")
                                            : lang.localized("guardian.home.guarding.count", count: coordinator.protectedPersons.count))
                    }
                    .accessibilityHint(lang.localized("guardian.family.title"))
                    .accessibilityIdentifier("guardian.familyPill")
                }
            }
            .navigationDestination(for: String.self) { personId in
                Group {
                    if coordinator.guardianSOS[personId] != nil {
                        GuardianAlertResponseView(personId: personId)
                            .safeAreaInset(edge: .bottom, spacing: 0) { TabAccessoryStrip(accessory: sosAccessory) }
                    } else {
                        // Places the SOS strip itself: under its details pane only when wide
                        GuardianMemberDetailView(personId: personId)
                    }
                }
                // Back on the home screen the map shows that person. (A tap gesture on
                // the card did this, but it swallowed the card's own tap on iOS 27,
                // so the detail page never opened.)
                .onAppear { withAnimation { mapFocusId = personId } }
            }
            .sheet(isPresented: $showInviteSheet) {
                InviteGuardianView()
                    .environmentObject(coordinator)
            }
            .sheet(isPresented: $showFamilySheet, onDismiss: {
                // One sheet at a time: open what was chosen once this one is gone
                switch familySheetNext {
                case .person(let id): navPath.append(id)
                case .invite: showInviteSheet = true
                case .joinWithCode: coordinator.showInviteAccept = true
                case nil: break
                }
                familySheetNext = nil
            }) {
                GuardianFamilySheet(statusDetail: statusDetail) { next in
                    familySheetNext = next
                    showFamilySheet = false
                }
                .environmentObject(coordinator)
            }
            .sheet(isPresented: $showMedicalCard) {
                MedicalCardView()
                    .environmentObject(coordinator)
            }
            .sheet(isPresented: $showEmergencyText) {
                EmergencyTextCardView()
                    .environmentObject(coordinator)
            }
            .sheet(isPresented: $showConsulate) {
                ConsulateView()
                    .environmentObject(coordinator)
            }
            .sheet(isPresented: $showOrgDashboard) {
                OrgDashboardView()
                    .environmentObject(coordinator)
            }
            .sheet(isPresented: $showInsuranceReport) {
                ClaimMaterialsView()
                    .environmentObject(coordinator)
            }
            .sheet(isPresented: $showTripHistory) {
                TripHistoryView(targetUserId: tripHistoryUserId, targetUserName: tripHistoryUserName)
                    .environmentObject(coordinator)
            }
            .task {
                CheckInReminder.cancel()   // only the protected person gets it
                coordinator.locationManager.requestSingleLocation()
                await coordinator.fetchProtectedPersons()
                await coordinator.fetchFamilyPosts()
            }
            // Pull down for the latest place, battery and status of everyone
            .refreshable {
                await coordinator.fetchProtectedPersons(force: true)
            }
            // A "got home" push was opened: straight to that person's page. The tab is
            // set here too: GuardianTabView may not see the id before it's cleared.
            .onChange(of: coordinator.pendingPersonDetailId, initial: true) { _, id in
                guard let id else { return }
                selectedTab = 0
                navPath = NavigationPath([id])
                coordinator.pendingPersonDetailId = nil
            }
        }
    }

    // MARK: - Compact Layout (Standard Phones)

    private var compactLayout: some View {
        ScrollView {
            VStack(spacing: 0) {
                // Overseas edition in mainland China: maps and alerts may not work
                ChinaTravelNotice(location: coordinator.locationService)
                    .padding(.horizontal, 16)
                    .padding(.top, 8)
                // Embassy safety advisory for the country I'm in (nothing when none)
                TravelAdvisoryBanner()
                    .padding(.horizontal, 16)
                    .padding(.top, 8)
                // How to use: always on Home so guides can be watched again
                TutorialHelpButton(role: .guardian, style: .card, tint: pro)
                    .padding(.horizontal, 16)
                    .padding(.top, 8)
                globeSection
                worldClocks
                    .coachMark(CoachAnchor.clocks)
                    .padding(.top, 4)
                locationCard
                    .padding(.top, 10)
                needsAttentionSection
                allNormalSection
                hotlineSection
                guardianQuickActions
                    .padding(.horizontal, 16)
                    .padding(.top, 12)
                addPersonButton
                    .padding(.horizontal, 16)
                    .padding(.top, 10)
                footerNote
                    .padding(.horizontal, 16)
                    .padding(.top, 11)
                    .padding(.bottom, 24)
            }
        }
        .background(Color(.systemBackground))
        .safeAreaInset(edge: .bottom, spacing: 0) { TabAccessoryStrip(accessory: sosAccessory) }
    }

    // MARK: - Duo Pane Layout (Inner Screen)

    /// Open iPhone Duo: the family map (search, nearby places, trails, routes) fills one
    /// side of the fold; the people I look after and what I can do on the other
    private var duoPaneLayout: some View {
        FoldSplitView(dividerColor: paneBorder) {
            duoMapPane
        } trailing: {
            ScrollView {
                VStack(spacing: 0) {
                    duoHeader
                    ChinaTravelNotice(location: coordinator.locationService)
                        .padding(.horizontal, 16)
                        .padding(.top, 8)
                    TravelAdvisoryBanner()
                        .padding(.horizontal, 16)
                        .padding(.top, 8)
                    needsAttentionSection
                    allNormalSection
                    hotlineSection
                    guardianQuickActions
                        .padding(.horizontal, 16)
                        .padding(.top, 12)
                    addPersonButton
                        .padding(.horizontal, 16)
                        .padding(.top, 10)
                    worldClocks
                        .coachMark(CoachAnchor.clocks)
                        .padding(.top, 12)
                    TutorialHelpButton(role: .guardian, style: .card, tint: pro)
                        .padding(.horizontal, 16)
                        .padding(.top, 12)
                    footerNote
                        .padding(.horizontal, 16)
                        .padding(.top, 11)
                        .padding(.bottom, 24)
                }
            }
            .background(offWhiteBg)
            .safeAreaInset(edge: .bottom, spacing: 0) { TabAccessoryStrip(accessory: sosAccessory) }
        }
    }

    /// The family map as a pane: me + everyone I look after
    private var duoMapPane: some View {
        let (pins, _, _) = familyMapPins
        return FullScreenMapView(pins: pins, label: lang.localized("guardian.home.family.location"),
                                 focusedPinId: $mapFocusId, locationService: coordinator.locationService,
                                 embedded: true)
            // The tab's SOS clearance (120 pt) is for the other pane: here it lifted
            // Apple's logo and the person chips off the bottom
            .contentMargins(.bottom, 0, for: .scrollContent)
            .clipped()
            .ignoresSafeArea(.container, edges: .bottom)
    }

    /// Who I am, where, how many I look after (opens the family page), help
    private var duoHeader: some View {
        HStack(spacing: 6) {
            AvatarView(user: coordinator.currentUser, size: 26)
            if let name = coordinator.currentUser?.displayName, !name.isEmpty {
                Text(name)
                    .font(.scaled(size: 13, weight: .medium))
                    .foregroundStyle(ink)
            }
            Text("·")
                .font(.scaled(size: 11))
                .foregroundStyle(pro.opacity(0.4))
            Text(toolbarLocation)
                .font(.scaled(size: 12))
                .foregroundStyle(ink.opacity(0.55))
            Spacer()
            Button { showFamilySheet = true } label: {
                HStack(spacing: 4) {
                    Image(systemName: coordinator.protectedPersons.isEmpty ? "person.badge.plus" : "person.2.fill")
                        .font(.scaled(size: 11))
                    Text(coordinator.protectedPersons.isEmpty
                         ? lang.localized("guardian.home.add.person")
                         : lang.localized("guardian.home.guarding.count", count: coordinator.protectedPersons.count))
                        .font(.scaled(size: 12, weight: .medium))
                    Image(systemName: "chevron.right")
                        .font(.scaled(size: 9, weight: .semibold))
                }
                .foregroundStyle(safe)
                .padding(.horizontal, 10)
                .padding(.vertical, 5)
                .background(safe.opacity(0.1))
                .clipShape(Capsule())
            }
            .accessibilityHint(lang.localized("guardian.family.title"))
            TutorialHelpButton(role: .guardian, tint: pro)
        }
        .padding(.horizontal, 16)
        .padding(.top, 12)
    }

    // MARK: - Shared Inline Sections

    private var hotlineSection: some View {
        Group {
            if let hotline = coordinator.selectedHotline {
                HotlineCardView(
                    hotline: hotline,
                    onTapChange: { showConsulate = true },
                    onRemove: { coordinator.removeSelectedHotline() }
                )
                .padding(.horizontal, 16)
                .padding(.top, 12)
            }
        }
    }

    private var addPersonButton: some View {
        let maxProtected = coordinator.storeKitManager.maxProtected
        let currentCount = coordinator.protectedPersons.count
        let atLimit = maxProtected >= 0 && currentCount >= maxProtected

        return Group {
            if atLimit {
                VStack(spacing: 6) {
                    Text(String(format: lang.localized("guardian.home.at.limit"), currentCount, maxProtected))
                        .font(.scaled(size: 12))
                        .foregroundStyle(.secondary)
                    NavigationLink {
                        GuardianPlanBillingView()
                            .environmentObject(coordinator)
                            .safeAreaInset(edge: .bottom, spacing: 0) { TabAccessoryStrip(accessory: sosAccessory) }
                    } label: {
                        Text(lang.localized("guardian.home.upgrade.plan"))
                            .font(.scaled(size: 13, weight: .medium))
                            .foregroundStyle(pro)
                    }
                }
                .frame(maxWidth: .infinity)
                .padding(.vertical, 11)
                .background(
                    RoundedRectangle(cornerRadius: 12)
                        .strokeBorder(style: StrokeStyle(lineWidth: 1, dash: [5, 3]))
                        .foregroundStyle(pro.opacity(0.28))
                )
            } else {
                Button { showInviteSheet = true } label: {
                    Text(lang.localized("guardian.home.add.person"))
                        .font(.scaled(size: 13))
                        .foregroundStyle(ink.opacity(0.6))
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 11)
                        .background(
                            RoundedRectangle(cornerRadius: 12)
                                .strokeBorder(style: StrokeStyle(lineWidth: 1, dash: [5, 3]))
                                .foregroundStyle(ink.opacity(0.28))
                        )
                }
            }
        }
    }

    private var footerNote: some View {
        VStack(spacing: 0) {
            Divider()
            Text(lang.localized("guardian.home.footer.note"))
                .font(.scaled(size: 12))
                .foregroundStyle(ink.opacity(0.55))
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.top, 11)
        }
    }

    private var toolbarLocation: String {
        if let user = coordinator.currentUser {
            let formatter = DateFormatter()
            formatter.dateFormat = "HH:mm"
            formatter.timeZone = user.timeZone
            let time = formatter.string(from: Date())
            return user.cityName.isEmpty ? time : "\(user.cityName) \(time)"
        }
        return ""
    }

    // MARK: - Top bar

    /// Avatar, name, eye, place (each text at most 110 pt, then "…")
    private func toolbarIdentity(name showName: Bool, place showPlace: Bool) -> some View {
        HStack(spacing: 5) {
            AvatarView(user: coordinator.currentUser, size: 22)
            if showName, let name = coordinator.currentUser?.displayName, !name.isEmpty {
                Text(name)
                    .font(.scaled(size: 12, weight: .medium))
                    .foregroundStyle(ink)
                    .lineLimit(1)
                    .frame(maxWidth: 110, alignment: .leading)
            }
            if showPlace, !toolbarLocation.isEmpty {
                Text("·")
                    .font(.scaled(size: 11))
                    .foregroundStyle(pro.opacity(0.4))
                    .accessibilityHidden(true)
                Image(systemName: "eye.fill")
                    .font(.scaled(size: 8))
                    .foregroundStyle(pro)
                    .accessibilityHidden(true)
                Text(toolbarLocation)
                    .font(.scaled(size: 12))
                    .foregroundStyle(ink.opacity(0.55))
                    .lineLimit(1)
                    .frame(maxWidth: 110, alignment: .leading)
            }
        }
        .fixedSize()
    }

    // MARK: - Globe Section

    private var globeSection: some View {
        let dynamicPins: [GlobeMapView.Pin]
        let dynamicLinks: [GlobeMapView.Link]
        let familyText: String
        let subtitleText: String

        if !coordinator.protectedPersons.isEmpty {
            var p: [GlobeMapView.Pin] = []
            // Me (guardian)
            let myCity = coordinator.currentUser?.cityName ?? ""
            let myCountry = coordinator.currentUser?.countryCode ?? ""
            let myLocParts = [myCity, Self.countryName(myCountry)].filter { !$0.isEmpty }
            let youText = lang.localized("guardian.home.you")
            let myLabel = myLocParts.isEmpty ? youText : "\(youText) · \(myLocParts.joined(separator: ", "))"
            let myCoord: CLLocationCoordinate2D = {
                if let live = coordinator.locationService.currentLocation {
                    return live
                }
                if let loc = coordinator.locationManager.lastReportedLocation {
                    return loc.coordinate
                }
                return Self.coordForCity(myCity)
            }()
            p.append(.init(label: myLabel, latitude: myCoord.latitude, longitude: myCoord.longitude, color: safe, isMe: true))
            // Protected persons — prefer real coords from backend
            for person in coordinator.protectedPersons {
                let lat: Double
                let lng: Double
                if let loc = person.lastKnownLocation {
                    lat = loc.latitude; lng = loc.longitude
                } else if let memberLoc = coordinator.locationService.memberLocations[person.user.id] {
                    lat = memberLoc.coordinate.latitude; lng = memberLoc.coordinate.longitude
                } else {
                    let c = Self.coordForCity(person.user.cityName)
                    lat = c.latitude; lng = c.longitude
                }
                let label = person.user.cityName.isEmpty ? person.user.displayName : "\(person.user.displayName) · \(person.user.cityName)"
                p.append(.init(label: label, latitude: lat, longitude: lng, color: lamp, isMe: false))
            }
            dynamicPins = p
            var lnks: [GlobeMapView.Link] = []
            let protectedCount = coordinator.protectedPersons.count
            for i in 1...protectedCount { lnks.append(.init(from: 0, to: i)) }
            dynamicLinks = lnks

            var cities = [String]()
            if let c = coordinator.currentUser?.cityName, !c.isEmpty { cities.append(c) }
            for person in coordinator.protectedPersons { if !person.user.cityName.isEmpty && !cities.contains(person.user.cityName) { cities.append(person.user.cityName) } }
            let totalFamily = coordinator.protectedPersons.count
            familyText = lang.localized("guardian.home.guarding.count", count: totalFamily)
            subtitleText = cities.isEmpty
                ? lang.localized("guardian.home.guarding")
                : cities.prefix(3).joined(separator: " · ")
        } else {
            // No protected persons yet — show just me
            var p: [GlobeMapView.Pin] = []
            let myCity = coordinator.currentUser?.cityName ?? ""
            let myCountry = coordinator.currentUser?.countryCode ?? ""
            let myLocStr = [myCity, Self.countryName(myCountry)].filter { !$0.isEmpty }.joined(separator: ", ")
            let youText2 = lang.localized("guardian.home.you")
            let myLabel = myLocStr.isEmpty ? youText2 : "\(youText2) · \(myLocStr)"
            let myCoord: CLLocationCoordinate2D = {
                if let live = coordinator.locationService.currentLocation {
                    return live
                }
                if let loc = coordinator.locationManager.lastReportedLocation {
                    return loc.coordinate
                }
                return Self.coordForCity(myCity)
            }()
            p.append(.init(label: myLabel, latitude: myCoord.latitude, longitude: myCoord.longitude, color: safe, isMe: true))
            dynamicPins = p
            dynamicLinks = []
            familyText = lang.localized("guardian.home.guardian.role")
            subtitleText = lang.localized("guardian.home.invite.family")
        }

        return ZStack {
            RoundedRectangle(cornerRadius: 16)
                .fill(inkDeep)

            GlobeMapView(
                pins: dynamicPins,
                links: dynamicLinks,
                initialLongitude: 60,
                onExpand: { showFamilyMap = true }
            )

            VStack {
                HStack {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(familyText)
                            .font(.scaled(size: 14, weight: .semibold, design: .serif))
                            .foregroundStyle(lamp)
                            .fixedSize(horizontal: false, vertical: true)
                        Text(subtitleText)
                            .font(.scaled(size: 12))
                            .foregroundStyle(.white.opacity(0.6))
                            .lineLimit(2)
                    }
                    Spacer(minLength: 0)
                    // Keeps the title clear of the globe's "Open map" button (large text
                    // ran it underneath); the title wraps instead
                    GlobeMapView.expandButtonSpace
                }
                .padding(.horizontal, 12)
                .padding(.top, 10)

                Spacer()

                HStack(spacing: 11) {
                    // Right-aligned: Apple's logo and Legal link sit bottom-left and must stay visible
                    Spacer()
                    legendDot(color: lamp, label: lang.localized("home.persons"))
                    legendDot(color: safe, label: lang.localized("guardian.home.me"))
                }
                .padding(.trailing, 12)
                .padding(.bottom, 8)
                .allowsHitTesting(false)
            }
        }
        .clipShape(RoundedRectangle(cornerRadius: 16))
        .frame(height: 320)
        .fullScreenCover(isPresented: $showFamilyMap) {
            FullScreenMapView(pins: familyMapPins.pins, label: lang.localized("guardian.home.family.location"),
                              focusedPinId: .constant(nil), locationService: coordinator.locationService)
        }
        .padding(.horizontal, 16)
        .padding(.top, 8)
    }

    private static func coordForCity(_ city: String) -> CLLocationCoordinate2D {
        switch city {
        case "多伦多", "Toronto": return CLLocationCoordinate2D(latitude: 43.65, longitude: -79.38)
        case "上海", "Shanghai": return CLLocationCoordinate2D(latitude: 31.23, longitude: 121.47)
        case "悉尼", "Sydney": return CLLocationCoordinate2D(latitude: -33.87, longitude: 151.21)
        case "伦敦", "London": return CLLocationCoordinate2D(latitude: 51.50, longitude: -0.12)
        case "基辅", "Kyiv": return CLLocationCoordinate2D(latitude: 50.45, longitude: 30.52)
        case "北京", "Beijing": return CLLocationCoordinate2D(latitude: 39.90, longitude: 116.40)
        case "东京", "Tokyo": return CLLocationCoordinate2D(latitude: 35.68, longitude: 139.69)
        case "温哥华", "Vancouver": return CLLocationCoordinate2D(latitude: 49.28, longitude: -123.12)
        case "蒙特利尔", "Montreal": return CLLocationCoordinate2D(latitude: 45.50, longitude: -73.57)
        case "纽约", "New York": return CLLocationCoordinate2D(latitude: 40.71, longitude: -74.01)
        case "巴黎", "Paris": return CLLocationCoordinate2D(latitude: 48.86, longitude: 2.35)
        case "首尔", "Seoul": return CLLocationCoordinate2D(latitude: 37.57, longitude: 126.98)
        case "新加坡", "Singapore": return CLLocationCoordinate2D(latitude: 1.35, longitude: 103.82)
        case "香港", "Hong Kong": return CLLocationCoordinate2D(latitude: 22.32, longitude: 114.17)
        case "台北", "Taipei": return CLLocationCoordinate2D(latitude: 25.03, longitude: 121.57)
        case "广州", "Guangzhou": return CLLocationCoordinate2D(latitude: 23.13, longitude: 113.26)
        case "深圳", "Shenzhen": return CLLocationCoordinate2D(latitude: 22.54, longitude: 114.06)
        default: return CLLocationCoordinate2D(latitude: 40.0, longitude: -74.0)
        }
    }

    private static func countryName(_ code: String) -> String {
        code.isEmpty ? "" : RegionalEmergencyInfo.regionName(code)
    }

    private func legendDot(color: Color, label: String) -> some View {
        HStack(spacing: 4) {
            Circle().fill(color).frame(width: 6, height: 6)
            Text(label)
                .font(.scaled(size: 11))
                .foregroundStyle(.white.opacity(0.55))
        }
    }

    // MARK: - World Clocks

    /// Me, the people I look after, cities I added; tap to choose (WorldClockRow.swift)
    private var worldClocks: some View {
        let me = coordinator.currentUser.map {
            WorldClockEntry(id: "me", title: $0.cityName.isEmpty ? lang.localized("guardian.home.me") : $0.cityName,
                            timeZone: $0.timeZone, isMe: true)
        }
        let family = coordinator.protectedPersons.map {
            WorldClockEntry(id: $0.user.id, title: $0.user.cityName.isEmpty ? $0.user.displayName : $0.user.cityName,
                            timeZone: $0.user.timeZone, isMe: false, person: $0.user.displayName)
        }
        return WorldClockRow(me: me, family: family, meNote: lang.localized("nav.you.are.here"),
                             ink: ink, lamp: lamp)   // Color.appInk: readable in dark mode
    }

    // MARK: - Location Card

    /// Me + family, for the location card and the full-screen map
    private var familyMapPins: (pins: [LocationPin], myCoord: CLLocationCoordinate2D, deviceLocation: CLLocation?) {
        // Guardian's own location (use best available for fresher timestamp)
        let deviceLocation = coordinator.locationManager.bestAvailableLocation
        let myCoord: CLLocationCoordinate2D = {
            if let loc = deviceLocation {
                return loc.coordinate
            }
            if let user = coordinator.currentUser, !user.cityName.isEmpty {
                return Self.coordForCity(user.cityName)
            }
            return CLLocationCoordinate2D(latitude: 39.9, longitude: 116.4)
        }()

        var pins: [LocationPin] = [
            LocationPin(id: "me", name: lang.localized("guardian.home.me"), coordinate: myCoord, color: safe, isMe: true, role: .me)
        ]

        // Protected persons' locations
        for person in coordinator.protectedPersons {
            if let loc = person.lastKnownLocation {
                pins.append(LocationPin(
                    id: person.id,
                    name: person.user.displayName,
                    coordinate: CLLocationCoordinate2D(latitude: loc.latitude, longitude: loc.longitude),
                    color: person.status == .alert ? alert : lamp,
                    role: .protected_
                ))
            }
        }

        return (pins, myCoord, deviceLocation)
    }

    private var locationCard: some View {
        let (pins, myCoord, deviceLocation) = familyMapPins
        return LocationCardView(
            pins: pins,
            centerCoordinate: myCoord,
            lastUpdateMinutes: deviceLocation != nil ? Int(Date().timeIntervalSince(deviceLocation!.timestamp) / 60) : nil,
            label: lang.localized("guardian.home.family.location"),
            focusedPinId: $mapFocusId,
            locationService: coordinator.locationService
        )
    }

    // MARK: - Needs Attention

    /// The card that carries the "tap a card" tip: the first one on screen.
    private var firstCardPersonId: String? {
        let warning = coordinator.protectedPersons.filter { $0.isOverdue || $0.status == .overdue || $0.status == .alert }
        return warning.first?.id ?? coordinator.protectedPersons.first?.id
    }

    private var needsAttentionSection: some View {
        let warningPersons = coordinator.protectedPersons.filter { $0.isOverdue || $0.status == .overdue || $0.status == .alert }

        return Group {
            if !warningPersons.isEmpty {
                VStack(alignment: .leading, spacing: 7) {
                    Text(lang.localized("guardian.home.needs.attention"))
                        .font(.scaled(size: 12))
                        .foregroundStyle(Color(red: 18/255, green: 32/255, blue: 58/255).opacity(0.45))
                        .padding(.horizontal, 18)
                        .padding(.top, 12)

                    ForEach(warningPersons) { person in
                        Button { navPath.append(person.id) } label: {
                            protectedPersonCard(
                                initial: person.user.avatarInitial, name: person.user.displayName,
                                tag: person.status == .alert ? lang.localized("guardian.home.sos.active") : lang.localized("guardian.home.missed.checkin"),
                                tagColor: person.status == .alert ? alert : Color(red: 138/255, green: 100/255, blue: 40/255),
                                tagBg: person.status == .alert ? alert : lamp,
                                detail: "\(person.user.cityName) · \(statusDetail(person))",
                                layers: person.protectionLayers, isWarning: true,
                                avatarPath: person.user.avatarLocalPath
                            )
                        }
                        .coachMark(person.id == warningPersons.first(where: { $0.status == .alert })?.id ? CoachAnchor.alertPerson : "guardian.person.\(person.id)")
                        .appTip(person.id == firstCardPersonId ? AppTips.available(MemberCardTip()) : nil, arrowEdge: .bottom)
                        .buttonStyle(.plain)
                        .contextMenu {
                            Button {
                                tripHistoryUserId = person.id
                                tripHistoryUserName = person.user.displayName
                                showTripHistory = true
                            } label: {
                                Label(lang.localized("trip.history.title"), systemImage: "map")
                            }
                        }
                    }
                }
            }
        }
    }

    // MARK: - Guardian Quick Actions

    private var guardianQuickActions: some View {
        VStack(spacing: 8) {
            HStack(spacing: 8) {
                gQuickButton(icon: "staroflife.fill", label: lang.localized("guardian.home.medical.card"), color: alert) { showMedicalCard = true }
                gQuickButton(icon: "text.bubble.fill", label: lang.localized("guardian.home.emergency.text"), color: alert) { showEmergencyText = true }
                gQuickButton(icon: "building.columns.fill", label: lang.localized("guardian.home.consulate"), color: pro) { showConsulate = true }
            }
            HStack(spacing: 8) {
                gQuickButton(icon: "building.2.fill", label: lang.localized("guardian.home.org.dashboard"), color: safe) { showOrgDashboard = true }
                gQuickButton(icon: "doc.text.magnifyingglass", label: lang.localized("guardian.home.claim.materials"), color: safe) { showInsuranceReport = true }
                    .coachMark(CoachAnchor.claims)
                Color.clear.frame(maxWidth: .infinity, maxHeight: 1) // spacer
            }
        }
    }

    private func gQuickButton(icon: String, label: String, color: Color, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            VStack(spacing: 5) {
                Image(systemName: icon)
                    .font(.scaled(size: 16))
                    .foregroundStyle(color)
                Text(label)
                    .font(.scaled(size: 12))
                    .foregroundStyle(ink.opacity(0.7))
            }
            .frame(maxWidth: .infinity)
            .padding(.vertical, 10)
            .background(color.opacity(0.06))
            .clipShape(RoundedRectangle(cornerRadius: 10))
        }
        .buttonStyle(.plain)
    }

    // MARK: - All Normal

    private var allNormalSection: some View {
        let normalPersons = coordinator.protectedPersons.filter { !$0.isOverdue && $0.status != .overdue && $0.status != .alert }

        return Group {
            if !normalPersons.isEmpty {
                VStack(alignment: .leading, spacing: 7) {
                    Text(lang.localized("guardian.home.all.normal"))
                        .font(.scaled(size: 12))
                        .foregroundStyle(Color(red: 18/255, green: 32/255, blue: 58/255).opacity(0.45))
                        .padding(.horizontal, 18)
                        .padding(.top, 12)

                    ForEach(normalPersons) { person in
                        Button { navPath.append(person.id) } label: {
                            protectedPersonCard(
                                initial: person.user.avatarInitial, name: person.user.displayName,
                                tag: nil, tagColor: nil,
                                detail: "\(person.user.cityName) · \(statusDetail(person))",
                                layers: person.protectionLayers,
                                avatarPath: person.user.avatarLocalPath
                            )
                        }
                        .coachMark(person.id == normalPersons.first?.id ? CoachAnchor.firstPerson : "guardian.person.\(person.id)")
                        .appTip(person.id == firstCardPersonId ? AppTips.available(MemberCardTip()) : nil, arrowEdge: .bottom)
                        .buttonStyle(.plain)
                        .contextMenu {
                            Button {
                                tripHistoryUserId = person.id
                                tripHistoryUserName = person.user.displayName
                                showTripHistory = true
                            } label: {
                                Label(lang.localized("trip.history.title"), systemImage: "map")
                            }
                        }
                    }
                }
            } else if coordinator.protectedPersons.isEmpty {
                // Empty state — no protected persons linked yet
                VStack(spacing: 12) {
                    Image(systemName: "shield.slash")
                        .font(.scaled(size: 28))
                        .foregroundStyle(ink.opacity(0.25))
                    Text(lang.localized("guardian.home.no.protected"))
                        .font(.scaled(size: 14, weight: .medium))
                        .foregroundStyle(ink.opacity(0.6))
                    Text(lang.localized("guardian.home.invite.description"))
                        .font(.scaled(size: 13))
                        .foregroundStyle(.secondary)
                        .multilineTextAlignment(.center)
                        .padding(.horizontal, 24)
                }
                .frame(maxWidth: .infinity)
                .padding(.vertical, 32)
                .padding(.horizontal, 16)
            }
        }
    }

    private func localTime(_ tz: TimeZone) -> String {
        let formatter = DateFormatter()
        formatter.dateFormat = "HH:mm"
        formatter.timeZone = tz
        return formatter.string(from: Date())
    }

    private func timeOfDay(_ tz: TimeZone) -> String {
        var cal = Calendar.current
        cal.timeZone = tz
        let hour = cal.component(.hour, from: Date())
        if hour >= 6 && hour < 9 { return lang.localized("guardian.home.time.dawn") }
        if hour >= 9 && hour < 12 { return lang.localized("guardian.home.time.morning") }
        if hour >= 12 && hour < 14 { return lang.localized("guardian.home.time.noon") }
        if hour >= 14 && hour < 18 { return lang.localized("guardian.home.time.afternoon") }
        if hour >= 18 && hour < 22 { return lang.localized("guardian.home.time.evening") }
        return lang.localized("guardian.home.time.night")
    }

    private func statusDetail(_ person: ProtectedPerson) -> String {
        if let checkIn = person.lastCheckIn {
            let minutes = Int(Date().timeIntervalSince(checkIn) / 60)
            if minutes < 60 {
                return String(format: lang.localized("guardian.home.checkin.minutes"), minutes)
            } else {
                return String(format: lang.localized("guardian.home.checkin.hours"), minutes / 60)
            }
        }
        return lang.localized("guardian.home.no.checkin")
    }

    // MARK: - Protected Person Card

    private func protectedPersonCard(
        initial: String, name: String,
        tag: String?, tagColor: Color?,
        tagBg: Color? = nil,
        detail: String, layers: Int,
        isWarning: Bool = false, isDimmed: Bool = false,
        avatarPath: String? = nil
    ) -> some View {
        HStack(spacing: 10) {
            // Avatar
            AvatarView(user: nil, size: 34, initial: initial, avatarPath: avatarPath)
                .opacity(isDimmed ? 0.5 : 1.0)

            // Body
            VStack(alignment: .leading, spacing: 1) {
                HStack(spacing: 5) {
                    Text(name)
                        .font(.scaled(size: 13.5, weight: .medium))
                    if let tag, let tagColor {
                        Text(tag)
                            .font(.scaled(size: 11))
                            .padding(.horizontal, 7)
                            .padding(.vertical, 2)
                            .background((tagBg ?? tagColor).opacity(tagBg != nil ? 0.22 : 0.14))
                            .foregroundStyle(tagColor)
                            .clipShape(Capsule())
                    }
                }
                Text(detail)
                    .font(.scaled(size: 12))
                    .foregroundStyle(Color(red: 18/255, green: 32/255, blue: 58/255).opacity(0.58))
                    .lineLimit(1)
            }

            Spacer()

            // Protection layers
            VStack(spacing: 1) {
                // One line: "3 layers of protection" already says it
                Text(String(format: lang.localized("guardian.home.layers.count"), layers))
                    .font(.scaled(size: 13, weight: .semibold, design: .serif))
                    .foregroundStyle(ink)
            }
        }
        .padding(.horizontal, 11)
        .padding(.vertical, 10)
        .background(
            RoundedRectangle(cornerRadius: 12)
                .fill(isWarning ? lamp.opacity(0.08) : Color.clear)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 12)
                .stroke(isWarning ? lamp.opacity(0.55) : Color(red: 18/255, green: 32/255, blue: 58/255).opacity(0.13), lineWidth: 1)
        )
        .padding(.horizontal, 16)
    }
}

// MARK: - Family sheet (the "Protecting N" pill)

enum FamilySheetNext: Equatable {
    case person(String)
    case invite
    case joinWithCode
}

/// Everyone this guardian protects, who else looks after each of them, and the two
/// ways to add someone: invite a person to be protected, or join a family with a code.
private struct GuardianFamilySheet: View {
    @EnvironmentObject var coordinator: AppCoordinator
    @ObservedObject private var lang = LanguageManager.shared
    @Environment(\.dismiss) private var dismiss
    let statusDetail: (ProtectedPerson) -> String
    let choose: (FamilySheetNext) -> Void

    private let ink = Color.appInk
    private let safe = Color(red: 63/255, green: 143/255, blue: 110/255)
    private let navy = Color(red: 33/255, green: 104/255, blue: 166/255)
    private let alert = Color(red: 196/255, green: 69/255, blue: 60/255)

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    if coordinator.protectedPersons.isEmpty {
                        Text(lang.localized("guardian.home.no.protected"))
                            .font(.scaled(size: 15, weight: .medium))
                            .foregroundStyle(ink.opacity(0.7))
                            .padding(.top, 8)
                    } else {
                        Text(lang.localized("guardian.family.protecting"))
                            .font(.scaled(size: 13, weight: .semibold))
                            .foregroundStyle(ink.opacity(0.55))
                        ForEach(coordinator.protectedPersons) { person in
                            Button { choose(.person(person.id)) } label: { personRow(person) }
                                .buttonStyle(.plain)
                        }
                    }

                    // Adding someone: two big, clearly different actions
                    VStack(spacing: 10) {
                        Button { choose(.invite) } label: {
                            actionLabel(lang.localized("guardian.home.add.person"),
                                        subtitle: lang.localized("guardian.family.invite.sub"),
                                        icon: "person.badge.plus", background: safe)
                        }
                        Button { choose(.joinWithCode) } label: {
                            actionLabel(lang.localized("settings.joinFamily"),
                                        subtitle: lang.localized("settings.joinFamily.desc"),
                                        icon: "key.fill", background: navy)
                        }
                    }
                    .padding(.top, 6)

                    Text(lang.localized("guardian.family.invite.hint"))
                        .font(.scaled(size: 12))
                        .foregroundStyle(ink.opacity(0.5))
                }
                .padding(16)
            }
            .navigationTitle(lang.localized("guardian.family.title"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button { dismiss() } label: {
                        Label(lang.localized("common.close"), systemImage: "xmark")
                    }
                }
            }
        }
    }

    private func personRow(_ person: ProtectedPerson) -> some View {
        let warning = person.status == .alert || person.isOverdue || person.status == .overdue
        let others = person.guardians
            .filter { $0.user.id != coordinator.currentUser?.id }
            .map(\.user.displayName)
            .filter { !$0.isEmpty }
        return HStack(alignment: .top, spacing: 12) {
            AvatarView(user: person.user, size: 44)
            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 6) {
                    Text(person.user.displayName)
                        .font(.scaled(size: 16, weight: .semibold))
                        .foregroundStyle(ink)
                    Circle().fill(warning ? alert : safe).frame(width: 7, height: 7)
                }
                Text("\(person.user.cityName.isEmpty ? "" : person.user.cityName + " · ")\(statusDetail(person))")
                    .font(.scaled(size: 12.5))
                    .foregroundStyle(ink.opacity(0.6))
                    .lineLimit(2)
                Label(others.isEmpty
                      ? lang.localized("guardian.family.onlyMe")
                      : String(format: lang.localized("guardian.family.alsoGuarding"), others.joined(separator: "、")),
                      systemImage: "shield.lefthalf.filled")
                    .font(.scaled(size: 12))
                    .foregroundStyle(navy)
                    .lineLimit(2)
            }
            Spacer(minLength: 0)
            Image(systemName: "chevron.right")
                .font(.scaled(size: 12, weight: .semibold))
                .foregroundStyle(ink.opacity(0.3))
                .padding(.top, 14)
        }
        .padding(14)
        .background(RoundedRectangle(cornerRadius: 14).fill(Color(.secondarySystemBackground)))
        .contentShape(RoundedRectangle(cornerRadius: 14))
    }

    private func actionLabel(_ title: String, subtitle: String, icon: String, background: Color) -> some View {
        HStack(spacing: 12) {
            Image(systemName: icon)
                .font(.scaled(size: 20, weight: .semibold))
                .frame(width: 28)
            VStack(alignment: .leading, spacing: 2) {
                Text(title).font(.scaled(size: 16, weight: .semibold))
                Text(subtitle).font(.scaled(size: 12)).opacity(0.85)
            }
            Spacer(minLength: 0)
            Image(systemName: "chevron.right").font(.scaled(size: 12, weight: .semibold))
        }
        .foregroundStyle(.white)
        .padding(.horizontal, 16)
        .frame(maxWidth: .infinity, minHeight: 64)
        .background(background, in: RoundedRectangle(cornerRadius: 14))
    }
}
