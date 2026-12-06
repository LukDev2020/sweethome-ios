import Foundation
import CryptoKit

// MARK: - Emergency recording: encryption, on-disk queue, uploader
//
// Audio and video share all of this. Video (EmergencyVideoService, or the lock-screen
// camera extension) records ~10 s movie segments; a segment is bigger than the server
// takes in one request, so `enqueueVideoSegment` splits it into parts of at most
// `VideoChunking.partBytes`, each sealed like an audio chunk under its own seq
// (seq = segment × 64 + part). Playback joins a segment's parts back into one movie
// file (`RecordingReassembly`).
//
// The parts of emergency recording that don't touch the microphone (unit-tested in
// EmergencyRecordingTests). The recorder (EmergencyRecordingService) hands each ~10 s
// AAC segment to `RecordingQueue`, which encrypts it at once and keeps only the
// ciphertext; `RecordingUploader` sends what is queued, oldest first, and survives
// relaunches (everything it needs is on disk: the queue folder + the key in the
// Keychain).
//
// On disk, one folder per recording under Application Support/EmergencyRecordings:
//   manifest.json        written once at the start (id, owner, start, trigger, SOS)
//   registered           marker: the server has the recording (and its key)
//   finished             the end time (ISO 8601): no more chunks will come
//   000003-9980.enc      chunk 3, 9 980 ms, AES-GCM sealed (nonce ‖ ciphertext ‖ tag)
//   000004.m4a           the segment being recorded (plaintext, deleted once sealed)
//   000129-10010-2.enc   video: part 1 of segment 2 (seq 2 × 64 + 1); ms on part 0 only
//   000129-0-2-3.enc     …the same, saying the segment has 3 parts (playback checks it)
//   000002.mov           video: the segment being recorded
//   rejected             marker: the server refused it (404 / 403 …) while it was still
//                        recording — kept (key too) until it finishes, then dropped
// Markers instead of rewriting the manifest: the recorder and the uploader never
// write the same file. Files use "complete until first unlock" protection, so a
// recording started on the lock screen (after the first unlock) can be written.

enum RecordingTrigger: String, Codable, CaseIterable {
    case manual, lockScreen, sos, shortcut
}

enum RecordingKind: String, Codable, CaseIterable {
    case audio, video
}

// MARK: Video parts

enum VideoChunking {
    enum ChunkingError: Error { case segmentTooLarge }

    /// A segment is split into at most this many parts (the server's seq = segment × 64 + part)
    static let partsPerSegment = 64
    /// Plaintext bytes per part. Sealed (+28 bytes) it stays under the server's 512 KB.
    static let partBytes = 480 * 1024

    static func seq(segment: Int, part: Int) -> Int { segment * partsPerSegment + part }
    static func segment(ofSeq seq: Int) -> Int { seq / partsPerSegment }
    static func part(ofSeq seq: Int) -> Int { seq % partsPerSegment }

    /// The segment's bytes in order, `partBytes` each (the last one shorter).
    static func parts(of data: Data, partBytes: Int = VideoChunking.partBytes) throws -> [Data] {
        guard !data.isEmpty else { return [] }
        let count = (data.count + partBytes - 1) / partBytes
        guard count <= partsPerSegment else { throw ChunkingError.segmentTooLarge }
        return (0..<count).map { i in
            let start = data.startIndex + i * partBytes
            return data.subdata(in: start..<min(start + partBytes, data.endIndex))
        }
    }
}

// MARK: Playback

enum RecordingReassembly {
    enum ReassemblyError: Error { case empty }

    /// Which chunks make up each playable file, in order. Audio: every chunk is a file.
    /// Video: the parts of one segment, in seq order. A segment whose parts don't run
    /// 0, 1, 2… without a gap (a part still uploading, or lost) is left out: a movie
    /// file with a hole in it doesn't play. Parts that say how many parts their segment
    /// has (`parts`) also catch a segment missing its LAST parts; older parts (nil) are
    /// judged by the gap check alone.
    static func files<C>(_ chunks: [C], kind: RecordingKind, seq: (C) -> Int, segment: (C) -> Int,
                         parts partCount: (C) -> Int? = { _ in nil }) -> [[C]] {
        split(chunks, kind: kind, seq: seq, segment: segment, parts: partCount).complete
    }

