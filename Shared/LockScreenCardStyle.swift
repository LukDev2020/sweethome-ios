import SwiftUI

// MARK: - Lock-screen card style
//
// Chosen in Settings → Lock screen card. Saved in the App Group (so the widget can read
// it) and also carried in each Live Activity update, which is what makes the card
// redraw when the style changes.
//
// The system cuts a lock-screen Live Activity off at 160 pt. Bigger text therefore
// means fewer rows: every row has a fixed height per text size, and a style only
// offers the rows that fit (`fits`).

struct LockScreenCardStyle: Codable, Hashable {

    enum TextSize: String, Codable, CaseIterable {
        case standard, large, extraLarge
        var scale: CGFloat {
            switch self {
            case .standard: return 1.0
            case .large: return 1.15
            case .extraLarge: return 1.3
            }
        }
    }

    enum Theme: String, Codable, CaseIterable {
        case graphite, navy, midnight, forest, plum, light
        var background: Color {
            switch self {
            case .graphite: return Color(red: 0.145, green: 0.153, blue: 0.169)
            case .navy: return SharedColors.ink
            case .midnight: return Color(red: 0.05, green: 0.05, blue: 0.07)
            case .forest: return Color(red: 0.08, green: 0.22, blue: 0.17)
            case .plum: return Color(red: 0.24, green: 0.11, blue: 0.24)
            case .light: return Color(red: 0.98, green: 0.97, blue: 0.94)
            }
        }
        /// During an SOS the dark backgrounds turn a shade warmer: noticeable to the
        /// person, not a red flag to someone glancing at the phone
        func background(alert: Bool) -> Color {
            guard alert else { return background }
            switch self {
            case .graphite: return Color(red: 0.165, green: 0.145, blue: 0.141)
            case .navy: return Color(red: 0.13, green: 0.12, blue: 0.2)
            case .midnight: return Color(red: 0.09, green: 0.06, blue: 0.07)
            case .forest, .plum, .light: return background
            }
        }
        var isLight: Bool { self == .light }
        /// Main text
        var primary: Color { isLight ? SharedColors.ink : .white }
        /// Labels and secondary text
        var secondary: Color { isLight ? SharedColors.ink.opacity(0.62) : .white.opacity(0.7) }
    }

    enum Accent: String, Codable, CaseIterable {
        case slate, lantern, gold, teal, green, sky
        var color: Color {
            switch self {
            case .slate: return Color(red: 0.58, green: 0.64, blue: 0.72)
            case .lantern: return SharedColors.lamp
            case .gold: return Color(red: 0.91, green: 0.64, blue: 0.24)
            case .teal: return Color(red: 0.18, green: 0.62, blue: 0.66)
            case .green: return Color(red: 0.25, green: 0.65, blue: 0.43)
            case .sky: return Color(red: 0.35, green: 0.6, blue: 0.95)
            }
        }
    }

    /// Optional rows of the protected person's card (the header is always there).
    /// The card draws them in this order.
    enum Section: String, Codable, CaseIterable {
        case checkIn, latest, contact, note, medical, actions
    }

    /// Buttons the person can put on the card (Settings → Lock screen card → Buttons)
    enum Action: String, Codable, CaseIterable {
        case sos, silentSOS, fakeCall, checkIn, location, callFamily, callEmergency
        /// Emergency audio recording (iOS 18+: starts on the lock screen; iOS 17: opens
        /// the app). Never part of a template: the person adds it after the consent sheet.
        case record
        /// Emergency video (iOS 18+: opens the lock-screen camera, no unlock; iOS 17:
        /// opens the app's camera). Like `record`, added only after the consent sheet.
        case video
        /// SOS and silent SOS: one of them is always on the card
        var isSOS: Bool { self == .sos || self == .silentSOS }
        var icon: String {
            switch self {
            case .sos: return "sos"
            case .silentSOS: return "speaker.slash"
            case .fakeCall: return "phone.arrow.down.left"
            case .checkIn: return "checkmark"
            case .location: return "location.fill"
            case .callFamily: return "phone.fill"
            case .callEmergency: return "cross.case.fill"
            case .record: return "record.circle"
            case .video: return "video.circle"
            }
        }
        var tone: Tone {
            switch self {
            case .sos, .callEmergency: return .sos
            case .silentSOS, .record, .video: return .warn
            case .checkIn, .callFamily: return .safe
            case .fakeCall, .location: return .info
            }
        }
    }

