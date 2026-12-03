import XCTest
@testable import ShouDeng

final class DiagnosticLogTests: XCTestCase {

    private var dir: URL!
    private var clock = Date(timeIntervalSince1970: 1_800_000_000)

    override func setUp() {
        super.setUp()
        dir = FileManager.default.temporaryDirectory.appendingPathComponent("diag-\(UUID().uuidString)")
    }

    override func tearDown() {
        try? FileManager.default.removeItem(at: dir)
        super.tearDown()
    }

    private func makeLog() -> DiagnosticLog {
        DiagnosticLog(directory: dir, now: { [unowned self] in self.clock }, mirror: false)
    }

    // MARK: - Write / read

    func testEntriesComeBackNewestFirst() {
        let log = makeLog()
        log.log(.sos, "triggered", ["method": "longPress"])
        clock += 5
        log.log(.sos, "sent", ["sos": "ab12cd34"])
        let entries = log.entries()
        XCTAssertEqual(entries.map(\.event), ["sent", "triggered"])
        XCTAssertEqual(entries.last?.fields, ["method": "longPress"])
        XCTAssertEqual(entries.first?.category, .sos)
    }

    func testSurvivesRelaunch() {
        let first = makeLog()
        first.log(.upload, "queueFlush", ["delivered": "2"])
        first.waitForWrites()
        let again = makeLog()
        XCTAssertEqual(again.entries().first?.event, "queueFlush")
    }

    func testClearRemovesEverything() {
        let log = makeLog()
        log.log(.app, "launch")
        log.waitForWrites()
        log.clear()
        XCTAssertTrue(log.entries().isEmpty)
        log.log(.app, "launch")
        XCTAssertEqual(log.entries().count, 1, "logging still works after a clear")
    }

    func testFileIsExcludedFromBackup() throws {
        let log = makeLog()
        log.log(.app, "launch")
        log.waitForWrites()
        let values = try dir.resourceValues(forKeys: [.isExcludedFromBackupKey])
        XCTAssertEqual(values.isExcludedFromBackup, true)
        XCTAssertTrue(FileManager.default.fileExists(atPath: log.fileURL.path))
    }

    // MARK: - Redaction

    func testPositionAndTextFieldsAreDropped() {
        let fields = DiagnosticLog.redact([
            "latitude": "45.5017", "lon": "-73.5673", "location": "home", "coordinate": "x",
            "address": "1 Main St", "message": "help me", "noteText": "hi", "body": "{}",
            "phone": "+15145551234", "email": "a@b.co", "pushToken": "abcd", "placeName": "Gym",
            "method": "longPress", "status": "422",
        ])
        XCTAssertEqual(fields, ["method": "longPress", "status": "422"])
    }

    func testValuesThatLookLikeCoordinatesPhonesOrEmailsAreMasked() {
        XCTAssertEqual(DiagnosticLog.maskValue("at 45.501712,-73.567256"), "at [coord],[coord]")
        XCTAssertEqual(DiagnosticLog.maskValue("call +1 514 555 1234"), "call [number]")
        XCTAssertEqual(DiagnosticLog.maskValue("from mom@example.com"), "from [email]")
        // Ordinary values stay readable
        XCTAssertEqual(DiagnosticLog.maskValue("NSURLErrorDomain -1009"), "NSURLErrorDomain -1009")
        XCTAssertEqual(DiagnosticLog.maskValue("/v1/sos/trigger 422"), "/v1/sos/trigger 422")
        XCTAssertEqual(DiagnosticLog.maskValue("ab12cd34"), "ab12cd34")
        XCTAssertEqual(DiagnosticLog.maskValue("85%"), "85%")
    }

    func testLoggedEntryIsRedactedOnDisk() throws {
        let log = makeLog()
        log.log(.sos, "sent", ["latitude": "45.5017", "error": "near 45.501712,-73.567256", "method": "widget"])
        log.waitForWrites()
        let raw = try String(contentsOf: log.fileURL, encoding: .utf8)
        XCTAssertFalse(raw.contains("45.50"))
        XCTAssertFalse(raw.contains("73.56"))
        XCTAssertTrue(raw.contains("widget"))
    }