    /// `files`, plus how many segments (video) or chunks were left out as incomplete.
    static func split<C>(_ chunks: [C], kind: RecordingKind, seq: (C) -> Int, segment: (C) -> Int,
                         parts partCount: (C) -> Int? = { _ in nil }) -> (complete: [[C]], incomplete: Int) {
        let ordered = chunks.sorted { seq($0) < seq($1) }
        guard kind == .video else { return (ordered.map { [$0] }, 0) }
        var groups: [Int: [C]] = [:]
        for chunk in ordered { groups[segment(chunk), default: []].append(chunk) }
        var incomplete = 0
        let complete: [[C]] = groups.keys.sorted().compactMap { key in
            let parts = groups[key]!
            let contiguous = parts.enumerated().allSatisfy { index, chunk in
                VideoChunking.segment(ofSeq: seq(chunk)) == key && VideoChunking.part(ofSeq: seq(chunk)) == index
            }
            let expected = parts.compactMap(partCount).max()
            let whole = contiguous && (expected == nil || parts.count == expected)
            if !whole { incomplete += 1 }
            return whole ? parts : nil
        }
        return (complete, incomplete)
    }

    /// Opens one file's sealed parts (each with its own seq) and joins them.
    static func open(_ parts: [(seq: Int, sealed: Data)], key: SymmetricKey, recordingId: String) throws -> Data {
        guard !parts.isEmpty else { throw ReassemblyError.empty }
        var out = Data()
        for part in parts {
            out.append(try EmergencyRecordingCrypto.open(part.sealed, key: key, recordingId: recordingId, seq: part.seq))
        }
        return out
    }
}

// MARK: Crypto

enum EmergencyRecordingCrypto {
    enum CryptoError: Error { case sealFailed }

    static func newKey() -> SymmetricKey { SymmetricKey(size: .bits256) }

    static func data(of key: SymmetricKey) -> Data { key.withUnsafeBytes { Data($0) } }

    /// Binds a chunk to its recording and position: a chunk moved to another recording
    /// or slot fails to open.
    static func additionalData(recordingId: String, seq: Int) -> Data {
        Data("rec:\(recordingId):\(seq)".utf8)
    }

    /// AES-256-GCM, random 12-byte nonce; returns nonce ‖ ciphertext ‖ 16-byte tag.
    static func seal(_ plain: Data, key: SymmetricKey, recordingId: String, seq: Int) throws -> Data {
        let box = try AES.GCM.seal(plain, using: key, authenticating: additionalData(recordingId: recordingId, seq: seq))
        guard let combined = box.combined else { throw CryptoError.sealFailed }
        return combined
    }

    static func open(_ sealed: Data, key: SymmetricKey, recordingId: String, seq: Int) throws -> Data {
        let box = try AES.GCM.SealedBox(combined: sealed)
        return try AES.GCM.open(box, using: key, authenticating: additionalData(recordingId: recordingId, seq: seq))
    }

    static func sha256Hex(_ data: Data) -> String {
        SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
    }
}

// MARK: Keys

/// Where each recording's key waits until the server has it.
protocol RecordingKeyStore: AnyObject {
    func save(_ key: Data, for recordingId: String)
    func load(_ recordingId: String) -> Data?
    func delete(_ recordingId: String)
}

/// The Keychain (this device only, after first unlock; removed with the account).
final class KeychainRecordingKeyStore: RecordingKeyStore {
    private func account(_ id: String) -> String { "rec.key.\(id)" }
    func save(_ key: Data, for recordingId: String) {
        KeychainHelper.shared.save(account(recordingId), value: key.base64EncodedString())
    }
    func load(_ recordingId: String) -> Data? {
        KeychainHelper.shared.read(account(recordingId)).flatMap { Data(base64Encoded: $0) }
    }
    func delete(_ recordingId: String) {
        KeychainHelper.shared.delete(account(recordingId))
    }
}

