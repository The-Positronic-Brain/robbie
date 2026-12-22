import type { Pool } from 'pg';
import { withTenantTransaction } from '@robbie-brain/db';
import type { AudioEvidenceDetail, AudioEvidenceList } from '@robbie-brain/contracts';
import { notFound } from '../../../platform/problem.js';

/**
 * Reads for the voice-note interfaces (spec §2.2, §2.3, §18).
 *
 * A note is worth showing before it is transcribed — it is durable and playable the moment the
 * upload completes, and transcription may be minutes behind on a busy worker or never on a
 * machine with no transcription provider configured. So `ingest_state` travels with every row
 * and the interfaces render the wait rather than hiding the note until it is finished.
 */

export interface AudioQueryContext {
  userId: string;
  organizationId: string;
  spaceIds: readonly string[];
}

interface EvidenceRow {
  id: string;
  space_id: string;
  title: string | null;
  title_is_auto: boolean;
  media_type: string | null;
  byte_size: string | null;
  ingest_state: string;
  ingest_error: string | null;
  metadata: Record<string, unknown>;
  created_at: string;
  valid_from: string | null;
  sensitivity: string;
  transcript_edited_at: string | null;
}

const SELECT_AUDIO = `
  SELECT e.id, e.space_id, COALESCE(e.title, e.auto_title) AS title, (e.title IS NULL AND e.auto_title IS NOT NULL) AS title_is_auto, e.media_type, e.ingest_state, e.ingest_error,
         e.metadata, e.created_at, e.valid_from, e.sensitivity,
         (SELECT v.byte_size FROM evidence_versions v
           WHERE v.evidence_id = e.id AND v.version = e.current_version) AS byte_size,
         -- Whether a person has been through this transcript, so a list can say so without
         -- fetching every line. Answered by the partial index from migration 0019.
         (SELECT max(s.edited_at) FROM document_segments s
           WHERE s.evidence_id = e.id AND s.edited_at IS NOT NULL) AS transcript_edited_at
  FROM evidence e
  WHERE e.kind = 'audio' AND e.deleted_at IS NULL`;

export async function listAudioEvidence(
  pool: Pool,
  ctx: AudioQueryContext,
  options: { spaceIds: readonly string[]; missionId?: string; limit?: number } = {
    spaceIds: [],
  },
): Promise<AudioEvidenceList> {
  const limit = Math.min(options.limit ?? 50, 200);

  return withTenantTransaction(pool, { ...ctx, spaceIds: options.spaceIds }, async (client) => {
    const { rows } = await client.query<EvidenceRow>(
      `${SELECT_AUDIO}
         AND e.space_id = ANY($1::uuid[])
         AND ($2::uuid IS NULL OR EXISTS (
               SELECT 1 FROM mission_evidence l
                WHERE l.evidence_id = e.id AND l.mission_id = $2::uuid
                  AND l.standing = 'confirmed'))
       ORDER BY e.created_at DESC
       LIMIT $3`,
      [options.spaceIds, options.missionId ?? null, limit],
    );
    return { items: rows.map(toAudioEvidence), next_cursor: null };
  });
}

export async function getAudioEvidence(
  pool: Pool,
  ctx: AudioQueryContext,
  evidenceId: string,
): Promise<AudioEvidenceDetail> {
  return withTenantTransaction(pool, ctx, async (client) => {
    const { rows } = await client.query<EvidenceRow>(`${SELECT_AUDIO} AND e.id = $1`, [evidenceId]);
    const row = rows[0];
    if (!row) throw notFound();

    /**
     * Transcript segments are document segments (ADR 0018), so this is the same table search
     * cites and the context compiler budgets. Ordering by `start_ms` rather than `ordinal`
     * keeps a diarized transcript in the order it was spoken: splitting a segment at a change
     * of voice produces pieces whose ordinals were assigned before the split.
     */
    const segments = await client.query<{
      id: string;
      ordinal: number;
      content: string;
      start_ms: number | null;
      end_ms: number | null;
      speaker: string | null;
      original_content: string | null;
      original_speaker: string | null;
      edited_at: string | null;
    }>(
      `SELECT id, ordinal, content, start_ms, end_ms, speaker,
              original_content, original_speaker, edited_at
       FROM document_segments
       WHERE evidence_id = $1 AND deleted_at IS NULL
       ORDER BY COALESCE(start_ms, 0), ordinal`,
      [evidenceId],
    );

    return { ...toAudioEvidence(row), transcript: segments.rows };
  });
}

/** The stored object behind a note, for playback. Returns null when the caller may not see it. */
export async function resolveAudioObject(
  pool: Pool,
  ctx: AudioQueryContext,
  evidenceId: string,
): Promise<{ contentHash: string; mediaType: string; byteSize: number } | null> {
  return withTenantTransaction(pool, ctx, async (client) => {
    // One RLS-filtered query. The join through `objects` means a content hash whose object row
    // belongs to another space cannot be reached by guessing an evidence id.
    const { rows } = await client.query<{
      content_hash: string;
      media_type: string;
      byte_size: string;
    }>(
      `SELECT o.content_hash, o.media_type, o.byte_size
       FROM evidence e
       JOIN objects o ON o.space_id = e.space_id AND o.content_hash = e.content_hash
       WHERE e.id = $1 AND e.kind = 'audio' AND e.deleted_at IS NULL AND o.deleted_at IS NULL`,
      [evidenceId],
    );
    const row = rows[0];
    if (!row) return null;
    return {
      contentHash: row.content_hash,
      mediaType: row.media_type,
      byteSize: Number(row.byte_size),
    };
  });
}

function toAudioEvidence(row: EvidenceRow) {
  const meta = row.metadata ?? {};
  return {
    id: row.id,
    space_id: row.space_id,
    title: row.title,
    title_is_auto: row.title_is_auto,
    media_type: row.media_type,
    byte_size: row.byte_size === null ? null : Number(row.byte_size),
    ingest_state: row.ingest_state as AudioEvidenceDetail['ingest_state'],
    ingest_error: row.ingest_error,
    duration_ms: numberOrNull(meta.duration_ms),
    language: typeof meta.language === 'string' ? meta.language : null,
    speaker_count: numberOrNull(meta.speaker_count),
    transcript_confidence: numberOrNull(meta.transcript_confidence),
    transcript_edited_at: row.transcript_edited_at,
    diarization_unavailable: meta.diarization_unavailable === true,
    created_at: row.created_at,
    occurred_at: row.valid_from,
    sensitivity: row.sensitivity as AudioEvidenceDetail['sensitivity'],
  };
}

function numberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}
