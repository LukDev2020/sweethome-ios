import Foundation

// MARK: - User Roles

enum UserRole: String, Codable {
    case protected_ = "protected"  // 被守护者 (e.g. 小雨 in Kyiv)
    case guardian = "guardian"      // 守护者 (e.g. 妈妈 in Toronto)
}

// MARK: - Avatar initial

/// What goes in an avatar circle. For Chinese and Korean names (and Japanese names
/// in kanji) it is the given name — 陈思雅 → 思雅, 王芳 → 芳 — because a family shares
/// its surname and every circle used to read 陈. Other names keep their first letter,
/// and so do names with kana (サクラ → サ: the last kana alone means nothing) and the
/// app's own "Me" label (ja 自分 showed 分).
enum AvatarInitial {
    static func make(for name: String) -> String {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let first = trimmed.first else { return "?" }
        let chars = trimmed.filter { !$0.isWhitespace }
        guard !chars.isEmpty, chars.allSatisfy(isHanOrHangul), !isSelfLabel(trimmed) else {
            return String(first).uppercased()
        }
        switch chars.count {
        case 1: return String(chars)
        case 2: return String(chars.suffix(1))
        default: return String(chars.suffix(2))
        }
    }

    /// The labels the app puts on "my" pin / clock instead of a name
    static let selfLabelKeys = ["location.roleMe", "guardian.home.me", "protected.home.me", "guardian.home.you"]

    private static func isSelfLabel(_ label: String) -> Bool {
        label == "自分" || selfLabelKeys.contains { LanguageManager.shared.localized($0) == label }
    }

    private static func isHanOrHangul(_ c: Character) -> Bool {
        c.unicodeScalars.allSatisfy { s in
            (0x4E00...0x9FFF).contains(s.value) || (0x3400...0x4DBF).contains(s.value)   // CJK ideographs
                || (0xAC00...0xD7AF).contains(s.value)                                   // hangul
        }
    }
}

// MARK: - User

struct User: Codable, Identifiable {
    let id: String
    var displayName: String
    var role: UserRole
    var avatarInitial: String        // Single character for avatar circle
    var avatarLocalPath: String?     // Local file path for custom avatar photo
    var phone: String?               // E.164 format, e.g. "+8613800138000"
    var email: String?               // For account recovery
    var timeZone: TimeZone
    var countryCode: String          // ISO 3166-1 alpha-2
    var cityName: String
    var createdAt: Date
    /// Last time this person used the app (guardians, for "who's online" on the home)
    var lastActiveAt: Date? = nil

    var localTime: Date {
        Date()  // Displayed in user's own time zone via formatting
    }
}

extension User {
    private enum CodingKeys: String, CodingKey {
        case id, displayName, role, avatarInitial, avatarLocalPath, phone, email
        case timeZone, countryCode, cityName, createdAt, lastActiveAt
    }

    /// The API sends `timeZone` as an IANA string ("Asia/Shanghai"); Foundation's
    /// TimeZone Codable form (and older LocalStore files) is {"identifier": …}.
    /// Accept both — and tolerate missing profile fields — so one guardian's
    /// incomplete profile can't fail the whole guardian list.
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        displayName = c.lossy(String.self, .displayName) ?? ""
        role = c.lossy(UserRole.self, .role) ?? .protected_
        avatarInitial = displayName.isEmpty
            ? (c.lossy(String.self, .avatarInitial) ?? "?")
            : AvatarInitial.make(for: displayName)
        avatarLocalPath = c.lossy(String.self, .avatarLocalPath)
        phone = c.lossy(String.self, .phone)
        email = c.lossy(String.self, .email)
        if let identifier = c.lossy(String.self, .timeZone), let tz = TimeZone(identifier: identifier) {
            timeZone = tz
        } else {
            timeZone = c.lossy(TimeZone.self, .timeZone) ?? .current
        }
        countryCode = c.lossy(String.self, .countryCode) ?? ""
        cityName = c.lossy(String.self, .cityName) ?? ""
        createdAt = c.lossy(Date.self, .createdAt) ?? Date(timeIntervalSince1970: 0)
        lastActiveAt = c.lossy(Date.self, .lastActiveAt)
    }
}

// MARK: - Protected Person (extended)

