import WidgetKit
import SwiftUI
import ActivityKit

/// Guardian lock-screen alert: someone I look after has shown no activity (or their
/// phone has been offline) for long. Started by the server (push-to-start), amber —
/// it asks for attention, it is not an SOS.
///
/// Lock screen: logo + app name + since, the person's name, the push's title and body,
/// and "I'll contact them" · "They're safe" (both open the app:
/// `shoudeng://watch/<protectedId>?ack=contacting|safe&kind=<kind>`).
struct GuardianAlertLiveActivity: Widget {

    var body: some WidgetConfiguration {
        ActivityConfiguration(for: GuardianAlertAttributes.self) { context in
            let style = LockScreenCardStyle.stored
            GuardianAlertLockScreenCard(attributes: context.attributes, state: context.state, style: style)
                .activityBackgroundTint(style.theme.background(alert: true))
                .activitySystemActionForegroundColor(GuardianAlertPalette.amber(light: style.theme.isLight))
        } dynamicIsland: { context in
            // Settings → Lock screen card → Dynamic Island "off" draws the island empty,
            // as the other cards do; low-key cards leave out the app name
            let style = LockScreenCardStyle.stored
            let on = style.dynamicIsland
            let amber = GuardianAlertPalette.amber(light: false)
            let state = context.state
            let attributes = context.attributes
            return DynamicIsland {
                DynamicIslandExpandedRegion(.leading) {
                    if on {
                        HStack(spacing: 6) {
                            Image(systemName: "exclamationmark.circle.fill")
                                .foregroundStyle(amber)
                            Text(attributes.protectedName)
                                .font(.headline)
                                .lineLimit(1)
                        }
                    }
                }
                DynamicIslandExpandedRegion(.trailing) {
                    if on, let hours = GuardianAlertSince.hours(since: state.since), hours >= 1 {
                        Text(GuardianAlertCopy.hours(hours))
                            .font(.caption.bold())
                            .foregroundStyle(amber)
                    }
                }
                DynamicIslandExpandedRegion(.bottom) {
                    if on {
                        VStack(spacing: 8) {
                            Text(state.title.isEmpty ? GuardianAlertCopy.header(for: state) : state.title)
                                .font(.subheadline.weight(.semibold))
                                .lineLimit(2)
                                .frame(maxWidth: .infinity, alignment: .leading)
                            GuardianAlertButtons(protectedId: attributes.protectedId, kind: state.kind,
                                                 light: false, height: 34)
                        }
                    } else {
                        Link(destination: GuardianAlertLink.url(protectedId: attributes.protectedId,
                                                                action: .contacting, kind: state.kind)
                             ?? URL(string: "shoudeng://open")!) {
                            Text(WidgetDataStore.localized("la.open.app")).font(.caption2).foregroundStyle(.secondary)
                        }
                    }
                }
            } compactLeading: {
                if on {
                    Image(systemName: "exclamationmark.circle.fill")
                        .foregroundStyle(amber)
                }
            } compactTrailing: {
                if on {
                    if let hours = GuardianAlertSince.hours(since: state.since), hours >= 1 {
                        Text(GuardianAlertCopy.hours(hours))
                            .font(.caption2.bold())
                            .foregroundStyle(amber)
                    } else {
                        Text(GuardianAlertPalette.initial(of: attributes.protectedName))
                            .font(.caption2.bold())
                            .foregroundStyle(amber)
                    }
                }
            } minimal: {
                if on {
                    Image(systemName: "exclamationmark.circle.fill")
                        .foregroundStyle(amber)
                }
            }
            .widgetURL(GuardianAlertLink.url(protectedId: attributes.protectedId, action: .contacting, kind: state.kind))
            .keylineTint(amber)
        }
    }
}

// MARK: - Lock screen

/// Fits the lock screen's 160 pt: the body gives way first (up to 3 lines).
struct GuardianAlertLockScreenCard: View {
    let attributes: GuardianAlertAttributes
    let state: GuardianAlertAttributes.ContentState
    let style: LockScreenCardStyle

    private var light: Bool { style.theme.isLight }
    private var amber: Color { GuardianAlertPalette.amber(light: light) }
    private var primary: Color { style.theme.primary }
    private var secondary: Color { style.theme.secondary }
    private var language: String { WidgetDataStore.currentLanguage }

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            // Logo · app name · since
            HStack(spacing: 6) {
                CardLogo(size: 16)
                if !style.discreet {
                    Text(WidgetDataStore.appName)
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(secondary)
                        .lineLimit(1)
                }
                Spacer(minLength: 4)
                if let since = state.sinceDate {
                    sinceText(since)
                }
            }

