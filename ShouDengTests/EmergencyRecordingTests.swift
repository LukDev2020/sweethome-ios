import XCTest
import CryptoKit
import UIKit
@testable import ShouDeng

/// Emergency recording without the microphone: chunk encryption, the on-disk queue
/// (survives a relaunch), the uploader's ordering and error handling, and lock-screen
/// card styles saved before the Record button existed.
final class EmergencyRecordingTests: XCTestCase {

    private final class MemoryKeys: RecordingKeyStore {
        var keys: [String: Data] = [:]
        func save(_ key: Data, for recordingId: String) { keys[recordingId] = key }
        func load(_ recordingId: String) -> Data? { keys[recordingId] }
        func delete(_ recordingId: String) { keys[recordingId] = nil }
    }

    /// Records what reached the "server"; fails on demand.
    private final class FakeTransport: RecordingTransport, @unchecked Sendable {
        var registered: [String: Data] = [:]
        var uploaded: [(id: String, seq: Int, ms: Int, data: Data)] = []
        var finished: [String] = []
        var failUploadAt: (seq: Int, error: RecordingUploadError)?
        var failRegister: RecordingUploadError?

        func register(_ manifest: RecordingManifest, key: Data) async throws {
            if let failRegister { throw failRegister }
            registered[manifest.id] = key
        }
        func upload(recordingId: String, kind: RecordingKind, seq: Int, segment: Int, parts: Int?, durationMs: Int, data: Data) async throws {
            if let f = failUploadAt, f.seq == seq { throw f.error }
            uploaded.append((recordingId, seq, durationMs, data))
        }
        func finish(recordingId: String, endedAt: Date) async throws {
            finished.append(recordingId)
        }
    }

    private var root: URL!
    private var keys: MemoryKeys!

    override func setUp() {
        super.setUp()
        root = FileManager.default.temporaryDirectory.appendingPathComponent("rec-tests-\(UUID().uuidString)")
        keys = MemoryKeys()
    }

    override func tearDown() {
        try? FileManager.default.removeItem(at: root)
        super.tearDown()
    }

    private func manifest(_ id: String = UUID().uuidString, owner: String = "mom", at: Date = Date()) -> RecordingManifest {
        // Whole seconds: the manifest on disk is ISO 8601, which keeps no fractions
        let whole = Date(timeIntervalSince1970: at.timeIntervalSince1970.rounded(.down))
        return RecordingManifest(id: id, ownerId: owner, startedAt: whole, trigger: .lockScreen, sosId: nil)
    }

    private let audio = Data("ten seconds of AAC, give or take".utf8)

    // MARK: Crypto

    func testSealOpensOnlyWithItsKeyRecordingAndPosition() throws {
        let key = EmergencyRecordingCrypto.newKey()
        let sealed = try EmergencyRecordingCrypto.seal(audio, key: key, recordingId: "R1", seq: 4)
        // nonce (12) ‖ ciphertext ‖ tag (16): the server checks this minimum
        XCTAssertEqual(sealed.count, audio.count + 28)
        XCTAssertNil(sealed.range(of: audio), "ciphertext must not contain the audio")
        XCTAssertEqual(try EmergencyRecordingCrypto.open(sealed, key: key, recordingId: "R1", seq: 4), audio)
        XCTAssertThrowsError(try EmergencyRecordingCrypto.open(sealed, key: key, recordingId: "R1", seq: 5), "moved to another slot")
        XCTAssertThrowsError(try EmergencyRecordingCrypto.open(sealed, key: key, recordingId: "R2", seq: 4), "moved to another recording")
        XCTAssertThrowsError(try EmergencyRecordingCrypto.open(sealed, key: EmergencyRecordingCrypto.newKey(), recordingId: "R1", seq: 4))
        var tampered = sealed
        tampered[20] ^= 0xFF
        XCTAssertThrowsError(try EmergencyRecordingCrypto.open(tampered, key: key, recordingId: "R1", seq: 4))
        // Two seals of the same audio differ (random nonce)
        XCTAssertNotEqual(sealed, try EmergencyRecordingCrypto.seal(audio, key: key, recordingId: "R1", seq: 4))
        XCTAssertEqual(EmergencyRecordingCrypto.data(of: key).count, 32)
    }

    func testSHA256HexMatchesKnownVector() {
        XCTAssertEqual(EmergencyRecordingCrypto.sha256Hex(Data("abc".utf8)),
                       "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad")
    }

