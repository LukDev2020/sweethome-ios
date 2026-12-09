import SwiftUI
import MapKit
import CoreLocation

// MARK: - Simple home parts
//
// Who in the family is online (with a call button each), the SOS hold bar, the
// switch between the simple and the full home, and the quick place search
// (hospital, police…) on the rider crew page.

private let safeGreen = Color(red: 63/255, green: 143/255, blue: 110/255)
private let tealBlue = Color(red: 47/255, green: 111/255, blue: 143/255)
private let sosRed = Color(red: 196/255, green: 69/255, blue: 60/255)

// MARK: - Quick place search (rider crew page)

/// Hospital / police / pharmacy / gas in one tap, and a search box: each opens the
/// full map already searching around where I am.
struct NearbyPlaceButtons: View {
    var categories = ["hospital", "police", "pharmacy", "gas"]
    @EnvironmentObject var coordinator: AppCoordinator
    @ObservedObject private var lang = LanguageManager.shared
    @State private var fullMap: FullMapStart?

    struct FullMapStart: Identifiable {
        let id = UUID()
        var category: String?
        var typing = false
    }

    /// The device, else the last fix the location manager kept
    private var coordinate: CLLocationCoordinate2D? {
        coordinator.locationManager.bestAvailableLocation?.coordinate ?? coordinator.locationService.currentLocation
    }

    private var pins: [LocationPin] {
        guard let c = coordinate else { return [] }
        return [LocationPin(id: "me", name: lang.localized("protected.home.me"), coordinate: c,
                            color: Color(red: 232/255, green: 163/255, blue: 61/255), isMe: true, role: .me)]
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Text(lang.localized("places.title"))
                    .font(.scaled(size: 17, weight: .semibold))
                Spacer()
                Button { fullMap = FullMapStart(typing: true) } label: {
                    Label(lang.localized("places.search"), systemImage: "magnifyingglass")
                        .font(.scaled(size: 14, weight: .semibold))
                        .padding(.horizontal, 12).padding(.vertical, 7)
                        .background(Capsule().fill(Color(.tertiarySystemFill)))
                        .foregroundStyle(Color.appInk)
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("places.search")
            }
            HStack(spacing: 8) {
                ForEach(categories, id: \.self) { id in
                    if let cat = (MapPlaceCategory.emergency + MapPlaceCategory.daily).first(where: { $0.id == id }) {
                        Button { fullMap = FullMapStart(category: id) } label: {
                            VStack(spacing: 4) {
                                Image(systemName: cat.icon).font(.system(size: 20, weight: .semibold))
                                Text(lang.localized(cat.labelKey))
                                    .font(.scaled(size: 13, weight: .semibold))
                                    .lineLimit(1).minimumScaleFactor(0.6)
                            }
                            .foregroundStyle(cat.color)
                            .frame(maxWidth: .infinity, minHeight: 60)
                            .background(RoundedRectangle(cornerRadius: 14).fill(cat.color.opacity(0.12)))
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("places.\(id)")
                    }
                }
            }
        }
        .fullScreenCover(item: $fullMap) { start in
            FullScreenMapView(pins: pins, label: lang.localized("protected.home.myLocation"), focusedPinId: .constant(nil),
                              locationService: coordinator.locationService,
                              startCategoryId: start.category, startTyping: start.typing)
        }
    }
}

// MARK: - Who's online

struct WhoIsOnlineRow: View {
    @EnvironmentObject var coordinator: AppCoordinator
    @ObservedObject private var lang = LanguageManager.shared
    @ObservedObject private var fontScale = FontScaleManager.shared
    var onInvite: () -> Void

    static let onlineWindow: TimeInterval = 15 * 60

    /// Online first, then most recently active, then on duty
    private var guardians: [Guardian] {
        coordinator.myGuardians.sorted { a, b in
            let ta = a.user.lastActiveAt ?? .distantPast, tb = b.user.lastActiveAt ?? .distantPast
            if ta != tb { return ta > tb }
            return a.isOnDuty && !b.isOnDuty
        }
    }

    static func isOnline(_ g: Guardian, now: Date = Date()) -> Bool {
        guard let t = g.user.lastActiveAt else { return false }
        return now.timeIntervalSince(t) < onlineWindow
    }

