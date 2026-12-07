import Foundation
import CallKit
import AVFoundation
import UIKit
import Combine

// MARK: - FakeCallService
//
// "虚假来电" — simulates an incoming phone call so the user can safely exit a
// threatening situation.  The caller name, ring delay, and whether a silent SOS
// fires on call-end are all user-configurable and persisted in UserDefaults.
//
// Architecture:
//   User schedules call → delay timer fires → CXProvider reports incoming call
//   (simulator: skip CallKit, play system sound + local notification instead)
//   → user answers → AVAudioPlayer loops a pre-recorded conversation clip
//   → user ends call → optionally triggers SilentAlarmService SOS escalation

// MARK: - Types

enum FakeCallDelay: Int, CaseIterable, Identifiable, Codable {
    case instant  = 0
    case five     = 5
    case fifteen  = 15
    case thirty   = 30
    case sixty    = 60

    var id: Int { rawValue }

    var displayName: String {
        switch self {
        case .instant: return LanguageManager.shared.localized("fake_call_delay_instant")
        case .five:    return LanguageManager.shared.localized("fake_call_delay_5s")
        case .fifteen: return LanguageManager.shared.localized("fake_call_delay_15s")
        case .thirty:  return LanguageManager.shared.localized("fake_call_delay_30s")
        case .sixty:   return LanguageManager.shared.localized("fake_call_delay_60s")
        }
    }

    var timeInterval: TimeInterval { TimeInterval(rawValue) }
}

enum FakeCallState: Equatable {
    case idle
    case scheduled(fireAt: Date)
    case ringing
    case active
    case ended
}

// MARK: - FakeCallService

final class FakeCallService: NSObject, ObservableObject {

    static let shared = FakeCallService()

    // MARK: - Persisted Settings

    // Settings stored in Keychain to prevent discovery via device backup inspection
    @Published var callerName: String = KeychainHelper.shared.read("fc_cn") ?? LanguageManager.shared.localized("fakecall.defaultCaller") {
        didSet { KeychainHelper.shared.save("fc_cn", value: callerName) }
    }

    @Published var selectedDelay: FakeCallDelay = {
        if let raw = KeychainHelper.shared.read("fc_dl"), let val = Int(raw) {
            return FakeCallDelay(rawValue: val) ?? .five
        }
        return .five
    }() {
        didSet { KeychainHelper.shared.save("fc_dl", value: String(selectedDelay.rawValue)) }
    }

    @Published var triggerSilentSOSOnEnd: Bool = KeychainHelper.shared.read("fc_sos") == "1" {
        didSet { KeychainHelper.shared.save("fc_sos", value: triggerSilentSOSOnEnd ? "1" : "0") }
    }

    // MARK: - Runtime State

    @Published var callState: FakeCallState = .idle
    @Published var callDuration: TimeInterval = 0
    /// The app's own full-screen call (RootView draws FakeCallScreen while true).
    /// Used where the system call screen isn't: simulator, mainland China (CallKit
    /// is not allowed there), the demo, or when CallKit refuses the call.
    @Published private(set) var showsInAppScreen = false

    // MARK: - Private

    private var provider: CXProvider?
    private var callController: CXCallController?
    private var activeCallUUID: UUID?
    private var scheduleTimer: Timer?
    private var durationTimer: Timer?
    private var audioPlayer: AVAudioPlayer?
    private var ringTimer: Timer?
    /// Ends a call nobody answers, like a real missed call
    private var missedTimer: Timer?
    private let voice = AVSpeechSynthesizer()
    private var voiceLine = 0
    /// This call is on the system call screen (CallKit), not the app's own
    private var viaCallKit = false

    /// An unanswered fake call stops ringing after this, like a real one. Without it the
    /// app's own call screen stayed up for good and covered everything, the SOS included.
    static let defaultRingTimeout: TimeInterval = 30
    /// Tests shorten it
    var ringTimeout: TimeInterval = FakeCallService.defaultRingTimeout

