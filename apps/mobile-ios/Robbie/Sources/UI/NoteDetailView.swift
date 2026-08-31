import AVFoundation
import SwiftUI
import RobbieKit

/**
 One note, with its transcript.

 The transcript is the note. The recording is kept so a disputed word can be checked against
 what was actually said — which is why playback is here and not a separate screen.

 Speakers are `speaker_1`, `speaker_2` and deliberately anonymous: diarization establishes that
 two voices differ, never whose they are (ADR 0018). Nothing on this screen invites anyone to
 write a name over one, because the server has nowhere to put it.
 */
struct NoteDetailView: View {
    let detail: AudioEvidenceDetail

    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var player: AVAudioPlayer?
    @State private var loadingAudio = false

    var body: some View {
        NavigationStack {
            List {
                Section {
                    LabeledContent("State", value: Vocabulary.label(forIngestState: detail.ingestState))
                    if let duration = detail.durationMs {
                        LabeledContent("Length", value: Vocabulary.duration(milliseconds: duration))
                    }
                    if let language = detail.language {
                        LabeledContent("Language", value: language)
                    }
                    if let speakers = detail.speakerCount {
                        LabeledContent("Voices", value: "\(speakers)")
                    }
                    if let confidence = detail.transcriptConfidence {
                        // The model's own confidence, never the server's judgement (§11.3).
                        LabeledContent("Model confidence", value: String(format: "%.0f%%", confidence * 100))
                    }
                }

                Section {
                    Button {
                        Task { await togglePlayback() }
                    } label: {
                        Label(
                            player?.isPlaying == true ? "Pause" : "Play the recording",
                            systemImage: player?.isPlaying == true ? "pause.circle" : "play.circle"
                        )
                    }
                    .disabled(loadingAudio)
                }

                if let error = detail.ingestError {
                    Section("What went wrong") {
                        Text(error).foregroundStyle(.red)
                    }
                }

                if detail.transcript.isEmpty {
                    Section {
                        Text(Vocabulary.isTranscribing(detail.ingestState)
                             ? "Waiting for a worker to transcribe this. The recording is already saved."
                             : "No transcript.")
                            .foregroundStyle(.secondary)
                    }
                } else {
                    Section("Transcript") {
                        ForEach(detail.transcript) { segment in
                            SegmentRow(segment: segment, onSeek: seek)
                        }
                    }
                }
            }
            .navigationTitle(detail.title ?? "Voice note")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Done") { dismiss() }
                }
            }
            .onDisappear { player?.stop() }
        }
    }

    private func togglePlayback() async {
        if let player, player.isPlaying {
            player.pause()
            return
        }
        if let player {
            player.play()
            return
        }

        loadingAudio = true
        defer { loadingAudio = false }
        guard let data = await model.audio(for: detail.id) else { return }
        try? AVAudioSession.sharedInstance().setCategory(.playback, mode: .spokenAudio)
        try? AVAudioSession.sharedInstance().setActive(true)
        player = try? AVAudioPlayer(data: data)
        player?.play()
    }

    /// Tapping a line plays from where it was said. The segment timings are what make this free.
    private func seek(toMilliseconds milliseconds: Int) {
        guard let player else { return }
        player.currentTime = Double(milliseconds) / 1000
        player.play()
    }
}

private struct SegmentRow: View {
    let segment: TranscriptSegment
    let onSeek: (Int) -> Void

    var body: some View {
        Button {
            if let start = segment.startMs { onSeek(start) }
        } label: {
            VStack(alignment: .leading, spacing: 4) {
                if segment.speaker != nil || segment.startMs != nil {
                    HStack(spacing: 8) {
                        if let speaker = segment.speaker {
                            Text(Vocabulary.label(forSpeaker: speaker))
                                .font(.caption.weight(.medium))
                        }
                        if let stamp = Vocabulary.timestamp(milliseconds: segment.startMs) {
                            Text(stamp).font(.caption.monospacedDigit())
                        }
                    }
                    .foregroundStyle(.secondary)
                }
                Text(segment.content)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .buttonStyle(.plain)
        .disabled(segment.startMs == nil)
    }
}