    static func status(_ g: Guardian, now: Date = Date()) -> String {
        let lang = LanguageManager.shared
        if let t = g.user.lastActiveAt {
            let minutes = Int(now.timeIntervalSince(t) / 60)
            if minutes < 15 { return lang.localized("online.now") }
            if minutes < 60 { return lang.localized("online.minutes", count: minutes) }
            if minutes < 24 * 60 { return lang.localized("online.hours", count: minutes / 60) }
            return lang.localized("online.days", count: minutes / (24 * 60))
        }
        // Not known yet (older server, or never used the app): duty, else their local time
        if g.isOnDuty { return lang.localized("protected.home.onDuty") }
        let f = DateFormatter()
        f.timeZone = g.user.timeZone
        f.locale = Locale(identifier: lang.current.rawValue)
        f.timeStyle = .short
        return String(format: lang.localized("online.localTime"), f.string(from: now))
    }

    @State private var showAll = false
    /// Tapping a name: what they can see, and Remove
    @State private var detailFor: Guardian?
    private static let shown = 3

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .firstTextBaseline) {
                Text(lang.localized("simple.family.title"))
                    .font(.scaled(size: 22, weight: .bold))
                    .foregroundStyle(Color.appInk)
                Spacer()
                let online = coordinator.myGuardians.filter { Self.isOnline($0) }.count
                if online > 0 {
                    Text(lang.localized("online.count", count: online))
                        .font(.scaled(size: 17, weight: .semibold))
                        .foregroundStyle(SimpleColors.okText)
                }
            }
            if guardians.isEmpty {
                Button(action: onInvite) {
                    Label(lang.localized("simple.noGuardian"), systemImage: "person.badge.plus")
                        .font(.scaled(size: 20, weight: .semibold))
                        .foregroundStyle(.white)
                        .padding(.horizontal, 16)
                        .frame(maxWidth: .infinity, minHeight: 60)
                        .background(RoundedRectangle(cornerRadius: 14).fill(SimpleColors.home))
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("simple.invite")
            } else {
                VStack(spacing: 0) {
                    let list = showAll ? guardians : Array(guardians.prefix(Self.shown))
                    ForEach(Array(list.enumerated()), id: \.element.id) { i, g in
                        if i > 0 { Divider() }
                        row(g)
                    }
                }
                if guardians.count > Self.shown {
                    Button { withAnimation { showAll.toggle() } } label: {
                        Text(showAll ? lang.localized("simple.family.fewer")
                             : String(format: lang.localized("simple.family.all"), guardians.count))
                            .font(.scaled(size: 18, weight: .semibold))
                            .underline()
                            .foregroundStyle(Color.appInk)
                            .frame(maxWidth: .infinity, minHeight: 44)
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("simple.family.all")
                }
            }
        }
        .padding(14)
        .background(RoundedRectangle(cornerRadius: 18, style: .continuous).fill(Color(.secondarySystemGroupedBackground)))
        .overlay(RoundedRectangle(cornerRadius: 18, style: .continuous).stroke(Color(.separator).opacity(0.5), lineWidth: 1))
        .coachMark(CoachAnchor.guardiansGlobe)
        .accessibilityIdentifier("simple.online")
        .sheet(item: $detailFor) { g in
            NavigationStack {
                ProtectedGuardianDetailView(guardianId: g.id)
                    .environmentObject(coordinator)
                    .toolbar {
                        ToolbarItem(placement: .confirmationAction) {
                            Button(lang.localized("common.done")) { detailFor = nil }
                        }
                    }
            }
        }
    }

    /// Face, name, "● Online now" / "45 min ago" in words, and a large Call button
    private func row(_ g: Guardian) -> some View {
        let online = Self.isOnline(g)
        let phone = (g.user.phone ?? "").filter { $0.isNumber || $0 == "+" }
        return HStack(spacing: 12) {
            // Face and name: opens what they can see, and Remove
            Button { detailFor = g } label: {
            HStack(spacing: 12) {
            ZStack(alignment: .bottomTrailing) {
                AvatarView(user: g.user, size: 52)
                if online {
                    Circle().fill(SimpleColors.ok).frame(width: 16, height: 16)
                        .overlay(Circle().stroke(Color(.secondarySystemGroupedBackground), lineWidth: 3))
                }
            }
            .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                Text(g.user.displayName)
                    .font(.scaled(size: 21, weight: .bold))
                    .foregroundStyle(Color.appInk)
                    .lineLimit(1)
                    .minimumScaleFactor(0.7)
                Text((online ? "● " : "") + Self.status(g))
                    .font(.scaled(size: 17, weight: online ? .semibold : .regular))
                    .foregroundStyle(online ? SimpleColors.okText : Color.appInk)
                    .lineLimit(2)
                    .fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 6)
            Image(systemName: "chevron.right")
                .font(.system(size: 15, weight: .semibold))
                .foregroundStyle(Color.appInk.opacity(0.45))
                .accessibilityHidden(true)
            }
            .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityHint(lang.localized("simple.family.manageHint"))
            .accessibilityIdentifier("simple.guardian.\(g.id)")
            if !phone.isEmpty {
                Button {
                    if let url = URL(string: "tel:\(phone)") { ExternalURL.open(url) }
                } label: {
                    // Large text: the word no longer fits beside the name; a big phone does
                    Group {
                        if fontScale.level.scale > 1.25 {
                            Image(systemName: "phone.fill")
                                .font(.system(size: 26, weight: .bold))
                                .frame(width: 64, height: 64)
                        } else {
                            Label(lang.localized("simple.callShort"), systemImage: "phone.fill")
                                .font(.scaled(size: 18, weight: .bold))
                                .lineLimit(1)
                                .fixedSize()
                                .padding(.horizontal, 14)
                                .frame(minHeight: 52)
                        }
                    }
                    .foregroundStyle(.white)
                    .background(RoundedRectangle(cornerRadius: 14).fill(SimpleColors.call))
                }
                .buttonStyle(.plain)
                .accessibilityLabel(String(format: lang.localized("simple.call"), g.user.displayName))
                .accessibilityIdentifier("simple.call.\(g.id)")
            }
        }
        .padding(.vertical, 8)
        .accessibilityElement(children: .contain)
    }
}

