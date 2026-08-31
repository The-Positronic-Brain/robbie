import AVFoundation
import Foundation
import Observation

/**
 Recording (spec §2.3, ADR 0010 criterion 2).

 An observable object rather than a service, because iOS has no equivalent of Android's
 foreground service and does not need one: the `audio` background mode plus an active
 `AVAudioSession` keeps `AVAudioRecorder` running when the screen locks and when the app is
 backgrounded. That is the same property the Android client needs a typed foreground service and
 a notification to obtain.

 What iOS does have that Android does not is an interruption that can arrive at any moment. A
 phone call, a timer, Siri — the session is taken away, and a recorder that ignores it produces a
 file that ends where the interruption began without anyone being told. So interruptions are
 handled here and surfaced, rather than being allowed to look like a short recording.
 */
@Observable
@MainActor
final class Recorder: NSObject {

    struct Recording {
        let url: URL
        let mediaType: String
        let durationMs: Int64
    }

    private(set) var isRecording = false
    private(set) var elapsed: TimeInterval = 0
    /// 0…1, for the meter. Loudness, not content — nothing here inspects what was said.
    private(set) var level: Double = 0
    private(set) var problem: String?

    private var recorder: AVAudioRecorder?
    private var startedAt: Date?
    private var ticker: Timer?

    /**
     AAC in an MP4 container, 16 kHz mono at 24 kbps.

     The Android client records OGG/Opus, which is smaller for the same intelligibility. iOS
     cannot encode Opus outside a CAF container, and CAF is the more obscure thing to hand a
     transcoder. AAC is what the platform does natively and what ffmpeg has decoded forever, so
     the wire carries `audio/mp4` from an iPhone and `audio/ogg` from an Android — which is why
     `media_type` is declared per upload rather than assumed by the server.

     16 kHz because that is what faster-whisper resamples to anyway (ADR 0018); recording at 44.1
     and downsampling on a server spends the phone's battery and the person's data on samples
     that get thrown away.
     */
    private static let settings: [String: Any] = [
        AVFormatIDKey: Int(kAudioFormatMPEG4AAC),
        AVSampleRateKey: 16_000.0,
        AVNumberOfChannelsKey: 1,
        AVEncoderBitRateKey: 24_000,
        AVEncoderAudioQualityKey: AVAudioQuality.medium.rawValue,
    ]

    static let fileExtension = "m4a"
    static let mediaType = "audio/mp4"

    override init() {
        super.init()
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(handleInterruption(_:)),
            name: AVAudioSession.interruptionNotification,
            object: AVAudioSession.sharedInstance()
        )
    }

    func requestPermission() async -> Bool {
        await withCheckedContinuation { continuation in
            AVAudioApplication.requestRecordPermission { granted in
                continuation.resume(returning: granted)
            }
        }
    }

    func start(writingTo url: URL) {
        guard !isRecording else { return }
        problem = nil

        do {
            let session = AVAudioSession.sharedInstance()
            // `.spokenAudio` tells the system this is speech, which is what makes Bluetooth
            // headsets pick the right profile and what keeps other audio ducked rather than stopped.
            try session.setCategory(.playAndRecord, mode: .spokenAudio, options: [.defaultToSpeaker, .allowBluetooth])
            try session.setActive(true)

            let recorder = try AVAudioRecorder(url: url, settings: Recorder.settings)
            recorder.delegate = self
            recorder.isMeteringEnabled = true
            guard recorder.record() else {
                problem = "The microphone could not be started."
                return
            }
            self.recorder = recorder
            startedAt = Date()
            isRecording = true
            elapsed = 0
            startTicking()
        } catch {
            problem = error.localizedDescription
        }
    }

    /**
     Stop, and hand back what was recorded.

     Returns nil when there is nothing worth keeping. A recorder that never received audio
     produces a container with no samples, and a zero-length note that fails somewhere later is
     worse than one that was never made.
     */
    @discardableResult
    func stop() -> Recording? {
        guard let recorder, isRecording else { return nil }

        let url = recorder.url
        let duration = recorder.currentTime
        recorder.stop()
        stopTicking()
        self.recorder = nil
        isRecording = false
        level = 0

        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)

        let attributes = try? FileManager.default.attributesOfItem(atPath: url.path)
        let size = (attributes?[.size] as? Int) ?? 0
        guard size > 0, duration > 0.3 else {
            try? FileManager.default.removeItem(at: url)
            return nil
        }
        return Recording(url: url, mediaType: Recorder.mediaType, durationMs: Int64(duration * 1000))
    }

    // MARK: - Interruptions

    /**
     A call arrives mid-sentence.

     iOS stops the recorder and there is no resuming into the same file, so the honest move is to
     keep what was said up to that point and tell the person the recording ended. Silently
     restarting into a second file would split one thought into two notes; silently doing nothing
     would leave a stopped recorder looking like it was still running.
     */
    @objc private nonisolated func handleInterruption(_ notification: Notification) {
        guard let raw = notification.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
              AVAudioSession.InterruptionType(rawValue: raw) == .began
        else { return }

        Task { @MainActor in
            guard self.isRecording else { return }
            self.interrupted = self.stop()
            self.problem = "Something else needed the microphone, so the recording stopped there."
        }
    }

    /// Set when an interruption ended a recording; the model picks it up and queues it.
    var interrupted: Recording?

    // MARK: - Meter

    private func startTicking() {
        ticker = Timer.scheduledTimer(withTimeInterval: 0.1, repeats: true) { [weak self] _ in
            Task { @MainActor in self?.tick() }
        }
    }

    private func stopTicking() {
        ticker?.invalidate()
        ticker = nil
    }

    private func tick() {
        guard let recorder, isRecording else { return }
        recorder.updateMeters()
        elapsed = recorder.currentTime
        // Decibels, full scale, so -60 is near silence and 0 is clipping. Mapped to 0…1 on that
        // range because a linear reading of dB looks like nothing is happening.
        let decibels = Double(recorder.averagePower(forChannel: 0))
        level = max(0, min(1, (decibels + 60) / 60))
    }
}

extension Recorder: AVAudioRecorderDelegate {
    nonisolated func audioRecorderEncodeErrorDidOccur(_ recorder: AVAudioRecorder, error: Error?) {
        Task { @MainActor in
            self.problem = error?.localizedDescription ?? "The recording could not be encoded."
            self.stop()
        }
    }
}
