import SwiftUI

// MARK: - Home style (protected person)
//
// "Standard" is the full home (map, trips, tools, 5 tabs). "Simple" is for older
// users: large type, four things only — I'm OK, I'm home, call my family, SOS — and
// 3 tabs. Chosen in Settings (and suggested when the text size is set to extra large);
// both use the same data and the same SOS.

enum HomeStyle: String, CaseIterable {
    /// simple: the default — large text, four big buttons (SimpleProtectedHomeView)
    /// standard: "Full" — map, trips, tools, five tabs (ProtectedHomeView)
    /// rider: delivery / rideshare riders — shift, crew, rider SOS (RiderHomeView)
    case simple, standard, rider
    static let storageKey = "protected_home_style"
    /// A protected person who hasn't chosen yet gets the simple home; once they
    /// choose (Settings → Home screen), that choice stays until they change it.
    static let defaultStyle = HomeStyle.simple
}

/// One screen, four things: how I'm doing, my family (who's online, call), I'm OK / I'm
/// home, and SOS. Built for tired eyes and shaking hands: text 20 pt and up, dark
/// colours on light, a word next to every colour, no sideways scrolling, and SOS as a
/// wide bar that stays at the bottom even when large text makes the page scroll.
struct SimpleProtectedHomeView: View {
    @EnvironmentObject var coordinator: AppCoordinator
    @ObservedObject private var lang = LanguageManager.shared
    @ObservedObject private var fontScale = FontScaleManager.shared
    @AppStorage(HomeStyle.storageKey) private var homeStyle = HomeStyle.defaultStyle.rawValue
    @State private var showInvite = false
    @State private var showFontSizes = false
    @State private var showCompare = false
    @State private var showGuides = false
    /// "I'm OK" / "I'm home" waits 5 s so a wrong tap can be taken back
    @State private var pending: PendingCheckIn?
    @State private var sendTask: Task<Void, Never>?
    @State private var sentKind: PendingCheckIn.Kind?
    @State private var lastCheckIn: Date? = WidgetDataStore.read().lastCheckInDate
    /// After a manual "I'm home" with the switch off: offer to do it by itself
    @State private var offerHomeArrival = false

    struct PendingCheckIn: Equatable {
        enum Kind { case ok, home }
        let kind: Kind
        var secondsLeft: Int
    }

    static let undoSeconds = 5

    private let ink = Color.appInk
    private let cream = Color.paper(251, 248, 241)

    /// 陈秀兰 → 秀兰; "Margaret Chen" → Margaret
    private var givenName: String {
        let name = (coordinator.currentUser?.displayName ?? "").trimmingCharacters(in: .whitespaces)
        guard !name.isEmpty else { return "" }
        let initial = AvatarInitial.make(for: name)
        return initial.count > 1 || initial == name ? initial : (name.split(separator: " ").first.map(String.init) ?? name)
    }

    private var greeting: String {
        let hour = Calendar.current.component(.hour, from: Date())
        let key = hour < 12 ? "simple.greeting.morning" : hour < 18 ? "simple.greeting.afternoon" : "simple.greeting.evening"
        return givenName.isEmpty ? lang.localized(key + ".plain") : String(format: lang.localized(key), givenName)
    }

    @Environment(\.horizontalSizeClass) private var horizontalSizeClass

    var body: some View {
        Group {
            if horizontalSizeClass == .regular {
                twoPanes
            } else {
                onePage
            }
        }
        .background(cream)
        .sheet(isPresented: $showInvite) {
            InviteGuardianSheet(inviterRole: .protected_).environmentObject(coordinator)
        }
        .sheet(isPresented: $showFontSizes) {
            FontSizeSheet().presentationDetents([.medium, .large])
        }
        .sheet(isPresented: $showCompare) {
            HomeStyleCompareSheet(target: .standard).environmentObject(coordinator)
        }
        .sheet(isPresented: $showGuides) {
            TutorialCenterView(role: .protected).environmentObject(coordinator)
        }
    }

    // MARK: Layouts

