import Foundation

// MARK: - Automatic trips: on-device state
//
// One small JSON file in Application Support. Written with
// `.completeUntilFirstUserAuthentication`: the phone is usually locked when a
// ride ends and iOS wakes us in the background — `.complete` protection would
// make every read and write fail exactly then.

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

final class AutoTripStore {
    static let maxFixes = 6000
    static let fixMaxAge: TimeInterval = 6 * 3600
    static let maxRecentExits = 20
    static let maxRecentVisits = 50
    /// Nothing older than this waits for upload
    static let maxPendingAge: TimeInterval = 7 * 24 * 3600

    private let fileURL: URL?
    private(set) var state: AutoTripState

    /// `directory == nil`: memory only (tests, the demo)
    init(directory: URL?) {
        if let directory {
            try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true,
                                                     attributes: [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication])
            fileURL = directory.appendingPathComponent("auto_trips.json")
        } else {
            fileURL = nil
        }
        state = AutoTripState()
        load()
    }

    static func defaultDirectory() -> URL? {
        FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first?
            .appendingPathComponent("AutoTrips", isDirectory: true)
    }

    private func load() {
        guard let fileURL, let data = try? Data(contentsOf: fileURL) else { return }
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .secondsSince1970
        if let s = try? decoder.decode(AutoTripState.self, from: data) { state = s }
    }

    func update(_ change: (inout AutoTripState) -> Void) {
        change(&state)
        trim(now: Date())
        save()
    }

    func clear() {
        state = AutoTripState()
        if let fileURL { try? FileManager.default.removeItem(at: fileURL) }
    }

    private func save() {
        guard let fileURL else { return }
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .secondsSince1970
        guard let data = try? encoder.encode(state) else { return }
        try? data.write(to: fileURL, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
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
