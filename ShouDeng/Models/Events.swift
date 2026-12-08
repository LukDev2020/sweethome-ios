import Foundation

// MARK: - SOS Event

struct SOSEvent: Codable, Identifiable {
    var id: String
    let protectedPersonId: String
    let triggeredAt: Date
    let triggerMethod: SOSTriggerMethod
    let location: Location?
    let batteryLevel: Double?
    var escalationState: EscalationState
    var resolvedAt: Date?
    var resolvedBy: String?          // Guardian ID who clicked "I've taken over"
    var resolution: SOSResolution?
    /// Device-local id sent with the trigger; the server maps it to the real event.
    var clientSOSId: String? = nil

    var isActive: Bool { resolvedAt == nil }

    var elapsedSeconds: TimeInterval {
        let end = resolvedAt ?? Date()
        return end.timeIntervalSince(triggeredAt)
    }
}

enum SOSTriggerMethod: String, Codable {
    case longPress           // In-app 3-second hold
    case watchQuickAction    // Apple Watch complication/shortcut
    case bluetoothButton     // External BT panic button
    case duressPassword      // Entered duress PIN — looks normal, silently alerts
    case fallDetection       // Automatic from fall algorithm
    case voiceWakeWord       // "Help me" / custom phrase (V3)
    case audioDistress       // On-device scream/distress sound detection
    case voiceCommand        // On-device speech recognition ("救命", "help")
    case widgetTap           // One-tap SOS from home screen widget (SafeTap)
    case deadManSwitch       // Countdown timer expired without user dismissal
    case crashReport         // Rider tapped "I've crashed" and said they're hurt
    // Silent SOS paths, each with its own method so guardians (and the server) know
    // what happened; all of them are also sent with `silent: true`
    case lockScreenSilent    // Second tap on "Silent SOS" on the lock-screen card
    case disguiseReveal      // Disguise unlock gesture with "silent SOS on reveal" on
    case fakeCall            // Fake call answered then ended with "SOS when it ends" on

    /// Must not make sound or show anything on this phone (attacker may be watching).
    var isSilent: Bool {
        switch self {
        case .duressPassword, .lockScreenSilent, .disguiseReveal, .fakeCall: return true
        default: return false
        }
    }
}

enum SOSResolution: String, Codable {
    case guardianConfirmedSafe
    case protectedCancelled
    case responderHandled
    case falseAlarm
    case timeout
}

// MARK: - Escalation

enum EscalationState: String, Codable {
    case initiated           // SOS just fired
    case hop1_notified       // On-duty guardian notified, waiting response
    case hop1_acknowledged   // Guardian saw it
    case hop2_allNotified    // All guardians + backup contacts notified (push + SMS)
    case hop3_voiceCalling   // Auto voice call loop in progress
    case hop3_exhausted      // All voice call attempts exhausted, no pickup
    case frozen              // Someone clicked "I've taken over"
    case resolved
    case hop4_shareSent      // Emergency link texted to guardians
    case exhausted           // All voice rounds done without a response
    case no_guardians        // Nobody to escalate to — emergency contacts texted
    case unknown             // Newer server state this build doesn't know

    init(from decoder: Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        self = EscalationState(rawValue: raw) ?? .unknown
    }
}

// MARK: - Check-In

struct CheckInEvent: Codable, Identifiable {
    let id: String
    let userId: String
    let timestamp: Date
    let location: Location?
    let note: String?            // Optional "I'm at school" etc.

    static func create(userId: String, location: Location?) -> CheckInEvent {
        CheckInEvent(
            id: UUID().uuidString,
            userId: userId,
            timestamp: Date(),
            location: location,
            note: nil
        )
    }
}

// MARK: - Timeline Entry

