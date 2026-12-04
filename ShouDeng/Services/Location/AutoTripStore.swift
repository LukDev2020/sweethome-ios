import Foundation
import UIKit

// MARK: - Automatic trips: on-device state
//
// Two small JSON files in Application Support, both written with
// `.completeUntilFirstUserAuthentication`: the phone is usually locked when a
// ride ends and iOS wakes us in the background — `.complete` protection would
// make every read and write fail exactly then.
//
// - auto_trips.json: everything but the fixes (cursor, queued rides and visits,
//   recent exits). Small; written at once on every change.
// - auto_trip_fixes.json: the recent fixes. In a vehicle a fix arrives every
//   second or so, and the list can hold 6000 of them (~700 KB), so fixes are
//   kept in memory and written at most every `fixSaveDelay`, off the main
//   thread, and at once when the app goes to the background, is closing, or a
//   ride's GPS stretch ends.

struct AutoTripState: Codable, Equatable {
    /// Activity before this time is fully processed
    var cursor: Date?
    /// Recent fixes (exit location, ride line); a few hours
    var fixes: [LocationFix] = []
    /// Rides waiting for the server (oldest first)
    var pendingRides: [AutoTripUpload] = []
    /// Places waiting for the server
    var pendingVisits: [PlaceVisitUpload] = []
    /// Newest first — the home card and the SOS work offline
    var recentExits: [VehicleExit] = []
    /// Visits seen on this phone (to join arrival + departure); newest first
    var recentVisits: [PlaceVisitUpload] = []
    /// Ride starts already turned into uploads (a ride is never sent twice)
    var processedRideStarts: [Date] = []
}

/// Used from the main thread (the engine, the app). Only the encoding and writing
/// of the fixes file happen on a background queue, from a copy.
final class AutoTripStore {
    static let maxFixes = 6000
    static let fixMaxAge: TimeInterval = 6 * 3600
    static let maxRecentExits = 20
    static let maxRecentVisits = 50
    /// Nothing older than this waits for upload
    static let maxPendingAge: TimeInterval = 7 * 24 * 3600
    /// Fixes are written at most this often while new ones arrive
    static let defaultFixSaveDelay: TimeInterval = 30

    private let fileURL: URL?
    private let fixesURL: URL?
    private let fixSaveDelay: TimeInterval
    private(set) var state: AutoTripState

    /// Fixes changed since they were last written
    private(set) var fixesDirty = false
    private var fixSaveScheduled = false
    /// Bumped by `clear()`: a write planned before it never lands after it
    private var generation = 0
    private let ioQueue = DispatchQueue(label: "com.shoudeng.autotrip.store", qos: .utility)
    private var observers: [NSObjectProtocol] = []

