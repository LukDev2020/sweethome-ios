import SwiftUI
import MapKit

// MARK: - Address search shared by home, the second place, the next stop and the map
//
// Suggestions come from Apple Maps as the person types (MKLocalSearchCompleter). A
// suggestion is only usable once Apple Maps resolves it to a real place with a
// coordinate (MKLocalSearch on the completion): text that Apple can't place is never
// saved. That is what "verified address" means here.
//
// Coordinates: MapKit answers in map space (GCJ-02 in mainland China); we keep WGS-84,
// so every resolved place is converted back with ChinaCoordinates.fromMap.

/// A place Apple Maps found: what to call it, its address, and where it is (WGS-84)
struct ResolvedPlace: Identifiable, Equatable {
    let id = UUID()
    var name: String
    var address: String?
    var latitude: Double
    var longitude: Double

    var coordinate: CLLocationCoordinate2D { CLLocationCoordinate2D(latitude: latitude, longitude: longitude) }
    var location: CLLocation { CLLocation(latitude: latitude, longitude: longitude) }

    static func == (a: Self, b: Self) -> Bool {
        a.name == b.name && a.latitude == b.latitude && a.longitude == b.longitude
    }

    init(name: String, address: String?, latitude: Double, longitude: Double) {
        self.name = name
        self.address = address
        self.latitude = latitude
        self.longitude = longitude
    }

    /// From a MapKit result (map space → WGS-84)
    init(_ item: MKMapItem) {
        let wgs = ChinaCoordinates.fromMap(item.placeCoordinate)
        let address = item.placeAddress
        self.init(name: item.name ?? address ?? "", address: address, latitude: wgs.latitude, longitude: wgs.longitude)
    }

    func asNextStop(at now: Date = Date()) -> NextStop {
        NextStop(name: name, address: address, latitude: latitude, longitude: longitude, setAt: now)
    }

    /// For Apple Maps (directions, share links): back in map space
    var mapItem: MKMapItem { PlaceSearch.mapItem(coordinate, name: name) }
}

extension MKMapItem {
    var placeCoordinate: CLLocationCoordinate2D {
        if #available(iOS 26, *) { return location.coordinate }
        return placemark.coordinate
    }

    var placeAddress: String? {
        if #available(iOS 26, *) { return address?.shortAddress ?? address?.fullAddress }
        return placemark.title
    }
}

enum PlaceSearch {
    /// An MKMapItem for one of our WGS-84 points
    static func mapItem(_ wgs: CLLocationCoordinate2D, name: String?) -> MKMapItem {
        let onMap = wgs.onMap
        let item: MKMapItem
        if #available(iOS 26, *) {
            item = MKMapItem(location: CLLocation(latitude: onMap.latitude, longitude: onMap.longitude), address: nil)
        } else {
            item = MKMapItem(placemark: MKPlacemark(coordinate: onMap))
        }
        item.name = name
        return item
    }

    /// A region around a WGS-84 point, in map space, to bias searches near the person
    static func region(near wgs: CLLocationCoordinate2D?, meters: Double = 30_000) -> MKCoordinateRegion? {
        wgs.map { MKCoordinateRegion(center: $0.onMap, latitudinalMeters: meters, longitudinalMeters: meters) }
    }

    /// Free text → up to `limit` places Apple Maps knows
    static func search(_ text: String, near: CLLocationCoordinate2D?, limit: Int = 8) async -> [ResolvedPlace] {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return [] }
        let request = MKLocalSearch.Request()
        request.naturalLanguageQuery = trimmed
        request.resultTypes = [.address, .pointOfInterest]
        if let region = region(near: near) { request.region = region }
        let items = (try? await MKLocalSearch(request: request).start())?.mapItems ?? []
        return items.prefix(limit).map(ResolvedPlace.init)
    }

    /// One suggestion → the place it stands for (nil: Apple Maps can't place it)
    static func resolve(_ completion: MKLocalSearchCompletion) async -> ResolvedPlace? {
        let request = MKLocalSearch.Request(completion: completion)
        guard let item = (try? await MKLocalSearch(request: request).start())?.mapItems.first else { return nil }
        var place = ResolvedPlace(item)
        // Keep the words the person picked as the name (Apple's may be the bare address)
        if !completion.title.isEmpty { place.name = completion.title }
        if place.address == nil, !completion.subtitle.isEmpty { place.address = completion.subtitle }
        return place
    }

    /// Hospitals, police… around a point, nearest first
    static func nearby(_ category: MapPlaceCategory, near wgs: CLLocationCoordinate2D, limit: Int = 10) async -> [ResolvedPlace] {
        let request = MKLocalSearch.Request()
        request.region = MKCoordinateRegion(center: wgs.onMap, latitudinalMeters: 8_000, longitudinalMeters: 8_000)
        if let poi = category.poi {
            request.pointOfInterestFilter = MKPointOfInterestFilter(including: [poi])
            request.naturalLanguageQuery = category.query
        } else {
            request.naturalLanguageQuery = category.query
        }
        request.resultTypes = .pointOfInterest
        let items = (try? await MKLocalSearch(request: request).start())?.mapItems ?? []
        let here = CLLocation(latitude: wgs.latitude, longitude: wgs.longitude)
        return items.map(ResolvedPlace.init)
            .sorted { $0.location.distance(from: here) < $1.location.distance(from: here) }
            .prefix(limit).map { $0 }
    }

    /// A WGS-84 point → its street address (for "use where I am"), nil if unknown
    static func address(of wgs: CLLocationCoordinate2D) async -> String? {
        let onMap = wgs.onMap
        let location = CLLocation(latitude: onMap.latitude, longitude: onMap.longitude)
        if #available(iOS 26, *) {
            guard let request = MKReverseGeocodingRequest(location: location),
                  let item = (try? await request.mapItems)?.first else { return nil }
            return item.placeAddress ?? item.name
        }
        guard let mark = try? await CLGeocoder().reverseGeocodeLocation(location).first else { return nil }
        return [mark.thoroughfare, mark.subThoroughfare, mark.locality].compactMap { $0 }.joined(separator: " ")
            .nilIfEmpty ?? mark.name
    }
}