    // MARK: Chunk names

    func testChunkFileNamesRoundTrip() {
        XCTAssertEqual(QueuedChunk.fileName(seq: 3, durationMs: 9980), "000003-9980.enc")
        XCTAssertEqual(QueuedChunk.parse("000003-9980.enc")?.seq, 3)
        XCTAssertEqual(QueuedChunk.parse("000003-9980.enc")?.durationMs, 9980)
        XCTAssertEqual(QueuedChunk.parse("001079-0.enc")?.seq, 1079)
        XCTAssertNil(QueuedChunk.parse("000003.m4a"))
        XCTAssertNil(QueuedChunk.parse("manifest.json"))
        XCTAssertNil(QueuedChunk.parse("x-1.enc"))
    }

    // MARK: Queue

    func testQueuedChunksAreSealedAndSurviveARelaunch() throws {
        let q = RecordingQueue(root: root, keys: keys)
        let m = manifest()
        let key = try q.begin(m)
        // The recorder's segment file: sealed, then the plaintext is gone
        let segment = q.segmentURL(recordingId: m.id, seq: 0)
        try audio.write(to: segment)
        try q.enqueueSegment(recordingId: m.id, seq: 0, durationMs: 10_000, file: segment)
        XCTAssertFalse(FileManager.default.fileExists(atPath: segment.path), "plaintext must not stay on disk")
        try q.enqueue(recordingId: m.id, seq: 1, durationMs: 9_990, plaintext: audio)

        // A new queue over the same folder (the app relaunched)
        let again = RecordingQueue(root: root, keys: keys)
        XCTAssertEqual(again.recordings().map(\.manifest), [m])
        XCTAssertFalse(again.recordings()[0].registered)
        XCTAssertNil(again.recordings()[0].finishedAt)
        let chunks = again.chunks(m.id)
        XCTAssertEqual(chunks.map(\.seq), [0, 1])
        XCTAssertEqual(chunks.map(\.durationMs), [10_000, 9_990])
        let stored = try Data(contentsOf: chunks[0].url)
        XCTAssertEqual(try EmergencyRecordingCrypto.open(stored, key: key, recordingId: m.id, seq: 0), audio)
        XCTAssertEqual(again.pendingChunkCount, 2)
    }

    func testWithoutItsKeyNothingIsQueued() throws {
        let q = RecordingQueue(root: root, keys: keys)
        let m = manifest()
        try q.begin(m)
        keys.delete(m.id)
        XCTAssertThrowsError(try q.enqueue(recordingId: m.id, seq: 0, durationMs: 1, plaintext: audio))
    }

    func testAKilledRecordingIsFinishedAndItsLeftoverSegmentSealed() throws {
        let q = RecordingQueue(root: root, keys: keys)
        let killed = manifest()
        let running = manifest()
        try q.begin(killed)
        try q.begin(running)
        try audio.write(to: q.segmentURL(recordingId: killed.id, seq: 7))

        q.recoverInterrupted(except: running.id, now: Date(timeIntervalSince1970: 1_800_000_000))

        let byId = Dictionary(uniqueKeysWithValues: q.recordings().map { ($0.manifest.id, $0) })
        XCTAssertEqual(byId[killed.id]?.finishedAt, Date(timeIntervalSince1970: 1_800_000_000))
        XCTAssertNil(byId[running.id]?.finishedAt, "the running recording is left alone")
        XCTAssertEqual(q.chunks(killed.id).map(\.seq), [7])
        XCTAssertFalse(FileManager.default.fileExists(atPath: q.segmentURL(recordingId: killed.id, seq: 7).path))
    }

    // MARK: Uploader

