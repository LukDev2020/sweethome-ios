import XCTest
@testable import ShouDeng

final class CrashReporterTests: XCTestCase {

    // MARK: - Crash Report Model

    func testCrashReportEncoding() throws {
        let report = CrashReport(
            type: "exception",
            name: "NSInvalidArgumentException",
            reason: "Test crash",
            callStack: ["frame1", "frame2", "frame3"],
            timestamp: Date(timeIntervalSince1970: 1725580800),
            appVersion: "1.0.0",
            buildNumber: "1",
            osVersion: "iOS 17.0",
            deviceModel: "iPhone15,2"
        )

        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .iso8601
        let data = try encoder.encode(report)
        let json = try JSONSerialization.jsonObject(with: data) as? [String: Any]

        XCTAssertEqual(json?["type"] as? String, "exception")
        XCTAssertEqual(json?["name"] as? String, "NSInvalidArgumentException")
        XCTAssertEqual(json?["reason"] as? String, "Test crash")
        XCTAssertEqual((json?["callStack"] as? [String])?.count, 3)
        XCTAssertEqual(json?["appVersion"] as? String, "1.0.0")
        XCTAssertEqual(json?["deviceModel"] as? String, "iPhone15,2")
    }

    func testCrashReportRoundTrip() throws {
        let original = CrashReport(
            type: "signal",
            name: "SIGSEGV",
            reason: "Signal 11 received",
            callStack: [],
            timestamp: Date(),
            appVersion: "1.0.0",
            buildNumber: "42",
            osVersion: "iOS 18.0",
            deviceModel: "arm64"
        )

        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .iso8601
        let data = try encoder.encode(original)

        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .iso8601
        let decoded = try decoder.decode(CrashReport.self, from: data)

        XCTAssertEqual(decoded.type, original.type)
        XCTAssertEqual(decoded.name, original.name)
        XCTAssertEqual(decoded.reason, original.reason)
        XCTAssertEqual(decoded.buildNumber, original.buildNumber)
    }

    // MARK: - Singleton

    func testSharedInstanceExists() {
        let reporter = CrashReporter.shared
        XCTAssertNotNil(reporter)
    }

    func testSharedInstanceIsSingleton() {
        let a = CrashReporter.shared
        let b = CrashReporter.shared
        XCTAssertTrue(a === b)
    }
    // MARK: - Reading reports back (audit 2026-12-04, item 14)

