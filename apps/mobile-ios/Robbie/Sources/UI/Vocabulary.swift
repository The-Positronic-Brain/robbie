import Foundation
import RobbieKit

/**
 What the states are called.

 Taken verbatim from `STATE_LABEL` in `packages/ui/src/views/VoiceNotes.tsx`, because a person
 who records on their phone and reads on the web is looking at one note in two places, and it
 should not change its mind about what is happening to it depending on which screen is open.
 ADR 0017 names this as the drift that nothing prevents structurally; copying the words in one
 place, with a comment saying where they came from, is the mitigation.
 */
enum Vocabulary {

    static func label(forIngestState state: String) -> String {
        switch state {
        case "received": return "Receiving"
        case "stored": return "Saved — waiting to transcribe"
        case "parsed": return "Transcribing"
        case "segmented", "indexed", "available": return "Transcribed"
        case "failed": return "Transcription failed"
        default: return state
        }
    }

    static func isTranscribing(_ state: String) -> Bool {
        state == "parsed" || state == "stored"
    }

    static func label(for note: OutboxNote) -> String {
        switch note.state {
        case .pending: return "Waiting to send"
        case .sending: return "Sending"
        case .sent: return "Sent"
        case .refused: return "Not accepted"
        }
    }

    /// `speaker_1` reads badly on a phone; "Speaker 1" is the same anonymity, legibly.
    static func label(forSpeaker speaker: String) -> String {
        guard let number = speaker.split(separator: "_").last, !number.isEmpty else { return speaker }
        return "Speaker \(number)"
    }

    static func duration(milliseconds: Int64) -> String {
        let total = Int(milliseconds / 1000)
        return String(format: "%d:%02d", total / 60, total % 60)
    }

    static func duration(seconds: TimeInterval) -> String {
        let total = Int(seconds)
        return String(format: "%d:%02d", total / 60, total % 60)
    }

    static func timestamp(milliseconds: Int?) -> String? {
        guard let milliseconds else { return nil }
        return duration(milliseconds: Int64(milliseconds))
    }

    static func size(bytes: Int64) -> String {
        if bytes < 1_000 { return "\(bytes) B" }
        if bytes < 1_000_000 { return String(format: "%.1f KB", Double(bytes) / 1_000) }
        return String(format: "%.1f MB", Double(bytes) / 1_000_000)
    }
}