    /// iPhone (and a folded iPhone Duo): one column, SOS pinned at the bottom
    private var onePage: some View {
        // Everything fits: the usual order. A short screen (the folded iPhone Duo's
        // outer screen, an iPhone SE, large text): I'm OK / I'm home move up under the
        // status line so they are never below the bottom edge, and the page scrolls.
        ViewThatFits(in: .vertical) {
            pageColumn(buttonsFirst: false)
                .frame(maxHeight: .infinity, alignment: .top)
            // Large text: the family list continues below the SOS bar. Show the
            // scroll bar (and flash it) so it's clear the page goes on.
            ScrollView { pageColumn(buttonsFirst: true) }
                .scrollIndicators(.visible)
                .scrollIndicatorsFlash(onAppear: true)
        }
        // SOS never scrolls away, at any text size
        .safeAreaInset(edge: .bottom, spacing: 0) { sosBar }
        // A check-in made outside this screen (lock-screen card, widget, Siri) is in the
        // timeline: show it. Before, the status was read once when the screen opened and
        // said "not checked in today" after an OK from the lock screen.
        .onReceive(coordinator.$timeline) { entries in
            lastCheckIn = Self.newerCheckIn(lastCheckIn, from: entries)
        }
    }

    /// The later of what is shown and the newest check-in in the timeline
    static func newerCheckIn(_ shown: Date?, from timeline: [TimelineEntry]) -> Date? {
        guard let latest = timeline.filter({ $0.type == .checkIn }).map(\.timestamp).max() else { return shown }
        guard let shown else { return latest }
        return max(shown, latest)
    }

    private func pageColumn(buttonsFirst: Bool) -> some View {
        VStack(alignment: .leading, spacing: 14) {
            header
            // Overseas edition in mainland China: maps and alerts may not work
            ChinaTravelNotice(location: coordinator.locationService)
            // Embassy safety advisory for the country I'm in (compact; nothing when none)
            TravelAdvisoryBanner()
            statusLine
            if buttonsFirst {
                checkInTiles
                homeArrivalRow
                PlacesMapCard(style: .simple)
                EvidenceQuickButtons(size: .large)
                WhoIsOnlineRow(onInvite: { showInvite = true })
            } else {
                WhoIsOnlineRow(onInvite: { showInvite = true })
                checkInTiles
                homeArrivalRow
                PlacesMapCard(style: .simple)
                EvidenceQuickButtons(size: .large)
            }
            footer
        }
        .padding(.horizontal, 16)
        .padding(.top, 10)
        .padding(.bottom, 8)
    }