    /// CallKit may not be used in mainland China (App Store rule); the app's own
    /// call screen is used there instead.
    static var callKitAllowed: Bool {
        #if targetEnvironment(simulator)
        return false
        #else
        return Locale.current.region?.identifier != "CN"
        #endif
    }

    private override init() {
        super.init()
        voice.delegate = self
        setupCallKit()
    }

    // MARK: - CallKit Setup

    private func setupCallKit() {
        guard Self.callKitAllowed else { return }

        let config = CXProviderConfiguration()
        config.supportsVideo        = false
        config.maximumCallGroups    = 1
        config.supportedHandleTypes = [.phoneNumber, .generic]

        // Use the system ringtone so the call feels authentic
        config.ringtoneSound = nil   // nil → default system ringtone

        provider = CXProvider(configuration: config)
        provider?.setDelegate(self, queue: .main)
        callController = CXCallController()
    }

    // MARK: - Public API

    /// Schedule a fake incoming call with the currently configured delay.
    /// Works in the demo too (the app's own call screen; never an SOS there).
    func scheduleCall() {
        cancelScheduledCall()

        let delay = selectedDelay.timeInterval
        let fireAt = Date().addingTimeInterval(delay)
        callState = delay == 0 ? .ringing : .scheduled(fireAt: fireAt)

        if delay == 0 {
            triggerIncomingCall()
        } else {
            scheduleTimer = Timer.scheduledTimer(
                withTimeInterval: delay,
                repeats: false
            ) { [weak self] _ in
                self?.triggerIncomingCall()
            }
        }
    }

    /// Cancel a pending scheduled call before it fires.
    func cancelScheduledCall() {
        scheduleTimer?.invalidate()
        scheduleTimer = nil
        if case .scheduled = callState { callState = .idle }
    }

    /// The scheduled call is still waiting to ring
    var isScheduled: Bool {
        if case .scheduled = callState { return true }
        return false
    }

    /// Programmatically end an active call (e.g. user taps "End Call" in UI).
    func endCall() {
        guard let uuid = activeCallUUID, viaCallKit else {
            tearDownCall(triggeredBySOS: triggerSilentSOSOnEnd && callState == .active)
            return
        }

        let transaction = CXTransaction(action: CXEndCallAction(call: uuid))
        callController?.request(transaction) { [weak self] error in
            if let error {
                #if DEBUG
                print("[FakeCall] CXEndCallAction error: \(error)")
                #endif
                DispatchQueue.main.async {
                    self?.tearDownCall(triggeredBySOS: self?.triggerSilentSOSOnEnd ?? false)
                }
            }
        }
    }

    // MARK: - Internal Trigger

    private func triggerIncomingCall() {
        callState = .ringing
        missedTimer?.invalidate()
        missedTimer = Timer.scheduledTimer(withTimeInterval: ringTimeout, repeats: false) { [weak self] _ in
            self?.endUnanswered()
        }

        if Self.callKitAllowed, provider != nil, !ExploreMode.isActive {
            reportCallKitIncoming()
        } else {
            ringInApp()
        }
    }

    // MARK: - The app's own call screen

    /// Answer on the app's own call screen
    func answerInApp() {
        guard showsInAppScreen, callState == .ringing else { return }
        stopRinging()
        beginActiveCall()
    }

    /// Decline on the app's own call screen (no SOS: the call never started)
    func declineInApp() {
        guard showsInAppScreen else { return }
        tearDownCall(triggeredBySOS: false)
    }

    /// Rang for `ringTimeout` without an answer: a missed call (never an SOS)
    private func endUnanswered() {
        guard callState == .ringing else { return }
        if viaCallKit, let uuid = activeCallUUID {
            provider?.reportCall(with: uuid, endedAt: Date(), reason: .unanswered)
        }
        tearDownCall(triggeredBySOS: false)
    }

