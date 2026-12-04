import XCTest
import CoreLocation
import PDFKit
@testable import ShouDeng

final class TripReportTests: XCTestCase {

    private let t0 = Date(timeIntervalSince1970: 1_800_000_000)

    /// A point `metersNorth` north of a fixed origin, `seconds` after t0
    private func p(_ metersNorth: Double, _ seconds: TimeInterval, speed: Double? = nil,
                   altitude: Double? = nil, accuracy: Double = 5) -> TripPoint {
        TripPoint(latitude: 43.6 + metersNorth / 111_195, longitude: -79.4, accuracy: accuracy,
                  altitude: altitude, speed: speed, timestamp: t0.addingTimeInterval(seconds), activityType: nil)
    }

    // MARK: Stats

    func testDistanceDurationAndMovingTime() {
        // 1 km north in 10 min at walking pace, then 5 min standing still
        var pts = (0...10).map { p(Double($0) * 100, Double($0) * 60) }
        pts += (1...5).map { p(1000, 600 + Double($0) * 60) }
        let s = TripStats.compute(pts)
        XCTAssertEqual(s.distanceMeters, 1000, accuracy: 5)
        XCTAssertEqual(s.durationSeconds, 900)
        XCTAssertEqual(s.movingSeconds, 600)
        XCTAssertEqual(s.averageSpeed, 1000.0 / 600, accuracy: 0.02)
    }

    func testGPSJumpIsIgnored() {
        // A fix 50 km away one second later, then back: not travel, not top speed
        let pts = [p(0, 0), p(10, 10), p(50_000, 11), p(20, 20)]
        let s = TripStats.compute(pts)
        XCTAssertLessThan(s.maxSpeed, 5)
        XCTAssertLessThan(s.distanceMeters, 100)
    }

    func testPhoneSpeedIsPreferred() {
        let s = TripStats.compute([p(0, 0, speed: 3), p(30, 10, speed: 8)])
        XCTAssertEqual(s.maxSpeed, 8, accuracy: 0.001)
    }

    func testClimbIgnoresSmallWobbles() {
        let alts: [Double] = [100, 101, 99, 102, 110, 108, 120, 117, 100]
        let pts = alts.enumerated().map { p(Double($0.offset) * 10, Double($0.offset) * 10, altitude: $0.element) }
        let s = TripStats.compute(pts)
        // 100 → 110 → 120 counted (+20), then 120 → 117 → 100 (−20); ±1–2 m wobble ignored
        XCTAssertEqual(s.elevationGain, 20, accuracy: 0.001)
        XCTAssertEqual(s.elevationLoss, 20, accuracy: 0.001)
        XCTAssertEqual(s.minAltitude, 99)
        XCTAssertEqual(s.maxAltitude, 120)
    }

    func testStopsOfThreeMinutesOrMore() {
        var pts = (0...5).map { p(Double($0) * 100, Double($0) * 60) }       // walking
        pts += (1...4).map { p(510, 300 + Double($0) * 60) }                 // 4 min at one spot
        pts += (1...3).map { p(500 + Double($0) * 200, 540 + Double($0) * 60) }
        let stops = TripStats.stops(pts)
        XCTAssertEqual(stops.count, 1)
        XCTAssertEqual(stops.first?.duration ?? 0, 240, accuracy: 1)
        XCTAssertTrue(TripStats.stops(Array(pts.prefix(6))).isEmpty)
    }

    func testBearing() {
        let a = CLLocationCoordinate2D(latitude: 0, longitude: 0)
        XCTAssertEqual(TripStats.bearing(from: a, to: .init(latitude: 1, longitude: 0)), 0, accuracy: 0.01)
        XCTAssertEqual(TripStats.bearing(from: a, to: .init(latitude: 0, longitude: 1)), 90, accuracy: 0.01)
        XCTAssertEqual(TripStats.bearing(from: a, to: .init(latitude: 0, longitude: -1)), 270, accuracy: 0.01)
    }

    // MARK: Coloured runs

    func testRunsSplitBySpeedAndShareJoints() {
        // walk (1 m/s), then drive through town (12 m/s ≈ 43 km/h)
        let pts = [p(0, 0), p(10, 10), p(20, 20), p(140, 30), p(260, 40)]
        let runs = TrackRun.runs(pts)
        XCTAssertEqual(runs.map(\.band), [.slow, .fast])
        XCTAssertEqual(runs[0].coordinates.count, 3)
        // The second run starts where the first ends: no gap in the line
        XCTAssertEqual(runs[0].coordinates.last?.latitude, runs[1].coordinates.first?.latitude)
        XCTAssertTrue(TrackRun.runs([p(0, 0)]).isEmpty)
    }