    private func tempDir() throws -> URL {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("crash-tests-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: dir) }
        return dir
    }

    /// Saved reports used to fail to decode (ISO dates, default decoder) and were deleted unsent
    func testSavedExceptionReportIsReadBack() throws {
        let reporter = CrashReporter(directory: try tempDir())
        let report = CrashReport(type: "exception", name: "NSRangeException", reason: "index 3 beyond bounds",
                                 callStack: ["a", "b"], timestamp: Date(timeIntervalSince1970: 1_764_860_000),
                                 appVersion: "1.1.0", buildNumber: "72", osVersion: "iOS 27.0", deviceModel: "arm64")
        reporter.saveCrashReport(report)
        let pending = reporter.pendingReports()
        XCTAssertEqual(pending.count, 1)
        let read = try XCTUnwrap(pending.first?.report)
        XCTAssertEqual(read.name, "NSRangeException")
        XCTAssertEqual(read.timestamp, report.timestamp)
        XCTAssertEqual(read.callStack, ["a", "b"])
    }

    func testSignalLineBecomesAReport() throws {
        let line = "signal=11 time=1764860000 addr=0x10 version=1.1.0 build=72\n"
        let r = try XCTUnwrap(SignalCrashLog.report(fromLine: line, osVersion: "iOS 27.0", deviceModel: "arm64"))
        XCTAssertEqual(r.type, "signal")
        XCTAssertEqual(r.name, "SIGSEGV")
        XCTAssertEqual(r.reason, "Signal 11 received at 0x10")
        XCTAssertEqual(r.timestamp, Date(timeIntervalSince1970: 1_764_860_000))
        XCTAssertEqual(r.appVersion, "1.1.0")
        XCTAssertEqual(r.buildNumber, "72")
        XCTAssertTrue(r.callStack.isEmpty)
        XCTAssertNil(SignalCrashLog.report(fromLine: "garbage", osVersion: "", deviceModel: ""))
    }

    func testReporterInstallsOnTheFatalSignals() {
        // The app delegate installed it at launch (the test host is the app)
        for sig in CrashReporter.fatalSignals {
            XCTAssertTrue(SignalCrashLog.isInstalled(sig), SignalCrashLog.signalName(sig))
        }
    }

    // MARK: - Chaining

    /// A crash reporter installed before ours (Crashlytics) must still be called
    func testSignalHandlerWritesALineAndChainsToTheSigInfoHandler() throws {
        let dir = try tempDir()
        let sig = SIGUSR1
        crashTestSigInfoCalls = 0
        var previous = sigaction()
        previous.__sigaction_u.__sa_sigaction = { _, _, _ in crashTestSigInfoCalls += 1 }
        previous.sa_flags = SA_SIGINFO
        sigemptyset(&previous.sa_mask)
        sigaction(sig, &previous, nil)
        defer {
            SignalCrashLog.uninstall(signals: [sig])
            signal(sig, SIG_DFL)
            SignalCrashLog.prepare(directory: CrashReporter.shared.crashLogDir,
                                   appVersion: CrashReporter.appVersion, build: CrashReporter.buildNumber)
        }

        SignalCrashLog.prepare(directory: dir, appVersion: "9.9.9", build: "999")
        SignalCrashLog.install(signals: [sig])
        SignalCrashLog.install(signals: [sig])   // twice: must not chain to itself
        XCTAssertTrue(SignalCrashLog.isInstalled(sig))

        raise(sig)

        XCTAssertEqual(crashTestSigInfoCalls, 1, "the earlier handler runs exactly once")
        XCTAssertFalse(SignalCrashLog.isInstalled(sig), "ours steps aside after handing over")
        let pending = CrashReporter(directory: dir).pendingReports()
        XCTAssertEqual(pending.count, 1)
        XCTAssertEqual(pending.first?.file.pathExtension, "crash")
        let report = try XCTUnwrap(pending.first?.report)
        XCTAssertEqual(report.name, "SIG\(sig)")
        XCTAssertEqual(report.appVersion, "9.9.9")
        XCTAssertEqual(report.buildNumber, "999")
        XCTAssertLessThan(abs(report.timestamp.timeIntervalSinceNow), 60)
    }

    func testSignalHandlerChainsToAPlainHandler() throws {
        let dir = try tempDir()
        let sig = SIGUSR2
        crashTestPlainCalls = 0
        signal(sig) { _ in crashTestPlainCalls += 1 }
        defer {
            SignalCrashLog.uninstall(signals: [sig])
            signal(sig, SIG_DFL)
            SignalCrashLog.prepare(directory: CrashReporter.shared.crashLogDir,
                                   appVersion: CrashReporter.appVersion, build: CrashReporter.buildNumber)
        }
        SignalCrashLog.prepare(directory: dir, appVersion: "1", build: "2")
        SignalCrashLog.install(signals: [sig])
        raise(sig)
        XCTAssertEqual(crashTestPlainCalls, 1)
        XCTAssertEqual(CrashReporter(directory: dir).pendingReports().count, 1)
    }

    func testExceptionHandlerRecordsAndChainsToThePreviousOne() throws {
        let original = NSGetUncaughtExceptionHandler()
        let originalPrevious = CrashReporter.previousExceptionHandler
        let reporter = CrashReporter(directory: try tempDir())
        crashTestExceptionCalls = 0
        NSSetUncaughtExceptionHandler { _ in crashTestExceptionCalls += 1 }
        defer {
            NSSetUncaughtExceptionHandler(original)
            CrashReporter.previousExceptionHandler = originalPrevious
            CrashReporter.installedReporter = CrashReporter.shared
            SignalCrashLog.resetExceptionRecorded()
        }

        reporter.installExceptionHandler()
        reporter.installExceptionHandler()   // twice: still one hand-over
        let installed = try XCTUnwrap(NSGetUncaughtExceptionHandler())
        XCTAssertTrue(CrashReporter.isOurs(installed))

        installed(NSException(name: .invalidArgumentException, reason: "test", userInfo: nil))

        XCTAssertEqual(crashTestExceptionCalls, 1, "Crashlytics' handler still gets the exception")
        let report = try XCTUnwrap(reporter.pendingReports().first?.report)
        XCTAssertEqual(report.type, "exception")
        XCTAssertEqual(report.name, NSExceptionName.invalidArgumentException.rawValue)
        XCTAssertEqual(report.reason, "test")
    }
}

// C callbacks can't capture: counters live at file scope
private var crashTestSigInfoCalls = 0
private var crashTestPlainCalls = 0
private var crashTestExceptionCalls = 0