    func testLongValuesAndTooManyFieldsAreClipped() {
        var many: [String: String] = [:]
        for i in 0..<20 { many["k\(i)"] = "v" }
        XCTAssertEqual(DiagnosticLog.redact(many).count, DiagnosticLog.maxFields)
        let long = DiagnosticLog.redact(["error": String(repeating: "x", count: 500)])["error"]!
        XCTAssertEqual(long.count, DiagnosticLog.maxFieldLength + 1) // + "…"
    }

    func testPathOnlyDropsTheQuery() {
        XCTAssertEqual(DiagnosticLog.pathOnly("/v1/guardian/sos/active?personId=abc"), "/v1/guardian/sos/active")
        XCTAssertEqual(DiagnosticLog.pathOnly("/v1/sos/trigger"), "/v1/sos/trigger")
    }

    func testDescribeErrorGivesDomainAndCodeOnly() {
        let error = NSError(domain: NSURLErrorDomain, code: -1009,
                            userInfo: [NSLocalizedDescriptionKey: "The Internet connection appears to be offline at 45.5017"])
        XCTAssertEqual(DiagnosticLog.describe(error), "NSURLErrorDomain -1009")
    }

    // MARK: - 7 days, 1 MB

    func testEntriesOlderThanSevenDaysAreHiddenAndTrimmedOnLaunch() throws {
        let log = makeLog()
        log.log(.app, "old")
        clock += DiagnosticLog.retention - 60
        log.log(.app, "recent")
        clock += 120 // "old" is now past 7 days
        XCTAssertEqual(log.entries().map(\.event), ["recent"])

        let relaunched = makeLog()
        XCTAssertEqual(relaunched.entries().map(\.event), ["recent"])
        let raw = try String(contentsOf: relaunched.fileURL, encoding: .utf8)
        XCTAssertFalse(raw.contains("\"old\""), "the file itself no longer holds it")
    }

    func testFileStaysUnderTheSizeCapKeepingTheNewest() throws {
        let log = makeLog()
        let filler = String(repeating: "y", count: 70)
        for i in 0..<9_000 {
            log.log(.upload, "e\(i)", ["a": filler, "b": filler])
        }
        log.waitForWrites()
        let size = try FileManager.default.attributesOfItem(atPath: log.fileURL.path)[.size] as! Int
        XCTAssertLessThanOrEqual(size, DiagnosticLog.maxBytes)
        let entries = log.entries()
        XCTAssertEqual(entries.first?.event, "e8999", "newest kept")
        XCTAssertFalse(entries.contains { $0.event == "e0" }, "oldest dropped")
    }

    // MARK: - Export

    func testExportHasHeaderAndOneLinePerEventOldestFirst() throws {
        let log = makeLog()
        log.log(.sos, "triggered", ["method": "longPress"])
        clock += 1
        log.log(.sos, "sent", ["sos": "ab12cd34"])
        let text = log.exportText(header: ["Beaconify diagnostics", "App v1.1.0 (70)"])
        let lines = text.split(separator: "\n").map(String.init)
        XCTAssertEqual(lines.first, "Beaconify diagnostics")
        XCTAssertTrue(lines.contains("Events: 2"))
        let triggered = try XCTUnwrap(lines.firstIndex { $0.contains("[sos] triggered method=longPress") })
        let sent = try XCTUnwrap(lines.firstIndex { $0.contains("[sos] sent sos=ab12cd34") })
        XCTAssertLessThan(triggered, sent)
    }

    func testExportFileIsWrittenAsText() throws {
        let log = makeLog()
        log.log(.push, "registered", ["bytes": "32"])
        let url = try XCTUnwrap(log.exportFile(header: ["h"]))
        defer { try? FileManager.default.removeItem(at: url) }
        XCTAssertEqual(url.pathExtension, "txt")
        XCTAssertTrue(try String(contentsOf: url, encoding: .utf8).contains("[push] registered bytes=32"))
    }

    func testConcurrentWritesAreAllKept() {
        let log = makeLog()
        DispatchQueue.concurrentPerform(iterations: 200) { i in
            log.log(.gps, "mode", ["i": "\(i)"])
        }
        XCTAssertEqual(log.entries().count, 200)
    }
}