    func testUploadsInOrderThenFinishesAndForgetsTheRecording() async throws {
        let q = RecordingQueue(root: root, keys: keys)
        let older = manifest(at: Date(timeIntervalSinceNow: -60))
        let newer = manifest()
        try q.begin(newer)
        try q.begin(older)
        for seq in [2, 0, 1] { try q.enqueue(recordingId: older.id, seq: seq, durationMs: 10_000, plaintext: audio) }
        try q.enqueue(recordingId: newer.id, seq: 0, durationMs: 5_000, plaintext: audio)
        q.markFinished(older.id, at: Date())

        let t = FakeTransport()
        let result = await RecordingUploader(queue: q, transport: t, currentOwner: { "mom" }).drain()

        XCTAssertEqual(result.uploaded, 4)
        XCTAssertEqual(result.remaining, 0)
        XCTAssertEqual(t.registered[older.id]?.count, 32, "the key went with the registration")
        XCTAssertEqual(t.registered.count, 2)
        XCTAssertEqual(t.uploaded.map(\.id), [older.id, older.id, older.id, newer.id], "oldest recording first")
        XCTAssertEqual(t.uploaded.prefix(3).map(\.seq), [0, 1, 2])
        XCTAssertEqual(t.finished, [older.id])
        // The finished one is gone (folder and key); the running one stays, registered
        XCTAssertEqual(q.recordings().map(\.manifest.id), [newer.id])
        XCTAssertNil(keys.keys[older.id])
        XCTAssertTrue(q.recordings()[0].registered)
        // What was sent is the sealed chunk
        let first = try XCTUnwrap(t.uploaded.first)
        let key = SymmetricKey(data: try XCTUnwrap(t.registered[older.id]))
        XCTAssertEqual(try EmergencyRecordingCrypto.open(first.data, key: key, recordingId: older.id, seq: 0), audio)
    }

    func testOfflineKeepsEverythingAndTheNextDrainCarriesOn() async throws {
        let q = RecordingQueue(root: root, keys: keys)
        let m = manifest()
        try q.begin(m)
        for seq in 0..<3 { try q.enqueue(recordingId: m.id, seq: seq, durationMs: 10_000, plaintext: audio) }
        q.markFinished(m.id, at: Date())

        let t = FakeTransport()
        t.failUploadAt = (1, .transient)
        let first = await RecordingUploader(queue: q, transport: t, currentOwner: { "mom" }).drain()
        XCTAssertEqual(first.uploaded, 1)
        XCTAssertEqual(first.remaining, 2)
        XCTAssertEqual(q.chunks(m.id).map(\.seq), [1, 2])
        XCTAssertTrue(t.finished.isEmpty)

        t.failUploadAt = nil
        let second = await RecordingUploader(queue: q, transport: t, currentOwner: { "mom" }).drain()
        XCTAssertEqual(second.uploaded, 2)
        XCTAssertEqual(t.uploaded.map(\.seq), [0, 1, 2])
        XCTAssertEqual(t.finished, [m.id])
        XCTAssertTrue(q.recordings().isEmpty)
    }

    func testARecordingDeletedOnTheServerIsDroppedLocally() async throws {
        let q = RecordingQueue(root: root, keys: keys)
        let m = manifest()
        try q.begin(m)
        try q.enqueue(recordingId: m.id, seq: 0, durationMs: 10_000, plaintext: audio)
        q.markFinished(m.id, at: Date())
        let t = FakeTransport()
        t.failUploadAt = (0, .permanent)
        await RecordingUploader(queue: q, transport: t, currentOwner: { "mom" }).drain()
        XCTAssertTrue(q.recordings().isEmpty)
        XCTAssertNil(keys.keys[m.id])
    }

    func testAnotherAccountsRecordingsWaitAndNothingGoesWhenSignedOut() async throws {
        let q = RecordingQueue(root: root, keys: keys)
        let m = manifest(owner: "dad")
        try q.begin(m)
        try q.enqueue(recordingId: m.id, seq: 0, durationMs: 10_000, plaintext: audio)
        let t = FakeTransport()
        await RecordingUploader(queue: q, transport: t, currentOwner: { "mom" }).drain()
        await RecordingUploader(queue: q, transport: t, currentOwner: { nil }).drain()
        XCTAssertTrue(t.registered.isEmpty)
        XCTAssertTrue(t.uploaded.isEmpty)
        XCTAssertEqual(q.chunks(m.id).count, 1)
    }

