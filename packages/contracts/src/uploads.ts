import { Type, type Static } from '@sinclair/typebox';
import { CaptureKind, IngestState } from './capture.js';
import { Sensitivity, Sha256, Timestamp, Uuid } from './primitives.js';

/**
 * Spec §17.2 — resumable uploads, and the evidence they become.
 *
 * The shape is a declaration followed by bytes: `POST /v1/uploads` says how much is coming and
 * what its digest will be, `PATCH /v1/uploads/{id}` appends at an explicit offset, and the
 * session completes into evidence when the declared size is reached.
 *
 * Explicit offsets are the whole point. §17.3 requires a client that lost the network to
 * resume rather than restart, which means asking how far it got and continuing — and it means
 * a re-sent chunk must land in the same place twice rather than append twice (§10.4).
 */

export const CreateUploadBody = Type.Object({
  /** Spec §3.5 — exactly one space. There is no "current" space server-side. */
  space_id: Uuid,
  kind: CaptureKind,
  /** As recorded, not as stored. `audio/webm;codecs=opus` from a browser, `audio/mp4` from iOS. */
  media_type: Type.String({ maxLength: 255 }),
  byte_size: Type.Integer({ minimum: 1 }),
  /**
   * SHA-256 of the whole file, if the client can compute it before sending. Optional because a
   * recorder that streams cannot; supplied, it turns a truncated upload into an error at
   * completion rather than a corrupt object discovered later.
   */
  content_hash: Type.Optional(Sha256),
  title: Type.Optional(Type.String({ maxLength: 500 })),
  /**
   * How long the recording is, as the recorder measured it.
   *
   * Optional, and worth sending: without it a note has no length until a transcript supplies
   * one, so it reads "0:00" while it waits — and reads "0:00" forever if transcription is off
   * or fails. Every client already measures this to stop its own timer; it was simply never
   * carried. A transcript's own duration overwrites it later, being the more accurate of the two.
   */
  duration_ms: Type.Optional(Type.Integer({ minimum: 0 })),
  sensitivity: Type.Optional(Sensitivity),
  /** Link the finished note to this mission, which must be in the same space (ADR 0027). */
  mission_id: Type.Optional(Uuid),
  /** ISO 639-1 hint for transcription. Omit to let the model detect it. */
  language: Type.Optional(Type.String({ maxLength: 8 })),
  /**
   * Ask for speaker labels. Off by default because it roughly doubles the work, and most voice
   * notes are one person talking for ten seconds (ADR 0018).
   */
  diarize: Type.Optional(Type.Boolean()),
  max_speakers: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 })),
  occurred_at: Type.Optional(Timestamp),
});
export type CreateUploadBody = Static<typeof CreateUploadBody>;

export const UploadSession = Type.Object({
  upload_id: Uuid,
  space_id: Uuid,
  status: Type.Union([
    Type.Literal('open'),
    Type.Literal('completed'),
    Type.Literal('aborted'),
    Type.Literal('expired'),
  ]),
  byte_size: Type.Integer(),
  /** Where to continue from. A resuming client sends its next chunk at exactly this offset. */
  received_bytes: Type.Integer(),
  /** Largest body `PATCH /v1/uploads/{id}` will accept, so a client can size its chunks. */
  max_chunk_bytes: Type.Integer(),
  expires_at: Timestamp,
  /** Present once the session completes. */
  evidence_id: Type.Optional(Uuid),
  ingest_state: Type.Optional(IngestState),
});
export type UploadSession = Static<typeof UploadSession>;

/**
 * One line of a transcript: what was said, when, and by which voice.
 *
 * `speaker` is `speaker_1`, `speaker_2`, … numbered by first appearance, and deliberately
 * anonymous — diarization establishes that two voices differ, not whose they are (ADR 0018).
 */
export const TranscriptSegment = Type.Object({
  id: Uuid,
  ordinal: Type.Integer(),
  content: Type.String(),
  start_ms: Type.Union([Type.Integer(), Type.Null()]),
  end_ms: Type.Union([Type.Integer(), Type.Null()]),
  speaker: Type.Union([Type.String(), Type.Null()]),
  /**
   * What the model produced, when a person has since corrected this line. Null means the text
   * above is still the machine's own.
   *
   * Sent rather than kept server-side because a reader deciding whether to trust a transcript
   * needs to see which lines a person touched — a correction is a human judgement about what
   * was said, and presenting it as if the model got it right the first time hides that.
   */
  original_content: Type.Union([Type.String(), Type.Null()]),
  original_speaker: Type.Union([Type.String(), Type.Null()]),
  edited_at: Type.Union([Timestamp, Type.Null()]),
});
export type TranscriptSegment = Static<typeof TranscriptSegment>;

