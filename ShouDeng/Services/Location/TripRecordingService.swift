import Foundation
import CoreLocation
import Combine
import UIKit

/// What hasn't reached the server yet. Kept in a file (Application Support, readable
/// after the first unlock so a background recording can write it) so a crash, the
/// system killing the app or a reboot loses no points and no "stop".
struct TripOutbox: Codable, Equatable {
    /// A trip no longer being recorded on this phone whose points or end are still owed
    struct Pending: Codable, Equatable {
        var tripId: String
        var points: [TripPoint]
        /// Stopped here; the server hasn't confirmed `/end` yet
        var needsEnd: Bool
        var queuedAt: Date = Date()
    }
    var activeTripId: String?
    var activeStart: Date?
    var buffer: [TripPoint] = []
    var pending: [Pending] = []

    var isEmpty: Bool { activeTripId == nil && buffer.isEmpty && pending.isEmpty }
}

/// The outbox file. Written off the main thread, atomically, with
/// `completeUntilFirstUserAuthentication` protection.
final class TripOutboxStore {
    let url: URL
    private let queue = DispatchQueue(label: "trip.outbox", qos: .utility)

    init(url: URL? = nil) {
        self.url = url ?? Self.defaultURL
    }

    static var defaultURL: URL {
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? FileManager.default.temporaryDirectory
        return base.appendingPathComponent("TripOutbox", isDirectory: true).appendingPathComponent("outbox.json")
    }

    func load() -> TripOutbox? {
        queue.sync {
            guard let data = try? Data(contentsOf: url) else { return nil }
            return try? JSONDecoder().decode(TripOutbox.self, from: data)
        }
    }

    /// `wait`: return once it is on disk (going to the background, tests)
    func save(_ outbox: TripOutbox, wait: Bool = false) {
        let work = { [url] in
            if outbox.isEmpty { try? FileManager.default.removeItem(at: url); return }
            guard let data = try? JSONEncoder().encode(outbox) else { return }
            var dir = url.deletingLastPathComponent()
            try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true,
                                                     attributes: [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication])
            var values = URLResourceValues()
            values.isExcludedFromBackup = true
            try? dir.setResourceValues(values)
            try? data.write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        }
        if wait { queue.sync(execute: work) } else { queue.async(execute: work) }
    }
}

/// Manages trip recording lifecycle. Protected person starts/stops recording;
/// points are buffered locally and uploaded in batches to the backend.
///
/// Uploads run one at a time (a chain): stopping waits for the batch on the way,
/// sends what is left, then ends the trip — the server's totals include every point.
/// A batch leaves the buffer only once the server has it; the buffer is on disk.
final class TripRecordingService: ObservableObject {

    @Published var isRecording = false
    @Published var currentTripId: String?
    @Published var recordingStartTime: Date?
    @Published var pointCount: Int = 0
    @Published var totalDistance: Double = 0
    @Published var elapsedSeconds: TimeInterval = 0
    /// The whole trip so far, on this phone (the live track line and the PDF report)
    @Published private(set) var livePoints: [TripPoint] = []
    /// m/s, from the latest fix
    @Published private(set) var currentSpeed: Double = 0
    /// The trip that just ended, kept so its report can still be exported
    @Published private(set) var lastFinishedTrip: FinishedTrip?
    /// Recorded on this phone only (no server): simulator runs
    @Published private(set) var isLocalOnly = false

    struct FinishedTrip {
        let points: [TripPoint]
        let start: Date
        let end: Date
    }

    /// A fix older than the recording by more than this is a cached position
    static let staleFixTolerance: TimeInterval = 5

    /// Hours at ~1 fix / 15 m: keep the line drawable, thin the oldest half when full
    static let maxLivePoints = 20_000