struct ProtectedPerson: Codable, Identifiable {
    let id: String
    var user: User
    var guardians: [Guardian]
    var protectionLayers: Int          // 1-3 based on guardian count + response center
    var lastCheckIn: Date?
    var lastKnownLocation: Location?
    var batteryLevel: Double?          // 0.0-1.0
    var batteryState: BatteryState
    var lastPhoneActivity: Date?       // Inferred from app launches / push receipts
    var status: SafetyStatus
    /// Server state of this person's unresolved SOS (guardian dashboard).
    var activeSOS: SOSStatus? = nil
    /// Phone offline, no activity, a shared trip (nil: older server)
    var watch: GuardianWatch? = nil

    var isOverdue: Bool {
        guard let lastCheckIn else { return true }
        return Date().timeIntervalSince(lastCheckIn) > overdueThresholdSeconds
    }

    /// The server's check-in overdue job (services/dueAt.ts CHECKIN_OVERDUE_HOURS)
    var overdueThresholdSeconds: TimeInterval {
        8 * 3600  // = CheckInSettingsPanel.familyAlertHours
    }

    /// For "Needs attention": overdue, an alert, can't be reached, or what `watch` says
    /// (phone offline, no activity for a long time, late on a shared trip)
    func needsAttention(at now: Date = Date()) -> Bool {
        if status == .alert || status == .overdue || status == .unreachable { return true }
        if let watch { return watch.needsAttention(at: now) || isOverdue }
        return isOverdue
    }
}

// MARK: - Guardian

struct Guardian: Codable, Identifiable {
    let id: String
    var user: User
    var permissions: GuardianPermissions
    var isOnDuty: Bool
    var dutySchedule: DutySchedule?
    var averageResponseTime: TimeInterval  // Historical, for escalation timing
    var linkedSince: Date
}

struct GuardianPermissions: Codable {
    var canSeeLocation: Bool
    var canSeeBattery: Bool
    var canSeeHealth: Bool
    var canSeePhoneActivity: Bool
    var canHearEmergencyAudio: Bool

    static let defaultPermissions = GuardianPermissions(
        canSeeLocation: true,
        canSeeBattery: true,
        canSeeHealth: false,
        canSeePhoneActivity: false,
        // No ambient-audio feature ships yet: never on by default
        canHearEmergencyAudio: false
    )
}

// MARK: - Enums

enum BatteryState: String, Codable {
    case charging
    case full
    case unplugged
    case unknown

    init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        let raw = try container.decode(String.self)
        self = BatteryState(rawValue: raw) ?? .unknown
    }
}

enum SafetyStatus: String, Codable {
    case normal             // Green — all good
    case pendingCheckIn     // Yellow — approaching check-in deadline
    case overdue            // Orange — missed check-in, not yet escalated
    case alert              // Red — SOS triggered or escalation in progress
    case unreachable        // Grey — phone off / no signal

    /// Unknown future statuses must not fail the guardian dashboard decode.
    /// Grey (unknown) is the honest fallback — never "normal".
    init(from decoder: Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        self = SafetyStatus(rawValue: raw) ?? .unreachable
    }
}

// MARK: - Location

struct Location: Codable {
    let latitude: Double
    let longitude: Double
    let accuracy: Double           // meters
    let altitude: Double?
    let speed: Double?             // m/s
    let timestamp: Date
    var address: String?           // Reverse geocoded
    var isInSafeZone: Bool?
    var safeZoneName: String?
    var activityType: ActivityType?

    enum ActivityType: String, Codable {
        case stationary
        case walking
        case running
        case driving
        case cycling
        case unknown
    }
}

// MARK: - E2E Encryption

extension User {
    /// Base64-encoded X25519 public key for E2E location encryption
    var publicKey: String? {
        get { UserDefaults.standard.string(forKey: "e2e_publicKey_\(id)") }
        set { UserDefaults.standard.set(newValue, forKey: "e2e_publicKey_\(id)") }
    }
}

// MARK: - Duty Schedule

struct DutySchedule: Codable {
    let guardianId: String
    var slots: [DutySlot]
}

struct DutySlot: Codable {
    var startHour: Int          // 0-23 in protected person's time zone
    var endHour: Int
    var dayOfWeek: Set<Int>     // 1=Sunday...7=Saturday, empty = every day
    var isConfirmed: Bool
}