    /// `directory == nil`: memory only (tests, the demo)
    init(directory: URL?, fixSaveDelay: TimeInterval = AutoTripStore.defaultFixSaveDelay) {
        self.fixSaveDelay = fixSaveDelay
        if let directory {
            try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true,
                                                     attributes: [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication])
            fileURL = directory.appendingPathComponent("auto_trips.json")
            fixesURL = directory.appendingPathComponent("auto_trip_fixes.json")
        } else {
            fileURL = nil
            fixesURL = nil
        }
        state = AutoTripState()
        load()
        if fileURL != nil {
            // Whatever is still only in memory goes to disk before iOS may end the app
            let center = NotificationCenter.default
            for name in [UIApplication.didEnterBackgroundNotification, UIApplication.willTerminateNotification] {
                observers.append(center.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
                    self?.persistFixes(wait: true)
                })
            }
        }
    }

    deinit {
        observers.forEach(NotificationCenter.default.removeObserver)
    }

    static func defaultDirectory() -> URL? {
        FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first?
            .appendingPathComponent("AutoTrips", isDirectory: true)
    }

    private static func decoder() -> JSONDecoder {
        let d = JSONDecoder()
        d.dateDecodingStrategy = .secondsSince1970
        return d
    }

    private static func encoder() -> JSONEncoder {
        let e = JSONEncoder()
        e.dateEncodingStrategy = .secondsSince1970
        return e
    }

    private func load() {
        if let fileURL, let data = try? Data(contentsOf: fileURL),
           let s = try? Self.decoder().decode(AutoTripState.self, from: data) {
            state = s
        }
        if let fixesURL, let data = try? Data(contentsOf: fixesURL),
           let fixes = try? Self.decoder().decode([LocationFix].self, from: data) {
            state.fixes = fixes
        } else if !state.fixes.isEmpty {
            // Written by 1.1 (71) or earlier, fixes inside the main file: move them to their own file
            markFixesChanged()
        }
    }

    /// Any change. Everything but the fixes is written at once; changed fixes follow
    /// within `fixSaveDelay`.
    func update(_ change: (inout AutoTripState) -> Void) {
        let before = (state.fixes.count, state.fixes.first?.timestamp, state.fixes.last?.timestamp)
        change(&state)
        trim(now: Date())
        saveMain()
        let after = (state.fixes.count, state.fixes.first?.timestamp, state.fixes.last?.timestamp)
        if after != before { markFixesChanged() }
    }

    /// A new fix (many per minute in a vehicle): kept in memory, written later
    func appendFix(_ fix: LocationFix) {
        state.fixes.append(fix)
        trimFixes(now: Date())
        markFixesChanged()
    }

    func clear() {
        state = AutoTripState()
        fixesDirty = false
        let urls = [fileURL, fixesURL].compactMap { $0 }
        // After any write already queued (so nothing comes back); a write planned
        // before this, but not queued yet, sees the new generation and skips
        ioQueue.sync {
            generation += 1
            urls.forEach { try? FileManager.default.removeItem(at: $0) }
        }
    }

    /// Writes the fixes now if they changed. `wait`: return only once they are on disk
    /// (going to the background, closing).
    func persistFixes(wait: Bool) {
        guard fixesDirty, let fixesURL else { return }
        fixesDirty = false
        let snapshot = state.fixes
        let generation = self.generation
        let write = { [weak self] in
            guard let self, self.isCurrent(generation) else { return }
            guard let data = try? Self.encoder().encode(snapshot) else { return }
            try? data.write(to: fixesURL, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        }
        if wait { ioQueue.sync(execute: write) } else { ioQueue.async(execute: write) }
    }

    /// Tests: wait for writes already queued
    func waitForWrites() { ioQueue.sync {} }

    // `generation` only changes inside `ioQueue.sync` (see `clear`), so a read on the
    // queue never races with that change
    private func isCurrent(_ g: Int) -> Bool { g == generation }

    private func markFixesChanged() {
        guard fixesURL != nil else { return }
        fixesDirty = true
        guard !fixSaveScheduled else { return }
        fixSaveScheduled = true
        DispatchQueue.main.asyncAfter(deadline: .now() + fixSaveDelay) { [weak self] in
            guard let self else { return }
            self.fixSaveScheduled = false
            self.persistFixes(wait: false)
        }
    }

    private func saveMain() {
        guard let fileURL else { return }
        var main = state
        main.fixes = []
        guard let data = try? Self.encoder().encode(main) else { return }
        try? data.write(to: fileURL, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    }

    private func trimFixes(now: Date) {
        let fixCutoff = now.addingTimeInterval(-Self.fixMaxAge)
        if let first = state.fixes.first, first.timestamp < fixCutoff {
            state.fixes.removeAll { $0.timestamp < fixCutoff }
        }
        if state.fixes.count > Self.maxFixes { state.fixes.removeFirst(state.fixes.count - Self.maxFixes) }
    }

    /// Bounded sizes and ages (never grows without limit while offline)
    func trim(now: Date) {
        let fixCutoff = now.addingTimeInterval(-Self.fixMaxAge)
        state.fixes.removeAll { $0.timestamp < fixCutoff }
        if state.fixes.count > Self.maxFixes { state.fixes.removeFirst(state.fixes.count - Self.maxFixes) }
        let pendingCutoff = now.addingTimeInterval(-Self.maxPendingAge)
        state.pendingRides.removeAll { $0.endTime < pendingCutoff }
        state.pendingVisits.removeAll { $0.arrivalTime < pendingCutoff }
        state.processedRideStarts.removeAll { $0 < pendingCutoff }
        state.recentExits.removeAll { $0.time < pendingCutoff }
        state.recentExits = Array(state.recentExits.sorted { $0.time > $1.time }.prefix(Self.maxRecentExits))
        state.recentVisits = Array(state.recentVisits.sorted { $0.arrivalTime > $1.arrivalTime }.prefix(Self.maxRecentVisits))
    }
}
