import XCTest
import CryptoKit
@testable import ShouDeng

/// Emergency video without a camera: splitting a movie segment into sealed parts,
/// reassembling it for playback, `kind` on manifests and uploads, and picking up what
/// the lock-screen camera extension recorded.
final class EmergencyVideoTests: XCTestCase {

    private final class MemoryKeys: RecordingKeyStore {
        var keys: [String: Data] = [:]
        func save(_ key: Data, for recordingId: String) { keys[recordingId] = key }
        func load(_ recordingId: String) -> Data? { keys[recordingId] }
        func delete(_ recordingId: String) { keys[recordingId] = nil }
    }

    private final class FakeTransport: RecordingTransport, @unchecked Sendable {
        var registered: [String: RecordingManifest] = [:]
        var uploaded: [(id: String, kind: RecordingKind, seq: Int, segment: Int, ms: Int, data: Data)] = []
        var parts: [Int?] = []
        var finished: [String] = []

        func register(_ manifest: RecordingManifest, key: Data) async throws { registered[manifest.id] = manifest }
        func upload(recordingId: String, kind: RecordingKind, seq: Int, segment: Int, parts: Int?, durationMs: Int, data: Data) async throws {
            uploaded.append((recordingId, kind, seq, segment, durationMs, data))
            self.parts.append(parts)
        }
        func finish(recordingId: String, endedAt: Date) async throws { finished.append(recordingId) }
    }

    private var root: URL!
    private var keys: MemoryKeys!
    private var markers: URL { root.appendingPathComponent("imported", isDirectory: true) }

    override func setUp() {
        super.setUp()
        root = FileManager.default.temporaryDirectory.appendingPathComponent("video-tests-\(UUID().uuidString)")
        keys = MemoryKeys()
    }

    override func tearDown() {
        try? FileManager.default.removeItem(at: root)
        super.tearDown()
    }

    private func videoManifest(_ id: String = UUID().uuidString) -> RecordingManifest {
        RecordingManifest(id: id, ownerId: "mom", startedAt: Date(timeIntervalSince1970: 1_800_000_000),
                          trigger: .manual, sosId: nil, kind: .video)
    }

    /// Bytes standing in for a movie file, not a multiple of the part size
    private func movie(_ count: Int) -> Data {
        Data((0..<count).map { UInt8(truncatingIfNeeded: $0 &* 31 &+ 7) })
    }

    // MARK: Chunking

    func testPartsStayUnderTheServerLimitOnceSealed() throws {
        // Server: an encrypted chunk is at most 512 KB; sealing adds 28 bytes
        XCTAssertLessThanOrEqual(VideoChunking.partBytes + 28, 512 * 1024)
        let data = movie(VideoChunking.partBytes * 2 + 12_345)
        let parts = try VideoChunking.parts(of: data)
        XCTAssertEqual(parts.map(\.count), [VideoChunking.partBytes, VideoChunking.partBytes, 12_345])
        XCTAssertEqual(parts.reduce(Data(), +), data)
        XCTAssertEqual(try VideoChunking.parts(of: Data()), [])
        XCTAssertEqual(try VideoChunking.parts(of: movie(10)), [movie(10)])
        // A segment no 10 s video comes near (64 × 480 KB) is refused, not silently cut
        XCTAssertThrowsError(try VideoChunking.parts(of: movie(10 * 65), partBytes: 10))
    }

    func testSeqNumbersKeepSegmentsApart() {
        XCTAssertEqual(VideoChunking.seq(segment: 0, part: 0), 0)
        XCTAssertEqual(VideoChunking.seq(segment: 2, part: 1), 129)
        XCTAssertEqual(VideoChunking.segment(ofSeq: 129), 2)
        XCTAssertEqual(VideoChunking.part(ofSeq: 129), 1)
    }

