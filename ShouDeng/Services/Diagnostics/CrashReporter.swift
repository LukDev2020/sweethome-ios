import Foundation

// MARK: - Crash Reporter
//
// Lightweight crash reporting for production monitoring, next to Crashlytics.
// Captures uncaught exceptions and signal-based crashes, persists a record to
// disk, and uploads it on the next launch.
//
// For a safety-critical app, knowing when the app crashes is essential —
// a crash during SOS escalation could be life-threatening.
//
// Two rules (audit 2026-12-04, item 14):
//  1. Chain, never replace. Crashlytics (or anything else) may have installed its
//     exception and signal handlers before us, or may install them after us. Ours
//     record a line and then hand the crash to whatever was there before, so
//     Crashlytics still gets every crash with its stack.
//  2. The signal handler is async-signal-safe: no allocation, no locks, no
//     Foundation, no Swift strings or arrays. It writes a pre-built line with
//     open/write/close into buffers allocated at install time. The full report
//     (JSON) is built from that line on the next launch.

final class CrashReporter {

    static let shared = CrashReporter()

    /// The reporter whose exception handler is installed (tests swap in their own)
    static var installedReporter: CrashReporter?
    /// What was installed before us: called after we have recorded the exception
    static var previousExceptionHandler: CExceptionHandler?

    /// Foundation's `NSUncaughtExceptionHandler` imports as a Swift closure type;
    /// the real thing is a C function pointer (what NSGet/NSSet… take and return)
    typealias CExceptionHandler = @convention(c) (NSException) -> Void

    static let fatalSignals: [Int32] = [SIGABRT, SIGSEGV, SIGBUS, SIGFPE, SIGILL, SIGTRAP]

    let crashLogDir: URL
    private let maxLogs = 20

    private convenience init() {
        let docs = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
        self.init(directory: docs.appendingPathComponent("crash_logs", isDirectory: true))
    }

    /// A reporter writing to `directory` (tests)
    init(directory: URL) {
        crashLogDir = directory
        try? FileManager.default.createDirectory(at: crashLogDir, withIntermediateDirectories: true)
    }

    // MARK: - Install Handlers

    /// Safe to call more than once: a handler that is already ours is left alone.
    func install() {
        installExceptionHandler()
        SignalCrashLog.prepare(directory: crashLogDir, appVersion: Self.appVersion, build: Self.buildNumber)
        SignalCrashLog.install(signals: Self.fatalSignals)
    }

    func installExceptionHandler() {
        let current = NSGetUncaughtExceptionHandler()
        CrashReporter.installedReporter = self
        if Self.isOurs(current) { return }
        CrashReporter.previousExceptionHandler = current
        NSSetUncaughtExceptionHandler(crashReporterExceptionHandler)
    }

    static func isOurs(_ handler: CExceptionHandler?) -> Bool {
        guard let handler else { return false }
        let ours: CExceptionHandler = crashReporterExceptionHandler
        return unsafeBitCast(handler, to: UInt.self) == unsafeBitCast(ours, to: UInt.self)
    }

    // MARK: - Handle Exception

    /// Not a signal context: Foundation is fine here.
    func handleException(_ exception: NSException) {
        let report = CrashReport(
            type: "exception",
            name: exception.name.rawValue,
            reason: exception.reason ?? "unknown",
            callStack: exception.callStackSymbols,
            timestamp: Date(),
            appVersion: Self.appVersion,
            buildNumber: Self.buildNumber,
            osVersion: ProcessInfo.processInfo.operatingSystemVersionString,
            deviceModel: Self.deviceModel()
        )
        saveCrashReport(report)
    }

    // MARK: - Save to Disk

    static func makeEncoder() -> JSONEncoder {
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .iso8601
        encoder.outputFormatting = .prettyPrinted
        return encoder
    }

    static func makeDecoder() -> JSONDecoder {
        // Must match the encoder: with the default strategy every saved report
        // failed to decode and was deleted unsent
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .iso8601
        return decoder
    }

    func saveCrashReport(_ report: CrashReport) {
        guard let data = try? Self.makeEncoder().encode(report) else { return }
        let filename = "crash_\(Int(report.timestamp.timeIntervalSince1970)).json"
        // Synchronous write — the process is about to end
        try? data.write(to: crashLogDir.appendingPathComponent(filename), options: .atomic)
    }

    // MARK: - Read pending reports

