import Foundation
import SwiftUI

// MARK: - Watch: phone offline, no activity for long, late on a shared trip
//
// Guardian side: acknowledge ("I'll contact them" / "They're safe") and per-person
// settings. The person's own side: "Are you OK?" and their inactivity settings.
// Contract: docs/design/inactivity-next-stop-api.md §3–§7. In the demo the same calls
// are answered by DemoStore.

/// An alert that wants the guardian's attention now (amber, full screen; not SOS red)
struct WatchAlert: Identifiable, Equatable {
    var id: String { "\(personId)-\(kind.rawValue)" }
    var personId: String
    var personName: String
    var kind: WatchAck.Kind
    var title: String
    var body: String
    var level: Int
}

/// UI state for watch alerts (kept out of AppCoordinator's stored properties)
@MainActor
final class WatchAlertCenter: ObservableObject {
    static let shared = WatchAlertCenter()

    /// Guardian: the amber full-screen alert
    @Published var alert: WatchAlert?
    /// The person: "Are you OK?" (an INACTIVITY_CHECK push came in)
    @Published var askingIfOK = false

    /// Data keys the server puts in watch pushes (services/watchPush.ts)
    nonisolated static func kind(ofPush type: String?) -> WatchAck.Kind? {
        switch type {
        case "inactivity_alert": return .inactivity
        case "device_offline": return .offline
        case "trip_late": return .late
        default: return nil
        }
    }

    /// Push types after which the guardian's list should be read again
    nonisolated static let refreshTypes: Set<String> = [
        "inactivity_alert", "device_offline", "attention_ack", "trip_started", "trip_arrived", "trip_late",
    ]
}

extension AppCoordinator {
    static let notifDeviceOfflineKey = "notif_device_offline"
    static let notifInactivityKey = "notif_inactivity"

    // MARK: Guardian

    /// "I'll contact them" / "They're safe". The others are told by the server.
    @MainActor
    @discardableResult
    func acknowledgeWatch(personId: String, kind: WatchAck.Kind, action: WatchAck.Action) async -> Bool {
        do {
            let watch: GuardianWatch = try await apiClient.post(
                "/v1/guardian/watch/\(personId)/ack", body: WatchAck(kind: kind, action: action))
            applyWatch(watch, to: personId)
            if WatchAlertCenter.shared.alert?.personId == personId { WatchAlertCenter.shared.alert = nil }
            GuardianAlertActivityHooks.end(personId)
            return true
        } catch {
            #if DEBUG
            print("[Watch] ack failed: \(error)")
            #endif
            return false
        }
    }

    /// This guardian's settings for one person (threshold, ask first, real activity only)
    @discardableResult
    func saveWatchSettings(personId: String, _ settings: WatchSettings) async -> Bool {
        do {
            let watch: GuardianWatch = try await apiClient.put("/v1/guardian/watch/\(personId)/settings", body: settings)
            applyWatch(watch, to: personId)
            return true
        } catch {
            #if DEBUG
            print("[Watch] settings failed: \(error)")
            #endif
            return false
        }
    }

    func applyWatch(_ watch: GuardianWatch, to personId: String) {
        guard let i = protectedPersons.firstIndex(where: { $0.id == personId }) else { return }
        protectedPersons[i].watch = watch
        personStatusVersion += 1
    }

    /// A watch push arrived (in front or tapped): reload the list; an alert for me shows
    /// the amber sheet when `present` (tapped, or the app is open)
    @MainActor
    func handleWatchPush(_ info: [AnyHashable: Any], present: Bool) {
        let type = info["type"] as? String ?? info["action"] as? String
        guard let type, WatchAlertCenter.refreshTypes.contains(type) else { return }
        Task { await fetchProtectedPersons(force: true) }
        let personId = info["protectedId"] as? String ?? info["person_id"] as? String ?? ""
        if type == "attention_ack", !personId.isEmpty {
            // Someone else took it: the alert can go
            if WatchAlertCenter.shared.alert?.personId == personId { WatchAlertCenter.shared.alert = nil }
            GuardianAlertActivityHooks.end(personId)
            return
        }
        guard present, let kind = WatchAlertCenter.kind(ofPush: type), !personId.isEmpty else { return }
        let aps = info["aps"] as? [String: Any]
        let alert = aps?["alert"] as? [String: Any]
        let name = protectedPersons.first(where: { $0.id == personId })?.user.displayName ?? ""
        WatchAlertCenter.shared.alert = WatchAlert(
            personId: personId, personName: name, kind: kind,
            title: alert?["title"] as? String ?? name,
            body: alert?["body"] as? String ?? "",
            level: Int(info["level"] as? String ?? "") ?? (info["level"] as? Int) ?? 2)
    }

    /// From the lock-screen card: shoudeng://watch/<personId>?ack=contacting|safe&kind=…
    /// Like every other link it never acts by itself (any app can open a URL): it opens
    /// the person and the amber sheet, where one tap answers.
    @MainActor
    func handleWatchLink(_ url: URL) -> Bool {
        guard url.scheme == "shoudeng", url.host == "watch", isGuardianSide else { return false }
        let personId = url.pathComponents.dropFirst().first ?? ""
        guard let person = protectedPersons.first(where: { $0.id == personId }) else { return false }
        let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
        let kind = items.first { $0.name == "kind" }?.value.flatMap(WatchAck.Kind.init(rawValue:))
            ?? person.watch?.concern()?.ackKind ?? .inactivity
        if userRole != .guardian { switchHome(to: .family) }
        pendingPersonDetailId = personId
        let lang = LanguageManager.shared
        WatchAlertCenter.shared.alert = WatchAlert(
            personId: personId, personName: person.user.displayName, kind: kind,
            title: person.watchHeadline(lang) ?? person.user.displayName,
            body: "", level: 2)
        return true
    }

    // MARK: The person's own side

    func fetchMyInactivitySettings() async -> PersonInactivitySettings? {
        try? await apiClient.get("/v1/protected/inactivity-settings")
    }

    func saveMyInactivitySettings(_ settings: PersonInactivitySettings) async -> PersonInactivitySettings? {
        try? await apiClient.put("/v1/protected/inactivity-settings", body: settings)
    }

    /// "I'm OK": ends the question without telling the family
    @MainActor
    @discardableResult
    func answerInactivityCheck() async -> Bool {
        WatchAlertCenter.shared.askingIfOK = false
        do {
            let _: SuccessResponse = try await apiClient.post("/v1/protected/inactivity/ok", body: EmptyBody())
            return true
        } catch {
            // Queued so it still counts once there is a network
            apiClient.postQueued("/v1/protected/inactivity/ok", body: EmptyBody())
            return false
        }
    }
}

/// Where the guardian alert Live Activity plugs in (set up at launch)
enum GuardianAlertActivityHooks {
    nonisolated(unsafe) static var endAlert: ((String) -> Void)?
    static func end(_ personId: String) { endAlert?(personId) }
}