struct TimelineEntry: Codable, Identifiable {
    let id: String
    let timestamp: Date
    let type: TimelineEntryType
    let description: String
    let detail: String?
    /// "home": the phone noticed the person got home (arrivalReport). The server's
    /// description is not in the reader's language, so the app words it itself.
    var kind: String? = nil
    /// Structured values from the server (method, resolution, place name…): the app
    /// words the entry from type + params in the reader's language (TimelineText);
    /// `description` is the fallback. Absent on older entries and local ones.
    var params: [String: String]? = nil

    var isHomeArrival: Bool { type == .arrivalReport && kind == "home" }

    private enum CodingKeys: String, CodingKey { case id, timestamp, type, description, detail, kind, params }
}

extension TimelineEntry {
    /// Tolerant on the optional parts: an odd `params` (or kind / detail) never drops the entry
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        timestamp = try c.decode(Date.self, forKey: .timestamp)
        type = try c.decode(TimelineEntryType.self, forKey: .type)
        description = c.lossy(String.self, .description) ?? ""
        detail = c.lossy(String.self, .detail)
        kind = c.lossy(String.self, .kind)
        params = c.lossy([String: String].self, .params)
    }
}

enum TimelineEntryType: String, Codable, CaseIterable {
    case checkIn
    case sosTriggered
    case sosResolved
    case enteredSafeZone
    case leftSafeZone
    case missedCheckIn
    case guardianAlert
    case batteryLow
    case phoneInactive
    case fallDetected
    case locationUpdate
    case homeTimerSet
    case homeTimerDismissed
    case homeTimerExpired
    case arrivalReport
    case itineraryAdded
    case trackingPaused
    case trackingResumed
    // Written by the backend (device.ts, silentAlarm*.ts, voiceNote.ts)
    case bleSeparation = "ble_separation"
    case silentAlarmConfirmed = "silent_alarm_confirmed"
    case silentAlarmMissed = "silent_alarm_missed"
    case silentAlarmEscalated = "silent_alarm_escalated"
    case voiceNote
    /// A rider reported a crash (safetyEvents.ts reportCrash)
    case crashReported
    /// Someone made a police report (incident report) about the person (incidentReport.ts)
    case incidentReport
    /// Any type this build doesn't know yet — shown generically instead of
    /// failing the whole timeline decode.
    case other

    init(from decoder: Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        self = TimelineEntryType(serverType: raw)
    }

    /// The server writes some types in snake_case (`silent_alarm_missed`,
    /// `ble_separation`) and the rest in camelCase; stored data keeps both. Either
    /// spelling of a type maps to the same case; anything unknown is `.other`.
    init(serverType raw: String) {
        if let exact = TimelineEntryType(rawValue: raw) {
            self = exact
            return
        }
        self = Self.byNormalizedName[Self.normalized(raw)] ?? .other
    }

    private static func normalized(_ s: String) -> String {
        s.replacingOccurrences(of: "_", with: "").replacingOccurrences(of: "-", with: "").lowercased()
    }

    private static let byNormalizedName: [String: TimelineEntryType] = {
        var map: [String: TimelineEntryType] = [:]
        for type in allCases where type != .other {
            map[normalized(type.rawValue)] = type
            // The Swift case name too (rawValue may be the snake_case form)
            map[normalized(String(describing: type))] = type
        }
        return map
    }()
}

// MARK: - Safe Zone

struct SafeZone: Codable, Identifiable {
    let id: String
    var name: String                 // "Home", "School", "Work"
    var latitude: Double
    var longitude: Double
    var radius: Double               // meters
    var isAutoSuggested: Bool        // true if from dwell-point clustering
    var visitFrequency: Int          // Times visited in last 30 days
    var typicalHours: ClosedRange<Int>?  // e.g. 22...7 for home

    var coordinate: (Double, Double) { (latitude, longitude) }
}

// MARK: - Alert