    func testSpeedBands() {
        XCTAssertEqual(TrackSpeedBand.band(for: 1), .slow)          // 3.6 km/h
        XCTAssertEqual(TrackSpeedBand.band(for: 4), .moderate)      // 14.4 km/h
        XCTAssertEqual(TrackSpeedBand.band(for: 12), .fast)         // 43 km/h
        XCTAssertEqual(TrackSpeedBand.band(for: 30), .veryFast)     // 108 km/h
    }

    // MARK: Report

    func testSampleKeepsEndsAndLimit() {
        let pts = (0..<1000).map { p(Double($0), Double($0)) }
        let s = TripReportPDF.sample(pts, max: 300)
        XCTAssertEqual(s.count, 300)
        XCTAssertEqual(s.first?.timestamp, pts.first?.timestamp)
        XCTAssertEqual(s.last?.timestamp, pts.last?.timestamp)
        XCTAssertEqual(TripReportPDF.sample(Array(pts.prefix(10)), max: 300).count, 10)
    }

    func testPDFHasSummaryChartsAndLog() async throws {
        let pts = (0..<400).map { i in
            p(Double(i) * 8, Double(i) * 5, speed: 1.6, altitude: 80 + Double(i % 50))
        }
        let input = TripReportInput(personName: "Xiulan Chen", points: pts, inProgress: true, generatedAt: t0)
        let data = await TripReportPDF.render(input, includeMap: false)
        let doc = try XCTUnwrap(PDFDocument(data: data))
        // Summary + map, charts + stops, then the log (300 sampled rows over several pages)
        XCTAssertGreaterThanOrEqual(doc.pageCount, 4)
        let first = doc.page(at: 0)?.string ?? ""
        XCTAssertTrue(first.contains("Xiulan Chen"))
        XCTAssertTrue(first.contains("400"), "point count in the summary")
        let all = (0..<doc.pageCount).compactMap { doc.page(at: $0)?.string }.joined()
        XCTAssertTrue(all.contains("43.60"), "the GPS log lists coordinates")
    }

    // MARK: Time zones (audit 2026-12-04, item 12)

    private func withEnglish(_ body: () async throws -> Void) async rethrows {
        let saved = LanguageManager.shared.current
        LanguageManager.shared.current = .english
        defer { LanguageManager.shared.current = saved }
        try await body()
    }

    private func text(_ data: Data) throws -> String {
        let doc = try XCTUnwrap(PDFDocument(data: data))
        return (0..<doc.pageCount).compactMap { doc.page(at: $0)?.string }.joined(separator: "\n")
    }

    func testZoneLabel() {
        let winter = Date(timeIntervalSince1970: 1_764_806_400)   // 2025-12-04 00:00 UTC
        XCTAssertEqual(TripReportPDF.zoneLabel(TimeZone(identifier: "Asia/Shanghai")!, at: winter), "Asia/Shanghai (GMT+8)")
        XCTAssertEqual(TripReportPDF.zoneLabel(TimeZone(identifier: "America/Toronto")!, at: winter), "America/Toronto (GMT-5)")
        XCTAssertEqual(TripReportPDF.zoneLabel(TimeZone(identifier: "Asia/Kolkata")!, at: winter), "Asia/Kolkata (GMT+5:30)")
    }

    /// A Shanghai morning ride exported on a Toronto phone showed the previous evening
    func testShanghaiRideShowsShanghaiTimesWithTheZonePrinted() async throws {
        try await withEnglish {
            // 2026-12-04 02:00:00 UTC = 10:00 in Shanghai = 21:00 the evening before in Toronto
            let start = Date(timeIntervalSince1970: 1_796_349_600)
            let pts = (0..<20).map { i in
                TripPoint(latitude: 31.23 + Double(i) * 0.0005, longitude: 121.47, accuracy: 5, altitude: nil,
                          speed: 8, timestamp: start.addingTimeInterval(Double(i) * 30), activityType: "automotive")
            }
            var input = TripReportInput(personName: "Mei", points: pts, generatedAt: start)
            input.timeZone = TimeZone(identifier: "Asia/Shanghai")
            let all = try text(await TripReportPDF.render(input, includeMap: false))
            XCTAssertTrue(all.contains("Asia/Shanghai (GMT+8)"), "the zone is printed")
            XCTAssertTrue(all.contains("10:00:00"), "the GPS log is in Shanghai time")
            XCTAssertFalse(all.contains("21:00:00"), "not in the phone's (Toronto) time")
        }
    }

