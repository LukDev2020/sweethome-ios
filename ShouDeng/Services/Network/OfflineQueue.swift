import Foundation

// MARK: - Offline Queue
//
// Persist-and-forward queue for operations that must eventually reach the server.
// Critical for a safety app: heartbeats, location reports, and SOS events
// must not be lost when the device is offline.
//
// Uses an append-only JSONL file on disk so items survive app termination.
// The file is protected `.completeUntilFirstUserAuthentication` (not
// `.complete`): SOS can be raised while the phone is locked (lock-screen /
// widget / BLE button) and the write must not silently fail then.
//
// Load hygiene (audit 2026-12-05 F1): only the newest heartbeat is kept; heartbeats
// older than an hour and location reports older than a day are dropped (the day's
// trail still matters to the family; a stale heartbeat says nothing); at most
// `maxItems` are kept, telemetry dropped first, SOS and safety items never; an item
// being sent is marked in flight so the immediate send and a flush never send it twice.
// Location reports made during an SOS are safety items: never held back, expired or
// coalesced, and capped only at `maxSOSLocationItems` (oldest points first, never the
// newest). An add that changes nothing else is appended to the file, not a rewrite.

final class OfflineQueue {

    struct Item: Codable {
        let id: String
        let method: String
        let path: String
        let body: Data?
        let createdAt: Date
        /// User whose token may replay this item. Items queued by one account are
        /// never replayed under another account's token.
        var ownerId: String?
        /// Made while an SOS of this person was running (a location report: the SOS
        /// trail). nil for items written by older versions.
        var duringSOS: Bool?

        init(method: String, path: String, body: Data?, ownerId: String? = nil, createdAt: Date = Date(),
             duringSOS: Bool = false) {
            self.id = UUID().uuidString
            self.method = method
            self.path = path
            self.body = body
            self.createdAt = createdAt
            self.ownerId = ownerId
            self.duringSOS = duringSOS ? true : nil
        }

        var isSOS: Bool { path.hasPrefix("/v1/sos/") || path.contains("/ble-separation") }
        /// SOS and other safety items (and anything made during an SOS): never
        /// dropped, coalesced or held back.
        var isCritical: Bool { isSOS || duringSOS == true || RequestPolicy.isCritical(path: path) }
        var isTelemetry: Bool { RequestPolicy.isTelemetry(path: path) }
        var isHeartbeat: Bool { RequestPolicy.isHeartbeat(path: path) }
        var isLocationReport: Bool { RequestPolicy.isLocationReport(path: path) }
    }

    /// Most items kept; beyond it the oldest telemetry goes first, SOS never.
    static let maxItems = 500
    /// Heartbeats older than this are dropped (only the newest one is kept anyway).
    static let heartbeatMaxAge: TimeInterval = 3600
    /// Location reports older than this are dropped (made during an SOS: never).
    static let locationMaxAge: TimeInterval = 24 * 3600
    /// SOS-time location reports kept at most (≈7 h at one every 5 s); beyond it the
    /// oldest points go — never the newest, never another SOS / safety item.
    static let maxSOSLocationItems = 5000

    /// nil = in-memory only (Explore Mode / tests): never touches disk.
    private let fileURL: URL?
    private var memoryLines: [Data] = []
    private let queue = DispatchQueue(label: "com.shoudeng.offlinequeue", qos: .utility)
    private let encoder = JSONEncoder()
    private let decoder = JSONDecoder()
    private let now: () -> Date
    /// Ids being sent right now (in memory: a relaunch starts with none in flight).
    private var inFlight = Set<String>()

    static let fileProtection = FileProtectionType.completeUntilFirstUserAuthentication

    static var defaultFileURL: URL {
        FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("offline_queue.jsonl")
    }

    convenience init() {
        self.init(fileURL: OfflineQueue.defaultFileURL)
    }

    init(fileURL: URL?, now: @escaping () -> Date = Date.init) {
        self.fileURL = fileURL
        self.now = now
        encoder.dateEncodingStrategy = .iso8601
        decoder.dateDecodingStrategy = .iso8601
    }

    // MARK: - Storage primitives (call on `queue`)

