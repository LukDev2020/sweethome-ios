import SwiftUI

// MARK: - Demo root
//
// The real tab screens, fed by the demo coordinator, under a persistent DEMO
// banner that takes its own space (it never covers a screen's header).

struct DemoRootView: View {
    @ObservedObject var explore: ExploreModeController
    @ObservedObject var coordinator: AppCoordinator

    var body: some View {
        VStack(spacing: 0) {
            #if DEBUG
            // `-storeShots`: App Store screenshots without the DEMO bar
            if !ProcessInfo.processInfo.arguments.contains("-storeShots") {
                DemoBannerView(explore: explore)
            }
            #else
            DemoBannerView(explore: explore)
            #endif
            FamilyStatusBar()
            switch coordinator.userRole {
            case .protected_:
                ProtectedTabView()
            case .guardian:
                GuardianTabView()
            }
        }
        .sosOverlays(coordinator)
        #if DEBUG
        .overlay(alignment: .topLeading) { if UITestHooks.isActive { UITestProbe(coordinator: coordinator) } }
        #endif
        // Amber "no activity / phone offline" alert and "Are you OK?" (same as RootView)
        .watchAlerts()
        // Settings toggled in the demo (@AppStorage: distress listening, home style…)
        // go to the demo's own defaults, never the real app's
        .defaultAppStorage(coordinator.defaults)
        // Choosing Rider in the demo shows the same rider setup a real rider gets
        .fullScreenCover(isPresented: Binding(get: { coordinator.showRiderSetup && coordinator.userRole == .protected_ },
                                              set: { coordinator.showRiderSetup = $0 })) {
            RiderSetupView(steps: coordinator.setupSteps, start: coordinator.riderSetupStartStep)
                .environmentObject(coordinator)
        }
        .environmentObject(coordinator)
        // SwiftUI Links (hotlines, consulate…) must not dial anyone from the demo
        .environment(\.openURL, OpenURLAction { url in
            if ExternalURL.isBlockedInDemo(url) {
                ExploreMode.blocks("call")
                return .handled
            }
            return .systemAction
        })
        .sheet(item: $explore.presentedSheet) { sheet in
            NavigationStack {
                switch sheet {
                case .dutySchedule: GuardianDutyScheduleView()
                case .claimMaterials: ClaimMaterialsView()
                }
            }
            .environmentObject(coordinator)
        }
        // "Enter invite code" in the family circle / Settings. Requests stay on
        // the phone (DemoURLProtocol), so a code is simply not found.
        .sheet(isPresented: $coordinator.showInviteAccept) {
            InviteAcceptSheet(initialCode: coordinator.pendingInviteCode)
                .environmentObject(coordinator)
        }
    }
}

struct DemoBannerView: View {
    @ObservedObject var explore: ExploreModeController
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    /// The sample family is the Chens; Kai the rider has his own line
    static func subtitleKey(for role: DemoRole) -> String {
        role == .kai ? "explore.banner.subtitle.rider" : "explore.banner.subtitle"
    }
    private let lamp = Color(red: 232/255, green: 163/255, blue: 61/255)
    private let ink = Color.inkSolid // on the fixed orange demo banner

    var body: some View {
        let lm = LanguageManager.shared
        HStack(spacing: 8) {
            Text("DEMO")
                .font(.caption.weight(.heavy))
                .foregroundStyle(lamp)
                .padding(.horizontal, 7).padding(.vertical, 3)
                .background(RoundedRectangle(cornerRadius: 6).fill(Color.inkSolid))
                .fixedSize()
            // Kai is a rider in Melbourne, not one of the Chens
            Text(lm.localized(Self.subtitleKey(for: explore.role)))
                .font(.caption.weight(.medium))
                .foregroundStyle(ink)
                .lineLimit(2)
                .minimumScaleFactor(0.8)
                .fixedSize(horizontal: false, vertical: true)
                .frame(minWidth: 84, alignment: .leading)
            Spacer(minLength: 4)
            // Kai's rider phone has no "other side" to switch to
            if explore.role.hasOtherSide {
                let title = lm.localized(explore.role == .mom ? "explore.switch.toSarah" : "explore.switch.toMom")
                Button {
                    explore.switchRole(to: explore.role.other)
                } label: {
                    // The whole "See Sarah's side" (it was cut to "See Sarah's s…" in
                    // English, French and Japanese); a switch icon at larger text sizes
                    Group {
                        if dynamicTypeSize > .large {
                            Image(systemName: "arrow.left.arrow.right")
                        } else {
                            Text(title).lineLimit(1).fixedSize()
                        }
                    }
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.white)
                    .padding(.horizontal, 10).padding(.vertical, 6)
                    .background(Capsule().fill(Color.inkSolid))
                }
                .accessibilityLabel(title)
                .layoutPriority(1)
            }
            Button(lm.localized("explore.exit")) { explore.exit() }
                .font(.footnote.weight(.semibold))
                .foregroundStyle(ink)
                .padding(.horizontal, 10).padding(.vertical, 6)
                .background(Capsule().fill(Color.white.opacity(0.7)))
            if !explore.isTourVisible && !explore.showChecklist && !explore.showHandoff {
                Button {
                    explore.isTourVisible = true
                } label: {
                    Image(systemName: "lightbulb")
                }
                .foregroundStyle(ink)
                .accessibilityLabel(lm.localized("explore.tip.show"))
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(lamp)
        .accessibilityElement(children: .contain)
        .accessibilityLabel(lm.localized("explore.banner.a11y"))
    }
}
