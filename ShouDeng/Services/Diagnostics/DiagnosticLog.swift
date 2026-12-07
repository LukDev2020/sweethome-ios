import Foundation
import os
#if canImport(FirebaseCrashlytics)
import FirebaseCrashlytics
#endif

// MARK: - Diagnostic Log
//
// A short on-device record of what the safety parts of the app did: SOS sent /
// confirmed / failed, the upload queues, permission changes, GPS mode, push token,
// sign-in. Support reads it when someone says "my SOS didn't go through".
//
// Rules (Settings → About → Diagnostics says the same to the person):
// - never a position (no latitude/longitude/address) and never message text;
//   field names that could carry them are dropped, values that look like a
//   coordinate, phone number or email are masked
// - kept 7 days and at most ~1 MB, on this phone only
// - leaves the phone only when the person taps "Send to support"
// - each event is also a Crashlytics breadcrumb (attached to a crash report only;
//   no non-fatal reports, which would need "Other Diagnostic Data" in App Privacy)

enum DiagnosticCategory: String, Codable, CaseIterable {
    case app, auth, sos, upload, permission, gps, push
    /// Which server route answered: primary or the Hong Kong relay (BaseURLFailover)
    case network
}

struct DiagnosticEntry: Codable, Equatable {
    let ts: Date
    let category: DiagnosticCategory
    let event: String
    let fields: [String: String]

    /// One line for the screen and the exported file: "event key=value key=value"
    var summary: String {
        let pairs = fields.keys.sorted().map { "\($0)=\(fields[$0] ?? "")" }
        return ([event] + pairs).joined(separator: " ")
    }
}

final class DiagnosticLog {

    static let shared = DiagnosticLog()

    static let retention: TimeInterval = 7 * 24 * 3600
    static let maxBytes = 1_000_000
    /// After going over `maxBytes` the oldest lines go until the file is this size
    static let trimTargetBytes = 750_000
    static let maxFieldLength = 80
    static let maxFields = 8

    private let queue = DispatchQueue(label: "com.shoudeng.diagnostic-log")
    let fileURL: URL
    private let now: () -> Date
    private let mirror: Bool
    private var fileBytes = 0
    private var lastAgeTrim = Date.distantPast

    private let encoder: JSONEncoder = {
        let e = JSONEncoder()
        e.dateEncodingStrategy = .iso8601
        e.outputFormatting = [.sortedKeys]
        return e
    }()
    private let decoder: JSONDecoder = {
        let d = JSONDecoder()
        d.dateDecodingStrategy = .iso8601
        return d
    }()

    /// `directory`: tests use a temporary one. `mirror`: also os.Logger + Crashlytics.
    init(directory: URL? = nil, now: @escaping () -> Date = Date.init, mirror: Bool = true) {
        let dir = directory ?? FileManager.default
            .urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("Diagnostics", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        var mutableDir = dir
        try? mutableDir.setResourceValues(values)
        fileURL = dir.appendingPathComponent("events.jsonl")
        self.now = now
        self.mirror = mirror
        queue.sync {
            fileBytes = (try? FileManager.default.attributesOfItem(atPath: fileURL.path)[.size] as? Int) ?? 0
            trimLocked()
        }
    }

    // MARK: - Write

    /// Record one event. Fields are redacted here, so call sites can't leak by mistake.
    func log(_ category: DiagnosticCategory, _ event: String, _ fields: [String: String] = [:]) {
        let entry = DiagnosticEntry(ts: now(), category: category,
                                    event: Self.clip(Self.maskValue(event)),
                                    fields: Self.redact(fields))
        if mirror { Self.mirror(entry) }
        queue.async { self.appendLocked(entry) } // strong: an event is written even if the log is let go right after
    }

    private func appendLocked(_ entry: DiagnosticEntry) {
        guard var line = try? encoder.encode(entry) else { return }
        line.append(0x0A)
        if FileManager.default.fileExists(atPath: fileURL.path),
           let handle = try? FileHandle(forWritingTo: fileURL) {
            defer { try? handle.close() }
            guard (try? handle.seekToEnd()) != nil, (try? handle.write(contentsOf: line)) != nil else { return }
        } else {
            // Readable after the first unlock: a locked background relaunch (BLE button,
            // fall) can still write, and it's never readable before the passcode
            guard FileManager.default.createFile(atPath: fileURL.path, contents: line,
                                                 attributes: [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication])
            else { return }
            fileBytes = 0
        }
        fileBytes += line.count
        if fileBytes > Self.maxBytes || now().timeIntervalSince(lastAgeTrim) > 3600 { trimLocked() }
    }

    // MARK: - Read

    /// Newest first, only the last 7 days
    func entries() -> [DiagnosticEntry] {
        queue.sync { readLocked().reversed() }
    }

    /// Waits for writes already handed to the log (tests, and before an export)
    func waitForWrites() { queue.sync {} }

    private func readLocked() -> [DiagnosticEntry] {
        guard let data = try? Data(contentsOf: fileURL) else { return [] }
        let cutoff = now().addingTimeInterval(-Self.retention)
        return data.split(separator: 0x0A).compactMap { line in
            guard let e = try? decoder.decode(DiagnosticEntry.self, from: Data(line)), e.ts >= cutoff else { return nil }
            return e
        }
    }

    /// Drop entries past 7 days, then the oldest until under the size target
    private func trimLocked() {
        lastAgeTrim = now()
        guard let data = try? Data(contentsOf: fileURL) else { fileBytes = 0; return }
        let cutoff = now().addingTimeInterval(-Self.retention)
        var lines = data.split(separator: 0x0A).filter { line in
            guard let e = try? decoder.decode(DiagnosticEntry.self, from: Data(line)) else { return false }
            return e.ts >= cutoff
        }
        var total = lines.reduce(0) { $0 + $1.count + 1 }
        let limit = total > Self.maxBytes ? Self.trimTargetBytes : Int.max
        var drop = 0
        while total > limit, drop < lines.count {
            total -= lines[drop].count + 1
            drop += 1
        }
        lines.removeFirst(drop)
        var out = Data()
        for line in lines { out.append(contentsOf: line); out.append(0x0A) }
        guard out.count != data.count else { fileBytes = out.count; return }
        if (try? out.write(to: fileURL, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])) != nil {
            fileBytes = out.count
        }
    }