struct Alert: Codable, Identifiable {
    let id: String
    let timestamp: Date
    let level: AlertLevel
    let title: String
    let body: String
    let reasons: [String]            // Explainable reasons for the alert
    let protectedPersonId: String
    var acknowledged: Bool
    var acknowledgedBy: String?
    var acknowledgedAt: Date?
}

enum AlertLevel: String, Codable {
    case info       // Blue — informational
    case reminder   // Yellow — gentle nudge
    case warning    // Orange — needs attention
    case critical   // Red — SOS or severe anomaly
}

// MARK: - Family Feed

struct FamilyPost: Codable, Identifiable, Equatable {
    var id: String
    let authorId: String
    let authorName: String
    let authorInitial: String
    var authorAvatarPath: String?
    var text: String
    var mediaURLs: [String]
    let createdAt: Date
    var comments: [FamilyComment]
    var commentCount: Int
    var latitude: Double?
    var longitude: Double?
    var locationName: String?
    /// Set only on this phone, for a post it wrote that the server hasn't confirmed.
    /// nil = the post is on the server.
    var delivery: FamilyPostDelivery? = nil

    var isUnsent: Bool { delivery != nil }

    enum CodingKeys: String, CodingKey {
        case id, authorId, authorName, authorInitial, authorAvatarPath, text, mediaURLs, createdAt,
             comments, commentCount, latitude, longitude, locationName, delivery
    }
}

/// Where an unsent post is on its way to the server.
struct FamilyPostDelivery: Codable, Equatable {
    enum State: String, Codable {
        case sending
        case failed
    }
    var state: State
    var attempts: Int = 0
    /// Photos not uploaded yet: names of the downsized JPEGs in LocalStore. They
    /// stay on this phone until uploaded; their names are never sent anywhere.
    var pendingImages: [String] = []
}

extension FamilyPost {
    /// Tolerant decoding: only `id` and `createdAt` are required, so one post with
    /// a missing or odd field can't blank the feed (the array is decoded lossily too).
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        createdAt = try c.decode(Date.self, forKey: .createdAt)
        authorId = c.lossy(String.self, .authorId) ?? ""
        authorName = c.lossy(String.self, .authorName) ?? ""
        let initial = c.lossy(String.self, .authorInitial) ?? ""
        authorInitial = authorName.isEmpty ? (initial.isEmpty ? "?" : initial) : AvatarInitial.make(for: authorName)
        authorAvatarPath = c.lossy(String.self, .authorAvatarPath)
        text = c.lossy(String.self, .text) ?? ""
        mediaURLs = c.lossy(LossyArray<String>.self, .mediaURLs)?.elements ?? []
        comments = c.lossy(LossyArray<FamilyComment>.self, .comments)?.elements ?? []
        commentCount = max(c.lossy(Int.self, .commentCount) ?? 0, comments.count)
        latitude = c.lossy(Double.self, .latitude)
        longitude = c.lossy(Double.self, .longitude)
        locationName = c.lossy(String.self, .locationName)
        delivery = c.lossy(FamilyPostDelivery.self, .delivery)
    }
}

struct FamilyComment: Codable, Identifiable, Equatable {
    let id: String
    let authorId: String
    let authorName: String
    let authorInitial: String
    var authorAvatarPath: String?
    let text: String
    let createdAt: Date

    enum CodingKeys: String, CodingKey {
        case id, authorId, authorName, authorInitial, authorAvatarPath, text, createdAt
    }
}

extension FamilyComment {
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        createdAt = try c.decode(Date.self, forKey: .createdAt)
        authorId = c.lossy(String.self, .authorId) ?? ""
        authorName = c.lossy(String.self, .authorName) ?? ""
        let initial = c.lossy(String.self, .authorInitial) ?? ""
        authorInitial = authorName.isEmpty ? (initial.isEmpty ? "?" : initial) : AvatarInitial.make(for: authorName)
        authorAvatarPath = c.lossy(String.self, .authorAvatarPath)
        text = c.lossy(String.self, .text) ?? ""
    }
}

