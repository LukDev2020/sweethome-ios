# App Review notes — emergency recording (background audio, lock-screen camera)

Paste the "Notes for the reviewer" block into App Store Connect › App Review
Information › Notes, and adjust it if the build changes. The rest of this file is
for us: what each capability is used for, and where in the code.

## Notes for the reviewer

> **Emergency recording (audio and video).** Beaconify lets a person who feels unsafe
> record what is happening around them, encrypted on the phone and uploaded so they
> and the family members they choose can play it back. It is off until the person
> turns it on and agrees to a consent screen (Settings › Emergency recording).
>
> **Why the `audio` background mode.** An emergency recording keeps running when
> the screen locks or the person switches apps. It is the only time Beaconify keeps
> the microphone on in the background, and iOS shows the orange microphone indicator
> and the red status-bar pill for the whole recording. The hands-free voice SOS and
> distress-sound listeners (both opt-in) stop as soon as the app goes to the
> background, unless an emergency recording is running at that moment. Nothing
> plays audio in the background.
>
> **Lock-screen camera (LockedCameraCapture, iOS 18+).** The "Emergency video"
> control (Control Center / lock screen) opens a capture screen over the lock screen
> without unlocking. It only records video into the extension's own session folder.
> It shows no account data, contacts, map or earlier recordings. The clips are
> imported, encrypted and uploaded the next time the person opens Beaconify.
>
> **How to try it.**
> 1. Sign in with the demo account from App Review Information, open Settings › Emergency recording, and
>    turn it on. Agree to the consent screen and allow the microphone (and the
>    camera for video).
> 2. Audio: tap Record, lock the phone, wait 20 s, unlock, and tap Stop. The
>    recording shows in the list and plays back.
> 3. Lock-screen video (iOS 18+): add the "Emergency video" control to Control
>    Center (Settings › Lock screen card › Video). Lock the phone, open Control
>    Center, tap the control, record for 10 s, and stop. Unlock and open Beaconify:
>    the clip is imported and shows in the list.
>
> Background modes `fetch` / `processing` only upload recordings that were still
> waiting when the app left the screen.

## What each capability is for

| Capability | Used for | Code |
|---|---|---|
| `UIBackgroundModes: audio` | An emergency recording keeps running with the screen locked. The voice-SOS / distress listeners never keep it alive on their own (`AudioSessionCoordinator` suspends them on entering the background unless `keepListeningInBackground` — a running recording — says otherwise). | `ShouDeng/Services/Audio/AudioSessionCoordinator.swift`, `EmergencyRecordingService.swift` |
| `UIBackgroundModes: processing`, `fetch` + `BGTaskSchedulerPermittedIdentifiers` `com.shoudeng.recording.upload`, `com.shoudeng.recording.upload.refresh` | Upload sealed chunks still queued when the app left the screen (BGProcessingTask with network required, BGAppRefreshTask as the fallback). | `EmergencyRecordingService.registerBackgroundUpload` / `runBackgroundUpload` |
| LockedCameraCapture extension `ShouDengCapture` (iOS 18+, weak-linked) | Video from the lock screen, into the extension's session folder only; imported on the next app launch. | `ShouDengCapture/`, `Shared/EmergencyVideoCaptureIntent.swift`, `LockedVideoImporter` |
| `NSMicrophoneUsageDescription`, `NSCameraUsageDescription` | Asked when the person agrees to the consent, adds the Record / Video button to the lock-screen card, or turns on auto-record with SOS — never first from the lock screen. | `EmergencyRecordingService.requestCaptureAccess` |

## Things a reviewer might ask

- **"It records without the app open."** Only the lock-screen Record button,
  the Control, or the person's SOS (with auto-record on) start it. Each one is the
  person's own action, after consent. If the consent or the microphone permission
  is missing, nothing records: the card says "Finish setup in Beaconify" and the
  Shortcut / Control shows the same error.
- **"Auto-record with SOS didn't record."** iOS doesn't allow starting the
  microphone from the background. An SOS raised while the app isn't on screen
  (for example from a Shortcut or the Action button) can't start a recording. In
  that case the SOS card offers a Record button, and the app shows a one-line note
  the next time it opens. The setting's subtitle says this.
- **Deleting.** The owner deletes a recording with Face ID / the passcode (or a
  typed word on a phone without a passcode). Deletion is refused while an SOS is
  still on. The guardians who could play it are told, and the server erases it 24 h
  later.
- **Who can play it.** The owner, plus the guardians the owner allowed to hear
  emergency audio. Each guardian playback is logged, and the owner sees "played by
  Sarah, 2 times".
