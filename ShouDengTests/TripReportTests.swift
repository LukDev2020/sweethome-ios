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

// MARK: - gt-tracks: one distance rule, GPX 1.1, zones, the upload chain

/// Distance / moving time by the server's rule (functions/src/services/tripTrack.ts)
final class TrackAccumulatorTests: XCTestCase {
    private let t0 = Date(timeIntervalSince1970: 1_800_000_000)

    /// The fixed noisy track of gt-tracks/parity.js: a 560 m walk (400 s), 200 s
    /// standing, ±6 m noise, one 5 km jump, a 80 m-accuracy fix every 50
    private func parityTrack() -> [TripPoint] {
        var x: Int64 = 42
        func u() -> Double { x = (x * 48271) % 2147483647; return Double(x) / 2147483647 }
        let k = 111195 * cos(31.2 * Double.pi / 180)
        return (0..<600).map { i in
            let n1 = (u() - 0.5) * 12, n2 = (u() - 0.5) * 12, a = 5 + u() * 10
            var north = (i < 400 ? 1.4 * Double(i) : 1.4 * 400) + n1
            if i == 300 { north += 5000 }
            return TripPoint(latitude: 31.2 + north / 111195, longitude: 121.4 + n2 / k,
                             accuracy: i % 50 == 7 ? 80 : a, altitude: nil, speed: nil,
                             timestamp: Date(timeIntervalSince1970: 1_800_000_000 + Double(i)), activityType: nil)
        }
    }

    func testSameFiguresAsTheServer() {
        // node gt-tracks/parity.js → {"distance":564.679…,"moving":396,"usable":600,"duration":599}
        let t = TrackAccumulator.totals(parityTrack())
        XCTAssertEqual(t.distanceMeters, 564.68, accuracy: 0.5)
        XCTAssertEqual(t.movingSeconds, 396, accuracy: 0.5)
        XCTAssertEqual(t.usable, 600)
        XCTAssertEqual(t.durationSeconds, 599)
        // The old sum of every step read the jitter (and the jump) as kilometres
        let raw = zip(parityTrack(), parityTrack().dropFirst()).reduce(0.0) { $0 + TripStats.distance($1.0, $1.1) }
        XCTAssertGreaterThan(raw, 3000)
        XCTAssertEqual(TripStats.compute(parityTrack()).distanceMeters, t.distanceMeters, accuracy: 0.001)
    }

    func testStandingStillWithGPSWanderAddsNothing() {
        var x: Int64 = 7
        func u() -> Double { x = (x * 48271) % 2147483647; return Double(x) / 2147483647 }
        // 30 minutes at one spot, fixes every 2 s wandering ±10 m
        let pts = (0..<900).map { i in
            TripPoint(latitude: 43.6 + (u() - 0.5) * 20 / 111195, longitude: -79.4 + (u() - 0.5) * 20 / 80_000,
                      accuracy: 10, altitude: nil, speed: nil, timestamp: t0.addingTimeInterval(Double(i) * 2), activityType: nil)
        }
        XCTAssertLessThan(TrackAccumulator.totals(pts).distanceMeters, 30)
    }

    func testInaccurateFixesDontCountButStillSetTheDuration() {
        let pts = [0, 10, 20].map { s in
            TripPoint(latitude: 43.6 + Double(s) * 0.01, longitude: -79.4, accuracy: 200, altitude: nil, speed: nil,
                      timestamp: t0.addingTimeInterval(Double(s)), activityType: nil)
        }
        let t = TrackAccumulator.totals(pts)
        XCTAssertEqual(t.distanceMeters, 0)
        XCTAssertEqual(t.durationSeconds, 20)
    }