    func testWithoutAZoneThePhoneZoneIsUsedAndPrinted() async throws {
        try await withEnglish {
            let input = TripReportInput(personName: "Mei", points: (0..<5).map { p(Double($0) * 10, Double($0) * 10) },
                                        generatedAt: t0)
            XCTAssertNil(input.timeZone)
            let all = try text(await TripReportPDF.render(input, includeMap: false))
            XCTAssertTrue(all.contains(TimeZone.current.identifier))
        }
    }

    // MARK: Day report (audit 2026-12-04, item 13)

    private func ride(_ startSeconds: TimeInterval, north: Double) -> TripReportInput.DayRide {
        let pts = (0..<10).map { p(north + Double($0) * 50, startSeconds + Double($0) * 20, speed: 10) }
        return .init(start: pts[0].timestamp, end: pts[9].timestamp, distanceMeters: 450, exit: nil, points: pts)
    }

    /// One line per ride: the day map joined each ride's end to the next one's start
    func testDayReportDrawsEachRideSeparately() {
        let rides = [ride(0, north: 0), ride(3600, north: 5000), ride(7200, north: 10000)]
        var input = TripReportInput(personName: "Kai", points: rides.flatMap(\.points))
        input.kind = .day
        input.rides = rides
        XCTAssertEqual(input.tracks.count, 3)
        XCTAssertEqual(input.tracks.map(\.count), [10, 10, 10])
        XCTAssertEqual(input.tracks[1].first?.timestamp, rides[1].start)

        // A single trip stays one line; a day without ride points falls back to the points
        XCTAssertEqual(TripReportInput(personName: "", points: rides[0].points).tracks.count, 1)
        var empty = TripReportInput(personName: "", points: [])
        empty.kind = .day
        XCTAssertTrue(empty.tracks.isEmpty)
    }

    func testDayReportPrintsTheZoneAndLocalRideTimes() async throws {
        try await withEnglish {
            let rides = [ride(0, north: 0)]   // t0 = 2027-01-15 08:00 UTC
            var input = TripReportInput(personName: "Kai", points: rides.flatMap(\.points), generatedAt: t0)
            input.kind = .day
            input.rides = rides
            input.timeZone = TimeZone(identifier: "Asia/Tokyo")   // 17:00 in Tokyo
            let all = try text(await TripReportPDF.render(input, includeMap: false))
            XCTAssertTrue(all.contains("Asia/Tokyo (GMT+9)"))
            XCTAssertTrue(all.contains("17:00"), "ride times in the report's zone")
        }
    }

    // MARK: Day window (review of item 12: cut in the phone's zone, printed in the place's)

    private func calendar(_ id: String) -> Calendar {
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = TimeZone(identifier: id)!
        return cal
    }

    private func utc(_ s: String) -> Date { ISO8601DateFormatter().date(from: s)! }

    /// "Dec 4" picked on a Toronto phone for someone in Shanghai is Shanghai's Dec 4
    func testDayWindowIsThePickedDateWhereThePersonIs() throws {
        let toronto = calendar("America/Toronto")
        let picked = utc("2026-12-04T20:00:00Z")   // Dec 4, 15:00 in Toronto (already Dec 5 in Shanghai)
        let shanghai = try XCTUnwrap(TripReportPDF.dayWindow(picked, pickedIn: toronto,
                                                             zone: TimeZone(identifier: "Asia/Shanghai")!))
        XCTAssertEqual(shanghai.start, utc("2026-12-03T16:00:00Z"))
        XCTAssertEqual(shanghai.end, utc("2026-12-04T16:00:00Z"))
        // The old cut: Toronto's Dec 4 = Shanghai Dec 4 13:00 → Dec 5 13:00
        let phone = try XCTUnwrap(TripReportPDF.dayWindow(picked, pickedIn: toronto, zone: toronto.timeZone))
        XCTAssertEqual(phone.start, utc("2026-12-04T05:00:00Z"))
        XCTAssertEqual(phone.end, utc("2026-12-05T05:00:00Z"))
    }

    /// The rides used to find the zone are looked for wherever the date could fall
    func testAnyZoneWindowCoversTheDateInEveryZone() throws {
        let toronto = calendar("America/Toronto")
        let picked = utc("2026-12-04T20:00:00Z")
        let any = try XCTUnwrap(TripReportPDF.dayWindowAnyZone(picked, pickedIn: toronto))
        for id in ["Pacific/Kiritimati", "Asia/Shanghai", "UTC", "America/Toronto", "Etc/GMT+12"] {
            let w = try XCTUnwrap(TripReportPDF.dayWindow(picked, pickedIn: toronto, zone: TimeZone(identifier: id)!))
            XCTAssertLessThanOrEqual(any.start, w.start, id)
            XCTAssertGreaterThanOrEqual(any.end, w.end, id)
        }
        XCTAssertEqual(any.duration, 50 * 3600)
    }