// MARK: Queue

struct RecordingManifest: Codable, Equatable {
    let id: String
    let ownerId: String
    let startedAt: Date
    let trigger: RecordingTrigger
    let sosId: String?
    /// Manifests written before video existed have none: audio
    var kind: RecordingKind = .audio
}

extension RecordingManifest {
    private enum CodingKeys: String, CodingKey { case id, ownerId, startedAt, trigger, sosId, kind }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.init(id: try c.decode(String.self, forKey: .id),
                  ownerId: try c.decode(String.self, forKey: .ownerId),
                  startedAt: try c.decode(Date.self, forKey: .startedAt),
                  trigger: try c.decode(RecordingTrigger.self, forKey: .trigger),
                  sosId: try c.decodeIfPresent(String.self, forKey: .sosId),
                  kind: try c.decodeIfPresent(RecordingKind.self, forKey: .kind) ?? .audio)
    }
}

struct QueuedRecording: Equatable {
    let manifest: RecordingManifest
    let registered: Bool
    let finishedAt: Date?
}

struct QueuedChunk: Equatable {
    let recordingId: String
    let seq: Int
    let durationMs: Int
    let url: URL
    /// Audio: the chunk itself (= seq). Video: the movie segment this part belongs to.
    var segment: Int
    /// Video: how many parts the segment has (nil: audio, or queued before parts were counted)
    var parts: Int?

    init(recordingId: String, seq: Int, durationMs: Int, url: URL, segment: Int? = nil, parts: Int? = nil) {
        self.recordingId = recordingId
        self.seq = seq
        self.durationMs = durationMs
        self.url = url
        self.segment = segment ?? seq
        self.parts = parts
    }

    /// "000003-9980.enc" → (3, 9980, segment 3); video "000129-0-2.enc" → (129, 0, segment 2);
    /// "000129-0-2-3.enc" → the same, the segment having 3 parts
    static func parse(_ name: String) -> (seq: Int, durationMs: Int, segment: Int, parts: Int?)? {
        guard name.hasSuffix(".enc") else { return nil }
        let parts = name.dropLast(4).split(separator: "-", omittingEmptySubsequences: false)
        guard (2...4).contains(parts.count),
              let seq = Int(parts[0]), let ms = Int(parts[1]), seq >= 0, ms >= 0 else { return nil }
        if parts.count == 2 { return (seq, ms, seq, nil) }
        guard let segment = Int(parts[2]), segment >= 0, segment <= seq else { return nil }
        if parts.count == 3 { return (seq, ms, segment, nil) }
        guard let count = Int(parts[3]), (1...VideoChunking.partsPerSegment).contains(count),
              VideoChunking.part(ofSeq: seq) < count else { return nil }
        return (seq, ms, segment, count)
    }

    static func fileName(seq: Int, durationMs: Int, segment: Int? = nil, parts: Int? = nil) -> String {
        if let segment, let parts { return String(format: "%06d-%d-%d-%d.enc", seq, max(0, durationMs), segment, parts) }
        if let segment { return String(format: "%06d-%d-%d.enc", seq, max(0, durationMs), segment) }
        return String(format: "%06d-%d.enc", seq, max(0, durationMs))
    }
}

final class RecordingQueue: @unchecked Sendable {
    enum QueueError: Error { case noKey, unknownRecording }

    let root: URL
    let keys: RecordingKeyStore
    private let fm = FileManager.default
    private let lock = NSLock()
    private let encoder: JSONEncoder = {
        let e = JSONEncoder()
        e.dateEncodingStrategy = .iso8601
        return e
    }()
    private let decoder: JSONDecoder = {
        let d = JSONDecoder()
        d.dateDecodingStrategy = .iso8601
        return d
    }()

    static var defaultRoot: URL {
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        return base.appendingPathComponent("EmergencyRecordings", isDirectory: true)
    }

    init(root: URL = RecordingQueue.defaultRoot, keys: RecordingKeyStore = KeychainRecordingKeyStore()) {
        self.root = root
        self.keys = keys
    }