    func testThreeJumpsInARowRestartFromThere() {
        // 100 m walked, then the phone is really 50 km away (a train in a tunnel), then 100 m more
        var pts = (0...10).map { TripPoint(latitude: 43.6 + Double($0) * 10 / 111195, longitude: -79.4, accuracy: 5,
                                           altitude: nil, speed: nil, timestamp: t0.addingTimeInterval(Double($0) * 10), activityType: nil) }
        pts += (1...10).map { TripPoint(latitude: 44.05 + Double($0) * 10 / 111195, longitude: -79.4, accuracy: 5,
                                        altitude: nil, speed: nil, timestamp: t0.addingTimeInterval(100 + Double($0) * 10), activityType: nil) }
        let t = TrackAccumulator.totals(pts)
        XCTAssertLessThan(t.distanceMeters, 250, "the jump itself is not travel")
        XCTAssertGreaterThan(t.distanceMeters, 120, "walking after the reset counts again")
    }
}

final class TripGPXValidityTests: XCTestCase {
    private func point(_ s: TimeInterval, north: Double, speed: Double? = 1.2, mode: String? = nil) -> TripPoint {
        TripPoint(latitude: 31.23 + north / 111195, longitude: 121.47, accuracy: 5, altitude: 12, speed: speed,
                  timestamp: Date(timeIntervalSince1970: 1_800_000_000 + s), activityType: mode)
    }

    private final class Collector: NSObject, XMLParserDelegate {
        var elements: [String] = []
        var namespaces: [String: String] = [:]
        func parser(_ parser: XMLParser, didStartElement name: String, namespaceURI: String?, qualifiedName: String?,
                    attributes: [String: String] = [:]) {
            elements.append(qualifiedName ?? name)
            if let ns = namespaceURI { namespaces[qualifiedName ?? name] = ns }
        }
    }

    func testWellFormedGPX11WithNamespacedSpeedAndCleanNames() throws {
        let pts = [point(0, north: 0), point(10, north: 12), point(20, north: 25, speed: nil)]
        let gpx = TripGPX.build(name: "Park\u{0007} <A&B>\u{001B}", points: pts, auto: false, exit: nil, visits: [])
        let c = Collector()
        let parser = XMLParser(data: Data(gpx.utf8))
        parser.shouldProcessNamespaces = true
        parser.delegate = c
        XCTAssertTrue(parser.parse(), "parse error: \(String(describing: parser.parserError))")
        XCTAssertEqual(c.namespaces["gpx"], "http://www.topografix.com/GPX/1/1")
        XCTAssertEqual(c.namespaces["gpxtpx:speed"], "http://www.garmin.com/xmlschemas/TrackPointExtension/v2")
        XCTAssertFalse(c.elements.contains("speed"), "GPX 1.1 has no bare <speed>")
        XCTAssertEqual(c.elements.filter { $0 == "gpxtpx:speed" }.count, 2)
        XCTAssertTrue(gpx.contains("<name>Park &lt;A&amp;B&gt;</name>"))
        XCTAssertTrue(gpx.contains("version=\"1.1\""))
        XCTAssertTrue(gpx.contains("creator=\"Beaconify\""))
    }

    func testNewSegmentAfterAGapOrAJump() {
        let pts = [point(0, north: 0), point(10, north: 12),
                   point(10 + 6 * 60, north: 30),            // 6 min without a point
                   point(10 + 6 * 60 + 1, north: 30 + 5000), // 5 km in a second
                   point(10 + 6 * 60 + 11, north: 5040)]
        let segs = TripGPX.segments(pts)
        XCTAssertEqual(segs.map(\.count), [2, 1, 2])
        let gpx = TripGPX.build(name: "Trip", points: pts, auto: false, exit: nil, visits: [])
        XCTAssertEqual(gpx.components(separatedBy: "<trkseg>").count - 1, 3)
    }