    func testVideoChunkFileNamesCarryTheSegment() {
        XCTAssertEqual(QueuedChunk.fileName(seq: 129, durationMs: 0, segment: 2), "000129-0-2.enc")
        let parsed = QueuedChunk.parse("000129-0-2.enc")
        XCTAssertEqual(parsed?.seq, 129)
        XCTAssertEqual(parsed?.segment, 2)
        // Audio names are unchanged: each chunk is its own segment
        XCTAssertEqual(QueuedChunk.parse("000003-9980.enc")?.segment, 3)
        XCTAssertNil(QueuedChunk.parse("000003-0-9.enc"), "segment can't be past seq")
        XCTAssertNil(QueuedChunk.parse("000003-0-x.enc"))
        XCTAssertNil(QueuedChunk.parse("000003-0--1.enc"))
        // With the segment's part count (sec-fixb)
        XCTAssertEqual(QueuedChunk.fileName(seq: 129, durationMs: 0, segment: 2, parts: 3), "000129-0-2-3.enc")
        XCTAssertEqual(QueuedChunk.parse("000129-0-2-3.enc")?.parts, 3)
        XCTAssertNil(QueuedChunk.parse("000129-0-2.enc")?.parts)
        XCTAssertNil(QueuedChunk.parse("000129-0-2-1.enc"), "part 1 can't be in a 1-part segment")
        XCTAssertNil(QueuedChunk.parse("000129-0-2-0.enc"))
        XCTAssertNil(QueuedChunk.parse("000129-0-2-65.enc"))
    }

    // MARK: Queue → playback

    func testASegmentIsSealedInPartsAndReassemblesExactly() throws {
        let q = RecordingQueue(root: root, keys: keys)
        let m = videoManifest()
        let key = try q.begin(m)
        let seg0 = movie(VideoChunking.partBytes + 1_000)
        let seg1 = movie(5_000)
        for (index, data) in [seg0, seg1].enumerated() {
            let file = q.videoSegmentURL(recordingId: m.id, segment: index)
            try data.write(to: file)
            try q.enqueueVideoSegment(recordingId: m.id, segment: index, durationMs: 10_000, file: file)
            XCTAssertFalse(FileManager.default.fileExists(atPath: file.path), "plaintext must not stay on disk")
        }
        let chunks = q.chunks(m.id)
        XCTAssertEqual(chunks.map(\.seq), [0, 1, 64])
        XCTAssertEqual(chunks.map(\.segment), [0, 0, 1])
        XCTAssertEqual(chunks.map(\.parts), [2, 2, 1])
        XCTAssertEqual(chunks.map(\.durationMs), [10_000, 0, 10_000], "a segment's length counts once")
        for chunk in chunks {
            let sealed = try Data(contentsOf: chunk.url)
            XCTAssertLessThanOrEqual(sealed.count, 512 * 1024)
            XCTAssertNil(sealed.range(of: seg1.prefix(64)), "ciphertext only")
        }

        // What playback gets back from the server, in any order
        let served = try chunks.reversed().map { (seq: $0.seq, segment: $0.segment, sealed: try Data(contentsOf: $0.url)) }
        let files = RecordingReassembly.files(served, kind: .video, seq: \.seq, segment: \.segment)
        XCTAssertEqual(files.map { $0.map(\.seq) }, [[0, 1], [64]])
        let movies = try files.map { file in
            try RecordingReassembly.open(file.map { ($0.seq, $0.sealed) }, key: key, recordingId: m.id)
        }
        XCTAssertEqual(movies, [seg0, seg1])
        // A part can't be swapped into another position
        XCTAssertThrowsError(try RecordingReassembly.open([(1, served.last!.sealed)], key: key, recordingId: m.id))
    }

    func testASegmentMissingAPartIsLeftOutOfPlayback() {
        typealias C = (seq: Int, segment: Int)
        let chunks: [C] = [(0, 0), (1, 0), (64, 1), (66, 1), (129, 2), (128, 2), (193, 3)]
        let files = RecordingReassembly.files(chunks, kind: .video, seq: \.seq, segment: \.segment)
        // Segment 1 has no part 1, segment 3 no part 0
        XCTAssertEqual(files.map { $0.map(\.seq) }, [[0, 1], [128, 129]])
        // Audio: every chunk is its own file, in order
        let audio: [C] = [(2, 2), (0, 0), (1, 1)]
        XCTAssertEqual(RecordingReassembly.split(audio, kind: .audio, seq: \.seq, segment: \.segment).incomplete, 0)
        XCTAssertEqual(RecordingReassembly.files(audio, kind: .audio, seq: \.seq, segment: \.segment).map { $0.map(\.seq) },
                       [[0], [1], [2]])
    }

