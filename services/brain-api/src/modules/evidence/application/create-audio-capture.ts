import type { TenantClient } from '@robbie-brain/db';
import type { CommandInput, HandlerOutcome } from '../../journal/application/command-bus.js';
import { requireInSpace } from '../../journal/application/require-in-space.js';
import { linkCapture } from '../../missions/application/note-handlers.js';
import { badRequest } from '../../../platform/problem.js';

/**
 * capture.audio — a completed upload becomes evidence (spec §11.2, §18).
 *
 * This runs at the end of an upload session, not at the start of one. By the time it is
 * called the bytes are already at their content address, so the transaction here is short and
 * does no I/O beyond the database: §25 budgets capture at p95 < 300 ms and hashing a
 * ten-minute recording inside a tenant transaction would hold a connection open for it.
 *
 * The transcript is not produced here. Transcription is minutes of GPU work in a process with
 * no database credentials (§2.5), so this handler records the audio, enqueues the job, and
 * returns. The note is durable and playable the instant this commits; the words catch up.
 */

export interface CreateAudioCapturePayload {
  uploadId: string;
  contentHash: string;
  byteSize: number;
  mediaType: string;
  title?: string;
  sensitivity?: 'public' | 'internal' | 'confidential' | 'secret';
  missionId?: string;
  language?: string;
  diarize?: boolean;
  maxSpeakers?: number;
  occurredAt?: string;
  durationMs?: number;
}

export interface CreateAudioCaptureResult {
  evidenceId: string;
  contentHash: string;
  ingestState: string;
  createdAt: string;
  deduplicated: boolean;
}

