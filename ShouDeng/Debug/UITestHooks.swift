#if DEBUG
import SwiftUI
import Combine

// MARK: - UI test hooks (ShouDengUITests, docs/safety-test-plan.md)
//
// Only in DEBUG builds, only when launched with `-uitest`, and only in Explore Mode:
// the sample family behind DemoURLProtocol, so nothing here reaches a real account,
// server, guardian or phone number.
//
// Launch arguments (UserDefaults argument domain):
//   -uitest                         turn the hooks on
//   -uitestSafeWord "blue tulip"    the safe word that ends an SOS (set > 24 h ago)
//   -uitestDuressCode 2580          the duress code
//   -uitestAction silentSOS         once signed in: the lock-screen card's second
//                                   "Silent SOS" tap (queued in the App Group and
//                                   picked up the way the real card's is)
//   -uitestHomeStyle standard       the demo's home style (simple / standard / rider)

enum UITestHooks {
    static var isActive: Bool { ProcessInfo.processInfo.arguments.contains("-uitest") }

    private static func arg(_ key: String) -> String? {
        guard isActive, let v = UserDefaults.standard.string(forKey: key), !v.isEmpty else { return nil }
        return v
    }
    static var safeWord: String? { arg("uitestSafeWord") }
    static var duressCode: String? { arg("uitestDuressCode") }
    static var action: String? { arg("uitestAction") }
    static var homeStyle: HomeStyle? { arg("uitestHomeStyle").flatMap(HomeStyle.init(rawValue:)) }

    /// Explore Mode's end-SOS checks, with the safe word / duress code given at launch
    /// instead of none (AppCoordinator.makeSOSEndPolicy). No passcode on the phone, so
    /// the sheet asks for the safe word — the path whoever grabs the phone faces.
    static func endPolicy(sos: SOSEvent, defaults: UserDefaults) -> SOSEndPolicy? {
        guard isActive, safeWord != nil || duressCode != nil else { return nil }
        let word = safeWord
        return SOSEndPolicy(
            sosKey: "uitest-" + (sos.clientSOSId ?? sos.id),
            authenticator: NoPasscode(),
            safeCodewordIsSet: word != nil,
            matchesSafeCodeword: { input in
                word.map { SafeCodewordStore.normalize(input) == SafeCodewordStore.normalize($0) } ?? false
            },
            duressCode: duressCode,
            defaults: defaults
        )
    }

    private struct NoPasscode: SOSOwnerAuthenticating {
        var canAuthenticate: Bool { false }
        func authenticate(reason: String, passcodeTitle: String) async -> SOSOwnerAuthResult { .unavailable }
    }
}

/// An invisible element whose accessibility value is the SOS state the tests can't
/// read off the screen: what this phone holds and what the (demo) server received.
/// "local=active;screen=0;pending=0;concealed=0;method=lockScreenSilent;server=open;
///  serverSilent=1;timelineSOS=0"
struct UITestProbe: View {
    @ObservedObject var coordinator: AppCoordinator
    @State private var tick = 0
    @State private var ranAction = false
    /// Ticks since the demo session was up (the family loads right after)
    @State private var readyTicks = 0
    private let timer = Timer.publish(every: 0.25, on: .main, in: .common).autoconnect()

    var body: some View {
        Text(state)
            .font(.system(size: 1))
            .opacity(0.02)
            .frame(width: 2, height: 2)
            .allowsHitTesting(false)
            .accessibilityElement(children: .ignore)
            .accessibilityIdentifier("uitest.probe")
            .accessibilityLabel("uitest.probe")
            .accessibilityValue(state)
            .onReceive(timer) { _ in
                tick &+= 1
                runActionIfReady()
            }
    }

    private var state: String {
        _ = tick
        let c = coordinator
        let me = c.authManager.currentUserId ?? c.currentUser?.id ?? ""
        let server = DemoURLProtocol.store?.activeSOS(for: me)
        let timelineSOS = c.timeline.filter { $0.type == .sosTriggered }.count
        return [
            "local=\(c.activeSOSEvent == nil ? "none" : "active")",
            "screen=\(c.isSOSScreenPresented ? 1 : 0)",
            "pending=\(c.pendingSOS == nil ? 0 : 1)",
            "concealed=\(c.sosConcealed ? 1 : 0)",
            "method=\(c.activeSOSEvent?.triggerMethod.rawValue ?? "-")",
            "server=\(server == nil ? "none" : "open")",
            "serverSilent=\(server?.silent == true ? 1 : 0)",
            "timelineSOS=\(timelineSOS)",
        ].joined(separator: ";")
    }

    private func runActionIfReady() {
        guard !ranAction, UITestHooks.isActive,
              (coordinator.authManager.currentUserId ?? coordinator.currentUser?.id) != nil,
              coordinator.isProtectedSide else { return }
        readyTicks += 1
        guard readyTicks >= 8 else { return }   // ~2 s: let the sample family load first
        let action = UITestHooks.action ?? ""
        ranAction = true
        if let style = UITestHooks.homeStyle { coordinator.setHomeStyle(style, syncToServer: false) }
        switch action {
        case "silentSOS":
            // What the card's second tap does (LiveActivityIntents): queue in the App
            // Group, the app picks it up. Where the App Group isn't available (an
            // unsigned simulator build) the queue keeps nothing: then the pickup's own
            // handler, the same call it makes.
            WidgetDataStore.enqueuePendingAction(.silentSOS)
            coordinator.processLockScreenEmergencyActions()
            if coordinator.activeSOSEvent == nil { coordinator.sendSilentSOSFromLockScreen() }
        default:
            break
        }
    }
}
#endif