    // MARK: Kind

    func testManifestsFromBeforeVideoAreAudio() throws {
        let old = #"{"id":"R1","ownerId":"mom","startedAt":"2027-01-15T08:00:00Z","trigger":"sos","sosId":"s1"}"#
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .iso8601
        let m = try decoder.decode(RecordingManifest.self, from: Data(old.utf8))
        XCTAssertEqual(m.kind, .audio)
        XCTAssertEqual(m.sosId, "s1")
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .iso8601
        let video = videoManifest()
        let back = try decoder.decode(RecordingManifest.self, from: encoder.encode(video))
        XCTAssertEqual(back, video)
        XCTAssertEqual(back.kind, .video)
    }

    func testTheUploaderSendsKindAndSegment() async throws {
        let q = RecordingQueue(root: root, keys: keys)
        let m = videoManifest()
        try q.begin(m)
        let file = q.videoSegmentURL(recordingId: m.id, segment: 3)
        try movie(VideoChunking.partBytes + 10).write(to: file)
        try q.enqueueVideoSegment(recordingId: m.id, segment: 3, durationMs: 9_000, file: file)
        q.markFinished(m.id, at: Date())

        let t = FakeTransport()
        let result = await RecordingUploader(queue: q, transport: t, currentOwner: { "mom" }).drain()
        XCTAssertEqual(result.uploaded, 2)
        XCTAssertEqual(t.registered[m.id]?.kind, .video)
        XCTAssertEqual(t.uploaded.map(\.kind), [.video, .video])
        XCTAssertEqual(t.uploaded.map(\.seq), [192, 193])
        XCTAssertEqual(t.uploaded.map(\.segment), [3, 3])
        XCTAssertEqual(t.parts, [2, 2], "every part says how many parts its segment has")
        XCTAssertEqual(t.finished, [m.id])
        XCTAssertTrue(q.recordings().isEmpty)
    }

    func testAKilledVideoRecordingKeepsItsLastSegment() throws {
        let q = RecordingQueue(root: root, keys: keys)
        let m = videoManifest()
        try q.begin(m)
        try movie(2_000).write(to: q.videoSegmentURL(recordingId: m.id, segment: 4))
        q.recoverInterrupted(except: nil, now: Date(timeIntervalSince1970: 1_800_000_100))
        XCTAssertEqual(q.chunks(m.id).map(\.seq), [256])
        XCTAssertEqual(q.chunks(m.id).map(\.segment), [4])
        XCTAssertNotNil(q.recordings().first?.finishedAt)
    }

    // MARK: Lock-screen capture import

    private func lockedSession(_ recordings: [(LockedCaptureManifest, [Data])], into existing: URL? = nil) throws -> URL {
        let session = existing ?? root.appendingPathComponent("session-\(UUID().uuidString)", isDirectory: true)
        for (manifest, segments) in recordings {
            let folder = session.appendingPathComponent(manifest.id, isDirectory: true)
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            try manifest.write(to: folder)
            for (i, data) in segments.enumerated() {
                try data.write(to: folder.appendingPathComponent(EmergencyVideoLimits.segmentFileName(i)))
            }
        }
        return session
    }

