import Foundation
import AVFoundation
import UIKit

// MARK: - Audio Session Coordinator
//
// Manages shared microphone access between DistressDetectionService
// and VoiceCommandService. Only one can use the mic at a time.
//
// They listen while the app is in the foreground only (as before the app had the
// `audio` background mode): in the background they stop, unless an emergency
// recording is running — UIBackgroundModes audio is there for the recording. They
// also pause while a recording is played back (.playback cuts the microphone off).

final class AudioSessionCoordinator: ObservableObject {

    enum ActiveService: String {
        case none
        case distressDetection
        case voiceCommand
    }

    /// Why the listeners are paused (any one pauses them)
    enum Suspension: Hashable {
        case background
        case playback
    }

    @Published private(set) var activeService: ActiveService = .none
    @Published private(set) var suspensions: Set<Suspension> = []

    weak var distressService: DistressDetectionService?
    weak var voiceService: VoiceCommandService?

    /// True while something keeps the app running in the background on purpose (an
    /// emergency recording): the listeners may go on then. Set by EmergencyRecordingService.
    var keepListeningInBackground: () -> Bool = { false }

    /// The app is in the background now (launched there by location, a push or a
    /// background task: no didEnterBackground comes then)
    var isAppInBackground: () -> Bool = {
        Thread.isMainThread && UIApplication.shared.applicationState == .background
    }

    /// Voice SOS or distress detection is switched on (paused or not)
    var isListeningWanted: Bool { voiceCommandEnabled || distressDetectionEnabled }

    private var observers: [NSObjectProtocol] = []

    init(notificationCenter: NotificationCenter = .default) {
        observers.append(notificationCenter.addObserver(
            forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main
        ) { [weak self] _ in
            self?.appDidEnterBackground()
        })
        observers.append(notificationCenter.addObserver(
            forName: UIApplication.willEnterForegroundNotification, object: nil, queue: .main
        ) { [weak self] _ in
            self?.resume(.background)
        })
    }

    deinit {
        observers.forEach(NotificationCenter.default.removeObserver)
    }

    func appDidEnterBackground() {
        guard !keepListeningInBackground() else { return }
        suspend(.background)
    }

    func suspend(_ reason: Suspension) {
        guard !suspensions.contains(reason) else { return }
        suspensions.insert(reason)
        reconcile()
    }

    func resume(_ reason: Suspension) {
        guard suspensions.contains(reason) else { return }
        suspensions.remove(reason)
        reconcile()
    }

    // User preferences
    @Published var distressDetectionEnabled: Bool = false {
        didSet { reconcile() }
    }

    @Published var voiceCommandEnabled: Bool = false {
        didSet { reconcile() }
    }

    func reconcile() {
        if isListeningWanted, !suspensions.contains(.background), isAppInBackground(), !keepListeningInBackground() {
            suspensions.insert(.background)
        }
        if !suspensions.isEmpty {
            voiceService?.stop()
            distressService?.stop()
            activeService = .none
            return
        }
        // Priority: voice command > distress detection (voice needs cleaner audio)
        if voiceCommandEnabled {
            distressService?.stop()
            voiceService?.start()
            activeService = .voiceCommand
        } else if distressDetectionEnabled {
            voiceService?.stop()
            distressService?.start()
            activeService = .distressDetection
        } else {
            voiceService?.stop()
            distressService?.stop()
            activeService = .none
        }
    }

    func stopAll() {
        voiceService?.stop()
        distressService?.stop()
        activeService = .none
    }
}