    func folder(_ id: String) -> URL { root.appendingPathComponent(id, isDirectory: true) }

    /// Plaintext file the recorder writes segment `seq` into (sealed and deleted later).
    func segmentURL(recordingId: String, seq: Int) -> URL {
        folder(recordingId).appendingPathComponent(String(format: "%06d.m4a", seq))
    }

    /// Video: the movie file segment `segment` is recorded into (split, sealed and deleted later).
    func videoSegmentURL(recordingId: String, segment: Int) -> URL {
        folder(recordingId).appendingPathComponent(String(format: "%06d.mov", segment))
    }

    func has(_ recordingId: String) -> Bool {
        fm.fileExists(atPath: folder(recordingId).appendingPathComponent("manifest.json").path)
    }

    private func makeFolder(_ url: URL) throws {
        try fm.createDirectory(at: url, withIntermediateDirectories: true,
                               attributes: [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication])
        var u = url
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try? u.setResourceValues(values)
    }

    private func write(_ data: Data, to url: URL) throws {
        try data.write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    }

    // MARK: Writing (recorder side)

    /// A new recording: its folder, manifest and key. Returns the key.
    @discardableResult
    func begin(_ manifest: RecordingManifest) throws -> SymmetricKey {
        let key = EmergencyRecordingCrypto.newKey()
        try lock.withLock {
            try makeFolder(root)
            try makeFolder(folder(manifest.id))
            keys.save(EmergencyRecordingCrypto.data(of: key), for: manifest.id)
            try write(try encoder.encode(manifest), to: folder(manifest.id).appendingPathComponent("manifest.json"))
        }
        return key
    }

    /// Seals one segment and queues it. The plaintext never stays on disk.
    func enqueue(recordingId: String, seq: Int, durationMs: Int, plaintext: Data, segment: Int? = nil, parts: Int? = nil) throws {
        guard let keyData = keys.load(recordingId), keyData.count == 32 else { throw QueueError.noKey }
        let sealed = try EmergencyRecordingCrypto.seal(plaintext, key: SymmetricKey(data: keyData), recordingId: recordingId, seq: seq)
        let dir = folder(recordingId)
        guard fm.fileExists(atPath: dir.path) else { throw QueueError.unknownRecording }
        try write(sealed, to: dir.appendingPathComponent(QueuedChunk.fileName(seq: seq, durationMs: durationMs,
                                                                             segment: segment, parts: parts)))
    }

    /// Video: splits a finished movie segment into parts, seals and queues each one
    /// (seq = segment × 64 + part; the duration goes on part 0; every part says how
    /// many parts the segment has), then deletes the movie file when `deleteSource` (a
    /// lock-screen capture's file is the extension's: it is removed with its session
    /// instead). The movie file is deleted only once every part is written: if sealing
    /// or writing fails it stays for `sealLeftovers` / `recoverInterrupted`. Queuing the
    /// same segment again rewrites the same parts, so an interrupted import can simply
    /// run again. Returns the part count.
    @discardableResult
    func enqueueVideoSegment(recordingId: String, segment: Int, durationMs: Int, file: URL, deleteSource: Bool = true) throws -> Int {
        let data = try Data(contentsOf: file)
        let parts = try VideoChunking.parts(of: data)
        for (index, part) in parts.enumerated() {
            try enqueue(recordingId: recordingId, seq: VideoChunking.seq(segment: segment, part: index),
                        durationMs: index == 0 ? durationMs : 0, plaintext: part, segment: segment, parts: parts.count)
        }
        if deleteSource { try? fm.removeItem(at: file) }
        return parts.count
    }

    /// Seals the segment file the recorder finished, then deletes the plaintext — only
    /// once the sealed chunk is on disk (a failure leaves it for `sealLeftovers`).
    func enqueueSegment(recordingId: String, seq: Int, durationMs: Int, file: URL) throws {
        let data = try Data(contentsOf: file)
        if !data.isEmpty {
            try enqueue(recordingId: recordingId, seq: seq, durationMs: durationMs, plaintext: data)
        }
        try? fm.removeItem(at: file)
    }

