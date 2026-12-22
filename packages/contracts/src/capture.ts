import { Type, type Static } from '@sinclair/typebox';
import { Sensitivity, Sha256, Timestamp, Uuid } from './primitives.js';

/**
 * Spec §11 — the capture pipeline. The walking skeleton implements the text path end to end;
 * file and audio capture reuse the same command envelope and add an upload session (§11.2).
 */
export const CaptureKind = Type.Union([
  Type.Literal('text'),
  Type.Literal('file'),
  Type.Literal('audio'),
  Type.Literal('image'),
]);
export type CaptureKind = Static<typeof CaptureKind>;

/** The text formats a text capture can declare (issue #2). */
export const TextMediaType = Type.Union([
  Type.Literal('text/plain'),
  Type.Literal('text/markdown'),
]);
export type TextMediaType = Static<typeof TextMediaType>;

/**
 * The provenance a client may declare for its own capture. Only labels *further* from the
 * person are accepted: declaring one can lower how a capture is trusted, never raise it, so an
 * honest client loses nothing by being precise and a dishonest one gains nothing by lying.
 */
export const DeclaredSourceType = Type.Union([Type.Literal('import'), Type.Literal('model')]);
export type DeclaredSourceType = Static<typeof DeclaredSourceType>;

/** Spec §11.1 — every state has retry, error code and observability. */
export const IngestState = Type.Union([
  Type.Literal('received'),
  Type.Literal('stored'),
  Type.Literal('parsed'),
  Type.Literal('segmented'),
  Type.Literal('enriched'),
  Type.Literal('proposed'),
  Type.Literal('reviewed'),
  Type.Literal('indexed'),
  Type.Literal('available'),
  Type.Literal('failed'),
]);
export type IngestState = Static<typeof IngestState>;

export const CreateCaptureBody = Type.Object({
  /** Idempotency key (spec §10.4). Also accepted as the Idempotency-Key header. */
  client_command_id: Uuid,
  device_id: Uuid,
  /** Spec §3.5 — exactly one space. There is no default and no "current" space server-side. */
  space_id: Uuid,
  kind: CaptureKind,
  text: Type.Optional(Type.String({ maxLength: 1_000_000 })),
  title: Type.Optional(Type.String({ maxLength: 500 })),
  /**
   * How the text is written (issue #2). `text/markdown` keeps fenced code whole, leaves front
   * matter out of the citable segments, and takes the title from the note when none is given.
   * Omitted: Markdown when `metadata.path` ends in `.md` (what the desktop bridge sends),
   * otherwise plain text.
   */
  media_type: Type.Optional(TextMediaType),
  /**
   * Where this text came from, when it is not the person typing it (ADR 0024): `import` for
   * files brought in from a folder, `model` for text an agent captured. Omitted: `user`, or
   * `device` for a paired device. A declaration can only lower trust, never raise it.
   */
  source_type: Type.Optional(DeclaredSourceType),
  sensitivity: Type.Optional(Sensitivity),
  occurred_at: Type.Optional(Timestamp),
  /** Link the note to this mission, which must be in the same space (ADR 0027). */
  mission_id: Type.Optional(Uuid),
  metadata: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
});
export type CreateCaptureBody = Static<typeof CreateCaptureBody>;

export const CaptureAccepted = Type.Object({
  evidence_id: Uuid,
  command_id: Uuid,
  /** 'replayed' means this client_command_id was already processed (spec §10.4). */
  status: Type.Union([Type.Literal('accepted'), Type.Literal('replayed')]),
  ingest_state: IngestState,
  content_hash: Sha256,
  space_id: Uuid,
  created_at: Timestamp,
});
export type CaptureAccepted = Static<typeof CaptureAccepted>;