/** A voice note, as the interfaces show it. */
export const AudioEvidence = Type.Object({
  id: Uuid,
  space_id: Uuid,
  title: Type.Union([Type.String(), Type.Null()]),
  /**
   * True when `title` is one the system derived because the note has none of its own. A person's
   * title always wins; a client may show a derived one differently (for example in italics).
   */
  title_is_auto: Type.Optional(Type.Boolean()),
  media_type: Type.Union([Type.String(), Type.Null()]),
  byte_size: Type.Union([Type.Integer(), Type.Null()]),
  ingest_state: IngestState,
  /** Set when transcription failed. The note is still playable; only the text is missing. */
  ingest_error: Type.Union([Type.String(), Type.Null()]),
  duration_ms: Type.Union([Type.Integer(), Type.Null()]),
  language: Type.Union([Type.String(), Type.Null()]),
  speaker_count: Type.Union([Type.Integer(), Type.Null()]),
  /** The model's own confidence, never the server's judgement (§11.3). */
  transcript_confidence: Type.Union([Type.Number(), Type.Null()]),
  /** When a person last corrected this transcript, if anyone has. */
  transcript_edited_at: Type.Union([Timestamp, Type.Null()]),
  /**
   * Speaker labels were asked for and could not be produced (ADR 0018).
   *
   * The transcript is present and complete; only the voices are missing. Said explicitly so an
   * interface can explain why a note recorded as a conversation reads as one voice, instead of
   * leaving someone to conclude diarization is broken.
   */
  diarization_unavailable: Type.Boolean(),
  created_at: Timestamp,
  occurred_at: Type.Union([Timestamp, Type.Null()]),
  sensitivity: Sensitivity,
});
export type AudioEvidence = Static<typeof AudioEvidence>;

export const AudioEvidenceList = Type.Object({
  items: Type.Array(AudioEvidence),
  next_cursor: Type.Union([Type.String(), Type.Null()]),
});
export type AudioEvidenceList = Static<typeof AudioEvidenceList>;

export const AudioEvidenceDetail = Type.Composite([
  AudioEvidence,
  Type.Object({ transcript: Type.Array(TranscriptSegment) }),
]);
export type AudioEvidenceDetail = Static<typeof AudioEvidenceDetail>;

/**
 * Correcting a transcript (spec §3.9, §11.3).
 *
 * One command for a whole editing pass rather than one per line: a person fixing a transcript
 * fixes several lines in a sitting, and a journal entry per keystroke would bury the fact that
 * they were one act of judgement.
 *
 * Only `content` and `speaker` may change. Timings are the decoder's measurement of the audio
 * and stay as measured — a person correcting a word has not re-listened with a stopwatch, and
 * a citation into the recording depends on those offsets being what the audio actually says.
 */
export const CorrectTranscriptBody = Type.Object({
  client_command_id: Uuid,
  segments: Type.Array(
    Type.Object({
      id: Uuid,
      /** The corrected words. Omit to leave the text alone and change only the speaker. */
      content: Type.Optional(Type.String({ minLength: 1, maxLength: 20000 })),
      /**
       * Reassign this line to a different voice, or null to drop the label. Diarization
       * misattributes a line as readily as ASR mishears a word, and a transcript whose
       * speakers cannot be fixed is one whose speakers cannot be trusted.
       */
      speaker: Type.Optional(Type.Union([Type.String({ maxLength: 100 }), Type.Null()])),
    }),
    { minItems: 1, maxItems: 500 },
  ),
});
export type CorrectTranscriptBody = Static<typeof CorrectTranscriptBody>;

export const TranscriptCorrectionResult = Type.Object({
  evidence_id: Uuid,
  command_id: Uuid,
  status: Type.Union([Type.Literal('accepted'), Type.Literal('replayed')]),
  /** Lines whose text or speaker actually changed. A no-op edit counts here as zero. */
  corrected: Type.Integer(),
  /** Lines restored to exactly what the model produced, which clears their edited marks. */
  reverted: Type.Integer(),
});
export type TranscriptCorrectionResult = Static<typeof TranscriptCorrectionResult>;
