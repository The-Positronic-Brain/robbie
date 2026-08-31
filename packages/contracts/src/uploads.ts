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
  sensitivity: Type.Optional(Sensitivity),
  /** Attach the finished evidence to a mission (§9.5). */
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
});
export type TranscriptSegment = Static<typeof TranscriptSegment>;

/** A voice note, as the interfaces show it. */
export const AudioEvidence = Type.Object({
  id: Uuid,
  space_id: Uuid,
  title: Type.Union([Type.String(), Type.Null()]),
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
