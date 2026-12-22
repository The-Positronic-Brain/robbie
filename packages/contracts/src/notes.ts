import { Type, type Static } from '@sinclair/typebox';
import { Timestamp, Uuid } from './primitives.js';
import { CaptureKind, IngestState } from './capture.js';

/**
 * A note is any live evidence a person captured or imported: a recording, typed text, and the
 * kinds that come later. The voice routes list recordings only; these list all of them.
 */
const NoteClaims = Type.Object({
  /** Claims this note supports that still await a decision. */
  proposed: Type.Integer({ minimum: 0 }),
  accepted: Type.Integer({ minimum: 0 }),
  /** Proposed or accepted claims flagged for another look; counted here only. */
  in_doubt: Type.Integer({ minimum: 0 }),
});

const noteFields = {
  id: Uuid,
  space_id: Uuid,
  kind: CaptureKind,
  source_type: Type.String(),
  title: Type.Union([Type.String(), Type.Null()]),
  title_is_auto: Type.Boolean(),
  /** The first 160 characters of the text with secrets redacted; null until there is text. */
  preview: Type.Union([Type.String(), Type.Null()]),
  /** When it happened, or when it was stored if the client did not say. */
  captured_at: Timestamp,
  created_at: Timestamp,
  ingest_state: IngestState,
  duration_ms: Type.Union([Type.Number(), Type.Null()]),
  mission_id: Type.Union([Uuid, Type.Null()]),
  transcript_edited_at: Type.Union([Timestamp, Type.Null()]),
  claims: NoteClaims,
};

export const NoteListItem = Type.Object(noteFields);
export type NoteListItem = Static<typeof NoteListItem>;

export const NoteList = Type.Object({
  items: Type.Array(NoteListItem),
  next_cursor: Type.Union([Type.String(), Type.Null()]),
  /** Everything matching the filters, not just this page. */
  total: Type.Integer({ minimum: 0 }),
});
export type NoteList = Static<typeof NoteList>;

export const NoteSegment = Type.Object({
  id: Uuid,
  ordinal: Type.Integer(),
  content: Type.String(),
  heading_path: Type.Union([Type.Array(Type.String()), Type.Null()]),
  start_ms: Type.Union([Type.Integer(), Type.Null()]),
  end_ms: Type.Union([Type.Integer(), Type.Null()]),
  speaker: Type.Union([Type.String(), Type.Null()]),
});
export type NoteSegment = Static<typeof NoteSegment>;

export const NoteDetail = Type.Object({
  ...noteFields,
  segments: Type.Array(NoteSegment),
  /**
   * The text as captured, for a note that has no segments yet; null once it has any, and always
   * null for a recording. It has not been scanned for secrets, so it is only on the detail.
   */
  unprocessed_text: Type.Union([Type.String(), Type.Null()]),
});
export type NoteDetail = Static<typeof NoteDetail>;

/** What deleting a note now would do (ADR 0031). */
export const NoteDeletionPreview = Type.Object({
  /** The person who captured it while they can still write there, or an owner of the space. */
  can_delete: Type.Boolean(),
  /** Claims that rest only on this note, erased with it. */
  claims_deleted: Type.Integer({ minimum: 0 }),
  /** Claims that stay and are marked for review. */
  claims_flagged: Type.Integer({ minimum: 0 }),
  /** Missions the note is removed from. */
  missions: Type.Integer({ minimum: 0 }),
});
export type NoteDeletionPreview = Static<typeof NoteDeletionPreview>;

export const NoteDeletionResult = Type.Object({
  claims_deleted: Type.Integer({ minimum: 0 }),
  claims_flagged: Type.Integer({ minimum: 0 }),
});
export type NoteDeletionResult = Static<typeof NoteDeletionResult>;

export const RenameNoteBody = Type.Object(
  {
    title: Type.Union([Type.String({ maxLength: 500 }), Type.Null()], {
      description: 'Trimmed. Null or blank goes back to the automatic name.',
    }),
  },
  { additionalProperties: false },
);
export type RenameNoteBody = Static<typeof RenameNoteBody>;

export const RenameNoteResult = Type.Object({
  title: Type.Union([Type.String(), Type.Null()]),
  title_is_auto: Type.Boolean(),
});
export type RenameNoteResult = Static<typeof RenameNoteResult>;