// MARK: - SOS hold bar (simple home)

/// Full width, filling left to right while held, with the seconds left in large type
/// and "let go to cancel". Easier to hold with an unsteady hand than a round button.
struct SOSHoldBar: View {
    @EnvironmentObject var coordinator: AppCoordinator
    @ObservedObject private var lang = LanguageManager.shared
    /// Redraws when the text size changes (it sits in a safe-area inset)
    @ObservedObject private var fontScale = FontScaleManager.shared
    @State private var pressStart: Date?
    @State private var progress: Double = 0

    var body: some View {
        GeometryReader { geo in
            ZStack(alignment: .leading) {
                RoundedRectangle(cornerRadius: 20).fill(pressStart == nil ? SimpleColors.sos : SimpleColors.sos.opacity(0.35))
                RoundedRectangle(cornerRadius: 20).fill(SimpleColors.sos)
                    .frame(width: geo.size.width * progress)
                label.frame(maxWidth: .infinity)
            }
        }
        .frame(height: 96)
        .contentShape(RoundedRectangle(cornerRadius: 20))
        .sosHold(duration: FloatingSOSButton.holdDuration, pressing: { isPressing in
            if isPressing {
                UIImpactFeedbackGenerator(style: .light).impactOccurred()
                pressStart = Date()
                withAnimation(.linear(duration: FloatingSOSButton.holdDuration)) { progress = 1 }
            } else {
                pressStart = nil
                withAnimation(.easeOut(duration: 0.2)) { progress = 0 }
            }
        }, perform: {
            UIImpactFeedbackGenerator(style: .heavy).impactOccurred()
            coordinator.requestSOS(method: .longPress)
            pressStart = nil
            progress = 0
        })
        .accessibilityLabel(lang.localized("sos.button.a11yLabel"))
        .accessibilityHint(lang.localized("sos.button.a11yHint"))
        .accessibilityAddTraits(.isButton)
        .accessibilityIdentifier("simple.sos")
    }

    @ViewBuilder private var label: some View {
        if let pressStart {
            TimelineView(.periodic(from: pressStart, by: 0.1)) { context in
                let left = max(1, Int((FloatingSOSButton.holdDuration - context.date.timeIntervalSince(pressStart)).rounded(.up)))
                VStack(spacing: 2) {
                    Text(String(format: lang.localized("simple.sos.left"), left))
                        .font(.system(size: 30, weight: .black))
                        .monospacedDigit()
                    Text(lang.localized("simple.sos.release"))
                        .font(.scaled(size: 18, weight: .semibold))
                }
                .foregroundStyle(.white)
            }
        } else {
            VStack(spacing: 2) {
                Text("SOS").font(.system(size: 34, weight: .black)).tracking(2)
                Text(lang.localized("simple.sos.hold"))
                    .font(.scaled(size: 18, weight: .semibold))
                    .lineLimit(1)
                    .minimumScaleFactor(0.7)
            }
            .foregroundStyle(.white)
        }
    }
}