    func testLockScreenVideoIsQueuedForTheSignedInOwner() throws {
        let q = RecordingQueue(root: root.appendingPathComponent("queue"), keys: keys)
        let start = Date(timeIntervalSince1970: 1_800_000_000)
        let manifest = LockedCaptureManifest(id: UUID().uuidString, startedAt: start, endedAt: start.addingTimeInterval(24))
        let segments = [movie(VideoChunking.partBytes + 1), movie(300), movie(200)]
        let session = try lockedSession([(manifest, segments)])

        let result = LockedVideoImporter(queue: q, markers: markers).importSession(at: session, owner: "mom", now: start.addingTimeInterval(30))
        XCTAssertEqual(result, .init(segments: 3, complete: true))
        let rec = try XCTUnwrap(q.recordings().first)
        XCTAssertEqual(rec.manifest.id, manifest.id)
        XCTAssertEqual(rec.manifest.ownerId, "mom")
        XCTAssertEqual(rec.manifest.kind, .video)
        XCTAssertEqual(rec.manifest.trigger, .lockScreen)
        XCTAssertEqual(rec.finishedAt, manifest.endedAt)
        XCTAssertEqual(q.chunks(manifest.id).map(\.seq), [0, 1, 64, 128])
        XCTAssertEqual(q.chunks(manifest.id).map(\.durationMs), [10_000, 0, 10_000, 4_000])
        XCTAssertEqual(q.chunks(manifest.id).map(\.parts), [2, 2, 1, 1])
        // Imported: marked, and its folder taken out of the session
        XCTAssertTrue(LockedVideoImporter(queue: q, markers: markers).wasImported(manifest.id))
        XCTAssertFalse(FileManager.default.fileExists(atPath: session.appendingPathComponent(manifest.id).path))

        // Running again adds nothing new and keeps the key
        let key = keys.keys[manifest.id]
        _ = LockedVideoImporter(queue: q, markers: markers).importSession(at: session, owner: "mom", now: start.addingTimeInterval(40))
        XCTAssertEqual(q.chunks(manifest.id).count, 4)
        XCTAssertEqual(keys.keys[manifest.id], key)
    }

    func testAnImportedClipIsNeverUploadedTwice() throws {
        let q = RecordingQueue(root: root.appendingPathComponent("queue"), keys: keys)
        let start = Date(timeIntervalSince1970: 1_800_000_000)
        let manifest = LockedCaptureManifest(id: UUID().uuidString, startedAt: start, endedAt: start.addingTimeInterval(5))
        let session = try lockedSession([(manifest, [movie(500)])])
        let importer = LockedVideoImporter(queue: q, markers: markers)
        XCTAssertEqual(importer.importSession(at: session, owner: "mom", now: start.addingTimeInterval(30)).segments, 1)
        // Uploaded: the queue forgets it…
        q.remove(manifest.id)
        // …and the session folder couldn't be removed (it is put back here)
        _ = try lockedSession([(manifest, [movie(500)])], into: session)
        let again = importer.importSession(at: session, owner: "mom", now: start.addingTimeInterval(60))
        XCTAssertEqual(again.segments, 0, "the marker stops a second upload")
        XCTAssertTrue(again.complete)
        XCTAssertTrue(q.recordings().isEmpty)
        XCTAssertFalse(FileManager.default.fileExists(atPath: session.appendingPathComponent(manifest.id).path))
    }

    func testAClipRecordedForAnotherAccountIsHeld() throws {
        let q = RecordingQueue(root: root.appendingPathComponent("queue"), keys: keys)
        let start = Date(timeIntervalSince1970: 1_800_000_000)
        let dads = LockedCaptureManifest(id: UUID().uuidString, startedAt: start, endedAt: start.addingTimeInterval(5),
                                         ownerTag: EmergencyVideoContext.ownerTag(for: "dad"))
        let session = try lockedSession([(dads, [movie(500)])])
        let importer = LockedVideoImporter(queue: q, markers: markers)
        let asMom = importer.importSession(at: session, owner: "mom", now: start.addingTimeInterval(30))
        XCTAssertEqual(asMom, .init(segments: 0, complete: false, otherAccount: 1), "never imported into another account")
        XCTAssertTrue(q.recordings().isEmpty)
        XCTAssertTrue(FileManager.default.fileExists(atPath: session.appendingPathComponent(dads.id).path), "kept for its owner")
        let asDad = importer.importSession(at: session, owner: "dad", now: start.addingTimeInterval(40))
        XCTAssertEqual(asDad.segments, 1)
        XCTAssertEqual(q.recordings().first?.manifest.ownerId, "dad")
        // The tag is not the uid
        XCTAssertNotEqual(EmergencyVideoContext.ownerTag(for: "dad"), "dad")
        XCTAssertEqual(EmergencyVideoContext.ownerTag(for: "dad").count, 24)
    }

    func testASegmentMissingItsLastPartIsLeftOut() {
        typealias C = (seq: Int, segment: Int, parts: Int?)
        // Segment 0 says 3 parts and has 2 (the last never arrived); segment 1 is whole;
        // segment 2 is from before parts were counted (judged by the gap check)
        let chunks: [C] = [(0, 0, 3), (1, 0, 3), (64, 1, 2), (65, 1, 2), (128, 2, nil)]
        let split = RecordingReassembly.split(chunks, kind: .video, seq: \.seq, segment: \.segment, parts: \.parts)
        XCTAssertEqual(split.complete.map { $0.map(\.seq) }, [[64, 65], [128]])
        XCTAssertEqual(split.incomplete, 1)
    }