private extension String {
    var nilIfEmpty: String? { isEmpty ? nil : self }
}

// MARK: - Live suggestions

/// Wraps MKLocalSearchCompleter: set `query`, read `suggestions`
@MainActor
final class PlaceSuggester: NSObject, ObservableObject, MKLocalSearchCompleterDelegate {
    @Published var query = "" {
        didSet { update() }
    }
    @Published private(set) var suggestions: [MKLocalSearchCompletion] = []
    @Published private(set) var failed = false
    private let completer = MKLocalSearchCompleter()

    override init() {
        super.init()
        completer.delegate = self
        completer.resultTypes = [.address, .pointOfInterest]
    }

    func near(_ wgs: CLLocationCoordinate2D?) {
        if let region = PlaceSearch.region(near: wgs, meters: 50_000) { completer.region = region }
    }

    func clear() {
        query = ""
        suggestions = []
    }

    private func update() {
        failed = false
        let text = query.trimmingCharacters(in: .whitespacesAndNewlines)
        if text.isEmpty {
            completer.cancel()
            suggestions = []
        } else {
            completer.queryFragment = text
        }
    }

    nonisolated func completerDidUpdateResults(_ completer: MKLocalSearchCompleter) {
        let results = Array(completer.results.prefix(8))
        Task { @MainActor in
            self.suggestions = results
            self.failed = false
        }
    }

    nonisolated func completer(_ completer: MKLocalSearchCompleter, didFailWithError error: Error) {
        Task { @MainActor in
            self.suggestions = []
            self.failed = true
        }
    }
}

// MARK: - The search field with its suggestion list

/// A search box: suggestions as you type; tapping one resolves it with Apple Maps and
/// hands back a verified place. Return searches the whole text instead.
struct PlaceSearchField: View {
    var prompt: String
    /// Where to look first (WGS-84)
    var near: CLLocationCoordinate2D?
    var autofocus = false
    let onPick: (ResolvedPlace) -> Void

    @StateObject private var suggester = PlaceSuggester()
    @ObservedObject private var lang = LanguageManager.shared
    @FocusState private var focused: Bool
    @State private var resolving = false
    @State private var results: [ResolvedPlace] = []
    @State private var notFound = false

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 8) {
                Image(systemName: "magnifyingglass").foregroundStyle(.secondary)
                TextField(prompt, text: $suggester.query)
                    .font(.scaled(size: 17))
                    .textContentType(.fullStreetAddress)
                    .submitLabel(.search)
                    .focused($focused)
                    .onSubmit { Task { await searchAll() } }
                    .accessibilityIdentifier("places.search.field")
                if resolving {
                    ProgressView()
                } else if !suggester.query.isEmpty {
                    Button {
                        suggester.clear()
                        results = []
                        notFound = false
                    } label: {
                        Image(systemName: "xmark.circle.fill").foregroundStyle(.secondary)
                    }
                    .accessibilityLabel(lang.localized("places.search.clear"))
                }
            }
            .padding(12)
            .background(RoundedRectangle(cornerRadius: 12).fill(Color(.secondarySystemBackground)))

            if notFound {
                Text(lang.localized("places.search.notFound"))
                    .font(.scaled(size: 15))
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.top, 8)
            }
            if !results.isEmpty {
                list(results.map { r in (r.name, r.address, { pick(r) }) })
            } else if !suggester.suggestions.isEmpty {
                list(suggester.suggestions.map { c in (c.title, c.subtitle.isEmpty ? nil : c.subtitle, { Task { await resolve(c) } }) })
            }
        }
        .onAppear {
            suggester.near(near)
            if autofocus { focused = true }
        }
        .onChange(of: suggester.query) { _, _ in
            results = []
            notFound = false
        }
    }

    private func list(_ rows: [(String, String?, () -> Void)]) -> some View {
        VStack(spacing: 0) {
            ForEach(Array(rows.enumerated()), id: \.offset) { _, row in
                Button(action: row.2) {
                    HStack(alignment: .top, spacing: 10) {
                        Image(systemName: "mappin.circle.fill")
                            .font(.system(size: 20))
                            .foregroundStyle(.red)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(row.0).font(.scaled(size: 16, weight: .semibold)).foregroundStyle(Color.appInk)
                            if let sub = row.1 {
                                Text(sub).font(.scaled(size: 14)).foregroundStyle(.secondary)
                            }
                        }
                        Spacer(minLength: 0)
                    }
                    .padding(.vertical, 10)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                Divider()
            }
        }
        .padding(.top, 4)
    }

    private func resolve(_ completion: MKLocalSearchCompletion) async {
        resolving = true
        defer { resolving = false }
        if let place = await PlaceSearch.resolve(completion) {
            pick(place)
        } else {
            notFound = true
        }
    }

    private func searchAll() async {
        resolving = true
        defer { resolving = false }
        results = await PlaceSearch.search(suggester.query, near: near)
        notFound = results.isEmpty
    }

    private func pick(_ place: ResolvedPlace) {
        focused = false
        results = []
        suggester.clear()
        onPick(place)
    }
}