// MARK: - Simple ⇄ Full

/// "Simple | Full" at the top of both homes. Switching asks first, with what each has.
struct HomeStyleToggle: View {
    let current: HomeStyle
    @EnvironmentObject var coordinator: AppCoordinator
    @ObservedObject private var lang = LanguageManager.shared
    @State private var target: HomeStyle?

    var body: some View {
        HStack(spacing: 2) {
            segment(.simple, icon: "textformat.size.larger")
            segment(.standard, icon: "square.grid.2x2.fill")
        }
        .padding(3)
        .background(Capsule().fill(Color(.tertiarySystemFill)))
        .sheet(item: $target) { style in
            HomeStyleCompareSheet(target: style).environmentObject(coordinator)
        }
        .accessibilityIdentifier("home.styleToggle")
    }

    private func segment(_ style: HomeStyle, icon: String) -> some View {
        let on = style == current
        return Button { if !on { target = style } } label: {
            Label(lang.localized("homeStyle.short.\(style.rawValue)"), systemImage: icon)
                .font(.scaled(size: 15, weight: .semibold))
                .foregroundStyle(on ? .white : Color.appInk)
                .padding(.horizontal, 12)
                .padding(.vertical, 7)
                .background(Capsule().fill(on ? tealBlue : .clear))
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(on ? .isSelected : [])
        .accessibilityIdentifier("home.style.\(style.rawValue)")
    }
}

extension HomeStyle: Identifiable { var id: String { rawValue } }

/// At the bottom of each home: what the other one adds, one tap to compare and switch.
struct SwitchHomeCard: View {
    let target: HomeStyle
    @EnvironmentObject var coordinator: AppCoordinator
    @ObservedObject private var lang = LanguageManager.shared
    @State private var show = false

    var body: some View {
        Button { show = true } label: {
            HStack(spacing: 12) {
                Image(systemName: target == .standard ? "square.grid.2x2.fill" : "textformat.size.larger")
                    .font(.system(size: 22, weight: .semibold))
                    .foregroundStyle(.white)
                    .frame(width: 46, height: 46)
                    .background(RoundedRectangle(cornerRadius: 12).fill(tealBlue))
                VStack(alignment: .leading, spacing: 2) {
                    Text(lang.localized("homeStyle.switchTo.\(target.rawValue)"))
                        .font(.scaled(size: 17, weight: .bold))
                        .foregroundStyle(Color.appInk)
                    Text(lang.localized("homeStyle.switchHint.\(target.rawValue)"))
                        .font(.scaled(size: 13))
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
                Spacer(minLength: 6)
                Image(systemName: "chevron.right").foregroundStyle(.tertiary)
            }
            .padding(12)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(RoundedRectangle(cornerRadius: 16, style: .continuous).fill(tealBlue.opacity(0.08)))
            .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).stroke(tealBlue.opacity(0.3), lineWidth: 1))
        }
        .buttonStyle(.plain)
        .sheet(isPresented: $show) { HomeStyleCompareSheet(target: target).environmentObject(coordinator) }
        .accessibilityIdentifier("home.switchCard")
    }
}

/// Simple and Full side by side: a sketch of each and what it has. "Switch" applies it.
struct HomeStyleCompareSheet: View {
    let target: HomeStyle
    @EnvironmentObject var coordinator: AppCoordinator
    @ObservedObject private var lang = LanguageManager.shared
    @Environment(\.dismiss) private var dismiss