    func testFileNameUsesThePersonsDateAndASafeDestination() {
        // 2026-12-08 17:00 UTC = Dec 9 01:00 in Shanghai
        let start = Date(timeIntervalSince1970: 1_796_749_200)
        let shanghai = TimeZone(identifier: "Asia/Shanghai")
        XCTAssertEqual(TripFileName.gpx(kind: "trip", start: start, zone: shanghai, destination: "公园 / <Park>\n"),
                       "trip-2026-12-09-公园-Park.gpx")
        XCTAssertEqual(TripFileName.gpx(kind: "ride", start: start, zone: TimeZone(identifier: "America/Toronto"),
                                        destination: nil), "ride-2026-12-08.gpx")
        XCTAssertEqual(TripFileName.gpx(kind: "trip", start: start, zone: shanghai, destination: "../.."), "trip-2026-12-09.gpx")
    }
}

final class ZonedTimeTests: XCTestCase {
    private let en = Locale(identifier: "en_US_POSIX")
    // 2026-12-04 02:20 UTC = 10:20 in Shanghai = 21:20 Dec 3 in Toronto
    private let at = Date(timeIntervalSince1970: 1_796_350_800)
    private let shanghai = TimeZone(identifier: "Asia/Shanghai")!
    private let toronto = TimeZone(identifier: "America/Toronto")!

    func testSameZoneTodayIsJustTheTime() {
        XCTAssertEqual(ZonedTime.string(at, zone: shanghai, viewer: shanghai, now: at, locale: en), "10:20")
    }

    func testAnotherZoneIsLabelled() {
        XCTAssertEqual(ZonedTime.string(at, zone: shanghai, viewer: toronto, now: at, locale: en), "10:20 GMT+8")
    }

    func testAnotherDayShowsTheDate() {
        let tomorrow = at.addingTimeInterval(24 * 3600)
        XCTAssertEqual(ZonedTime.string(at, zone: shanghai, viewer: shanghai, now: tomorrow, locale: en), "Dec 4 10:20")
    }

    func testNoZoneFromTheServerUsesThePhones() {
        XCTAssertEqual(ZonedTime.string(at, zone: nil, viewer: toronto, now: at, locale: en), "21:20")
    }

    func testWatchCardKeepsTheETANextToTheArrival() {
        let saved = LanguageManager.shared.current
        LanguageManager.shared.current = .english
        defer { LanguageManager.shared.current = saved }
        var trip = GuardianWatch.SharedTrip(tripId: "t", destinationName: "Park", eta: at, startedAt: at.addingTimeInterval(-1800),
                                            mode: "walk", arrivedAt: at.addingTimeInterval(-120), timeZone: "Asia/Shanghai")
        let line = WatchText.tripLine(trip, place: "Park", now: at)
        XCTAssertTrue(line.contains(LanguageManager.shared.localized("report.trip.eta")), line)
        trip.arrivedAt = nil
        XCTAssertFalse(WatchText.tripLine(trip, place: "Park", now: at).contains(LanguageManager.shared.localized("report.trip.eta")))
    }

    func testTripSummaryReadsZoneAndModeInEitherVocabulary() throws {
        let json = #"{"id":"t1","userId":"u","status":"completed","startTime":"2026-12-08T10:00:00.000Z","totalDistanceMeters":800,"pointCount":9,"durationSeconds":1200,"primaryTransportMode":"driving","transportMode":"automotive","timeZone":"Asia/Shanghai"}"#
        let t = try JSONDecoder().decode(TripSummary.self, from: Data(json.utf8))
        XCTAssertEqual(t.zone?.identifier, "Asia/Shanghai")
        XCTAssertEqual(t.modeKey, "driving")
        XCTAssertEqual(TripTransport.normalize("bike"), "cycling")
        XCTAssertEqual(TripTransport.normalize("Automotive"), "automotive")
        XCTAssertEqual(TripTransport.normalize("飞行"), "unknown")
        XCTAssertNil(TripTransport.normalize(nil))
        XCTAssertEqual(TripPointMerge.path(tripId: "t1", sinceSeq: 42, since: Date()), "/v1/trip/t1?sinceSeq=42")
        XCTAssertEqual(TripPointMerge.path(tripId: "t1", sinceSeq: nil, since: nil), "/v1/trip/t1")
    }