    func testAClipStillBeingWrittenWaits() throws {
        let q = RecordingQueue(root: root.appendingPathComponent("queue"), keys: keys)
        let now = Date()
        let open = LockedCaptureManifest(id: UUID().uuidString, startedAt: now.addingTimeInterval(-5), endedAt: nil)
        let session = try lockedSession([(open, [movie(100)])])
        let waiting = LockedVideoImporter(queue: q, markers: markers).importSession(at: session, owner: "mom", now: now)
        XCTAssertEqual(waiting, .init(segments: 0, complete: false, otherAccount: 0))
        XCTAssertTrue(q.recordings().isEmpty)
        // Nothing changed for a while (the extension was killed): taken as it is
        let later = LockedVideoImporter(queue: q, markers: markers).importSession(at: session, owner: "mom", now: now.addingTimeInterval(120))
        XCTAssertEqual(later, .init(segments: 1, complete: true))
        XCTAssertNotNil(q.recordings().first?.finishedAt)
    }

    func testLastSegmentDurationIsWhatIsLeft() {
        let start = Date(timeIntervalSince1970: 0)
        XCTAssertEqual(LockedVideoImporter.durationMs(of: 0, count: 2, startedAt: start, endedAt: start.addingTimeInterval(14)), 10_000)
        XCTAssertEqual(LockedVideoImporter.durationMs(of: 1, count: 2, startedAt: start, endedAt: start.addingTimeInterval(14)), 4_000)
        XCTAssertEqual(LockedVideoImporter.durationMs(of: 0, count: 1, startedAt: start, endedAt: start.addingTimeInterval(-3)), 0)
        XCTAssertEqual(LockedVideoImporter.durationMs(of: 0, count: 1, startedAt: start, endedAt: start.addingTimeInterval(99)), 10_000)
    }

    // MARK: Lock-screen card

    func testTheVideoButtonSavesAndEverydayAndWalkingHaveIt() throws {
        var style = LockScreenCardStyle.standard
        style.buttons = [.sos, .video, .record]
        let decoded = try JSONDecoder().decode(LockScreenCardStyle.self, from: JSONEncoder().encode(style))
        XCTAssertEqual(decoded.buttons, [.sos, .video, .record])
        XCTAssertEqual(LockScreenCardStyle.Action.video.icon, "video.circle")
        // One-tap video is on the everyday and walking cards from the start (before
        // consent the lock-screen camera says to open the app first: context.ready)
        for template in LockScreenCardStyle.Template.allCases {
            XCTAssertEqual(LockScreenCardStyle.standard.applying(template).buttons.contains(.video),
                           template == .everyday || template == .walking, "\(template)")
        }
    }

    func testTheLockScreenContextRoundTrips() throws {
        let context = EmergencyVideoContext(ready: true, cameraAllowed: false, language: "zh-Hant")
        XCTAssertEqual(try JSONDecoder().decode(EmergencyVideoContext.self, from: JSONEncoder().encode(context)), context)
        let tagged = EmergencyVideoContext(ready: true, cameraAllowed: true, language: "en",
                                           ownerTag: EmergencyVideoContext.ownerTag(for: "mom"))
        XCTAssertEqual(try JSONDecoder().decode(EmergencyVideoContext.self, from: JSONEncoder().encode(tagged)), tagged)
        // A context saved by an older app (no tag) still decodes
        let old = #"{"ready":true,"cameraAllowed":true,"language":"fr"}"#
        XCTAssertNil(try JSONDecoder().decode(EmergencyVideoContext.self, from: Data(old.utf8)).ownerTag)
        // …and so does a clip manifest written by an older extension
        let oldClip = #"{"id":"A1","startedAt":"2027-01-15T08:00:00Z"}"#
        XCTAssertNil(try LockedCaptureManifest.decoder.decode(LockedCaptureManifest.self, from: Data(oldClip.utf8)).ownerTag)
    }
}