    private static let features: [HomeStyle: [(String, String)]] = [
        .simple: [("textformat.size.larger", "homeStyle.f.simple.big"), ("person.2.fill", "homeStyle.f.simple.online"),
                  ("checkmark.circle.fill", "homeStyle.f.simple.checkin"), ("sos", "homeStyle.f.simple.sos"),
                  ("iphone", "homeStyle.f.simple.oneScreen")],
        .standard: [("globe.asia.australia.fill", "homeStyle.f.full.globe"), ("clock.fill", "homeStyle.f.full.clocks"),
                    ("point.topleft.down.to.point.bottomright.curvepath.fill", "homeStyle.f.full.trips"),
                    ("square.grid.2x2.fill", "homeStyle.f.full.tools"), ("rectangle.split.3x1.fill", "homeStyle.f.full.tabs")],
    ]

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(spacing: 18) {
                    Text(lang.localized("homeStyle.compare.lead"))
                        .font(.scaled(size: 16))
                        .foregroundStyle(.secondary)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    HStack(alignment: .top, spacing: 12) {
                        column(.simple)
                        column(.standard)
                    }
                    Button {
                        UINotificationFeedbackGenerator().notificationOccurred(.success)
                        coordinator.setHomeStyle(target)
                        dismiss()
                    } label: {
                        Text(lang.localized("homeStyle.switchTo.\(target.rawValue)"))
                            .font(.scaled(size: 18, weight: .bold))
                            .foregroundStyle(.white)
                            .frame(maxWidth: .infinity, minHeight: 54)
                            .background(RoundedRectangle(cornerRadius: 16).fill(tealBlue))
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("home.style.confirm")
                    Text(lang.localized("homeStyle.compare.back"))
                        .font(.scaled(size: 14))
                        .foregroundStyle(.secondary)
                        .multilineTextAlignment(.center)
                }
                .padding(20)
            }
            .navigationTitle(lang.localized("homeStyle.compare.title"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(lang.localized("common.cancel")) { dismiss() }
                }
            }
        }
        .presentationDetents([.large])
    }

    private func column(_ style: HomeStyle) -> some View {
        let chosen = style == target
        let current = style.rawValue == (coordinator.hasWorkSide ? coordinator.familyHomeStyle : coordinator.effectiveHomeStyle)
        return VStack(alignment: .leading, spacing: 10) {
            HStack {
                Text(lang.localized("homeStyle.short.\(style.rawValue)"))
                    .font(.scaled(size: 18, weight: .bold))
                Spacer()
                if current {
                    Text(lang.localized("homeStyle.compare.now"))
                        .font(.scaled(size: 12, weight: .semibold))
                        .foregroundStyle(.secondary)
                }
            }
            sketch(style)
            ForEach(Self.features[style] ?? [], id: \.1) { icon, key in
                Label {
                    Text(lang.localized(key)).font(.scaled(size: 14)).fixedSize(horizontal: false, vertical: true)
                } icon: {
                    Image(systemName: icon).foregroundStyle(tealBlue)
                }
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .topLeading)
        .background(RoundedRectangle(cornerRadius: 16).fill(Color(.secondarySystemGroupedBackground)))
        .overlay(RoundedRectangle(cornerRadius: 16).stroke(chosen ? tealBlue : Color(.separator).opacity(0.4), lineWidth: chosen ? 2.5 : 1))
    }

    /// A small drawing of the home, not a screenshot: shape over detail
    @ViewBuilder private func sketch(_ style: HomeStyle) -> some View {
        let block = { (h: CGFloat, c: Color) in RoundedRectangle(cornerRadius: 4).fill(c).frame(height: h) }
        VStack(spacing: 4) {
            if style == .simple {
                block(8, Color(.systemGray4)).frame(width: 60).frame(maxWidth: .infinity, alignment: .leading)
                block(10, SimpleColors.okBg)
                // Family: three rows, each with a call button
                ForEach(0..<3, id: \.self) { _ in
                    HStack(spacing: 4) {
                        Circle().fill(Color(.systemGray4)).frame(width: 10, height: 10)
                        block(6, Color(.systemGray5))
                        block(8, SimpleColors.call).frame(width: 18)
                    }
                }
                HStack(spacing: 4) {
                    block(26, SimpleColors.ok)
                    block(26, SimpleColors.home)
                }
                Spacer(minLength: 0)
                block(20, SimpleColors.sos)
            } else {
                block(10, Color(red: 25/255, green: 42/255, blue: 70/255))
                block(30, Color.black.opacity(0.8))
                HStack(spacing: 3) { ForEach(0..<4, id: \.self) { _ in block(8, Color(.systemGray4)) } }
                block(16, Color(red: 200/255, green: 222/255, blue: 210/255))
                HStack(spacing: 3) { ForEach(0..<3, id: \.self) { _ in block(10, Color(.systemGray5)) } }
                Spacer(minLength: 0)
                HStack(spacing: 3) { ForEach(0..<5, id: \.self) { _ in block(5, Color(.systemGray3)) } }
            }
        }
        .padding(6)
        .frame(height: 132)
        .background(RoundedRectangle(cornerRadius: 10).fill(Color(.systemBackground)))
        .overlay(RoundedRectangle(cornerRadius: 10).stroke(Color(.separator).opacity(0.5)))
        .accessibilityHidden(true)
    }
}
