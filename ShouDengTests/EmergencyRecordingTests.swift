import XCTest
import CryptoKit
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
        func upload(recordingId: String, kind: RecordingKind, seq: Int, segment: Int, durationMs: Int, data: Data) async throws {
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
        XCTAssertEqual(APIRecordingTransport.classify(APIError.rateLimited), .transient)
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

    func testNoTemplateAddsRecordingWithoutConsent() {
        for template in LockScreenCardStyle.Template.allCases {
            XCTAssertFalse(LockScreenCardStyle.standard.applying(template).buttons.contains(.record), "\(template)")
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
}