            // The person, big, and the header in amber
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(attributes.protectedName)
                    .font(.system(size: 20, weight: .bold))
                    .foregroundStyle(primary)
                    .lineLimit(1)
                    .minimumScaleFactor(0.7)
                Spacer(minLength: 4)
                HStack(spacing: 4) {
                    Image(systemName: "exclamationmark.circle.fill")
                    Text(GuardianAlertCopy.header(for: state))
                        .lineLimit(1)
                        .minimumScaleFactor(0.8)
                }
                .font(.system(size: 13, weight: .bold))
                .foregroundStyle(amber)
            }

            if !state.title.isEmpty {
                Text(state.title)
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(primary)
                    .lineLimit(1)
                    .minimumScaleFactor(0.85)
            }
            if !state.body.isEmpty {
                Text(state.body)
                    .font(.system(size: 13))
                    .foregroundStyle(secondary)
                    .lineLimit(3)
                    // Gives way first when the card would be taller than the lock screen allows
                    .layoutPriority(-1)
            }

            Spacer(minLength: 0)

            GuardianAlertButtons(protectedId: attributes.protectedId, kind: state.kind, light: light, height: 30)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
    }

    /// "14 hours, 3 minutes ago" that keeps counting on the lock screen (a fixed
    /// "14 h" would stay as it was until the next push), in the app's language
    private func sinceText(_ since: Date) -> some View {
        HStack(spacing: 0) {
            let prefix = GuardianAlertCopy.text(.sincePrefix, language: language)
            let suffix = GuardianAlertCopy.text(.sinceSuffix, language: language)
            if !prefix.isEmpty { Text(prefix) }
            Text(min(since, Date()), style: .relative)
            if !suffix.isEmpty { Text(suffix) }
        }
        .font(.system(size: 12, weight: .medium))
        .foregroundStyle(secondary)
        .lineLimit(1)
        .minimumScaleFactor(0.7)
        .environment(\.locale, Locale(identifier: GuardianAlertCopy.normalized(language)))
    }
}

/// "I'll contact them" (amber) · "They're safe" (tinted). Both open the app, which
/// shows the person and the amber sheet; one tap there answers.
struct GuardianAlertButtons: View {
    let protectedId: String
    let kind: String
    let light: Bool
    let height: CGFloat

    var body: some View {
        let amber = GuardianAlertPalette.amber(light: light)
        HStack(spacing: 8) {
            if let url = GuardianAlertLink.url(protectedId: protectedId, action: .contacting, kind: kind) {
                Link(destination: url) {
                    label(icon: "phone.arrow.up.right.fill", title: GuardianAlertCopy.text(.contacting))
                        .foregroundStyle(GuardianAlertPalette.onAmber)
                        .background(amber, in: Capsule())
                }
            }
            if let url = GuardianAlertLink.url(protectedId: protectedId, action: .safe, kind: kind) {
                Link(destination: url) {
                    label(icon: "checkmark.circle.fill", title: GuardianAlertCopy.text(.safe))
                        .foregroundStyle(amber)
                        .background(amber.opacity(light ? 0.16 : 0.2), in: Capsule())
                }
            }
        }
        .frame(height: height)
    }

    private func label(icon: String, title: String) -> some View {
        HStack(spacing: 5) {
            Image(systemName: icon).font(.system(size: 13, weight: .semibold))
            Text(title).font(.system(size: 14, weight: .semibold))
                .lineLimit(1).minimumScaleFactor(0.7)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(title)
    }
}

enum GuardianAlertPalette {
    /// Amber, readable on the card's dark backgrounds / on the light one
    static func amber(light: Bool) -> Color {
        light ? Color(red: 0.62, green: 0.40, blue: 0.02) : Color(red: 0.98, green: 0.72, blue: 0.25)
    }
    /// Text on an amber button
    static let onAmber = Color(red: 0.16, green: 0.10, blue: 0.0)

    /// First character of the name, for the compact island
    static func initial(of name: String) -> String {
        name.trimmingCharacters(in: .whitespaces).first.map { String($0).uppercased() } ?? "!"
    }
}
