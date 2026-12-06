import WidgetKit
import SwiftUI
import ActivityKit

/// Lock screen Live Activity for the **被关怀者 (Protected Person)**.
/// Shows: who is guarding you, your status, SOS + check-in buttons.
struct ProtectedLiveActivity: Widget {

    private func L(_ key: String) -> String { WidgetDataStore.localized(key) }

    var body: some WidgetConfiguration {
        ActivityConfiguration(for: ProtectedActivityAttributes.self) { context in
            ProtectedLockScreenCard(state: context.state, userName: context.attributes.userName)
                .activityBackgroundTint((context.state.cardStyle ?? .stored).theme
                    .background(alert: context.state.status == .sosActive && context.state.rider == nil))
        } dynamicIsland: { context in
            // Settings → Lock screen card → Dynamic Island. iOS keeps a running card in
            // the island, so "off" draws it empty; low-key cards leave out the app name.
            let style = context.state.cardStyle ?? .stored
            let on = style.dynamicIsland
            let named = on && !style.discreet
            return DynamicIsland {
                DynamicIslandExpandedRegion(.leading) {
                    if named {
                    VStack(alignment: .leading, spacing: 4) {
                        HStack(spacing: 4) {
                            CardLogo(size: 16)
                            Text(WidgetDataStore.appName)
                                .font(.caption.bold())
                        }
                        let onDuty = context.state.guardians.filter(\.isOnDuty)
                        if !onDuty.isEmpty {
                            Text("\(onDuty.first!.name) \(L("la.on.duty"))")
                                .font(.caption2)
                                .foregroundStyle(.secondary)
                        }
                    }
                    }
                }
                DynamicIslandExpandedRegion(.trailing) {
                    if named {
                    VStack(alignment: .trailing, spacing: 4) {
                        Text("\(context.state.guardians.count)\(L("la.guardians"))")
                            .font(.caption.bold())
                        let online = context.state.guardians.filter(\.isOnline).count
                        Text("\(online)\(L("la.online"))")
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                    }
                    }
                }
                DynamicIslandExpandedRegion(.bottom) {
                    if !on {
                        Link(destination: URL(string: "shoudeng://open")!) {
                            Text(L("la.open.app")).font(.caption2).foregroundStyle(.secondary)
                        }
                    } else {
                    HStack(spacing: 8) {
                        // SOS button
                        Link(destination: URL(string: "shoudeng://sos")!) {
                            HStack(spacing: 4) {
                                Image(systemName: "exclamationmark.triangle.fill")
                                    .font(.caption)
                                Text(L("la.sos.button"))
                                    .font(.caption.weight(.semibold))
                            }
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 8)
                            .background(.red)
                            .foregroundStyle(.white)
                            .clipShape(Capsule())
                        }
                        // Check-in button (acts without opening the app)
                        Button(intent: LockScreenCheckInIntent()) {
                            HStack(spacing: 4) {
                                Image(systemName: "checkmark.circle.fill")
                                    .font(.caption)
                                Text(L("la.checkin.button"))
                                    .font(.caption.weight(.semibold))
                            }
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 8)
                            .background(SharedColors.safe.opacity(0.8))
                            .foregroundStyle(.white)
                            .clipShape(Capsule())
                        }
                        .buttonStyle(.plain)
                    }
                    }
                }
            } compactLeading: {
                if named {
                    HStack(spacing: 4) {
                        CardLogo(size: 16)
                        Text(WidgetDataStore.appName)
                            .font(.caption2.bold())
                    }
                } else if on {
                    Circle().fill(protectedStatusColor(context.state.status)).frame(width: 8, height: 8)
                }
            } compactTrailing: {
                if on, let rec = context.state.recording {
                    // Emergency recording: a red dot and the elapsed time
                    HStack(spacing: 3) {
                        Circle().fill(SharedColors.alert).frame(width: 7, height: 7)
                        Text(rec.startedAt, style: .timer)
                            .font(.caption2.bold())
                            .monospacedDigit()
                            .frame(maxWidth: 44)
                    }
                } else if named {
                let onDuty = context.state.guardians.first(where: \.isOnDuty)
                if let g = onDuty {
                    Text("\(g.name) \(L("la.on.duty"))")
                        .font(.caption2.bold())
                        .foregroundStyle(SharedColors.lamp)
                } else {
                    Text("\(context.state.guardians.count)\(L("la.guardians"))")
                        .font(.caption2.bold())
                        .foregroundStyle(SharedColors.lamp)
                }
                }
            } minimal: {
                if named {
                    ZStack {
                        // Logo inside a ring in the status colour
                        CardLogo(size: 18)
                        Circle()
                            .strokeBorder(protectedStatusColor(context.state.status), lineWidth: 2)
                    }
                } else if on {
                    Circle().fill(protectedStatusColor(context.state.status)).frame(width: 8, height: 8)
                }
            }
        }
    }

    // MARK: - Helpers

    private func protectedStatusColor(_ status: ProtectedActivityAttributes.OverallStatus) -> Color {
        switch status {
        case .normal: return SharedColors.safe
        case .sosActive: return SharedColors.alert
        case .timerRunning: return .blue
        case .pendingCheckIn: return SharedColors.warning
        }
    }
}