    /// An SOS is being sent: the app's own call screen (and a call still waiting to
    /// ring) gets out of the way — it sat above the SOS countdown and screen. The SOS
    /// goes out anyway, so this never adds one. The system call screen (CallKit) is
    /// not over the app and is left alone.
    func yieldToSOS() {
        if showsInAppScreen {
            tearDownCall(triggeredBySOS: false)
        } else if isScheduled, !viaCallKit {
            cancelScheduledCall()
        }
    }

    // MARK: - CallKit Incoming Report

    private func reportCallKitIncoming() {
        let uuid = UUID()
        activeCallUUID = uuid

        let update = CXCallUpdate()
        update.remoteHandle       = CXHandle(type: .generic, value: callerName)
        update.localizedCallerName = callerName
        update.hasVideo            = false
        update.supportsHolding     = false
        update.supportsGrouping    = false
        update.supportsUngrouping  = false

        viaCallKit = true
        provider?.reportNewIncomingCall(with: uuid, update: update) { [weak self] error in
            if let error {
                #if DEBUG
                print("[FakeCall] reportNewIncomingCall error: \(error)")
                #endif
                // CallKit refused (Do Not Disturb, region…): ring on the app's own screen
                DispatchQueue.main.async {
                    self?.viaCallKit = false
                    self?.activeCallUUID = nil
                    self?.ringInApp()
                }
            }
        }
    }

    // MARK: - Ringing on the app's own screen

    private func ringInApp() {
        viaCallKit = false
        callState = .ringing
        showsInAppScreen = true

        // Ring and vibrate until answered or declined (system sounds follow the
        // silent switch, like a real ringer)
        ringOnce()
        ringTimer?.invalidate()
        ringTimer = Timer.scheduledTimer(withTimeInterval: 2.5, repeats: true) { [weak self] _ in
            self?.ringOnce()
        }

        // Not in front (locked, another app): a notification brings the person back
        if UIApplication.shared.applicationState != .active {
            let content = UNMutableNotificationContent()
            content.title = callerName
            content.body  = LanguageManager.shared.localized("fake_call_incoming_body")
            content.sound = .defaultRingtone
            content.categoryIdentifier = "FAKE_CALL_INCOMING"
            content.interruptionLevel = .timeSensitive
            UNUserNotificationCenter.current().add(UNNotificationRequest(
                identifier: "\(Self.notificationPrefix)\(Int(Date().timeIntervalSince1970))", content: content, trigger: nil))
        }
    }

    /// The "incoming call" notification(s) of the app's own screen: gone with the call
    private func removeCallNotifications() {
        let center = UNUserNotificationCenter.current()
        center.getDeliveredNotifications { delivered in
            let ids = delivered.map(\.request.identifier).filter { $0.hasPrefix(Self.notificationPrefix) }
            if !ids.isEmpty { center.removeDeliveredNotifications(withIdentifiers: ids) }
        }
    }

    static let notificationPrefix = "fakeCall_"

    private func ringOnce() {
        AudioServicesPlaySystemSound(kSystemSoundID_Vibrate)
        AudioServicesPlaySystemSound(1151)   // a phone-like tone
    }

    private func stopRinging() {
        ringTimer?.invalidate()
        ringTimer = nil
    }

    // MARK: - Active Call (audio playback)

    private func beginActiveCall() {
        missedTimer?.invalidate()
        missedTimer = nil
        callState = .active
        callDuration = 0
        startDurationTimer()
        // On the system call screen, audio starts in provider(_:didActivate:)
        if !viaCallKit { startConversationAudio() }
    }

    private func startDurationTimer() {
        durationTimer?.invalidate()
        durationTimer = Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { [weak self] _ in
            self?.callDuration += 1
        }
    }

    private func startConversationAudio() {
        // The app bundle should include "fake_call_audio.m4a" — a ~60-second
        // ambient conversation clip.  We loop it for the duration of the call.
        // If the file is absent (e.g. during unit tests) we degrade gracefully.
        //
        // Activating the audio session blocks (it waits for the audio server), so it
        // runs on its own queue, never the main thread; playback starts once it's done
        // — if this call is still on.
        audioGeneration += 1
        let generation = audioGeneration
        let viaCallKit = self.viaCallKit
        let activate = Self.activateAudioSession
        Self.audioSessionQueue.async {
            activate(viaCallKit)
            DispatchQueue.main.async { [weak self] in
                guard let self, self.audioGeneration == generation, self.callState == .active else { return }
                self.startPlayback()
            }
        }
    }