    func testServerErrorsAreClassified() {
        XCTAssertEqual(APIRecordingTransport.classify(APIError.notFound), .permanent)
        XCTAssertEqual(APIRecordingTransport.classify(APIError.forbidden), .permanent)
        XCTAssertEqual(APIRecordingTransport.classify(APIError.conflict), .permanent)
        XCTAssertEqual(APIRecordingTransport.classify(APIError.serverError(413)), .permanent)
        XCTAssertEqual(APIRecordingTransport.classify(APIError.serverError(503)), .transient)
        XCTAssertEqual(APIRecordingTransport.classify(APIError.rateLimited), .rateLimited(retryAfter: nil))
        // A 429 with a code says when to come back
        XCTAssertEqual(APIRecordingTransport.classify(APIServerError(status: 429, code: "rate_limited", details: ["retryAfter": "37"])),
                       .rateLimited(retryAfter: 37))
        XCTAssertEqual(APIRecordingTransport.classify(APIServerError(status: 404, code: "gone")), .permanent)
        XCTAssertEqual(APIRecordingTransport.classify(APIError.unauthorized), .transient)
        XCTAssertEqual(APIRecordingTransport.classify(URLError(.notConnectedToInternet)), .transient)
    }

    // MARK: Lock-screen card

    func testStylesSavedBeforeTheRecordButtonStillLoad() throws {
        // Saved by build 67–72: every button known then, no "record"
        let old = #"{"textSize":"standard","theme":"forest","accent":"gold","sections":["checkIn","actions"],"buttons":["silentSOS","fakeCall","callEmergency"],"buttonSize":"regular","note":"","discreet":false,"dynamicIsland":true}"#
        let style = try JSONDecoder().decode(LockScreenCardStyle.self, from: Data(old.utf8))
        XCTAssertEqual(style.buttons, [.silentSOS, .fakeCall, .callEmergency])
        XCTAssertEqual(style.theme, .forest)
        XCTAssertFalse(style.visibleButtons.contains(.record))
    }

    func testTheRecordButtonSavesLoadsAndNeverReplacesSOS() throws {
        var style = LockScreenCardStyle.standard
        style.buttons = [.record, .checkIn]
        let decoded = try JSONDecoder().decode(LockScreenCardStyle.self, from: JSONEncoder().encode(style))
        XCTAssertEqual(decoded.buttons, [.record, .checkIn])
        XCTAssertEqual(decoded.visibleButtons, [.sos, .record, .checkIn], "an SOS is always on the card")
        XCTAssertEqual(LockScreenCardStyle.Action(rawValue: "record"), .record)
        // A future button this build doesn't know is skipped, not fatal
        let newer = #"{"buttons":["record","teleport","sos"]}"#
        XCTAssertEqual(try JSONDecoder().decode(LockScreenCardStyle.self, from: Data(newer.utf8)).buttons, [.record, .sos])
    }

    func testEverydayAndWalkingOfferOneTapRecording() {
        // Before consent the lock-screen Record asks to open the app (start() → consentRequested)
        for template in LockScreenCardStyle.Template.allCases {
            XCTAssertEqual(LockScreenCardStyle.standard.applying(template).buttons.contains(.record),
                           template == .everyday || template == .walking, "\(template)")
        }
    }