    func clear() {
        queue.sync {
            try? FileManager.default.removeItem(at: fileURL)
            fileBytes = 0
        }
    }

    // MARK: - Export ("Send to support")

    /// Plain text: a header (app, iOS, device; given by the caller) then one line per event, oldest first
    func exportText(header: [String]) -> String {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime]
        let lines = queue.sync { readLocked() }.map { e in
            "\(formatter.string(from: e.ts))  [\(e.category.rawValue)] \(e.summary)"
        }
        return (header + ["Exported \(formatter.string(from: now()))", "Events: \(lines.count)", String(repeating: "-", count: 40)] + lines)
            .joined(separator: "\n") + "\n"
    }

    /// The export as a .txt in the temporary folder, for the share sheet
    func exportFile(header: [String]) -> URL? {
        waitForWrites()
        let stamp = ISO8601DateFormatter.string(from: now(), timeZone: .current,
                                                formatOptions: [.withFullDate])
        let url = FileManager.default.temporaryDirectory
            .appendingPathComponent("Beaconify-diagnostics-\(stamp).txt")
        do {
            try exportText(header: header).write(to: url, atomically: true, encoding: .utf8)
            return url
        } catch {
            return nil
        }
    }

    // MARK: - Redaction

    /// Field names that could carry a position or something a person wrote
    static let blockedKeyParts = ["lat", "lon", "lng", "coord", "location", "address", "place",
                                  "message", "text", "note", "body", "content", "comment",
                                  "phone", "email", "token", "password", "code", "name"]

    static func redact(_ fields: [String: String]) -> [String: String] {
        var out: [String: String] = [:]
        for key in fields.keys.sorted() where out.count < maxFields {
            let lower = key.lowercased()
            guard !blockedKeyParts.contains(where: { lower.contains($0) }) else { continue }
            out[clip(key)] = clip(maskValue(fields[key] ?? ""))
        }
        return out
    }

    private static let coordinatePattern = try! NSRegularExpression(pattern: #"-?\d{1,3}\.\d{3,}"#)
    private static let phonePattern = try! NSRegularExpression(pattern: #"\+?\d[\d \-()]{8,}\d"#)
    private static let emailPattern = try! NSRegularExpression(pattern: #"[^\s@]+@[^\s@]+\.[^\s@]+"#)

    /// Numbers that look like a coordinate, phone number or email become a placeholder
    static func maskValue(_ value: String) -> String {
        var s = value
        for (pattern, mask) in [(emailPattern, "[email]"), (coordinatePattern, "[coord]"), (phonePattern, "[number]")] {
            s = pattern.stringByReplacingMatches(in: s, range: NSRange(s.startIndex..., in: s), withTemplate: mask)
        }
        return s
    }

    static func clip(_ s: String) -> String {
        s.count > maxFieldLength ? String(s.prefix(maxFieldLength)) + "…" : s
    }

    /// "NSURLErrorDomain -1009": enough to tell offline from refused, never the message
    static func describe(_ error: Error) -> String {
        let ns = error as NSError
        return "\(ns.domain) \(ns.code)"
    }

    /// The path an API call went to, without the query (which can hold ids)
    static func pathOnly(_ path: String) -> String {
        String(path.split(separator: "?", maxSplits: 1).first ?? "")
    }

    // MARK: - Mirrors

    private static let loggers: [DiagnosticCategory: Logger] = Dictionary(uniqueKeysWithValues:
        DiagnosticCategory.allCases.map { ($0, Logger(subsystem: "com.shoudeng.app", category: $0.rawValue)) })

    private static func mirror(_ entry: DiagnosticEntry) {
        let line = "[\(entry.category.rawValue)] \(entry.summary)"
        // Already redacted, so readable in Console when a tester shares a sysdiagnose
        loggers[entry.category]?.info("\(line, privacy: .public)")
        #if canImport(FirebaseCrashlytics)
        // Breadcrumb only: shows up next to a crash report, never sent on its own
        if AppDelegate.firebaseConfigured {
            Crashlytics.crashlytics().log(line)
        }
        #endif
    }
}

/// Short form for call sites: `Diag.log(.sos, "sent", ["method": "longPress"])`
enum Diag {
    static func log(_ category: DiagnosticCategory, _ event: String, _ fields: [String: String] = [:]) {
        DiagnosticLog.shared.log(category, event, fields)
    }
}