    private func startPlayback() {
        // No recorded clip in the bundle: the caller speaks (text-to-speech, in the
        // app's language), with pauses for the person to answer
        guard let url = Bundle.main.url(forResource: "fake_call_audio", withExtension: "m4a") else {
            voiceLine = 0
            speakNextLine()
            return
        }

        do {
            audioPlayer = try AVAudioPlayer(contentsOf: url)
            audioPlayer?.numberOfLoops = -1   // loop indefinitely
            audioPlayer?.volume        = 0.75
            audioPlayer?.play()
        } catch {
            #if DEBUG
            print("[FakeCall] AVAudioPlayer init error: \(error)")
            #endif
        }
    }

    /// Serial: activation and deactivation keep their order, off the main thread
    static let audioSessionQueue = DispatchQueue(label: "com.shoudeng.fakecall.audiosession", qos: .userInitiated)
    /// Bumped by every start and tear-down: a late activation doesn't start audio
    /// for a call that has already ended
    private var audioGeneration = 0

    /// Runs on `audioSessionQueue` (tests replace it to check the thread)
    static var activateAudioSession: (_ viaCallKit: Bool) -> Void = { viaCallKit in
        let session = AVAudioSession.sharedInstance()
        do {
            if viaCallKit {
                // CallKit activates the session itself (provider(_:didActivate:))
                try session.setCategory(.playAndRecord,
                                        mode: .voiceChat,
                                        options: [.defaultToSpeaker, .allowBluetoothHFP])
            } else {
                // The app's own screen: play only (no microphone prompt)
                try session.setCategory(.playback, mode: .spokenAudio, options: [.duckOthers])
                try session.setActive(true)
            }
        } catch {
            #if DEBUG
            print("[FakeCall] AVAudioSession error: \(error)")
            #endif
        }
    }

    /// Runs on `audioSessionQueue`
    static var deactivateAudioSessionWork: () -> Void = {
        do {
            try AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        } catch {
            #if DEBUG
            print("[FakeCall] AVAudioSession deactivate error: \(error)")
            #endif
        }
    }

    // MARK: - Tear Down

    private func tearDownCall(triggeredBySOS: Bool) {
        audioPlayer?.stop()
        audioPlayer = nil
        voice.stopSpeaking(at: .immediate)
        stopRinging()
        missedTimer?.invalidate()
        missedTimer = nil
        removeCallNotifications()
        showsInAppScreen = false
        viaCallKit = false

        durationTimer?.invalidate()
        durationTimer = nil

        scheduleTimer?.invalidate()
        scheduleTimer = nil

        activeCallUUID = nil
        callDuration   = 0
        callState      = .ended

        deactivateAudioSession()

        // Reset to idle after a brief pause so the UI can show "ended" state
        // (only if no new call started meanwhile — it was reset to idle while ringing)
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) { [weak self] in
            if self?.callState == .ended { self?.callState = .idle }
        }