    /// One trip the app can't read used to blank the whole list
    func testOneBadTripDoesNotBlankTheList() throws {
        let json = #"""
        {"trips":[
          {"id":"a","userId":"u","status":"completed","startTime":"2026-12-08T10:00:00.000Z","totalDistanceMeters":800,"pointCount":9,"durationSeconds":1200,"source":"auto","exit":{"latitude":43.6,"longitude":-79.4,"accuracy":8,"time":null}},
          {"id":"b","userId":"u","status":"completed","startTime":"2026-12-08T11:00:00.000Z","totalDistanceMeters":100,"pointCount":3,"durationSeconds":60},
          {"id":"c","startTime":null},
          {"id":"d","userId":"u","status":"recording","startTime":"2026-12-08T12:00:00.000Z","totalDistanceMeters":"x","pointCount":null,"durationSeconds":0}
        ]}
        """#
        let list = try JSONDecoder().decode(TripListResponse.self, from: Data(json.utf8))
        XCTAssertEqual(list.trips.map(\.id), ["a", "b", "d"])
        XCTAssertNil(list.trips[0].exit, "a bad exit is left out, the trip stays")
        XCTAssertEqual(list.trips[2].totalDistanceMeters, 0)
    }

    func testDayExportAsksForTheWindowAndCountsMidnightRides() {
        let from = Date(timeIntervalSince1970: 1_796_745_600)   // some midnight
        let to = from.addingTimeInterval(24 * 3600)
        let path = AppCoordinator.dayListPath(window: DateInterval(start: from, end: to), userId: "u1")
        XCTAssertTrue(path.hasPrefix("/v1/trip/list?source=auto&from="), path)
        XCTAssertTrue(path.contains("&to="))
        XCTAssertTrue(path.hasSuffix("&userId=u1"))
        // 23:00 → 03:00 belongs to the next day too; ending exactly at midnight doesn't
        XCTAssertTrue(AppCoordinator.overlaps(start: from.addingTimeInterval(-3600), end: from.addingTimeInterval(3 * 3600), from: from, to: to))
        XCTAssertFalse(AppCoordinator.overlaps(start: from.addingTimeInterval(-3600), end: from, from: from, to: to))
        XCTAssertFalse(AppCoordinator.overlaps(start: to, end: to.addingTimeInterval(60), from: from, to: to))
    }
}

/// The upload chain and the outbox (stop during an upload, a lost end, a restart)
@MainActor
final class TripRecordingOutboxTests: XCTestCase {
    private var dir: URL!
    private var defaults: UserDefaults!
    private var suiteName = ""
    private let keys = ["trip_recording_active", "trip_recording_id", "trip_recording_start"]

    override func setUp() async throws {
        StubURLProtocol.reset()
        dir = FileManager.default.temporaryDirectory.appendingPathComponent("outbox-\(UUID().uuidString)")
        suiteName = "outbox-\(UUID().uuidString)"
        defaults = UserDefaults(suiteName: suiteName)
        keys.forEach(UserDefaults.standard.removeObject)
    }

    override func tearDown() async throws {
        StubURLProtocol.reset()
        keys.forEach(UserDefaults.standard.removeObject)
        try? FileManager.default.removeItem(at: dir)
        defaults.removePersistentDomain(forName: suiteName)
    }

    private func makeAPI() -> APIClient {
        APIClient(config: .init(baseURL: "https://api.test", maxRetries: 0), offlineQueue: OfflineQueue(fileURL: nil),
                  sessionConfiguration: StubURLProtocol.session(), defaults: defaults)
    }

    private func makeService() -> (TripRecordingService, TripOutboxStore) {
        let store = TripOutboxStore(url: dir.appendingPathComponent("outbox.json"))
        return (TripRecordingService(store: store), store)
    }

    private func fix(_ i: Int) -> CLLocation {
        CLLocation(coordinate: .init(latitude: 43.6 + Double(i) * 0.0001, longitude: -79.4), altitude: 0,
                   horizontalAccuracy: 5, verticalAccuracy: 5, course: 0, speed: 1.2,
                   timestamp: Date().addingTimeInterval(Double(i)))
    }

    private func paths() -> [String] { StubURLProtocol.recorded.map(\.path) }

    private func pointsSent() -> Int {
        StubURLProtocol.recorded.filter { $0.path.hasSuffix("/points") }.reduce(0) { n, r in
            let obj = r.body.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
            return n + ((obj?["points"] as? [Any])?.count ?? 0)
        }
    }

    private func start(_ rec: TripRecordingService) async throws {
        try await rec.startRecording()
        XCTAssertEqual(rec.currentTripId, "t1")
    }

    private func standardHandler(endStatus: @escaping () -> Int = { 200 }) {
        StubURLProtocol.handler = { req in
            let path = req.url?.path ?? ""
            if path == "/v1/trip/start" { return (201, Data(#"{"tripId":"t1","startTime":"2026-12-08T10:00:00.000Z"}"#.utf8)) }
            if path.hasSuffix("/points") { return (200, Data(#"{"success":true,"added":1}"#.utf8)) }
            if path.hasSuffix("/end") {
                let status = endStatus()
                if status == 0 { throw URLError(.notConnectedToInternet) }
                return (status, Data(#"{"tripId":"t1","totalDistanceMeters":10,"pointCount":40,"durationSeconds":39}"#.utf8))
            }
            return (200, Data(#"{"trip":{"id":"t1","userId":"u","status":"recording","startTime":"2026-12-08T10:00:00.000Z","totalDistanceMeters":0,"pointCount":0,"durationSeconds":0,"primaryTransportMode":null},"points":[],"segments":[]}"#.utf8))
        }
    }

    /// Stop pressed while a batch was on its way: the end used to go out at once and
    /// the points after that batch were dropped from the totals (or lost)
    func testStopWaitsForTheUploadOnTheWayThenSendsTheRestThenEnds() async throws {
        let api = makeAPI()
        let (rec, _) = makeService()
        rec.configure(apiClient: api)
        standardHandler()
        try await start(rec)
        StubURLProtocol.delay = { $0.url?.path.hasSuffix("/points") == true ? 0.4 : 0 }
        for i in 0..<30 { rec.addPoint(fix(i)) }        // 30th point starts an upload
        try await Task.sleep(nanoseconds: 100_000_000)
        XCTAssertTrue(rec.isFlushing, "the first batch is on its way")
        for i in 30..<40 { rec.addPoint(fix(i)) }
        let end = try await rec.stopRecording()
        XCTAssertNotNil(end)
        let trip = paths().filter { $0 != "/v1/trip/start" }
        XCTAssertEqual(trip, ["/v1/trip/t1/points", "/v1/trip/t1/points", "/v1/trip/t1/end"])
        XCTAssertEqual(pointsSent(), 40, "every point reached the server before the end")
        XCTAssertTrue(rec.pending.isEmpty)
        XCTAssertFalse(rec.isRecording)
    }

    /// The server busy (503) or the phone offline: the batch stays, on disk; a
    /// relaunch picks the trip up with it
    func testAFailedBatchStaysAndSurvivesARelaunch() async throws {
        let api = makeAPI()
        let (rec, store) = makeService()
        rec.configure(apiClient: api)
        standardHandler()
        try await start(rec)
        StubURLProtocol.handler = { req in
            if req.url?.path.hasSuffix("/points") == true { return (503, Data(#"{"error":"busy"}"#.utf8)) }
            return (200, Data("{}".utf8))
        }
        for i in 0..<5 { rec.addPoint(fix(i)) }
        await rec.flushBuffer()
        XCTAssertEqual(rec.pointBuffer.count, 5, "503: kept, not dropped")
        rec.persist(wait: true)
        XCTAssertEqual(store.load()?.buffer.count, 5)
        XCTAssertEqual(store.load()?.activeTripId, "t1")

        // The app is killed and launched again
        StubURLProtocol.handler = nil   // offline
        let relaunched = TripRecordingService(store: store)
        relaunched.configure(apiClient: makeAPI())
        XCTAssertTrue(relaunched.isRecording)
        XCTAssertEqual(relaunched.currentTripId, "t1")
        XCTAssertEqual(relaunched.pointBuffer.count, 5, "the unsent points came back")
        relaunched.resetForSignOut()
        XCTAssertNil(store.load(), "signing out forgets them")
    }

    /// The end couldn't be sent (offline, or the 12 h auto-stop failed): it is queued
    /// with the points left and sent again later
    func testALostEndIsQueuedAndSentAgain() async throws {
        let api = makeAPI()
        let (rec, store) = makeService()
        rec.configure(apiClient: api)
        var endStatus = 0
        standardHandler(endStatus: { endStatus })
        try await start(rec)
        for i in 0..<3 { rec.addPoint(fix(i)) }
        let end = try await rec.stopRecording()
        XCTAssertNil(end)
        XCTAssertFalse(rec.isRecording, "stopped on the phone at once")
        XCTAssertEqual(rec.pending.map(\.tripId), ["t1"])
        XCTAssertEqual(rec.pending.first?.needsEnd, true)
        rec.persist(wait: true)
        XCTAssertEqual(store.load()?.pending.first?.tripId, "t1")

        endStatus = 200
        await rec.retryPending()
        XCTAssertTrue(rec.pending.isEmpty)
        XCTAssertEqual(paths().filter { $0.hasSuffix("/end") }.count, 2)
    }

    /// Relaunched more than 12 h after the start: the trip is ended (with its points), not resumed
    func testATripOlderThan12HoursIsEndedNotResumed() async throws {
        let store = TripOutboxStore(url: dir.appendingPathComponent("outbox.json"))
        let started = Date().addingTimeInterval(-13 * 3600)
        let pts = [0, 1].map { i in TripPoint(latitude: 43.6, longitude: -79.4, accuracy: 5, altitude: nil, speed: nil,
                                               timestamp: started.addingTimeInterval(Double(i)), activityType: nil) }
        store.save(TripOutbox(activeTripId: "t9", activeStart: started, buffer: pts), wait: true)
        UserDefaults.standard.set(true, forKey: "trip_recording_active")
        UserDefaults.standard.set("t9", forKey: "trip_recording_id")
        UserDefaults.standard.set(started.timeIntervalSince1970, forKey: "trip_recording_start")
        StubURLProtocol.handler = nil   // offline at launch
        let rec = TripRecordingService(store: store)
        rec.configure(apiClient: makeAPI())
        XCTAssertFalse(rec.isRecording)
        XCTAssertEqual(rec.pending.first?.tripId, "t9")
        XCTAssertEqual(rec.pending.first?.points.count, 2)
        XCTAssertEqual(rec.pending.first?.needsEnd, true)

        standardHandler()
        await rec.retryPending()
        XCTAssertTrue(rec.pending.isEmpty)
        XCTAssertEqual(paths().filter { $0.contains("/t9/") }, ["/v1/trip/t9/points", "/v1/trip/t9/end"])
    }

    func testWhatIsKeptAndWhatIsDropped() {
        XCTAssertEqual(TripRecordingService.classify(APIError.serverError(503)), .keep)
        XCTAssertEqual(TripRecordingService.classify(APIError.networkError(URLError(.timedOut))), .keep)
        XCTAssertEqual(TripRecordingService.classify(APIError.rateLimited), .keep)
        XCTAssertEqual(TripRecordingService.classify(APIError.serverError(413)), .dropBatch)
        XCTAssertEqual(TripRecordingService.classify(APIError.serverError(400)), .dropBatch)
        XCTAssertEqual(TripRecordingService.classify(APIError.conflict), .tripGone)
        XCTAssertEqual(TripRecordingService.classify(APIError.notFound), .tripGone)
    }
}