    enum ButtonSize: String, Codable, CaseIterable { case regular, large }

    /// Ready-made layouts. Picking one sets the rows, buttons and sizes; colours stay.
    enum Template: String, CaseIterable {
        case everyday, bigClear, medical, walking, discreet
        var icon: String {
            switch self {
            case .everyday: return "rectangle.grid.1x2"
            case .bigClear: return "textformat.size.larger"
            case .medical: return "staroflife"
            case .walking: return "figure.walk"
            case .discreet: return "eye.slash"
            }
        }
    }

    static let maxButtons = 6

    var textSize: TextSize = .standard
    var theme: Theme = .graphite
    var accent: Accent = .slate
    var sections: [Section] = [.checkIn, .latest, .actions]
    /// Card buttons in the person's order (1–6, at least one SOS kind). One-tap
    /// recording and video are on the card from the start (before the recording
    /// consent, tapping them says to open the app and set it up first).
    var buttons: [Action] = [.sos, .silentSOS, .fakeCall, .checkIn, .record, .video]
    var buttonSize: ButtonSize = .regular
    /// The "Note" row: the person's own words ("Diabetic – sugar in my left pocket")
    var note: String = ""
    /// Low-key: no app name, logo or family faces; buttons show icons only
    var discreet: Bool = false
    /// Off: the card stays on the lock screen but shows nothing in the Dynamic Island
    var dynamicIsland: Bool = true
    /// 2: saved after Record / Video joined the templates (see the decoder)
    var buttonsVersion: Int = 2

    static let standard = LockScreenCardStyle()
    static let noteLimit = 40

    // MARK: Templates

    func applying(_ template: Template) -> LockScreenCardStyle {
        var copy = self
        copy.discreet = false
        copy.buttonSize = .regular
        switch template {
        case .everyday:
            copy.textSize = .standard
            copy.sections = [.checkIn, .latest, .actions]
            copy.buttons = [.sos, .silentSOS, .fakeCall, .checkIn, .record, .video]
        case .bigClear:
            copy.textSize = .large
            copy.sections = [.checkIn, .actions]
            copy.buttons = [.sos, .checkIn]
            copy.buttonSize = .large
        case .medical:
            copy.textSize = .standard
            copy.sections = [.contact, .medical, .actions]
            copy.buttons = [.sos, .callFamily, .checkIn]
        case .walking:
            copy.textSize = .standard
            copy.sections = [.latest, .actions]
            copy.buttons = [.sos, .silentSOS, .fakeCall, .location, .record, .video]
        case .discreet:
            copy.textSize = .standard
            copy.sections = [.checkIn, .actions]
            copy.buttons = [.silentSOS, .fakeCall, .checkIn]
            copy.discreet = true
        }
        return copy
    }

    /// The template this style was made from, if it hasn't been changed since (colours
    /// and the note don't count); nil: "Custom"
    var template: Template? {
        Template.allCases.first { t in
            let made = applying(t)
            return made.textSize == textSize && Set(made.sections) == Set(sections) && made.buttons == buttons
                && made.buttonSize == buttonSize && made.discreet == discreet
        }
    }

    /// Buttons as drawn: known, no repeats, at most six, and never without an SOS
    var visibleButtons: [Action] {
        var out: [Action] = []
        for b in buttons where !out.contains(b) { out.append(b) }
        out = Array(out.prefix(Self.maxButtons))
        if !out.contains(where: \.isSOS) {
            if out.count == Self.maxButtons { out.removeLast() }
            out.insert(.sos, at: 0)
        }
        return out
    }