    /// Segment files of a recording that were never sealed (a write that failed, or the
    /// app killed mid-segment): sealed and queued now. `keeping`: the file the recorder
    /// is writing into right now (left alone). Returns how many could not be sealed.
    @discardableResult
    func sealLeftovers(_ recordingId: String, keeping: URL? = nil) -> Int {
        let names = (try? fm.contentsOfDirectory(atPath: folder(recordingId).path)) ?? []
        var failed = 0
        for name in names.sorted() {
            let url = folder(recordingId).appendingPathComponent(name)
            if let keeping, url.standardizedFileURL == keeping.standardizedFileURL { continue }
            if name.hasSuffix(".m4a"), let seq = Int(name.dropLast(4)) {
                do { try enqueueSegment(recordingId: recordingId, seq: seq, durationMs: 0, file: url) } catch { failed += 1 }
            } else if name.hasSuffix(".mov"), let segment = Int(name.dropLast(4)) {
                // Recorded with movie fragments: what was written up to the last fragment still plays
                do { try enqueueVideoSegment(recordingId: recordingId, segment: segment, durationMs: 0, file: url) } catch { failed += 1 }
            }
        }
        return failed
    }

    /// The server refused this recording (gone, not ours) while it was still recording:
    /// the uploader skips it until it finishes, then drops it.
    func markRejected(_ recordingId: String) {
        guard fm.fileExists(atPath: folder(recordingId).path) else { return }
        try? write(Data(), to: folder(recordingId).appendingPathComponent("rejected"))
    }

    func isRejected(_ recordingId: String) -> Bool {
        fm.fileExists(atPath: folder(recordingId).appendingPathComponent("rejected").path)
    }

    /// Everything queued, every account (the account was deleted on the server).
    func removeAll() {
        lock.withLock {
            for rec in recordings() { keys.delete(rec.manifest.id) }
            try? fm.removeItem(at: root)
        }
    }

    func markFinished(_ recordingId: String, at date: Date) {
        let url = folder(recordingId).appendingPathComponent("finished")
        guard fm.fileExists(atPath: folder(recordingId).path), !fm.fileExists(atPath: url.path) else { return }
        try? write(Data(ISO8601DateFormatter().string(from: date).utf8), to: url)
    }

    // MARK: Reading (uploader side)

    func markRegistered(_ recordingId: String) {
        try? write(Data(), to: folder(recordingId).appendingPathComponent("registered"))
    }

    func recordings() -> [QueuedRecording] {
        let dirs = (try? fm.contentsOfDirectory(at: root, includingPropertiesForKeys: nil)) ?? []
        return dirs.compactMap { dir -> QueuedRecording? in
            guard let data = try? Data(contentsOf: dir.appendingPathComponent("manifest.json")),
                  let manifest = try? decoder.decode(RecordingManifest.self, from: data) else { return nil }
            let finished = (try? String(contentsOf: dir.appendingPathComponent("finished"), encoding: .utf8))
                .flatMap { ISO8601DateFormatter().date(from: $0) }
            return QueuedRecording(manifest: manifest,
                                   registered: fm.fileExists(atPath: dir.appendingPathComponent("registered").path),
                                   finishedAt: finished)
        }
        .sorted { $0.manifest.startedAt < $1.manifest.startedAt }
    }

    func chunks(_ recordingId: String) -> [QueuedChunk] {
        let names = (try? fm.contentsOfDirectory(atPath: folder(recordingId).path)) ?? []
        return names.compactMap { name in
            QueuedChunk.parse(name).map {
                QueuedChunk(recordingId: recordingId, seq: $0.seq, durationMs: $0.durationMs,
                            url: folder(recordingId).appendingPathComponent(name), segment: $0.segment, parts: $0.parts)
            }
        }
        .sorted { $0.seq < $1.seq }
    }

    /// Chunks waiting to be sent, all recordings
    var pendingChunkCount: Int { recordings().reduce(0) { $0 + chunks($1.manifest.id).count } }