    /// Reports saved by earlier runs, oldest first, with the file each came from.
    /// Files that can't be read come back with a nil report (to be removed).
    func pendingReports() -> [(file: URL, report: CrashReport?)] {
        let fm = FileManager.default
        guard let files = try? fm.contentsOfDirectory(at: crashLogDir, includingPropertiesForKeys: nil) else { return [] }
        let decoder = Self.makeDecoder()
        let os = ProcessInfo.processInfo.operatingSystemVersionString
        let model = Self.deviceModel()
        return files
            .filter { ["json", SignalCrashLog.fileExtension].contains($0.pathExtension) }
            .sorted { $0.lastPathComponent < $1.lastPathComponent }
            .map { file in
                guard let data = try? Data(contentsOf: file) else { return (file, nil) }
                if file.pathExtension == "json" {
                    return (file, try? decoder.decode(CrashReport.self, from: data))
                }
                let line = String(decoding: data, as: UTF8.self)
                return (file, SignalCrashLog.report(fromLine: line, osVersion: os, deviceModel: model))
            }
    }

    // MARK: - Upload Pending Crashes

    func uploadPendingCrashes(using apiClient: APIClient) {
        let fm = FileManager.default
        for (file, report) in pendingReports() {
            if let report {
                apiClient.postQueued("/v1/diagnostics/crash", body: report)
            }
            // Queued (the offline queue retries) or unreadable: either way, done with the file
            try? fm.removeItem(at: file)
        }

        // Trim old logs if somehow accumulated
        if let remaining = try? fm.contentsOfDirectory(at: crashLogDir, includingPropertiesForKeys: nil),
           remaining.count > maxLogs {
            let sorted = remaining.sorted { $0.lastPathComponent < $1.lastPathComponent }
            for file in sorted.prefix(remaining.count - maxLogs) {
                try? fm.removeItem(at: file)
            }
        }
    }

    // MARK: - Device

    static var appVersion: String {
        Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "?"
    }

    static var buildNumber: String {
        Bundle.main.infoDictionary?["CFBundleVersion"] as? String ?? "?"
    }

    static func deviceModel() -> String {
        var systemInfo = utsname()
        uname(&systemInfo)
        return withUnsafePointer(to: &systemInfo.machine) {
            $0.withMemoryRebound(to: CChar.self, capacity: 1) {
                String(validatingUTF8: $0) ?? "unknown"
            }
        }
    }
}

/// The uncaught-exception handler (a C function pointer: a global func)
private func crashReporterExceptionHandler(_ exception: NSException) {
    CrashReporter.installedReporter?.handleException(exception)
    // The abort() that follows must not be recorded a second time as SIGABRT
    SignalCrashLog.markExceptionRecorded()
    CrashReporter.previousExceptionHandler?(exception)
}

/// The signal handler (a C function pointer: a global func)
private func crashReporterSignalHandler(_ sig: Int32, _ info: UnsafeMutablePointer<__siginfo>?, _ context: UnsafeMutableRawPointer?) {
    SignalCrashLog.handle(sig, info, context)
}

// MARK: - Signal crash log (async-signal-safe)
//
// Everything the handler touches is allocated in `prepare` / `install` and only
// read or written through raw pointers afterwards. The handler writes one line,
//   signal=11 time=1764860000 addr=0x10 version=1.1.0 build=72
// to <dir>/signal_<time>_<signal>.crash, then chains to the previous handler.

enum SignalCrashLog {

    static let fileExtension = "crash"

    private static let pathCapacity = 1024
    private static let headerCapacity = 256
    private static let lineCapacity = 512
    private static let slots = 32          // NSIG on Darwin

    /// "<dir>/signal_" (NUL-terminated); the rest of the name is added at crash time
    private static let path = UnsafeMutablePointer<CChar>.allocate(capacity: pathCapacity)
    private static let pathLength = UnsafeMutablePointer<Int>.allocate(capacity: 1)
    /// " version=… build=…\n"
    private static let header = UnsafeMutablePointer<CChar>.allocate(capacity: headerCapacity)
    private static let headerLength = UnsafeMutablePointer<Int>.allocate(capacity: 1)
    private static let line = UnsafeMutablePointer<CChar>.allocate(capacity: lineCapacity)
    private static let previous = UnsafeMutablePointer<sigaction>.allocate(capacity: slots)
    private static let installed = UnsafeMutablePointer<Bool>.allocate(capacity: slots)
    private static let exceptionRecorded = UnsafeMutablePointer<Int32>.allocate(capacity: 1)
    private static let initialized: Bool = {
        path.initialize(repeating: 0, count: pathCapacity)
        pathLength.initialize(to: 0)
        header.initialize(repeating: 0, count: headerCapacity)
        headerLength.initialize(to: 0)
        line.initialize(repeating: 0, count: lineCapacity)
        previous.initialize(repeating: sigaction(), count: slots)
        installed.initialize(repeating: false, count: slots)
        exceptionRecorded.initialize(to: 0)
        return true
    }()