// MARK: - Heartbeat Signal

struct HeartbeatSignal: Codable {
    let userId: String
    let timestamp: Date
    let source: HeartbeatSource
    let batteryLevel: Double?
    let batteryState: BatteryState?
    let location: Location?
}

enum HeartbeatSource: String, Codable {
    case appForeground          // App became active
    case significantLocation    // CLSignificantLocationChange fired
    case silentPush             // Background push wake-up
    case pushReceipt            // User interacted with a notification
    case regionEvent            // Entered/exited geofence
    case watchSync              // Watch sent data via WatchConnectivity
}

// MARK: - Timeline wording

/// Words a timeline entry in the reader's language from its type and the server's
/// structured `params`. Server descriptions are fixed text in one language (often
/// Chinese, or English with raw enum names such as "SOS triggered (widgetTap)"), so
/// they are only shown when nothing better is known. Entries written before `params`
/// existed are recognised by the server's fixed wording. Entries made on this phone
/// are already in the reader's language and keep their text.
enum TimelineText {
    typealias Localize = (String) -> String

    static func text(for e: TimelineEntry, _ L: Localize = { LanguageManager.shared.localized($0) }) -> String {
        let p = e.params ?? [:]
        let d = e.description
        func known(_ key: String) -> String? {
            let v = L(key)
            return v == key || v.isEmpty ? nil : v
        }
        func fmt(_ key: String, _ args: String...) -> String {
            String(format: L(key), arguments: args.map { $0 as CVarArg })
        }
        func param(_ k: String) -> String? { p[k].flatMap { $0.isEmpty ? nil : $0 } }
        func match(_ pattern: String) -> [String]? {
            guard let re = try? NSRegularExpression(pattern: pattern),
                  let m = re.firstMatch(in: d, range: NSRange(d.startIndex..., in: d)) else { return nil }
            return (1..<m.numberOfRanges).compactMap { Range(m.range(at: $0), in: d).map { String(d[$0]) } }
        }
        func methodName(_ m: String) -> String { known("sos.method.\(m)") ?? L("sos.method.other") }

        let worded: String? = {
            switch e.type {
            case .sosTriggered:
                guard let method = param("method") ?? match(#"^SOS triggered \(([A-Za-z]+)\)$"#)?.first else { return nil }
                let silent = param("silent") == "true" || (SOSTriggerMethod(rawValue: method)?.isSilent ?? false)
                return fmt(silent ? "gt.timeline.sosSilent" : "timeline.sosTriggered", methodName(method))
            case .sosResolved:
                guard let r = param("resolution") ?? match(#"^SOS resolved \(([A-Za-z]+)\)$"#)?.first else { return nil }
                return known("gt.sos.resolution.\(r)").map { fmt("gt.timeline.sosResolvedHow", $0) } ?? L("timeline.sosEnded")
            case .guardianAlert:
                guard let name = param("guardianName") ?? match(#"^(.+) is handling the SOS$"#)?.first else { return nil }
                return fmt("gt.timeline.guardianHandling", name)
            case .checkIn:
                if let note = param("note") { return fmt("gt.timeline.checkInNote", note) }
                return p["source"] != nil || d == "报平安" || d.isEmpty ? L("timeline.checkIn") : nil
            case .arrivalReport:
                if e.isHomeArrival { return L("homeArrival.guardian.timeline") }
                if let place = param("placeName") ?? match(#"^已安全到达「(.+)」$"#)?.first { return fmt("gt.timeline.arrivedAt", place) }
                return d == "已安全到达" || d.isEmpty ? L("gt.timeline.arrived") : nil
            case .missedCheckIn:
                return d == "超时未报平安" || d.isEmpty ? L("report.event.missedCheckIn") : nil
            case .trackingPaused:
                return d == "暂停了位置共享" || d.isEmpty ? L("timeline.paused") : nil
            case .trackingResumed:
                return d == "恢复了位置共享" || d.isEmpty ? L("timeline.resumed") : nil
            case .homeTimerSet:
                if let label = param("label") ?? match(#"^设置了回家计时：(.+)$"#)?.first { return fmt("gt.timeline.homeTimerSetLabel", label) }
                return d.isEmpty ? L("report.event.homeTimerSet") : nil
            case .homeTimerDismissed:
                return d == "Arrived safely" || d.isEmpty ? L("report.event.homeTimerDismissed") : nil
            case .homeTimerExpired:
                if let label = param("label") ?? param("destination") ?? match(#"^回家计时超时：(.+)$"#)?.first {
                    return fmt("gt.timeline.homeTimerExpiredLabel", label)
                }
                return d == "回家计时器已超时" || d.isEmpty ? L("report.event.homeTimerExpired") : nil
            case .itineraryAdded:
                let kinds = ["航班": "flight", "列车": "train", "大巴": "bus", "行程": "other"]
                if let from = param("from"), let to = param("to") {
                    let kind = ["flight", "train", "bus"].contains(p["kind"] ?? "") ? p["kind"]! : "other"
                    return fmt("gt.timeline.itinerary.\(kind)", from, to)
                }
                if let m = match(#"^添加了(航班|列车|大巴|行程)：(.+) → (.+)$"#), m.count == 3 {
                    return fmt("gt.timeline.itinerary.\(kinds[m[0]] ?? "other")", m[1], m[2])
                }
                return nil
            case .bleSeparation:
                return param("tag").map { fmt("timeline.bleOut", $0) } ?? (d.isEmpty ? L("report.event.ble_separation") : nil)
            case .silentAlarmConfirmed:
                return L("report.event.silent_alarm_confirmed")
            case .silentAlarmMissed:
                if let m = param("misses"), let g = param("grace") { return fmt("gt.timeline.silentAlarmMissedCount", m, g) }
                if let m = match(#"\((\d+)/(\d+)\)$"#), m.count == 2 { return fmt("gt.timeline.silentAlarmMissedCount", m[0], m[1]) }
                return L("report.event.silent_alarm_missed")
            case .silentAlarmEscalated:
                return L("report.event.silent_alarm_escalated")
            case .voiceNote:
                guard let name = param("senderName") ?? match(#"^(.+): voice message$"#)?.first else { return nil }
                return fmt("gt.timeline.voiceNoteFrom", name)
            case .fallDetected:
                if p["outcome"] == "dismissed" || d == "Fall detected — confirmed OK" { return L("timeline.autosos.dismissed") }
                return d.isEmpty ? L("report.event.fall") : nil
            case .crashReported:
                if let hurt = p["hurt"] { return L(hurt == "true" ? "gt.timeline.crashHurt" : "gt.timeline.crashOk") }
                if d == "Crash reported — hurt, SOS sent" { return L("gt.timeline.crashHurt") }
                if d == "Crash reported — not hurt" { return L("gt.timeline.crashOk") }
                return d.isEmpty ? L("report.event.crashReported") : nil
            case .incidentReport:
                if let name = param("reporterName") ?? match(#"^(.+) created a police report$"#)?.first {
                    return fmt("gt.timeline.incidentReportBy", name)
                }
                return L("gt.timeline.incidentReport")
            case .enteredSafeZone:
                return param("zoneName").map { fmt("timeline.zoneEnter", $0) }
            case .leftSafeZone:
                return param("zoneName").map { fmt("timeline.zoneLeave", $0) }
            default:
                return nil
            }
        }()
        if let worded, !worded.isEmpty { return worded }
        if !d.isEmpty { return d }
        return known("report.event.\(e.type.rawValue)") ?? ""
    }
}

extension TimelineEntry {
    /// What the timeline shows for this entry, in the reader's language (TimelineText)
    var displayText: String { TimelineText.text(for: self) }
}