    private(set) var pointBuffer: [TripPoint] = []
    /// Trips stopped on this phone whose points or end the server hasn't confirmed
    private(set) var pending: [TripOutbox.Pending] = []
    private var lastPoint: CLLocation?
    /// Distance so far by the server's rule (the figure the list will show)
    private var track = TrackAccumulator()
    private var uploadTimer: Timer?
    private var elapsedTimer: Timer?
    private var apiClient: APIClient?
    private let store: TripOutboxStore
    /// The upload chain: each upload starts after the previous one finished
    private var chain: Task<Void, Never>?
    private var saveWork: DispatchWorkItem?
    private var retryWork: DispatchWorkItem?
    private var didLoadOutbox = false
    /// Stop pressed: later fixes are not part of the trip
    private var isStopping = false
    private var observers: [NSObjectProtocol] = []

    /// Points / ends still owed are given up after this long (the server takes points
    /// for an ended trip at any time, but not forever on a phone)
    static let pendingMaxAge: TimeInterval = 7 * 24 * 3600
    static let retryDelay: TimeInterval = 60
    static let saveDelay: TimeInterval = 3

    init(store: TripOutboxStore = TripOutboxStore()) {
        self.store = store
        let nc = NotificationCenter.default
        observers.append(nc.addObserver(forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main) { [weak self] _ in
            self?.persist(wait: true)
        })
        observers.append(nc.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in
            guard let self else { return }
            Task { @MainActor in await self.retryPending() }
        })
    }

    deinit {
        observers.forEach(NotificationCenter.default.removeObserver)
    }

    private let bufferFlushSize = 30
    /// The server keeps at most 100 points per request (routes/trip.ts)
    private let maxPointsPerRequest = 100
    /// Offline for hours: keep the newest points, never grow without bound
    private let maxBufferedPoints = 5_000
    private let uploadIntervalSec: TimeInterval = 30
    private let maxRecordingHours: TimeInterval = 12 * 3600
    private(set) var isFlushing = false
    private var autoStopAttempted = false

    // Persistence keys
    private let activeKey = "trip_recording_active"
    private let tripIdKey = "trip_recording_id"
    private let startTimeKey = "trip_recording_start"

    func configure(apiClient: APIClient) {
        self.apiClient = apiClient
        restoreState()
    }

    // MARK: - Start Recording

    /// `plan`: where the trip goes and who is told (the home map's "Go and record").
    /// Without one the body is `{}` as before.
    @MainActor
    func startRecording(plan: TripStartBody = TripStartBody()) async throws {
        guard !ExploreMode.blocks("location") else { return }
        guard let api = apiClient else { return }
        guard !isRecording else { return }

        let response: TripStartResponse = try await api.post(
            "/v1/trip/start",
            body: plan
        )

        currentTripId = response.tripId
        recordingStartTime = Date()
        isRecording = true
        isStopping = false
        pointCount = 0
        totalDistance = 0
        track = TrackAccumulator()
        pointBuffer = []
        lastPoint = nil
        livePoints = []
        currentSpeed = 0
        isLocalOnly = false

        // Persist state
        UserDefaults.standard.set(true, forKey: activeKey)
        UserDefaults.standard.set(response.tripId, forKey: tripIdKey)
        UserDefaults.standard.set(Date().timeIntervalSince1970, forKey: startTimeKey)
        persist()

        startTimers()
    }

    /// Records on this phone only — nothing is sent (simulator testing of the
    /// live track and the PDF report without an account).
    @MainActor
    func startLocalRecording() {
        guard !isRecording else { return }
        currentTripId = "local-\(UUID().uuidString)"
        recordingStartTime = Date()
        isRecording = true
        isLocalOnly = true
        isStopping = false
        pointCount = 0
        totalDistance = 0
        track = TrackAccumulator()
        pointBuffer = []
        lastPoint = nil
        livePoints = []
        currentSpeed = 0
        startTimers()
    }

    // MARK: - Stop Recording

    private enum EndOutcome {
        case ended(TripEndResponse)
        case failed(Error)
    }

    /// Stops recording here at once; the server is told after the batch on the way
    /// and every point left. nil when the trip couldn't be ended now: the end (and
    /// any points) are queued, kept on disk and sent again later.
    @MainActor
    func stopRecording() async throws -> TripEndResponse? {
        if isLocalOnly, isRecording, let tripId = currentTripId {
            let duration = track.usable >= 2 ? track.durationSeconds : Date().timeIntervalSince(recordingStartTime ?? Date())
            let response = TripEndResponse(tripId: tripId, totalDistanceMeters: track.distanceMeters,
                                           pointCount: pointCount, durationSeconds: duration)
            clearState()
            return response
        }
        guard let api = apiClient, let tripId = currentTripId else { return nil }
        guard isRecording, !isStopping else { return nil }
        isStopping = true
        stopTimers()

        // After the upload on the way (if any): what is left, then the end
        let outcome: EndOutcome = await serialized {
            _ = await self.uploadBuffer(tripId: tripId)
            do {
                let r: TripEndResponse = try await api.post("/v1/trip/\(tripId)/end", body: EmptyBody())
                return .ended(r)
            } catch {
                return .failed(error)
            }
        }
        guard currentTripId == tripId else { return nil }   // signed out meanwhile
        let leftover = pointBuffer
        switch outcome {
        case .ended(let response):
            clearState()
            // Points the server couldn't take just now: sent later (it sums the trip again)
            if !leftover.isEmpty { enqueuePending(tripId: tripId, points: leftover, needsEnd: false) }
            return response
        case .failed(let error):
            clearState()
            if Self.classify(error) == .keep {
                enqueuePending(tripId: tripId, points: leftover, needsEnd: true)
            }
            return nil
        }
    }

    // MARK: - Cancel Recording

    @MainActor
    func cancelRecording() async {
        if isLocalOnly { clearState(); lastFinishedTrip = nil; return }
        guard let api = apiClient, let tripId = currentTripId else { return }
        isStopping = true
        stopTimers()
        // After the upload on the way, so it can't land on the cancelled trip's buffer
        await serialized {
            let _: EmptyResponse? = try? await api.post("/v1/trip/\(tripId)/cancel", body: EmptyBody())
        }
        if currentTripId == tripId { clearState() }
    }

    // MARK: - Add Point (called from location callback)

    func addPoint(_ location: CLLocation) {
        // The buffer is only touched on the main thread (flushes run there too)
        guard Thread.isMainThread else {
            DispatchQueue.main.async { self.addPoint(location) }
            return
        }
        guard isRecording, !isStopping else { return }
        // When GPS starts, the phone first hands over its last known position, which
        // can be minutes old and somewhere else: it isn't part of this trip
        if let start = recordingStartTime, location.timestamp < start.addingTimeInterval(-Self.staleFixTolerance) {
            return
        }

        let point = TripPoint(
            latitude: location.coordinate.latitude,
            longitude: location.coordinate.longitude,
            accuracy: location.horizontalAccuracy,
            // Negative vertical accuracy: the phone has no altitude (don't record 0 m)
            altitude: location.verticalAccuracy >= 0 ? location.altitude : nil,
            speed: location.speed >= 0 ? location.speed : nil,
            timestamp: location.timestamp,
            activityType: nil
        )

        // Distance by the server's rule (jitter and jumps don't add up)
        track.add(point)
        totalDistance = track.distanceMeters
        if location.speed >= 0 {
            currentSpeed = location.speed
        } else if let last = lastPoint {
            let dt = location.timestamp.timeIntervalSince(last.timestamp)
            currentSpeed = dt > 0 ? location.distance(from: last) / dt : currentSpeed
        }
        lastPoint = location

        livePoints.append(point)
        if livePoints.count > Self.maxLivePoints {
            livePoints = Self.thinned(livePoints)
        }

        pointBuffer.append(point)
        trimBuffer()
        pointCount += 1
        scheduleSave()

        if pointBuffer.count >= bufferFlushSize, !isFlushing {
            Task { @MainActor in await self.flushBuffer() }
        }
    }

    /// Offline for hours: keep the newest points. Not while a batch is on the way
    /// (its points are the oldest; they leave once the server has them).
    private func trimBuffer() {
        guard !isFlushing, pointBuffer.count > maxBufferedPoints else { return }
        pointBuffer.removeFirst(pointBuffer.count - maxBufferedPoints)
    }

    // MARK: - Buffer Flush

    /// Runs `work` after every upload already started or queued (one at a time)
    @MainActor
    private func serialized<T>(_ work: @escaping @MainActor () async -> T) async -> T {
        let previous = chain
        let task = Task { @MainActor () -> T in
            await previous?.value
            return await work()
        }
        chain = Task { @MainActor in _ = await task.value }
        return await task.value
    }

    /// Sends the buffered points, oldest first, at most 100 per request (what the
    /// server takes), after any upload on the way.
    @MainActor
    func flushBuffer() async {
        guard !isLocalOnly else { pointBuffer = []; return }
        guard let tripId = currentTripId else { return }
        _ = await serialized { await self.uploadBuffer(tripId: tripId) }
    }

    enum BatchResult: Equatable {
        /// The server has it (or a retry it already had)
        case sent
        /// Offline, a timeout, the server busy (503) or rate limiting: keep it, try later
        case keep
        /// The server will never take these points (400 invalid, 413): drop the batch
        case dropBatch
        /// The trip is gone (deleted, cancelled, not this account's): drop everything
        case tripGone
    }

    static func classify(_ error: Error) -> BatchResult {
        switch error {
        case APIError.notFound, APIError.conflict, APIError.forbidden: return .tripGone
        case APIError.validation: return .dropBatch
        case APIError.serverError(let code) where (400...499).contains(code): return .dropBatch
        case APIError.decoding: return .sent   // answered 2xx
        default: return .keep
        }
    }

    @MainActor
    private func send(_ batch: [TripPoint], tripId: String, api: APIClient) async -> BatchResult {
        do {
            // { success, added, duplicates? }: only the status matters (retries are no-ops,
            // the point ids are fixed by their time)
            let _: EmptyResponse = try await api.post("/v1/trip/\(tripId)/points", body: ["points": batch])
            return .sent
        } catch {
            #if DEBUG
            print("[TripRecording] upload failed: \(error)")
            #endif
            return Self.classify(error)
        }
    }

    /// One pass over the buffer; only inside `serialized`. A batch leaves the buffer
    /// once the server answered for it.
    @MainActor
    @discardableResult
    private func uploadBuffer(tripId: String) async -> BatchResult {
        guard let api = apiClient else { return .keep }
        isFlushing = true
        defer {
            isFlushing = false
            trimBuffer()
            scheduleSave()
        }
        while currentTripId == tripId, !pointBuffer.isEmpty {
            let batch = Array(pointBuffer.prefix(maxPointsPerRequest))
            let result = await send(batch, tripId: tripId, api: api)
            // Signed out or another trip meanwhile: this buffer isn't that trip's
            guard currentTripId == tripId else { return result }
            switch result {
            case .sent, .dropBatch:
                pointBuffer.removeFirst(min(batch.count, pointBuffer.count))
            case .keep:
                return .keep
            case .tripGone:
                pointBuffer = []
                return .tripGone
            }
        }
        return .sent
    }

    // MARK: - Owed points and ends

    @MainActor
    private func enqueuePending(tripId: String, points: [TripPoint], needsEnd: Bool) {
        if let i = pending.firstIndex(where: { $0.tripId == tripId }) {
            pending[i].points += points
            pending[i].needsEnd = pending[i].needsEnd || needsEnd
        } else {
            pending.append(.init(tripId: tripId, points: points, needsEnd: needsEnd))
        }
        persist()
        scheduleRetry()
    }

    /// Sends what stopped trips still owe (points first, then the end). Runs at
    /// launch, when the app comes to the front, with each recording's uploads, and a
    /// minute after a failed try.
    @MainActor
    func retryPending(now: Date = Date()) async {
        guard apiClient != nil, !pending.isEmpty else { return }
        let before = pending
        pending.removeAll { now.timeIntervalSince($0.queuedAt) > Self.pendingMaxAge }
        await serialized { await self.sendPending() }
        if pending != before { persist() }
        if !pending.isEmpty { scheduleRetry() }
    }

    @MainActor
    private func sendPending() async {
        guard let api = apiClient else { return }
        for tripId in pending.map(\.tripId) {
            // Points first: the end then sums every one of them
            while let entry = pending.first(where: { $0.tripId == tripId }), !entry.points.isEmpty {
                let batch = Array(entry.points.prefix(maxPointsPerRequest))
                let result = await send(batch, tripId: tripId, api: api)
                guard let i = pending.firstIndex(where: { $0.tripId == tripId }) else { break }
                switch result {
                case .sent, .dropBatch: pending[i].points.removeFirst(min(batch.count, pending[i].points.count))
                case .keep: return   // offline: the rest waits too
                case .tripGone: pending.remove(at: i)
                }
            }
            guard let entry = pending.first(where: { $0.tripId == tripId }) else { continue }
            if entry.needsEnd {
                do {
                    let _: EmptyResponse = try await api.post("/v1/trip/\(tripId)/end", body: EmptyBody())
                } catch {
                    if Self.classify(error) == .keep { return }
                    // gone / cancelled / refused: nothing more to send for it
                }
            }
            pending.removeAll { $0.tripId == tripId && $0.points.isEmpty }
        }
    }

    private func scheduleRetry() {
        retryWork?.cancel()
        let work = DispatchWorkItem { [weak self] in
            guard let self else { return }
            Task { @MainActor in await self.retryPending() }
        }
        retryWork = work
        DispatchQueue.main.asyncAfter(deadline: .now() + Self.retryDelay, execute: work)
    }

    // MARK: - Outbox file

    private var outbox: TripOutbox {
        TripOutbox(activeTripId: isLocalOnly ? nil : currentTripId,
                   activeStart: isLocalOnly ? nil : recordingStartTime,
                   buffer: isLocalOnly ? [] : pointBuffer,
                   pending: pending)
    }

    /// Written a few seconds after the last change (a fix every second must not mean a write every second)
    private func scheduleSave() {
        guard saveWork == nil else { return }
        let work = DispatchWorkItem { [weak self] in
            self?.saveWork = nil
            self?.persist()
        }
        saveWork = work
        DispatchQueue.main.asyncAfter(deadline: .now() + Self.saveDelay, execute: work)
    }

    /// Now (start, stop, going to the background). `wait`: on disk when it returns.
    func persist(wait: Bool = false) {
        saveWork?.cancel()
        saveWork = nil
        store.save(outbox, wait: wait)
    }

    // MARK: - Timers

    private func startTimers() {
        stopTimers()
        autoStopAttempted = false
        uploadTimer = Timer.scheduledTimer(withTimeInterval: uploadIntervalSec, repeats: true) { [weak self] _ in
            Task { @MainActor in
                await self?.flushBuffer()
                await self?.retryPending()
            }
        }
        elapsedTimer = Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { [weak self] _ in
            guard let self, let start = self.recordingStartTime else { return }
            let elapsed = Date().timeIntervalSince(start)
            self.elapsedSeconds = elapsed
            // Auto-stop after max hours — once; if the server can't be reached the
            // trip is closed locally instead of retrying every second
            // (a failed end is queued and sent again, with the points left)
            if elapsed >= self.maxRecordingHours, !self.autoStopAttempted {
                self.autoStopAttempted = true
                Task { @MainActor in _ = try? await self.stopRecording() }
            }
        }
    }

    private func stopTimers() {
        uploadTimer?.invalidate()
        uploadTimer = nil
        elapsedTimer?.invalidate()
        elapsedTimer = nil
    }

    @MainActor
    private func clearState() {
        if isRecording, let start = recordingStartTime, !livePoints.isEmpty {
            lastFinishedTrip = FinishedTrip(points: livePoints, start: start, end: Date())
        }
        livePoints = []
        currentSpeed = 0
        isLocalOnly = false
        isRecording = false
        isStopping = false
        currentTripId = nil
        recordingStartTime = nil
        pointCount = 0
        totalDistance = 0
        track = TrackAccumulator()
        elapsedSeconds = 0
        pointBuffer = []
        lastPoint = nil
        stopTimers()

        UserDefaults.standard.removeObject(forKey: activeKey)
        UserDefaults.standard.removeObject(forKey: tripIdKey)
        UserDefaults.standard.removeObject(forKey: startTimeKey)
        persist()
    }

    /// Signing out: forget the trip on this phone, and what it still owed the server
    /// (it belongs to that account)
    @MainActor
    func resetForSignOut() {
        pending = []
        retryWork?.cancel()
        clearState()
        lastFinishedTrip = nil
        persist(wait: true)
    }

    /// Every other point of the older half (the recent line stays detailed)
    static func thinned(_ points: [TripPoint]) -> [TripPoint] {
        let half = points.count / 2
        let older = stride(from: 0, to: half, by: 2).map { points[$0] }
        return older + points[half...]
    }

    /// After a launch: the trip being recorded (UserDefaults, as before) with its
    /// unsent points, and what stopped trips still owe (the outbox file). A trip
    /// older than 12 h isn't resumed: it is ended (queued) with its points.
    private func restoreState() {
        let apply = { [self] in
            guard !didLoadOutbox else { return }
            didLoadOutbox = true
            let saved = store.load() ?? TripOutbox()
            pending = saved.pending.filter { p in !pending.contains { $0.tripId == p.tripId } } + pending
            let defaults = UserDefaults.standard
            let activeId = defaults.bool(forKey: activeKey) ? defaults.string(forKey: tripIdKey) : nil
            let startTs = defaults.double(forKey: startTimeKey)
            let start = startTs > 0 ? Date(timeIntervalSince1970: startTs) : saved.activeStart
            let buffer = saved.activeTripId == activeId ? saved.buffer : []
            // Points of a trip that isn't active any more (state lost): still owed
            if let orphan = saved.activeTripId, orphan != activeId, !saved.buffer.isEmpty {
                MainActor.assumeIsolated { enqueuePending(tripId: orphan, points: saved.buffer, needsEnd: false) }
            }
            if !isRecording, let tripId = activeId, let start {
                if Date().timeIntervalSince(start) >= maxRecordingHours {
                    // Over the limit while the app wasn't running: end it, with its points
                    defaults.removeObject(forKey: activeKey)
                    defaults.removeObject(forKey: tripIdKey)
                    defaults.removeObject(forKey: startTimeKey)
                    MainActor.assumeIsolated { enqueuePending(tripId: tripId, points: buffer, needsEnd: true) }
                } else {
                    isRecording = true
                    currentTripId = tripId
                    recordingStartTime = start
                    pointBuffer = buffer
                    pointCount = buffer.count
                    elapsedSeconds = Date().timeIntervalSince(start)
                    startTimers()
                    Task { @MainActor in
                        await self.reloadLivePoints(tripId: tripId)
                        await self.flushBuffer()
                    }
                }
            }
            Task { @MainActor in await self.retryPending() }
        }
        if Thread.isMainThread { apply() } else { DispatchQueue.main.async(execute: apply) }
    }

    /// After a relaunch the line so far is on the server: fetch it back
    @MainActor
    private func reloadLivePoints(tripId: String) async {
        guard let api = apiClient else { return }
        guard let detail: TripDetailResponse = try? await api.get("/v1/trip/\(tripId)"),
              currentTripId == tripId else { return }
        let newest = detail.points.last?.timestamp ?? .distantPast
        livePoints = TripPointMerge.merge(detail.points + livePoints.filter { $0.timestamp > newest }, pointBuffer)
        track = TrackAccumulator.totals(livePoints)
        totalDistance = track.distanceMeters
        pointCount = max(pointCount, livePoints.count)
    }

    /// Format elapsed time as HH:MM:SS
    var elapsedFormatted: String {
        let h = Int(elapsedSeconds) / 3600
        let m = (Int(elapsedSeconds) % 3600) / 60
        let s = Int(elapsedSeconds) % 60
        if h > 0 { return String(format: "%d:%02d:%02d", h, m, s) }
        return String(format: "%02d:%02d", m, s)
    }

    /// Format distance as km or m
    var distanceFormatted: String {
        if totalDistance >= 1000 {
            return String(format: "%.1f km", totalDistance / 1000)
        }
        return String(format: "%.0f m", totalDistance)
    }
}