    /// Where to write and what to stamp on the line. Call before `install`.
    static func prepare(directory: URL, appVersion: String, build: String) {
        _ = initialized
        let prefix = Array(directory.appendingPathComponent("signal_").path.utf8.prefix(pathCapacity - 64))
        for (i, byte) in prefix.enumerated() { path[i] = CChar(bitPattern: byte) }
        path[prefix.count] = 0
        pathLength.pointee = prefix.count

        let clean: (String) -> String = { $0.replacingOccurrences(of: " ", with: "_").replacingOccurrences(of: "\n", with: "") }
        let text = Array(" version=\(clean(appVersion)) build=\(clean(build))\n".utf8.prefix(headerCapacity - 1))
        for (i, byte) in text.enumerated() { header[i] = CChar(bitPattern: byte) }
        header[text.count] = 0
        headerLength.pointee = text.count
        exceptionRecorded.pointee = 0
    }

    /// Installs the handler on each signal, keeping what was there to chain to.
    /// A signal we already handle is skipped (no chaining to ourselves).
    static func install(signals: [Int32]) {
        _ = initialized
        for sig in signals where sig > 0 && Int(sig) < slots && !installed[Int(sig)] {
            var action = sigaction()
            action.__sigaction_u.__sa_sigaction = crashReporterSignalHandler
            // SA_ONSTACK: a stack overflow can only be handled on the alternate stack
            action.sa_flags = SA_SIGINFO | SA_ONSTACK
            sigemptyset(&action.sa_mask)
            if sigaction(sig, &action, previous + Int(sig)) == 0 {
                installed[Int(sig)] = true
            }
        }
    }

    /// Puts back what was there before (tests)
    static func uninstall(signals: [Int32]) {
        for sig in signals where sig > 0 && Int(sig) < slots && installed[Int(sig)] {
            sigaction(sig, previous + Int(sig), nil)
            installed[Int(sig)] = false
        }
    }

    static func isInstalled(_ sig: Int32) -> Bool {
        _ = initialized
        return sig > 0 && Int(sig) < slots && installed[Int(sig)]
    }

    /// The exception handler already saved a full report; skip the SIGABRT line
    static func markExceptionRecorded() {
        _ = initialized
        exceptionRecorded.pointee = 1
    }

    static func resetExceptionRecorded() {
        _ = initialized
        exceptionRecorded.pointee = 0
    }

    fileprivate static func handle(_ sig: Int32, _ info: UnsafeMutablePointer<__siginfo>?, _ context: UnsafeMutableRawPointer?) {
        if !(sig == SIGABRT && exceptionRecorded.pointee != 0) {
            record(sig, address: info.map { UInt(bitPattern: $0.pointee.si_addr) } ?? 0)
        }
        chain(sig, info, context)
    }

    // MARK: Signal-safe pieces (raw pointers and syscalls only)

    /// Appends the decimal digits of `value` at `buffer + at`; returns the new end.
    private static func appendDecimal(_ value: UInt, _ buffer: UnsafeMutablePointer<CChar>, at: Int, capacity: Int) -> Int {
        var digits = 1
        var rest = value / 10
        while rest > 0 { digits += 1; rest /= 10 }
        guard at + digits < capacity else { return at }
        var v = value
        var i = at + digits - 1
        while i >= at {
            buffer[i] = CChar(48 + Int(v % 10))
            v /= 10
            i -= 1
        }
        return at + digits
    }

    private static func appendHex(_ value: UInt, _ buffer: UnsafeMutablePointer<CChar>, at: Int, capacity: Int) -> Int {
        var digits = 1
        var rest = value >> 4
        while rest > 0 { digits += 1; rest >>= 4 }
        guard at + digits < capacity else { return at }
        var v = value
        var i = at + digits - 1
        while i >= at {
            let d = Int(v & 0xF)
            buffer[i] = CChar(d < 10 ? 48 + d : 87 + d)
            v >>= 4
            i -= 1
        }
        return at + digits
    }

    /// Copies a NUL-free ASCII literal (a StaticString: no allocation)
    private static func appendLiteral(_ s: StaticString, _ buffer: UnsafeMutablePointer<CChar>, at: Int, capacity: Int) -> Int {
        // withUTF8Buffer works for both StaticString representations, without allocating
        s.withUTF8Buffer { src in
            let n = src.count
            guard at + n < capacity else { return at }
            for k in 0..<n { buffer[at + k] = CChar(bitPattern: src[k]) }
            return at + n
        }
    }