        // Never from the demo: it must not reach anyone
        if triggeredBySOS, !ExploreMode.isActive {
            fireSilentSOS()
        }
    }

    private func deactivateAudioSession() {
        audioGeneration += 1
        let deactivate = Self.deactivateAudioSessionWork
        Self.audioSessionQueue.async { deactivate() }
    }

    // MARK: - Silent SOS Escalation

    /// Set by AppCoordinator: raises a real (silent) SOS.
    var onTriggerSOS: ((SOSTriggerMethod) -> Void)?

    private func fireSilentSOS() {
        // A real SOS through the coordinator — silent like the duress code (no
        // sound, no lock-screen change). This used to only post a local
        // notification, so "auto-SOS" never reached anyone.
        Task { @MainActor in
            self.onTriggerSOS?(.duressPassword)
        }
    }

    // MARK: - The caller's voice

    static let voiceLineKeys = ["fakecall.voice.1", "fakecall.voice.2", "fakecall.voice.3", "fakecall.voice.4"]

    static var voiceLanguage: String {
        switch LanguageManager.shared.current {
        case .english: return "en-US"
        case .chinese: return "zh-CN"
        case .traditionalChinese:
            let region = Locale.current.region?.identifier
            return region == "HK" || region == "MO" ? "zh-HK" : "zh-TW"
        case .french: return "fr-FR"
        case .japanese: return "ja-JP"
        }
    }

    private func speakNextLine() {
        guard callState == .active else { return }
        let key = Self.voiceLineKeys[voiceLine % Self.voiceLineKeys.count]
        voiceLine += 1
        let line = AVSpeechUtterance(string: LanguageManager.shared.localized(key))
        line.voice = AVSpeechSynthesisVoice(language: Self.voiceLanguage)
        line.rate = AVSpeechUtteranceDefaultSpeechRate * 0.95
        // Room for the person to "answer"; a longer gap before it starts over
        line.postUtteranceDelay = voiceLine % Self.voiceLineKeys.count == 0 ? 8 : 3.5
        voice.speak(line)
    }

    // MARK: - Notification Category

    static func registerNotificationCategory() {
        let answerAction = UNNotificationAction(
            identifier: "FAKE_CALL_ANSWER",
            title: LanguageManager.shared.localized("fake_call_answer"),
            options: [.foreground]
        )
        let declineAction = UNNotificationAction(
            identifier: "FAKE_CALL_DECLINE",
            title: LanguageManager.shared.localized("fake_call_decline"),
            options: [.destructive]
        )
        _ = (answerAction, declineAction)
        PushService.registerAllCategories()
    }

    static func notificationCategories() -> Set<UNNotificationCategory> {
        let answerAction = UNNotificationAction(
            identifier: "FAKE_CALL_ANSWER",
            title: LanguageManager.shared.localized("fake_call_answer"),
            options: [.foreground]
        )
        let declineAction = UNNotificationAction(
            identifier: "FAKE_CALL_DECLINE",
            title: LanguageManager.shared.localized("fake_call_decline"),
            options: [.destructive]
        )
        return [UNNotificationCategory(
            identifier: "FAKE_CALL_INCOMING",
            actions: [answerAction, declineAction],
            intentIdentifiers: [],
            options: [.customDismissAction]
        )]
    }
}

// MARK: - CXProviderDelegate

extension FakeCallService: CXProviderDelegate {

    func providerDidReset(_ provider: CXProvider) {
        tearDownCall(triggeredBySOS: false)
    }

    /// User answered the call from the CallKit UI (lock screen / native sheet).
    func provider(_ provider: CXProvider, perform action: CXAnswerCallAction) {
        beginActiveCall()
        action.fulfill()
    }

    /// User ended the call from the CallKit UI.
    func provider(_ provider: CXProvider, perform action: CXEndCallAction) {
        let shouldSOS = triggerSilentSOSOnEnd && callState == .active
        tearDownCall(triggeredBySOS: shouldSOS)
        action.fulfill()
    }

    func provider(_ provider: CXProvider, didActivate audioSession: AVAudioSession) {
        // CallKit has activated our audio session — start playback now.
        startConversationAudio()
    }

    func provider(_ provider: CXProvider, didDeactivate audioSession: AVAudioSession) {
        audioPlayer?.stop()
        audioPlayer = nil
        deactivateAudioSession()
    }

    func provider(_ provider: CXProvider, perform action: CXSetMutedCallAction) {
        audioPlayer?.volume = action.isMuted ? 0 : 0.75
        action.fulfill()
    }
}

extension FakeCallService: AVSpeechSynthesizerDelegate {
    func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
        DispatchQueue.main.async { [weak self] in self?.speakNextLine() }
    }
}