    func testNearestFixToTheDay() {
        let mid = utc("2026-12-04T12:00:00Z")
        let fixes: [(time: Date, latitude: Double, longitude: Double)] = [
            (utc("2026-12-03T00:00:00Z"), 43.6, -79.4), (utc("2026-12-04T09:00:00Z"), 31.2, 121.5),
            (utc("2026-12-05T20:00:00Z"), 35.7, 139.7)]
        XCTAssertEqual(TripReportPDF.nearest(fixes, to: mid)?.latitude, 31.2)
        XCTAssertNil(TripReportPDF.nearest([], to: mid))
    }

    /// The date, the period and the ride times all in the person's zone
    func testDayReportPrintsTheWindowItWasCutFrom() async throws {
        try await withEnglish {
            let toronto = calendar("America/Toronto")
            let zone = TimeZone(identifier: "Asia/Shanghai")!
            let window = try XCTUnwrap(TripReportPDF.dayWindow(utc("2026-12-04T20:00:00Z"), pickedIn: toronto, zone: zone))
            // 08:00 in Shanghai on Dec 4 (19:00 on Dec 3 in Toronto)
            let start = utc("2026-12-04T00:00:00Z")
            let pts = (0..<10).map { i in
                TripPoint(latitude: 31.23 + Double(i) * 0.0005, longitude: 121.47, accuracy: 5, altitude: nil,
                          speed: 8, timestamp: start.addingTimeInterval(Double(i) * 30), activityType: "automotive")
            }
            var input = TripReportInput(personName: "Mei", points: pts, generatedAt: start)
            input.kind = .day
            input.rides = [.init(start: start, end: pts[9].timestamp, distanceMeters: 500, exit: nil, points: pts)]
            input.timeZone = zone
            input.dayWindow = window
            let all = try text(await TripReportPDF.render(input, includeMap: false))
            let df = DateFormatter()
            df.locale = Locale(identifier: LanguageManager.shared.current.rawValue)
            df.dateStyle = .full
            df.timeZone = zone
            let dec4 = df.string(from: window.start)
            XCTAssertTrue(dec4.contains("4"), dec4)
            XCTAssertTrue(all.contains(dec4), "the picked date, in Shanghai: \(dec4) in \(all.prefix(400))")
            df.timeZone = toronto.timeZone
            XCTAssertFalse(all.contains(df.string(from: start)), "not the Toronto date of the first ride (Dec 3)")
            XCTAssertTrue(all.contains("→"), "the period it covers")
            XCTAssertTrue(all.contains("08:00"), "ride time in Shanghai")
            XCTAssertTrue(all.contains("Asia/Shanghai (GMT+8)"))
        }
    }

    // MARK: Incident report (raw enum names, joined trails)

    private func incidentData(sosTrail: Bool = true) throws -> IncidentReportData {
        let json = """
        {"reportId":"IR-TEST1","verifyCode":"ABCD-EFGH","generatedAt":"2026-12-04T03:00:00.000Z","purpose":"other",
         "caseNumber":null,"sections":["locations","sos","events"],
         "reporter":{"id":"g1","name":"Sarah","role":"guardian"},
         "person":{"id":"p1","name":"Mei","phone":null,"timeZone":"Asia/Shanghai"},
         "window":{"start":"2026-12-03T03:00:00.000Z","end":"2026-12-04T03:00:00.000Z"},
         "sources":{},
         "summary":{"lastKnown":null,"lastCheckIn":null,"lastBattery":null,"counts":{"points":4,"sos":1,"falls":0,"checkins":0}},
         "locations":[
           {"at":"2026-12-04T00:00:00.000Z","latitude":31.23,"longitude":121.47,"source":"history"},
           {"at":"2026-12-04T00:05:00.000Z","latitude":31.24,"longitude":121.47,"source":"history"},
           {"at":"2026-12-04T01:30:00.000Z","latitude":31.30,"longitude":121.50,"source":"history"},
           {"at":"2026-12-04T01:35:00Z","latitude":31.31,"longitude":121.50,"activity":"Skateboarding","source":"newSource"}],
         "activity":[],"gaps":[],"falls":[],
         "sos":[{"id":"s1","triggeredAt":"2026-12-04T02:00:00.000Z","triggerMethod":"longPress","latitude":31.4,"longitude":121.6,
                 "resolvedAt":"2026-12-04T02:20:00.000Z","resolution":"guardianConfirmedSafe",
                 "trail":\(sosTrail ? "[{\"latitude\":31.40,\"longitude\":121.60,\"at\":\"2026-12-04T02:00:00.000Z\"},{\"latitude\":31.41,\"longitude\":121.61,\"at\":\"2026-12-04T02:01:00.000Z\"}]" : "null")}],
         "checkins":[],
         "events":[{"at":"2026-12-04T02:20:00.000Z","type":"sosResolved","description":"SOS resolved (guardianConfirmedSafe)"},
                   {"at":"2026-12-04T02:20:00Z","type":"brandNewType","description":"x"}],
         "battery":[]}
        """
        return try JSONDecoder().decode(IncidentReportData.self, from: Data(json.utf8))
    }