    private func readItems() -> [Item] {
        rawLines().compactMap { try? decoder.decode(Item.self, from: $0) }
    }

    private func rawLines() -> [Data] {
        guard let fileURL else { return memoryLines }
        guard let data = try? Data(contentsOf: fileURL) else { return [] }
        return data.split(separator: UInt8(ascii: "\n")).map { Data($0) }
    }

    private func writeItems(_ items: [Item]) {
        let lines = items.compactMap { try? encoder.encode($0) }
        guard let fileURL else {
            memoryLines = lines
            return
        }
        var out = Data()
        for line in lines {
            out.append(line)
            out.append(UInt8(ascii: "\n"))
        }
        do {
            try out.write(to: fileURL, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
            // An atomic write replaces the file: make sure the class (and backup
            // exclusion) survive the rename
            try FileManager.default.setAttributes([.protectionKey: Self.fileProtection], ofItemAtPath: fileURL.path)
            var url = fileURL
            var values = URLResourceValues()
            values.isExcludedFromBackup = true
            try? url.setResourceValues(values)
        } catch {
            #if DEBUG
            print("[OfflineQueue] write failed: \(error)")
            #endif
        }
    }

    // MARK: - Enqueue

    /// Persists the item and returns the id of the queued entry. If an identical
    /// request (method + path + body + owner) is already pending, nothing is added
    /// and the EXISTING id is returned — callers must remove by the returned id,
    /// otherwise the earlier copy would linger and replay later.
    ///
    /// A new heartbeat replaces an older one still waiting (not one being sent).
    @discardableResult
    func enqueue(_ item: Item) -> String {
        queue.sync { enqueueLocked(item) }
    }

    /// Enqueue and mark in flight in one step (the caller sends it right away).
    /// `claimed` is false when an identical item is already being sent.
    func enqueueAndClaim(_ item: Item) -> (id: String, claimed: Bool) {
        queue.sync {
            let id = enqueueLocked(item)
            guard !inFlight.contains(id) else { return (id, false) }
            inFlight.insert(id)
            return (id, true)
        }
    }

    /// Call on `queue`.
    private func enqueueLocked(_ item: Item) -> String {
        var items = readItems()
        if let existing = items.first(where: {
            $0.method == item.method && $0.path == item.path && $0.body == item.body && $0.ownerId == item.ownerId
        }) {
            return existing.id
        }
        let before = items.count
        if item.isHeartbeat {
            items.removeAll { $0.isHeartbeat && $0.ownerId == item.ownerId && !inFlight.contains($0.id) }
        }
        let replaced = items.count != before
        items.append(item)
        let kept = Self.pruned(items, now: now(), keep: inFlight.union([item.id]))
        // Nothing replaced or pruned: append one line (an SOS adds one every few
        // seconds — no rewrite of the whole file each time)
        if !replaced, kept.count == items.count, appendLine(item) { return item.id }
        writeItems(kept)
        return item.id
    }

    /// Appends `item` as one line. False (nothing written) when the file is missing or
    /// doesn't end in a complete line: the caller rewrites the file then.
    private func appendLine(_ item: Item) -> Bool {
        guard var line = try? encoder.encode(item) else { return false }
        guard let fileURL else {
            memoryLines.append(line)
            return true
        }
        guard FileManager.default.fileExists(atPath: fileURL.path),
              let handle = try? FileHandle(forUpdating: fileURL) else { return false }
        defer { try? handle.close() }
        do {
            let end = try handle.seekToEnd()
            if end > 0 {
                try handle.seek(toOffset: end - 1)
                guard try handle.read(upToCount: 1) == Data([UInt8(ascii: "\n")]) else { return false }
                try handle.seekToEnd()
            }
            line.append(UInt8(ascii: "\n"))
            try handle.write(contentsOf: line)
            return true
        } catch {
            return false
        }
    }

    /// Expired telemetry removed, then the cap applied (oldest telemetry first, then
    /// the oldest other non-critical items; SOS and safety items are never dropped).
    /// Items in `keep` (in flight, just added) are not dropped.
    static func pruned(_ items: [Item], now: Date, keep: Set<String> = [],
                       maxItems: Int = OfflineQueue.maxItems,
                       heartbeatMaxAge: TimeInterval = OfflineQueue.heartbeatMaxAge,
                       locationMaxAge: TimeInterval = OfflineQueue.locationMaxAge,
                       maxSOSLocationItems: Int = OfflineQueue.maxSOSLocationItems) -> [Item] {
        var items = items.filter { item in
            guard !item.isCritical, !keep.contains(item.id) else { return true }
            let age = now.timeIntervalSince(item.createdAt)
            if item.isHeartbeat { return age <= heartbeatMaxAge }
            if item.isLocationReport { return age <= locationMaxAge }
            return true
        }
        // A very long SOS: its oldest points go first, never the newest
        let sosPoints = items.filter { $0.duringSOS == true && $0.isLocationReport && !$0.isSOS }
            .sorted { $0.createdAt < $1.createdAt }
        if sosPoints.count > maxSOSLocationItems {
            var excess = sosPoints.count - maxSOSLocationItems
            var drop = Set<String>()
            for point in sosPoints.dropLast() where excess > 0 && !keep.contains(point.id) {
                drop.insert(point.id)
                excess -= 1
            }
            items.removeAll { drop.contains($0.id) }
        }
        guard items.count > maxItems else { return items }
        var excess = items.count - maxItems
        var drop = Set<String>()
        for pass in [true, false] {   // telemetry first, then other non-critical
            for item in items.sorted(by: { $0.createdAt < $1.createdAt }) where excess > 0 {
                guard !item.isCritical, !keep.contains(item.id), !drop.contains(item.id),
                      item.isTelemetry == pass else { continue }
                drop.insert(item.id)
                excess -= 1
            }
        }
        items.removeAll { drop.contains($0.id) }
        return items
    }

    /// Drops expired telemetry and applies the cap now (a flush does this first).
    func prune() {
        queue.sync {
            let items = readItems()
            let kept = Self.pruned(items, now: now(), keep: inFlight)
            if kept.count != items.count { writeItems(kept) }
        }
    }

    // MARK: - In flight

    /// Marks items as being sent. Returns the ids this caller now owns (an id already
    /// in flight is someone else's: don't send it).
    func claim(_ ids: [String]) -> Set<String> {
        queue.sync {
            let free = Set(ids).subtracting(inFlight)
            inFlight.formUnion(free)
            return free
        }
    }

    func release(_ ids: Set<String>) {
        guard !ids.isEmpty else { return }
        queue.sync { inFlight.subtract(ids) }
    }

    func isInFlight(_ id: String) -> Bool {
        queue.sync { inFlight.contains(id) }
    }

    /// Pending items nobody is sending right now.
    func peekAvailable() -> [Item] {
        queue.sync { readItems().filter { !inFlight.contains($0.id) } }
    }

    // MARK: - Peek All (returns items without clearing)

    func peekAll() -> [Item] {
        queue.sync { readItems() }
    }

    // MARK: - Remove Processed Items

    func removeItems(withIds ids: Set<String>) {
        guard !ids.isEmpty else { return }
        queue.sync {
            writeItems(readItems().filter { !ids.contains($0.id) })
        }
    }

    /// Remove pending items matching a predicate; returns the removed items.
    @discardableResult
    func removeItems(where shouldRemove: (Item) -> Bool) -> [Item] {
        queue.sync {
            let items = readItems()
            let removed = items.filter(shouldRemove)
            if !removed.isEmpty {
                writeItems(items.filter { !shouldRemove($0) })
            }
            return removed
        }
    }

    // MARK: - Dequeue All (returns items and clears the file)
    // Kept for backward compat but prefer peekAll + removeItems

    func dequeueAll() -> [Item] {
        queue.sync {
            let items = readItems()
            writeItems([])
            return items
        }
    }

    // MARK: - Clear All (used on logout to prevent cross-user data leak)

    func clearAll() {
        queue.sync { writeItems([]) }
    }

    /// Keep only the items matching the predicate (e.g. SOS items across logout).
    func retainOnly(_ keep: (Item) -> Bool) {
        queue.sync { writeItems(readItems().filter(keep)) }
    }

    // MARK: - Pending Count

    var pendingCount: Int {
        queue.sync { readItems().count }
    }
}