    func removeChunk(_ chunk: QueuedChunk) { try? fm.removeItem(at: chunk.url) }

    /// The recording is on the server (or can never get there): drop the folder and the key.
    func remove(_ recordingId: String) {
        lock.withLock {
            try? fm.removeItem(at: folder(recordingId))
            keys.delete(recordingId)
        }
    }

    /// After a relaunch (the app was killed mid-recording): recordings other than
    /// `active` that never finished are finished now, and segment files left behind are
    /// sealed and queued (a segment cut off by the kill may not play, but it is kept).
    func recoverInterrupted(except active: String?, now: Date = Date()) {
        for rec in recordings() where rec.manifest.id != active {
            let id = rec.manifest.id
            // Audio segments, and video segments cut off by the kill
            sealLeftovers(id)
            if rec.finishedAt == nil { markFinished(id, at: now) }
        }
    }
}

// MARK: Disk space

/// Recording stops (with a visible error) when the phone is nearly full: a segment that
/// can't be written is evidence lost without anyone knowing.
enum RecordingDiskSpace {
    static let minimumFreeAudio: Int64 = 20 * 1024 * 1024
    static let minimumFreeVideo: Int64 = 200 * 1024 * 1024

    static func minimumFree(for kind: RecordingKind) -> Int64 {
        kind == .video ? minimumFreeVideo : minimumFreeAudio
    }

    /// Bytes free for important data on the volume holding `url` (nil: unknown).
    static func available(at url: URL = RecordingQueue.defaultRoot) -> Int64? {
        var probe = url
        // The queue folder may not exist yet: ask about the closest folder that does
        while !FileManager.default.fileExists(atPath: probe.path), probe.pathComponents.count > 1 {
            probe = probe.deletingLastPathComponent()
        }
        guard let values = try? probe.resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey]) else { return nil }
        return values.volumeAvailableCapacityForImportantUsage
    }

    /// Unknown free space counts as enough (never refuse to record on a guess).
    static func hasRoom(for kind: RecordingKind, available: Int64?) -> Bool {
        guard let available else { return true }
        return available >= minimumFree(for: kind)
    }
}

// MARK: Upload

/// How a failed upload step is treated.
enum RecordingUploadError: Error, Equatable {
    /// Try again later (offline, server trouble, signed out)
    case transient
    /// Rate limited: try again after the server's Retry-After (nil: not given)
    case rateLimited(retryAfter: TimeInterval?)
    /// Will never succeed (deleted on another device, not ours, rejected): drop it
    case permanent

    var isPermanent: Bool { self == .permanent }
}

protocol RecordingTransport {
    func register(_ manifest: RecordingManifest, key: Data) async throws
    /// `kind` / `segment`: video parts say so (the server checks them against the
    /// recording); `parts`: how many parts the segment has (nil: audio / not known)
    func upload(recordingId: String, kind: RecordingKind, seq: Int, segment: Int, parts: Int?, durationMs: Int, data: Data) async throws
    func finish(recordingId: String, endedAt: Date) async throws
}