    private static func record(_ sig: Int32, address: UInt) {
        guard pathLength.pointee > 0 else { return }
        let now = UInt(max(0, time(nil)))

        // File name: <prefix><time>_<signal>.crash
        var p = pathLength.pointee
        p = appendDecimal(now, path, at: p, capacity: pathCapacity)
        p = appendLiteral("_", path, at: p, capacity: pathCapacity)
        p = appendDecimal(UInt(sig), path, at: p, capacity: pathCapacity)
        p = appendLiteral(".crash", path, at: p, capacity: pathCapacity)
        path[p] = 0

        // Line: signal=<n> time=<t> addr=0x<hex><header>
        var n = appendLiteral("signal=", line, at: 0, capacity: lineCapacity)
        n = appendDecimal(UInt(sig), line, at: n, capacity: lineCapacity)
        n = appendLiteral(" time=", line, at: n, capacity: lineCapacity)
        n = appendDecimal(now, line, at: n, capacity: lineCapacity)
        n = appendLiteral(" addr=0x", line, at: n, capacity: lineCapacity)
        n = appendHex(address, line, at: n, capacity: lineCapacity)
        let h = headerLength.pointee
        if n + h < lineCapacity {
            for k in 0..<h { line[n + k] = header[k] }
            n += h
        }

        let fd = open(path, O_WRONLY | O_CREAT | O_TRUNC, 0o644)
        // Put the prefix back for a second crash on another thread
        path[pathLength.pointee] = 0
        guard fd >= 0 else { return }
        _ = write(fd, line, n)
        _ = close(fd)
    }

    /// Hands the signal to what was installed before us, as if we had never been there.
    private static func chain(_ sig: Int32, _ info: UnsafeMutablePointer<__siginfo>?, _ context: UnsafeMutableRawPointer?) {
        guard sig > 0, Int(sig) < slots, installed[Int(sig)] else {
            resetToDefaultAndRaise(sig)
            return
        }
        let prev = previous + Int(sig)
        // Uninstall ourselves first: whatever happens next must not loop back here
        sigaction(sig, prev, nil)
        installed[Int(sig)] = false

        if prev.pointee.sa_flags & SA_SIGINFO != 0 {
            if let action = prev.pointee.__sigaction_u.__sa_sigaction {
                action(sig, info, context)
                return
            }
        } else {
            // The union holds one pointer: read it as a number (no allocation)
            let raw = withUnsafeBytes(of: prev.pointee.__sigaction_u) { $0.load(as: UInt.self) }
            // 0 = SIG_DFL, 1 = SIG_IGN, 5 = SIG_HOLD: no function to call
            if raw > 5, let handler = prev.pointee.__sigaction_u.__sa_handler {
                handler(sig)
                return
            }
        }
        // Nothing to hand over to: the default action ends the process
        resetToDefaultAndRaise(sig)
    }

    /// The signal is blocked while we run: raise() leaves it pending, and it is
    /// delivered (default action: terminate) as soon as the handler returns. A
    /// hardware fault simply happens again on return.
    private static func resetToDefaultAndRaise(_ sig: Int32) {
        var dfl = sigaction()
        dfl.__sigaction_u.__sa_handler = SIG_DFL
        sigemptyset(&dfl.sa_mask)
        sigaction(sig, &dfl, nil)
        raise(sig)
    }

    // MARK: Next launch

    static func signalName(_ sig: Int32) -> String {
        switch sig {
        case SIGABRT: return "SIGABRT"
        case SIGSEGV: return "SIGSEGV"
        case SIGBUS: return "SIGBUS"
        case SIGFPE: return "SIGFPE"
        case SIGILL: return "SIGILL"
        case SIGTRAP: return "SIGTRAP"
        default: return "SIG\(sig)"
        }
    }

    /// The report for a line written by the handler (nil when it isn't one)
    static func report(fromLine line: String, osVersion: String, deviceModel: String) -> CrashReport? {
        var fields: [String: String] = [:]
        for part in line.split(whereSeparator: { $0 == " " || $0 == "\n" }) {
            let kv = part.split(separator: "=", maxSplits: 1)
            if kv.count == 2 { fields[String(kv[0])] = String(kv[1]) }
        }
        guard let sig = fields["signal"].flatMap(Int32.init), let time = fields["time"].flatMap(TimeInterval.init) else {
            return nil
        }
        var reason = "Signal \(sig) received"
        if let addr = fields["addr"], addr != "0x0" { reason += " at \(addr)" }
        return CrashReport(
            type: "signal",
            name: signalName(sig),
            reason: reason,
            // Stacks can't be taken safely inside a signal handler; Crashlytics has them
            callStack: [],
            timestamp: Date(timeIntervalSince1970: time),
            appVersion: fields["version"] ?? "?",
            buildNumber: fields["build"] ?? "?",
            osVersion: osVersion,
            deviceModel: deviceModel
        )
    }
}

// MARK: - Crash Report Model

struct CrashReport: Codable {
    let type: String       // "exception" or "signal"
    let name: String       // Exception name or signal name
    let reason: String
    let callStack: [String]
    let timestamp: Date
    let appVersion: String
    let buildNumber: String
    let osVersion: String
    let deviceModel: String
}