    /// Wide screens (iPhone Duo unfolded, iPad): family on one side of the fold, and
    /// how I'm doing, I'm OK / I'm home and SOS on the other — all four in view at
    /// once, nothing across the fold. The wide single column put the check-in buttons
    /// below the bottom edge of the unfolded screen.
    private var twoPanes: some View {
        FoldSplitView(dividerColor: ink.opacity(0.08)) {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    header
                    ChinaTravelNotice(location: coordinator.locationService)
                    TravelAdvisoryBanner()
                    WhoIsOnlineRow(onInvite: { showInvite = true })
                    PlacesMapCard(style: .simple)
                    footer
                }
                .padding(.horizontal, 16)
                .padding(.top, 10)
                .padding(.bottom, 8)
            }
        } trailing: {
            // The two buttons grow to fill the pane above SOS; at very large text the
            // pane scrolls instead (SOS stays pinned either way)
            ViewThatFits(in: .vertical) {
                trailingColumn.frame(maxHeight: .infinity, alignment: .top)
                ScrollView { trailingColumn }
            }
            .safeAreaInset(edge: .bottom, spacing: 0) { sosBar }
        }
    }

    private var trailingColumn: some View {
        VStack(alignment: .leading, spacing: 14) {
            statusLine
            VStack(alignment: .leading, spacing: 14) { checkInTiles }
                .frame(maxHeight: 300)
            homeArrivalRow
            EvidenceQuickButtons(size: .large)
        }
        .padding(.horizontal, 16)
        .padding(.top, 10)
        .padding(.bottom, 8)
    }

    private var sosBar: some View {
        SOSHoldBar()
            .coachMark(CoachAnchor.sosButton)
            .padding(.horizontal, 16)
            .padding(.top, 8)
            .padding(.bottom, 10)
            .background(cream)
    }

    // MARK: Header: greeting, A+, help

    /// Greeting and the two buttons on one line when they fit; otherwise the buttons
    /// go on their own line above (large text, longer languages)
    private var header: some View {
        ViewThatFits(in: .horizontal) {
            HStack(alignment: .center, spacing: 10) {
                greetingText.lineLimit(1).fixedSize()
                Spacer(minLength: 4)
                headerButtons
            }
            VStack(alignment: .leading, spacing: 10) {
                HStack(spacing: 10) {
                    Spacer(minLength: 0)
                    headerButtons
                }
                greetingText
                    .lineLimit(2)
                    .minimumScaleFactor(0.7)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    private var greetingText: some View {
        Text(greeting)
            .font(.scaled(size: 28, weight: .bold))
            .foregroundStyle(ink)
    }

    private var headerButtons: some View {
        HStack(spacing: 10) {
            // "字体大小" written out: "A+" was not understood
            Button { showFontSizes = true } label: {
                HStack(spacing: 6) {
                    Image(systemName: "textformat.size")
                        // The symbol is localized ("大小" in Chinese) and would repeat the label
                        .environment(\.locale, Locale(identifier: "en"))
                        .font(.system(size: 17, weight: .semibold))
                    Text(lang.localized("fontScale.button"))
                        .font(.scaled(size: 17, weight: .bold))
                        .lineLimit(1)
                }
                .fixedSize()
                .foregroundStyle(ink)
                .padding(.horizontal, 12)
                .frame(minHeight: 48)
                .background(RoundedRectangle(cornerRadius: 12).stroke(ink.opacity(0.35), lineWidth: 1.5))
            }
            .buttonStyle(.plain)
            .accessibilityLabel(FontSizeSheet.buttonTitle(lang: lang, level: fontScale.level))
            .accessibilityIdentifier("simple.textSize")
            Button { showGuides = true } label: {
                Image(systemName: "questionmark")
                    .font(.system(size: 22, weight: .bold))
                    .foregroundStyle(ink)
                    .frame(width: 48, height: 48)
                    .background(Circle().stroke(ink.opacity(0.35), lineWidth: 1.5))
            }
            .buttonStyle(.plain)
            .accessibilityLabel(lang.localized("tut.button"))
            .accessibilityIdentifier("home.tutorial")
        }
    }

    // MARK: Status: one sentence

    private var statusLine: some View {
        let today = lastCheckIn.map { Calendar.current.isDateInToday($0) } ?? false
        let locale = Locale(identifier: lang.current.rawValue)
        let text: String
        if let pending {
            text = lang.localized(pending.kind == .ok ? "simple.status.sendingOk" : "simple.status.sendingHome")
        } else if let lastCheckIn, today {
            text = String(format: lang.localized("simple.status.today"), lastCheckIn.formatted(.dateTime.hour().minute().locale(locale)))
        } else if let lastCheckIn {
            text = String(format: lang.localized("simple.status.earlier"),
                          lastCheckIn.formatted(.dateTime.month().day().hour().minute().locale(locale)))
        } else {
            text = lang.localized("simple.status.none")
        }
        let good = today && pending == nil
        let fg = good ? SimpleColors.okText : SimpleColors.waitText
        return HStack(alignment: .top, spacing: 10) {
            Image(systemName: good ? "checkmark.circle.fill" : "clock.fill")
                .font(.system(size: 22, weight: .semibold))
            Text(text)
                .font(.scaled(size: 20, weight: .semibold))
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
        }
        .foregroundStyle(fg)
        .padding(.horizontal, 14)
        .padding(.vertical, 12)
        .background(RoundedRectangle(cornerRadius: 14).fill(good ? SimpleColors.okBg : SimpleColors.waitBg))
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("simple.status")
    }

    // MARK: I'm OK / I'm home

    @ViewBuilder private var checkInTiles: some View {
        if let pending {
            undoBanner(pending)
        } else {
            HStack(spacing: 10) {
                tile(.ok, icon: sentKind == .ok ? "checkmark.circle.fill" : "checkmark.circle",
                     title: lang.localized(sentKind == .ok ? "simple.sent" : "simple.checkIn"), color: SimpleColors.ok)
                    .accessibilityIdentifier("simple.ok")
                tile(.home, icon: "house.fill",
                     title: lang.localized(sentKind == .home ? "simple.sent" : "simple.home"), color: SimpleColors.home)
                    .coachMark(CoachAnchor.homeSafe)
                    .accessibilityIdentifier("simple.home")
            }
            if let sentKind {
                Text(sentToText(sentKind))
                    .font(.scaled(size: 18, weight: .semibold))
                    .foregroundStyle(SimpleColors.okText)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("simple.sentTo")
            }
        }
    }

    /// Arrived home → tell my family, by itself: one small row under the buttons, where
    /// the eye already is (the full card at the bottom was below the fold on every iPhone)
    private var homeArrivalRow: some View {
        HomeArrivalControl(style: .compact, offerSetup: offerHomeArrival)
    }

    /// Taller on the unfolded screen, where the buttons have a pane to themselves
    private var tileHeight: CGFloat { horizontalSizeClass == .regular ? 160 : 112 }
    /// …and they may grow into the space above SOS there
    private var tileMaxHeight: CGFloat? { horizontalSizeClass == .regular ? .infinity : nil }

    private func tile(_ kind: PendingCheckIn.Kind, icon: String, title: String, color: Color) -> some View {
        Button { start(kind) } label: {
            VStack(spacing: 8) {
                Image(systemName: icon).font(.system(size: 34, weight: .semibold))
                Text(title)
                    .font(.scaled(size: 22, weight: .bold))
                    .multilineTextAlignment(.center)
                    .lineLimit(2)
                    .minimumScaleFactor(0.6)
            }
            .foregroundStyle(.white)
            .padding(10)
            .frame(maxWidth: .infinity, minHeight: tileHeight, maxHeight: tileMaxHeight)
            .background(RoundedRectangle(cornerRadius: 20).fill(color))
            .contentShape(RoundedRectangle(cornerRadius: 20))
        }
        .buttonStyle(.plain)
    }

    /// "Telling your family in 4 s" with a large Undo
    private func undoBanner(_ p: PendingCheckIn) -> some View {
        HStack(spacing: 12) {
            VStack(alignment: .leading, spacing: 4) {
                Text(lang.localized(p.kind == .ok ? "simple.checkIn" : "simple.home"))
                    .font(.scaled(size: 22, weight: .bold))
                Text(String(format: lang.localized("simple.undo.countdown"), p.secondsLeft))
                    .font(.scaled(size: 18, weight: .semibold))
                    .monospacedDigit()
            }
            .foregroundStyle(.white)
            Spacer(minLength: 6)
            Button { undo() } label: {
                Text(lang.localized("simple.undo"))
                    .font(.scaled(size: 20, weight: .bold))
                    .foregroundStyle(ink)
                    .padding(.horizontal, 18)
                    .frame(minHeight: 56)
                    .background(RoundedRectangle(cornerRadius: 14).fill(.white))
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("simple.undo")
        }
        .padding(14)
        .frame(maxWidth: .infinity, minHeight: tileHeight, maxHeight: tileMaxHeight)
        .background(RoundedRectangle(cornerRadius: 20).fill(p.kind == .ok ? SimpleColors.ok : SimpleColors.home))
    }

    /// "Told Siya and Kevin"
    private func sentToText(_ kind: PendingCheckIn.Kind) -> String {
        let names = coordinator.myGuardians.map(\.user.displayName).filter { !$0.isEmpty }
        guard !names.isEmpty else { return lang.localized("simple.sent.noOne") }
        let list = ListFormatter()
        list.locale = Locale(identifier: lang.current.rawValue)
        let listed = list.string(from: Array(names.prefix(3))) ?? names.prefix(3).joined(separator: ", ")
        let more = names.count > 3 ? " +\(names.count - 3)" : ""
        return String(format: lang.localized("simple.sent.to"), listed + more)
    }

    private func start(_ kind: PendingCheckIn.Kind) {
        UIImpactFeedbackGenerator(style: .medium).impactOccurred()
        sendTask?.cancel()
        withAnimation {
            sentKind = nil
            offerHomeArrival = false
            pending = PendingCheckIn(kind: kind, secondsLeft: Self.undoSeconds)
        }
        sendTask = Task { @MainActor in
            for left in stride(from: Self.undoSeconds - 1, through: 0, by: -1) {
                try? await Task.sleep(for: .seconds(1))
                if Task.isCancelled { return }
                if left > 0 { pending?.secondsLeft = left }
            }
            send(kind)
        }
    }

    private func undo() {
        sendTask?.cancel()
        sendTask = nil
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
        withAnimation { pending = nil }
    }

    private func send(_ kind: PendingCheckIn.Kind) {
        coordinator.performCheckIn(note: kind == .home ? lang.localized("widget.arrived.note") : nil)
        UINotificationFeedbackGenerator().notificationOccurred(.success)
        withAnimation {
            pending = nil
            sentKind = kind
            lastCheckIn = Date()
            // Stays until the next tap (the "Told …" line goes after 8 s; this is a question)
            offerHomeArrival = kind == .home && !coordinator.homeArrival.isOn
        }
        Task { @MainActor in
            try? await Task.sleep(for: .seconds(8))
            withAnimation { if sentKind == kind { sentKind = nil } }
        }
    }

    // MARK: Footer: full home (with the comparison), guides

    private var footer: some View {
        // One line when it fits, else one link per line (large text)
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 10) {
                fullLink
                Text("·").accessibilityHidden(true)
                guidesLink
            }
            VStack(spacing: 10) {
                fullLink
                guidesLink
            }
        }
        .buttonStyle(.plain)
        .font(.scaled(size: 17, weight: .medium))
        .foregroundStyle(ink)
        .frame(maxWidth: .infinity)
        .padding(.top, 4)
    }

    private var fullLink: some View {
        Button { showCompare = true } label: {
            Text(lang.localized("simple.footer.full")).underline().fixedSize()
        }
        .accessibilityIdentifier("home.switchCard")
    }

    private var guidesLink: some View {
        Button { showGuides = true } label: {
            Text(lang.localized("tut.button")).underline().fixedSize()
        }
        .accessibilityIdentifier("home.tutorialCard")
    }
}

/// Dark-on-light pairs for the simple home (about 7:1 against white text / cream)
enum SimpleColors {
    static let ok = Color(red: 31/255, green: 99/255, blue: 70/255)
    static let home = Color(red: 28/255, green: 80/255, blue: 125/255)
    static let sos = Color(red: 168/255, green: 36/255, blue: 32/255)
    static let call = Color(red: 31/255, green: 99/255, blue: 70/255)
    // Text and status-line colours follow dark mode: the dark green on the dark card
    // ("1 online", "Online now") measured 1.9:1. Pairs stay 7:1 or better.
    static let okTextUI = adaptive(light: (24, 84, 58), dark: (130, 216, 168))
    static let okBgUI = adaptive(light: (222, 240, 228), dark: (18, 52, 36))
    static let waitTextUI = adaptive(light: (110, 66, 6), dark: (246, 200, 122))
    static let waitBgUI = adaptive(light: (250, 236, 210), dark: (60, 42, 12))

    static let okText = Color(okTextUI)
    static let okBg = Color(okBgUI)
    static let waitText = Color(waitTextUI)
    static let waitBg = Color(waitBgUI)
    /// Home blue as text, icon or switch tint: the fixed `home` on a dark card was 2:1.
    /// Keep `home` for filled buttons with white text.
    static let homeTextUI = adaptive(light: (28, 80, 125), dark: (140, 190, 240))
    static let homeText = Color(homeTextUI)

    private static func adaptive(light: (Int, Int, Int), dark: (Int, Int, Int)) -> UIColor {
        func ui(_ c: (Int, Int, Int)) -> UIColor {
            UIColor(red: CGFloat(c.0) / 255, green: CGFloat(c.1) / 255, blue: CGFloat(c.2) / 255, alpha: 1)
        }
        let l = ui(light), d = ui(dark)
        return UIColor { $0.userInterfaceStyle == .dark ? d : l }
    }
}

// MARK: - Large SOS button (simple home)

/// Same hold as the floating button, drawn large.
struct BigSOSButton: View {
    @EnvironmentObject var coordinator: AppCoordinator
    @ObservedObject private var lang = LanguageManager.shared
    @State private var progress: Double = 0
    @State private var pressing = false
    private let alert = Color(red: 196/255, green: 69/255, blue: 60/255)

    var body: some View {
        ZStack {
            Circle().fill(alert.opacity(0.18)).frame(width: 196, height: 196)
            Circle().trim(from: 0, to: progress)
                .stroke(alert, style: StrokeStyle(lineWidth: 8, lineCap: .round))
                .rotationEffect(.degrees(-90))
                .frame(width: 186, height: 186)
            Circle().fill(alert).frame(width: 166, height: 166)
                .overlay(
                    VStack(spacing: 4) {
                        Text("SOS").font(.system(size: 42, weight: .black))
                        Text(lang.localized("simple.sosHold")).font(.scaled(size: 15, weight: .medium))
                    }
                    .foregroundStyle(.white)
                )
                .scaleEffect(pressing ? 0.95 : 1)
        }
        .contentShape(Circle())
        .sosHold(duration: FloatingSOSButton.holdDuration, pressing: { isPressing in
            pressing = isPressing
            if isPressing {
                UIImpactFeedbackGenerator(style: .light).impactOccurred()
                withAnimation(.linear(duration: FloatingSOSButton.holdDuration)) { progress = 1 }
            } else {
                withAnimation(.easeOut(duration: 0.2)) { progress = 0 }
            }
        }, perform: {
            UIImpactFeedbackGenerator(style: .heavy).impactOccurred()
            coordinator.requestSOS(method: .longPress)
            progress = 0
        })
        .accessibilityLabel(lang.localized("sos.button.a11yLabel"))
        .accessibilityHint(lang.localized("sos.button.a11yHint"))
        .accessibilityAddTraits(.isButton)
    }
}

// MARK: - Settings panel

/// Settings → Home style: simple (default), full, rider. Sits in a SettingsSection.
struct HomeStylePanel: View {
    @EnvironmentObject var coordinator: AppCoordinator
    @ObservedObject private var lang = LanguageManager.shared
    @AppStorage(HomeStyle.storageKey) private var storedStyle = HomeStyle.defaultStyle.rawValue
    /// Read so the panel redraws; the demo keeps its own choice
    /// The home of My safety (not the Work side that may be on screen)
    private var homeStyle: String {
        _ = storedStyle
        return coordinator.hasWorkSide ? coordinator.familyHomeStyle : coordinator.effectiveHomeStyle
    }
    private let safe = Color(red: 63/255, green: 143/255, blue: 110/255)
    @State private var showRiderSettings = false

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            ForEach(HomeStyle.allCases, id: \.self) { style in
                Button {
                    coordinator.setHomeStyle(style)
                    // First time choosing Rider: the rider setup (crew, someone at home, lock-screen SOS)
                    if style == .rider && !coordinator.riderSetupDone { coordinator.beginRiderSetup(at: .ride) }
                } label: {
                    HStack(spacing: 10) {
                        Image(systemName: style == .simple ? "textformat.size.larger" : style == .rider ? "bicycle" : "square.grid.2x2")
                            .font(.scaled(size: 18))
                            .foregroundStyle(safe)
                            .frame(width: 26)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(lang.localized("homeStyle.\(style.rawValue)")).font(.scaled(size: 14, weight: .semibold))
                            Text(lang.localized("homeStyle.\(style.rawValue).desc"))
                                .font(.scaled(size: 12)).foregroundStyle(.secondary)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                        Spacer()
                        Image(systemName: homeStyle == style.rawValue ? "checkmark.circle.fill" : "circle")
                            .font(.scaled(size: 20))
                            .foregroundStyle(homeStyle == style.rawValue ? safe : Color(.tertiaryLabel))
                    }
                    .padding(.vertical, 4)
                }
                .buttonStyle(.settingsRow)
            }
            riderSettingsRow
        }
        .padding(.vertical, 6)
        .sheet(isPresented: $showRiderSettings) { RiderSettingsView().environmentObject(coordinator) }
    }

    /// Rider settings, under the Rider choice when it is on
    @ViewBuilder private var riderSettingsRow: some View {
        if homeStyle == HomeStyle.rider.rawValue {
            Button { showRiderSettings = true } label: {
                HStack {
                    Label(lang.localized("rider.settings.title"), systemImage: "slider.horizontal.3").font(.scaled(size: 14))
                    Spacer()
                    Image(systemName: "chevron.right").font(.scaled(size: 12)).foregroundStyle(.tertiary)
                }
                .padding(.vertical, 4)
            }
            .buttonStyle(.settingsRow)
            .accessibilityIdentifier("settings.riderSettings")
        }
    }
}