    // MARK: Calm status colours
    //
    // Buttons and status text use dimmed colours on a tinted background instead of
    // solid red / green, so the lock screen stays quiet. Same meaning on every theme.

    enum Tone { case sos, safe, warn, info }

    /// Text and icon colour of a tone on this card's background
    func ink(_ tone: Tone) -> Color {
        let light = theme.isLight
        switch tone {
        case .sos:  return light ? Color(red: 0.56, green: 0.29, blue: 0.25) : Color(red: 0.89, green: 0.70, blue: 0.66)
        case .safe: return light ? Color(red: 0.25, green: 0.38, blue: 0.31) : Color(red: 0.72, green: 0.80, blue: 0.75)
        case .warn: return light ? Color(red: 0.48, green: 0.37, blue: 0.16) : Color(red: 0.84, green: 0.76, blue: 0.61)
        case .info: return light ? Color(red: 0.27, green: 0.34, blue: 0.42) : Color(red: 0.73, green: 0.77, blue: 0.82)
        }
    }

    /// Background of a button / chip in a tone
    func fill(_ tone: Tone) -> Color {
        let base: Color
        switch tone {
        case .sos:  base = Color(red: 0.79, green: 0.54, blue: 0.50)
        case .safe: base = Color(red: 0.58, green: 0.67, blue: 0.61)
        case .warn: base = Color(red: 0.78, green: 0.67, blue: 0.45)
        case .info: base = Color(red: 0.58, green: 0.64, blue: 0.72)
        }
        return base.opacity(theme.isLight ? 0.22 : 0.2)
    }

    func with(textSize: TextSize) -> LockScreenCardStyle {
        var copy = self
        copy.textSize = textSize
        return copy
    }

    // MARK: Fit (160 pt lock-screen limit)

    static let heightLimit: CGFloat = 160
    static let verticalPadding: CGFloat = 10
    static let rowSpacing: CGFloat = 6

    var s: CGFloat { textSize.scale }
    var headerHeight: CGFloat { 26 * s }

    func height(of section: Section) -> CGFloat {
        switch section {
        case .checkIn, .latest, .contact, .note: return 20 * s
        case .medical: return 24 * s
        case .actions: return (buttonSize == .large ? 54 : 38) * s
        }
    }

    /// Button row of the countdown and SOS cards (their layout is fixed)
    var regularButtonHeight: CGFloat { 38 * s }

    /// Height of the protected card with these rows
    func protectedHeight(_ rows: [Section]) -> CGFloat {
        headerHeight + rows.map(height(of:)).reduce(0, +)
            + CGFloat(rows.count) * Self.rowSpacing + 2 * Self.verticalPadding
    }

    func fits(_ rows: [Section]) -> Bool { protectedHeight(rows) <= Self.heightLimit }

    /// The rows the card draws: the chosen ones in a fixed order, dropping the least
    /// important if they don't fit (a style saved with a smaller text size).
    var visibleSections: [Section] {
        var rows = Section.allCases.filter(sections.contains)
        for drop in Self.dropOrder where !fits(rows) {
            rows.removeAll { $0 == drop }
        }
        return rows
    }

    /// Least important first: the row that goes when there isn't room
    static let dropOrder: [Section] = [.latest, .checkIn, .note, .contact, .medical, .actions]

    /// Guardian card: header, as many person rows as fit, call button
    var guardianHeaderHeight: CGFloat { 24 * s }
    var guardianRowHeight: CGFloat { 20 * s }
    var guardianButtonHeight: CGFloat { 32 * s }
    /// 3 at standard size, 2 at large, 1 at extra large
    var guardianPersonRows: Int {
        let free = Self.heightLimit - 2 * Self.verticalPadding - guardianHeaderHeight - guardianButtonHeight - 2 * Self.rowSpacing
        return max(1, min(3, Int((free + Self.rowSpacing) / (guardianRowHeight + Self.rowSpacing))))
    }