/// Sends what is queued, oldest recording first, chunks in order. One drain at a time.
///
/// A recording still being recorded (no `finished` marker) is never dropped, whatever
/// the server answers: its key and folder stay so the recorder can go on writing
/// segments (dropping them would make every later segment fail with `noKey` and be
/// lost). It is marked `rejected` and skipped; the recorder hears about it through
/// `Result.rejected` and carries on in a new recording.
actor RecordingUploader {
    struct Result: Equatable {
        var uploaded = 0
        var remaining = 0
        /// Stopped on a failure worth retrying (offline, 5xx, 429)
        var failedTransiently = false
        /// The server's Retry-After, when it gave one
        var retryAfter: TimeInterval?
        /// Recordings still recording that the server refused (see above)
        var rejected: [String] = []
    }

    private let queue: RecordingQueue
    private let transport: RecordingTransport
    /// Only the signed-in user's recordings are sent (another account's stay queued)
    private let currentOwner: @Sendable () -> String?

    init(queue: RecordingQueue, transport: RecordingTransport, currentOwner: @escaping @Sendable () -> String?) {
        self.queue = queue
        self.transport = transport
        self.currentOwner = currentOwner
    }

    private func classify(_ error: Error) -> RecordingUploadError {
        (error as? RecordingUploadError) ?? .transient
    }

    private func stopTransiently(_ error: RecordingUploadError, _ result: inout Result) {
        result.failedTransiently = true
        if case .rateLimited(let after) = error { result.retryAfter = after }
    }

    @discardableResult
    func drain() async -> Result {
        // (Not a defer: `return result` copies the value before a defer could change it)
        var result = await uploadPending()
        result.remaining = queue.pendingChunkCount
        return result
    }

    /// A permanent refusal: a finished recording is dropped; one still recording is
    /// kept and marked rejected.
    private func refused(_ rec: QueuedRecording, _ result: inout Result) {
        let id = rec.manifest.id
        if queue.recordings().first(where: { $0.manifest.id == id })?.finishedAt != nil {
            queue.remove(id)
        } else {
            queue.markRejected(id)
            result.rejected.append(id)
        }
    }

    private func uploadPending() async -> Result {
        var result = Result()
        guard let owner = currentOwner() else { return result }

        for rec in queue.recordings() where rec.manifest.ownerId == owner {
            let id = rec.manifest.id
            if queue.isRejected(id) {
                // Still recording: skip it; finished: nothing of it will ever be taken
                if rec.finishedAt != nil { queue.remove(id) } else { result.rejected.append(id) }
                continue
            }
            if !rec.registered {
                guard let key = queue.keys.load(id), key.count == 32 else {
                    // Without its key nobody could ever play it
                    if rec.finishedAt != nil { queue.remove(id) }
                    continue
                }
                do {
                    try await transport.register(rec.manifest, key: key)
                    queue.markRegistered(id)
                } catch {
                    let kind = classify(error)
                    if kind.isPermanent { refused(rec, &result); continue }
                    stopTransiently(kind, &result)
                    return result
                }
            }
            var dropped = false
            for chunk in queue.chunks(id) {
                guard let data = try? Data(contentsOf: chunk.url) else { queue.removeChunk(chunk); continue }
                do {
                    try await transport.upload(recordingId: id, kind: rec.manifest.kind, seq: chunk.seq,
                                               segment: chunk.segment, parts: chunk.parts,
                                               durationMs: chunk.durationMs, data: data)
                    queue.removeChunk(chunk)
                    result.uploaded += 1
                } catch {
                    let kind = classify(error)
                    if !kind.isPermanent { stopTransiently(kind, &result); return result }
                    // The recording is gone on the server (deleted) or not ours
                    refused(rec, &result)
                    dropped = true
                    break
                }
            }
            if dropped { continue }
            // A recording still running keeps its folder; a finished one is closed and forgotten
            if let ended = queue.recordings().first(where: { $0.manifest.id == id })?.finishedAt,
               queue.chunks(id).isEmpty {
                do {
                    try await transport.finish(recordingId: id, endedAt: ended)
                    queue.remove(id)
                } catch {
                    let kind = classify(error)
                    if kind.isPermanent { queue.remove(id) } else { stopTransiently(kind, &result); return result }
                }
            }
        }
        return result
    }
}

/// When to try the upload again after a drain stopped on a transient failure: the
/// server's Retry-After (plus a little spread) when given, else a jittered,
/// growing wait (20 s, 40 s … at most 10 min) — also when nothing went up at all.
enum RecordingRetryPolicy {
    static let base: TimeInterval = 20
    static let cap: TimeInterval = 600

    static func delay(attempt: Int, retryAfter: TimeInterval?,
                      random: (ClosedRange<Double>) -> Double = { Double.random(in: $0) }) -> TimeInterval {
        if let retryAfter {
            return min(cap, max(1, retryAfter) + random(0...min(30, max(1, retryAfter) * 0.2)))
        }
        return Backoff.equalJitter(attempt: attempt, base: base, cap: cap, random: random)
    }
}