// MARK: - One-tap recording / one-tap video (home screens)

/// Two separate buttons: one-tap audio recording (tap again to stop) and one-tap video
/// (opens the camera, which records at once). The first time, the recording consent
/// sheet comes first (EmergencyRecordingConsentHost in RootView presents it, and the
/// camera after it).
struct EvidenceQuickButtons: View {
    enum Size { case regular, large }
    var size: Size = .regular

    @EnvironmentObject var coordinator: AppCoordinator
    @ObservedObject private var lang = LanguageManager.shared
    @ObservedObject private var rec = EmergencyRecordingService.shared

    private let alert = Color(red: 196/255, green: 69/255, blue: 60/255)

    var body: some View {
        // Recording goes on during a hidden SOS (evidence), but the home screen must not
        // say so (whoever is looking at the phone may be the danger)
        let recording = rec.isRecording && !coordinator.isSOSHidden
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 10) {
                Button {
                    UIImpactFeedbackGenerator(style: .medium).impactOccurred()
                    if recording {
                        rec.stop()
                    } else {
                        Task { await rec.start(trigger: .manual) }
                    }
                } label: {
                    label(icon: recording ? "stop.circle.fill" : "record.circle",
                          title: lang.localized(recording ? "rec.stop" : "evidence.audio"),
                          timer: recording ? rec.startedAt : nil, filled: recording)
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("home.evidence.audio")

                Button {
                    UIImpactFeedbackGenerator(style: .medium).impactOccurred()
                    EmergencyVideoService.shared.openCapture()
                } label: {
                    label(icon: "video.circle", title: lang.localized("evidence.video"), timer: nil, filled: false)
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("home.evidence.video")
            }
            if let error = rec.lastError, !recording {
                Text(error)
                    .font(.scaled(size: 13))
                    .foregroundStyle(alert)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    private func label(icon: String, title: String, timer: Date?, filled: Bool) -> some View {
        let large = size == .large
        return HStack(spacing: 8) {
            Image(systemName: icon).font(.system(size: large ? 26 : 20, weight: .semibold))
            VStack(alignment: .leading, spacing: 0) {
                Text(title)
                    .font(.scaled(size: large ? 19 : 16, weight: .bold))
                    .lineLimit(2)
                    .minimumScaleFactor(0.7)
                if let timer {
                    Text(timer, style: .timer)
                        .font(.scaled(size: 13, weight: .semibold))
                        .monospacedDigit()
                }
            }
            Spacer(minLength: 0)
        }
        .foregroundStyle(filled ? .white : alert)
        .padding(.horizontal, 14)
        .frame(maxWidth: .infinity, minHeight: large ? 64 : 52)
        .background(RoundedRectangle(cornerRadius: large ? 18 : 14).fill(filled ? alert : alert.opacity(0.1)))
        .overlay(RoundedRectangle(cornerRadius: large ? 18 : 14).stroke(alert.opacity(filled ? 0 : 0.35), lineWidth: 1))
        .contentShape(RoundedRectangle(cornerRadius: large ? 18 : 14))
    }
}