    // MARK: Storage (App Group)

    private static let key = "lockscreen_card_style"

    static var stored: LockScreenCardStyle {
        guard let data = UserDefaults(suiteName: WidgetDataStore.appGroupId)?.data(forKey: key),
              let style = try? JSONDecoder().decode(LockScreenCardStyle.self, from: data) else { return .standard }
        return style
    }

    /// Build 61: cards still on the old default colours (navy + lantern red) move once
    /// to the calm default (graphite + slate). Returns true if it changed the style.
    /// Choosing navy + lantern again later sticks (the move happens only once).
    @discardableResult
    static func migrateToCalmDefaultIfNeeded(defaults: UserDefaults? = UserDefaults(suiteName: WidgetDataStore.appGroupId)) -> Bool {
        let flag = "lockscreen_style_calm_default_v1"
        guard let defaults, !defaults.bool(forKey: flag) else { return false }
        defaults.set(true, forKey: flag)
        guard let data = defaults.data(forKey: key),
              var style = try? JSONDecoder().decode(LockScreenCardStyle.self, from: data),
              style.theme == .navy, style.accent == .lantern else { return false }
        style.theme = .graphite
        style.accent = .slate
        guard let encoded = try? JSONEncoder().encode(style) else { return false }
        defaults.set(encoded, forKey: key)
        return true
    }

    func save() {
        guard let data = try? JSONEncoder().encode(self) else { return }
        UserDefaults(suiteName: WidgetDataStore.appGroupId)?.set(data, forKey: Self.key)
    }
}

// Every field is optional when decoding: a style saved by an older version (or carried
// in an older card's state) keeps what it had and gets the defaults for the rest.
extension LockScreenCardStyle {
    enum CodingKeys: String, CodingKey {
        case textSize, theme, accent, sections, buttons, buttonSize, note, discreet, dynamicIsland, buttonsVersion
    }

    /// Template buttons before Record / Video were added to them (build 76 and older)
    static let oldEveryday: [Action] = [.sos, .silentSOS, .fakeCall, .checkIn]
    static let oldWalking: [Action] = [.sos, .silentSOS, .fakeCall, .location]

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let d = LockScreenCardStyle.standard
        textSize = (try? c.decodeIfPresent(TextSize.self, forKey: .textSize)) ?? d.textSize
        theme = (try? c.decodeIfPresent(Theme.self, forKey: .theme)) ?? d.theme
        accent = (try? c.decodeIfPresent(Accent.self, forKey: .accent)) ?? d.accent
        // Unknown rows / buttons (from a newer version) are skipped, not fatal
        sections = (try? c.decodeIfPresent([String].self, forKey: .sections))
            .map { $0.compactMap(Section.init(rawValue:)) } ?? d.sections
        buttons = (try? c.decodeIfPresent([String].self, forKey: .buttons))
            .map { $0.compactMap(Action.init(rawValue:)) } ?? d.buttons
        // Saved with the old "Everyday" / "Walking" buttons, unchanged: they get the
        // one-tap Record and Video that those templates now have
        // (once: a style saved since then keeps what the person chose)
        let version = (try? c.decodeIfPresent(Int.self, forKey: .buttonsVersion)) ?? 1
        if version < 2, buttons == Self.oldEveryday || buttons == Self.oldWalking { buttons += [.record, .video] }
        buttonsVersion = 2
        buttonSize = (try? c.decodeIfPresent(ButtonSize.self, forKey: .buttonSize)) ?? d.buttonSize
        note = (try? c.decodeIfPresent(String.self, forKey: .note)) ?? d.note
        discreet = (try? c.decodeIfPresent(Bool.self, forKey: .discreet)) ?? d.discreet
        dynamicIsland = (try? c.decodeIfPresent(Bool.self, forKey: .dynamicIsland)) ?? d.dynamicIsland
    }
}