export async function createAudioCaptureHandler(
  client: TenantClient,
  input: CommandInput<CreateAudioCapturePayload>,
): Promise<HandlerOutcome<CreateAudioCaptureResult>> {
  const { payload } = input;
  if (!payload.contentHash || !payload.mediaType) {
    throw badRequest('An audio capture requires a stored object and its media type.');
  }

  await requireInSpace(client, input, 'missions', payload.missionId);

  const sensitivity = payload.sensitivity ?? 'internal';

  /**
   * The object row, if this content is new to the space.
   *
   * Deduplication is scoped to the space and never global (ADR 0009): two organizations
   * holding identical bytes must not be able to learn that about each other, and neither must
   * two people of one. The primary key is therefore the space and the hash (migration 0032).
   * It used to be the hash alone, and whoever came second had a note with no recording behind it.
   */
  await client.query(
    `INSERT INTO objects (content_hash, organization_id, space_id, byte_size, media_type,
                          storage_backend, storage_key)
     VALUES ($1,$2,$3,$4,$5,'filesystem',$1)
     ON CONFLICT (space_id, content_hash) DO NOTHING`,
    [payload.contentHash, input.organizationId, input.spaceId, payload.byteSize, payload.mediaType],
  );

  // §11.2 step 4 — the same space-scoped deduplication the text path does. Recording the same
  // audio twice is far less likely than pasting the same text twice, but a retried upload
  // after a lost response is exactly that, and it must not produce two notes.
  const existing = await client.query<{ id: string; created_at: string; ingest_state: string }>(
    `SELECT id, created_at, ingest_state FROM evidence
     WHERE space_id = $1 AND content_hash = $2 AND deleted_at IS NULL
     LIMIT 1`,
    [input.spaceId, payload.contentHash],
  );

  const duplicate = existing.rows[0];
  if (duplicate) {
    const link = await linkCapture(client, input, duplicate.id);
    return {
      ...link,
      aggregateType: 'evidence',
      aggregateId: duplicate.id,
      events: [
        {
          type: 'capture.deduplicated',
          payload: { evidence_id: duplicate.id, content_hash: payload.contentHash, kind: 'audio' },
        },
        ...link.events,
      ],
      audit: {
        action: 'capture.audio',
        resourceType: 'evidence',
        resourceId: duplicate.id,
        detail: { deduplicated: true, content_hash: payload.contentHash },
      },
      result: {
        evidenceId: duplicate.id,
        contentHash: payload.contentHash,
        ingestState: duplicate.ingest_state,
        createdAt: duplicate.created_at,
        deduplicated: true,
      },
    };
  }

  /**
   * `metadata` carries what the recorder knew and the transcript has not yet supplied. The
   * transcription job fills in language, speaker count and confidence when it completes;
   * duration is here because the client measured it and the server would otherwise have to
   * decode the file to find out.
   */
  const metadata: Record<string, unknown> = {
    ...(payload.durationMs !== undefined ? { duration_ms: payload.durationMs } : {}),
    ...(payload.language !== undefined ? { language_hint: payload.language } : {}),
    ...(payload.diarize ? { diarize: true } : {}),
    ...(payload.maxSpeakers !== undefined ? { max_speakers: payload.maxSpeakers } : {}),
    upload_id: payload.uploadId,
  };

  const inserted = await client.query<{ id: string; created_at: string }>(
    `INSERT INTO evidence (organization_id, space_id, kind, title, media_type, ingest_state,
                           created_by, source_type, source_id, sensitivity, content_hash,
                           valid_from, metadata, mission_id)
     VALUES ($1,$2,'audio',$3,$4,'stored',$5,$6,$7,$8,$9,$10,$11,$12)
     RETURNING id, created_at`,
    [
      input.organizationId,
      input.spaceId,
      payload.title ?? null,
      payload.mediaType,
      input.actor.id,
      input.actor.deviceId ? 'device' : 'user',
      input.actor.deviceId ?? input.actor.id,
      sensitivity,
      payload.contentHash,
      payload.occurredAt ?? null,
      JSON.stringify(metadata),
      payload.missionId ?? null,
    ],
  );
  const evidence = inserted.rows[0];
  if (!evidence) throw new Error('Failed to insert audio evidence');

  // Version 1 is the recording itself. When the transcript arrives it is attached to this same
  // version as its text: the audio is the original and the words are what was extracted from
  // it, not a correction of it (§3.8 — originals separate from inferences).
  await client.query(
    `INSERT INTO evidence_versions (evidence_id, version, content_hash, byte_size, created_by)
     VALUES ($1, 1, $2, $3, $4)`,
    [evidence.id, payload.contentHash, payload.byteSize, input.actor.id],
  );

  const link = await linkCapture(client, input, evidence.id);
  return {
    ...link,
    aggregateType: 'evidence',
    aggregateId: evidence.id,
    events: [
      {
        type: 'capture.created',
        payload: {
          evidence_id: evidence.id,
          kind: 'audio',
          title: payload.title ?? null,
          content_hash: payload.contentHash,
          media_type: payload.mediaType,
          sensitivity,
        },
      },
      ...link.events,
    ],
    /**
     * Step 9 of §10.2. brain-worker turns this into an `ai_jobs` row, rather than this handler
     * inserting one directly, for the same reason `capture.index` does: `ai_jobs` is leased
     * over HTTP by a process outside the trust boundary, and keeping one path into that queue
     * means the routing and sensitivity rules of §15.2 are applied in one place.
     */
    jobs: [
      {
        type: 'audio.transcribe',
        payload: {
          evidence_id: evidence.id,
          ...(payload.language !== undefined ? { language: payload.language } : {}),
          ...(payload.diarize ? { diarize: true } : {}),
          ...(payload.maxSpeakers !== undefined ? { max_speakers: payload.maxSpeakers } : {}),
        },
      },
    ],
    audit: {
      action: 'capture.audio',
      resourceType: 'evidence',
      resourceId: evidence.id,
      // The hash, the size and the type — never the recording, and never a transcript (§24).
      detail: {
        content_hash: payload.contentHash,
        bytes: payload.byteSize,
        media_type: payload.mediaType,
      },
    },
    result: {
      evidenceId: evidence.id,
      contentHash: payload.contentHash,
      ingestState: 'stored',
      createdAt: evidence.created_at,
      deduplicated: false,
    },
  };
}