    func testACardStateFromBeforeRecordingDecodes() throws {
        let state = ProtectedActivityAttributes.ContentState(
            status: .normal, statusText: "OK", guardians: [], lastCheckIn: nil, homeTimerDeadline: nil,
            homeTimerLabel: nil, emergencyPhone: "112", emergencyLabel: "112", bloodType: nil, allergies: [],
            conditions: [], emergencyNote: nil, emergencyMedications: [])
        var json = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(state)) as? [String: Any])
        json["recording"] = nil
        let decoded = try JSONDecoder().decode(ProtectedActivityAttributes.ContentState.self,
                                               from: JSONSerialization.data(withJSONObject: json))
        XCTAssertNil(decoded.recording)

        var recording = state
        recording.recording = .init(startedAt: Date(timeIntervalSince1970: 1_800_000_000), pendingChunks: 2)
        let back = try JSONDecoder().decode(ProtectedActivityAttributes.ContentState.self, from: JSONEncoder().encode(recording))
        XCTAssertEqual(back.recording?.pendingChunks, 2)
    }

    // MARK: Evidence is never dropped while recording (sec-fixb)

    func testARunningRecordingTheServerRefusesKeepsItsKeyAndQueue() async throws {
        let q = RecordingQueue(root: root, keys: keys)
        let m = manifest()
        try q.begin(m)
        try q.enqueue(recordingId: m.id, seq: 0, durationMs: 10_000, plaintext: audio)
        let t = FakeTransport()
        t.failUploadAt = (0, .permanent)
        let first = await RecordingUploader(queue: q, transport: t, currentOwner: { "mom" }).drain()
        XCTAssertEqual(first.rejected, [m.id], "the recorder hears about it")
        XCTAssertNotNil(keys.keys[m.id], "the key stays while it records")
        XCTAssertTrue(q.isRejected(m.id))
        // The recorder can still write its next segment (no `noKey`)
        let next = q.segmentURL(recordingId: m.id, seq: 1)
        try audio.write(to: next)
        XCTAssertNoThrow(try q.enqueueSegment(recordingId: m.id, seq: 1, durationMs: 10_000, file: next))
        // Skipped while it runs (nothing is sent again)…
        t.failUploadAt = nil
        let second = await RecordingUploader(queue: q, transport: t, currentOwner: { "mom" }).drain()
        XCTAssertEqual(second.rejected, [m.id])
        XCTAssertTrue(t.uploaded.isEmpty)
        // …and dropped once it has finished
        q.markFinished(m.id, at: Date())
        await RecordingUploader(queue: q, transport: t, currentOwner: { "mom" }).drain()
        XCTAssertTrue(q.recordings().isEmpty)
        XCTAssertNil(keys.keys[m.id])
    }

    func testThePlaintextStaysWhenSealingFailsAndIsSealedLater() throws {
        let q = RecordingQueue(root: root, keys: keys)
        let m = manifest()
        try q.begin(m)
        let key = try XCTUnwrap(keys.keys[m.id])
        let segment = q.segmentURL(recordingId: m.id, seq: 4)
        try audio.write(to: segment)
        keys.delete(m.id) // sealing fails
        XCTAssertThrowsError(try q.enqueueSegment(recordingId: m.id, seq: 4, durationMs: 10_000, file: segment))
        XCTAssertTrue(FileManager.default.fileExists(atPath: segment.path), "never deleted before it is sealed")
        XCTAssertEqual(q.sealLeftovers(m.id), 1)
        // Sealing works again: the leftover goes into the queue, the plaintext goes away
        keys.keys[m.id] = key
        XCTAssertEqual(q.sealLeftovers(m.id), 0)
        XCTAssertEqual(q.chunks(m.id).map(\.seq), [4])
        XCTAssertFalse(FileManager.default.fileExists(atPath: segment.path))
    }

    func testSealLeftoversLeavesTheSegmentBeingRecorded() throws {
        let q = RecordingQueue(root: root, keys: keys)
        let m = manifest()
        try q.begin(m)
        let old = q.segmentURL(recordingId: m.id, seq: 2)
        let current = q.segmentURL(recordingId: m.id, seq: 3)
        try audio.write(to: old)
        try audio.write(to: current)
        q.sealLeftovers(m.id, keeping: current)
        XCTAssertEqual(q.chunks(m.id).map(\.seq), [2])
        XCTAssertTrue(FileManager.default.fileExists(atPath: current.path))
    }

    func testAVideoSegmentStaysWhenSealingFails() throws {
        let q = RecordingQueue(root: root, keys: keys)
        let m = RecordingManifest(id: UUID().uuidString, ownerId: "mom", startedAt: Date(), trigger: .manual, sosId: nil, kind: .video)
        try q.begin(m)
        let file = q.videoSegmentURL(recordingId: m.id, segment: 0)
        try Data(repeating: 7, count: 2_000).write(to: file)
        let key = keys.keys[m.id]
        keys.delete(m.id)
        XCTAssertThrowsError(try q.enqueueVideoSegment(recordingId: m.id, segment: 0, durationMs: 10_000, file: file))
        XCTAssertTrue(FileManager.default.fileExists(atPath: file.path))
        keys.keys[m.id] = key
        q.recoverInterrupted(except: nil)
        XCTAssertEqual(q.chunks(m.id).map(\.seq), [0])
        XCTAssertFalse(FileManager.default.fileExists(atPath: file.path))
    }

    func testRateLimitStopsTheDrainWithItsRetryAfter() async throws {
        let q = RecordingQueue(root: root, keys: keys)
        let m = manifest()
        try q.begin(m)
        for seq in 0..<2 { try q.enqueue(recordingId: m.id, seq: seq, durationMs: 10_000, plaintext: audio) }
        let t = FakeTransport()
        t.failUploadAt = (0, .rateLimited(retryAfter: 42))
        let result = await RecordingUploader(queue: q, transport: t, currentOwner: { "mom" }).drain()
        XCTAssertEqual(result.uploaded, 0)
        XCTAssertTrue(result.failedTransiently, "no progress is still worth a retry")
        XCTAssertEqual(result.retryAfter, 42)
        XCTAssertEqual(result.remaining, 2)
    }

    func testRetryWaitsHonourRetryAfterAndGrowWithJitter() {
        // Retry-After: at least what the server said, at most 20 % (≤ 30 s) more
        XCTAssertEqual(RecordingRetryPolicy.delay(attempt: 0, retryAfter: 42, random: { $0.lowerBound }), 42)
        XCTAssertEqual(RecordingRetryPolicy.delay(attempt: 0, retryAfter: 42, random: { $0.upperBound }), 42 + 8.4, accuracy: 0.001)
        // No Retry-After: half to all of 20 s · 2^attempt, capped at 10 min
        XCTAssertEqual(RecordingRetryPolicy.delay(attempt: 0, retryAfter: nil, random: { $0.lowerBound }), 10)
        XCTAssertEqual(RecordingRetryPolicy.delay(attempt: 2, retryAfter: nil, random: { $0.upperBound }), 80 / 2 + 40)
        XCTAssertEqual(RecordingRetryPolicy.delay(attempt: 30, retryAfter: nil, random: { $0.upperBound }), 600)
        XCTAssertLessThanOrEqual(RecordingRetryPolicy.delay(attempt: 0, retryAfter: 3_600), 600)
    }

    func testDiskSpaceThresholds() {
        XCTAssertTrue(RecordingDiskSpace.hasRoom(for: .audio, available: 21 * 1024 * 1024))
        XCTAssertFalse(RecordingDiskSpace.hasRoom(for: .audio, available: 19 * 1024 * 1024))
        XCTAssertFalse(RecordingDiskSpace.hasRoom(for: .video, available: 150 * 1024 * 1024))
        XCTAssertTrue(RecordingDiskSpace.hasRoom(for: .video, available: 201 * 1024 * 1024))
        XCTAssertTrue(RecordingDiskSpace.hasRoom(for: .video, available: nil), "unknown never blocks recording")
        XCTAssertNotNil(RecordingDiskSpace.available(at: root.appendingPathComponent("not/yet/made")))
    }

    // MARK: Segment loop (phone call during a recording)

    func testACallPausesTheRecordingAndItGoesOnAfterwards() {
        var loop = RecordingSegmentLoop()
        XCTAssertEqual(loop.tick(), .none, "nothing before it starts")
        loop.started()
        XCTAssertEqual(loop.tick(), .rotate)
        // The call: the current segment is closed, rotation stops
        XCTAssertEqual(loop.interruptionBegan(), .finishSegment)
        XCTAssertEqual(loop.phase, .interrupted)
        XCTAssertEqual(loop.interruptionBegan(), .none, "a second notice changes nothing")
        // Ticks during the call try to start again; failing keeps waiting, never stops
        XCTAssertEqual(loop.tick(), .startSegment)
        loop.segmentStartFailed()
        XCTAssertEqual(loop.phase, .interrupted)
        // The call ends: a new segment
        XCTAssertEqual(loop.resumeOpportunity(), .startSegment)
        loop.segmentStarted()
        XCTAssertEqual(loop.phase, .recording)
        XCTAssertEqual(loop.tick(), .rotate)
        XCTAssertEqual(loop.resumeOpportunity(), .none, "nothing to resume while recording")
    }

    func testAFailedRotationWaitsInsteadOfStopping() {
        var loop = RecordingSegmentLoop()
        loop.started()
        XCTAssertEqual(loop.tick(), .rotate)
        loop.segmentStartFailed() // another app has the microphone
        XCTAssertEqual(loop.phase, .interrupted)
        XCTAssertEqual(loop.tick(), .startSegment)
        loop.segmentStarted()
        XCTAssertEqual(loop.phase, .recording)
        loop.stopped()
        XCTAssertEqual(loop.tick(), .none)
        loop.segmentStartFailed()
        XCTAssertEqual(loop.phase, .idle, "a stopped recording stays stopped")
    }

    // MARK: Background listeners

    func testVoiceSOSStopsInTheBackgroundUnlessARecordingRuns() {
        let center = NotificationCenter()
        let audio = AudioSessionCoordinator(notificationCenter: center)
        audio.isAppInBackground = { false }
        audio.voiceCommandEnabled = true
        XCTAssertEqual(audio.activeService, .voiceCommand)

        center.post(name: UIApplication.didEnterBackgroundNotification, object: nil)
        XCTAssertEqual(audio.activeService, .none, "audio background mode is for emergency recording only")
        center.post(name: UIApplication.willEnterForegroundNotification, object: nil)
        XCTAssertEqual(audio.activeService, .voiceCommand)

        audio.keepListeningInBackground = { true }
        center.post(name: UIApplication.didEnterBackgroundNotification, object: nil)
        XCTAssertEqual(audio.activeService, .voiceCommand, "kept while an emergency recording runs")

        // Playback pauses it too, and both pauses must end
        audio.suspend(.playback)
        XCTAssertEqual(audio.activeService, .none)
        audio.suspend(.background)
        audio.resume(.playback)
        XCTAssertEqual(audio.activeService, .none)
        audio.resume(.background)
        XCTAssertEqual(audio.activeService, .voiceCommand)
    }

    func testLaunchedInTheBackgroundTheListenersWait() {
        let audio = AudioSessionCoordinator(notificationCenter: NotificationCenter())
        audio.isAppInBackground = { true }
        audio.distressDetectionEnabled = true
        XCTAssertEqual(audio.activeService, .none)
        XCTAssertTrue(audio.suspensions.contains(.background))
        audio.isAppInBackground = { false }
        audio.resume(.background)
        XCTAssertEqual(audio.activeService, .distressDetection)
    }

    // MARK: Delete, access log, card

    func testTypedDeleteConfirmation() {
        XCTAssertTrue(RecordingDeleteCheck.matches(typed: " delete ", word: "DELETE"))
        XCTAssertTrue(RecordingDeleteCheck.matches(typed: "删除", word: "删除"))
        XCTAssertFalse(RecordingDeleteCheck.matches(typed: "", word: "DELETE"))
        XCTAssertFalse(RecordingDeleteCheck.matches(typed: "delet", word: "DELETE"))
    }

    func testTheOwnerSeesWhoPlayedARecording() throws {
        let json = #"{"id":"R1","ownerId":"mom","status":"finished","trigger":"sos","chunkCount":3,"durationMs":30000,"bytes":100,"playedBy":[{"name":"Sarah","count":2},{"name":null,"count":1}]}"#
        let rec = try JSONDecoder().decode(EmergencyRecordingSummary.self, from: Data(json.utf8))
        let line = rec.playedByLine { key in
            ["rec.played.once": "%@ ×%d", "rec.played.times": "%@ ×%d!", "rec.played.someone": "Someone"][key] ?? key
        }
        XCTAssertEqual(line, "Sarah ×2! · Someone ×1")
        let old = #"{"id":"R1","ownerId":"mom","status":"finished","trigger":"sos","chunkCount":3,"durationMs":30000,"bytes":100}"#
        XCTAssertNil(try JSONDecoder().decode(EmergencyRecordingSummary.self, from: Data(old.utf8)).playedByLine { $0 })
    }

    func testTheCardCarriesTheSetupNoticeAndTheRecordOffer() throws {
        var state = ProtectedActivityAttributes.ContentState(
            status: .sosActive, statusText: "SOS", guardians: [], lastCheckIn: nil, homeTimerDeadline: nil,
            homeTimerLabel: nil, emergencyPhone: "112", emergencyLabel: "112", bloodType: nil, allergies: [],
            conditions: [], emergencyNote: nil, emergencyMedications: [])
        state.recordingSetupNeededAt = Date(timeIntervalSince1970: 1_800_000_000)
        state.recordOffered = true
        let back = try JSONDecoder().decode(ProtectedActivityAttributes.ContentState.self, from: JSONEncoder().encode(state))
        XCTAssertEqual(back.recordingSetupNeededAt, state.recordingSetupNeededAt)
        XCTAssertEqual(back.recordOffered, true)
        var json = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(state)) as? [String: Any])
        json["recordingSetupNeededAt"] = nil
        json["recordOffered"] = nil
        let old = try JSONDecoder().decode(ProtectedActivityAttributes.ContentState.self,
                                           from: JSONSerialization.data(withJSONObject: json))
        XCTAssertNil(old.recordingSetupNeededAt)
        XCTAssertNil(old.recordOffered)
    }
}