    func testIncidentReportHasNoRawEnumNames() async throws {
        try await withEnglish {
            let data = try incidentData()
            let pdf = ReportPDF(data: data, maps: [], verifyUrl: nil, dataSha256: String(repeating: "a", count: 64)).render()
            let all = try text(pdf)
            XCTAssertFalse(all.contains("guardianConfirmedSafe"))
            XCTAssertTrue(all.contains("A guardian confirmed they're safe"))
            XCTAssertFalse(all.contains("report.event."), "unknown event types don't print a key")
            XCTAssertFalse(all.contains("report.activity."))
            XCTAssertFalse(all.contains("report.source."))
            XCTAssertTrue(all.contains("Long press"))
        }
        XCTAssertEqual(ReportPDF.eventDetail(type: "sosResolved", description: "SOS resolved (falseAlarm)"),
                       LanguageManager.shared.localized("sos.resolution.falseAlarm"))
        XCTAssertEqual(ReportPDF.eventDetail(type: "leftSafeZone", description: "Left (Home)"), "Left (Home)")
        XCTAssertEqual(ReportPDF.method("somethingNew"), "SOS")
    }

    /// The overview map joined the location history to the SOS trail (and across gaps)
    func testIncidentMapLinesAreCutAtGapsAndPerSOSTrail() throws {
        let lines = ReportMaps.tracks(try incidentData())
        // 00:00–00:05, then 85 min without a position, 01:30–01:35, then the SOS trail
        XCTAssertEqual(lines.map(\.count), [2, 2, 2])
        XCTAssertEqual(lines[2].first?.latitude, 31.40)
        XCTAssertEqual(ReportMaps.tracks(try incidentData(sosTrail: false)).count, 2)
    }

    func testThinningKeepsRecentDetail() {
        let pts = (0..<100).map { p(Double($0), Double($0)) }
        let thin = TripRecordingService.thinned(pts)
        XCTAssertEqual(thin.count, 75)
        XCTAssertEqual(thin.last?.timestamp, pts.last?.timestamp)
        XCTAssertEqual(Array(thin.suffix(50)).map(\.timestamp), Array(pts.suffix(50)).map(\.timestamp))
    }

    @MainActor
    func testLocalRecordingKeepsTheFinishedTrip() async throws {
        let rec = TripRecordingService()
        rec.startLocalRecording()
        XCTAssertTrue(rec.isRecording)
        // The phone's cached position from before the trip is not part of it
        rec.addPoint(CLLocation(coordinate: .init(latitude: 40, longitude: -70), altitude: 0,
                                horizontalAccuracy: 5, verticalAccuracy: -1, course: 0, speed: 0,
                                timestamp: Date().addingTimeInterval(-600)))
        XCTAssertTrue(rec.livePoints.isEmpty)
        XCTAssertTrue(rec.isLocalOnly)
        for i in 0..<5 {
            rec.addPoint(CLLocation(coordinate: .init(latitude: 43.6 + Double(i) * 0.0005, longitude: -79.4),
                                    altitude: 0, horizontalAccuracy: 5, verticalAccuracy: 5,
                                    course: 0, speed: 2, timestamp: Date().addingTimeInterval(Double(i) * 30)))
        }
        XCTAssertEqual(rec.livePoints.count, 5)
        XCTAssertEqual(rec.currentSpeed, 2)
        let end = try await rec.stopRecording()
        XCTAssertEqual(end?.pointCount, 5)
        XCTAssertFalse(rec.isRecording)
        XCTAssertTrue(rec.livePoints.isEmpty)
        XCTAssertEqual(rec.lastFinishedTrip?.points.count, 5)
    }
}
