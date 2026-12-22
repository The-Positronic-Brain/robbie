import { hashContent, isMarkdownPath, markdownTitle } from '@robbie-brain/domain';
import type { TenantClient } from '@robbie-brain/db';
import type { CommandInput, HandlerOutcome } from '../../journal/application/command-bus.js';
import { requireInSpace } from '../../journal/application/require-in-space.js';
import { linkCapture } from '../../missions/application/note-handlers.js';
import { badRequest } from '../../../platform/problem.js';

/**
 * capture.create — the write half of the walking skeleton (spec §11.2).
 *
 * The pipeline in §11.1 is received → stored → parsed → segmented → … → available. This
 * handler is responsible for `received` and `stored` only, then hands off to a job. That
 * split is the point: segmentation and indexing are slow and retryable, and doing them inline
 * would put a capture at the mercy of a parser bug. The user's evidence is durable the
 * instant this transaction commits; enrichment catches up.
 *
 * Spec §25 budgets accepted text capture at p95 < 300 ms, which is only achievable if the
 * request path does no parsing.
 */

export interface CreateCapturePayload {
  kind: 'text' | 'file' | 'audio' | 'image';
  text?: string;
  title?: string;
  mediaType?: 'text/plain' | 'text/markdown';
  /** Declared provenance (ADR 0024). Only labels further from the person are accepted. */
  sourceType?: 'import' | 'model';
  sensitivity?: 'public' | 'internal' | 'confidential' | 'secret';
  occurredAt?: string;
  /** The mission the person was in when they wrote it. The note is linked to it (ADR 0027). */
  missionId?: string;
  metadata?: Record<string, unknown>;
}

export interface CreateCaptureResult {
  evidenceId: string;
  contentHash: string;
  ingestState: string;
  createdAt: string;
  deduplicated: boolean;
}

export async function createCaptureHandler(
  client: TenantClient,
  input: CommandInput<CreateCapturePayload>,
): Promise<HandlerOutcome<CreateCaptureResult>> {
  const { payload } = input;

  // The skeleton implements the text path; file/audio/image need the resumable upload session
  // from §11.2 step 2, which arrives with the object store in Fase 1.
  if (payload.kind !== 'text') {
    throw badRequest(
      `Capture kind '${payload.kind}' requires an upload session, which is not implemented ` +
        `yet (spec §11.2). Only 'text' capture is available in this build.`,
    );
  }
  const text = payload.text?.trim();
  if (!text) throw badRequest('A text capture requires a non-empty `text` field.');

  // ADR 0024. The authenticated channel sets the default; a client may only declare a source
  // further from the person. Anything else is refused rather than ignored: the command bus
  // replays this payload, and a quietly dropped label would be a provenance the journal
  // and the row disagree about.
  if (payload.sourceType !== undefined && !['import', 'model'].includes(payload.sourceType)) {
    throw badRequest("`source_type` may only be 'import' or 'model'.");
  }
  const byAgent = input.actor.type === 'service_principal';
  // An agent's text is the agent's, declared or not (ADR 0029). 'import' says a person brought a
  // file in, which it cannot say for them.
  if (byAgent && payload.sourceType !== undefined && payload.sourceType !== 'model') {
    throw badRequest("What an agent captures is always stored as `source_type: 'model'`.");
  }
  const sourceType = byAgent
    ? 'model'
    : (payload.sourceType ?? (input.actor.deviceId ? 'device' : 'user'));
  const author = byAgent ? null : input.actor.id;

  await requireInSpace(client, input, 'missions', payload.missionId);

  const contentHash = hashContent(text);

  // Issue #2. Declared, or inferred from the file name a client already sends as provenance,
  // so the desktop bridge's existing captures of `.md` files are read as Markdown unchanged.
  const pathHint = payload.metadata?.path;
  const mediaType =
    payload.mediaType ??
    (typeof pathHint === 'string' && isMarkdownPath(pathHint) ? 'text/markdown' : 'text/plain');
  // A note's own title beats none. An explicit title still wins: the person chose it.
  const title = payload.title ?? (mediaType === 'text/markdown' ? markdownTitle(text) : null);

  // Spec §11.2 step 4 — deduplicate within the space, never across spaces. Two organizations
  // holding identical bytes must not be able to learn that about each other, so the lookup is
  // scoped to space_id and RLS confines it further.
  const existing = await client.query<{ id: string; created_at: string; ingest_state: string }>(
    `SELECT id, created_at, ingest_state FROM evidence
     WHERE space_id = $1 AND content_hash = $2 AND deleted_at IS NULL
     LIMIT 1`,
    [input.spaceId, contentHash],
  );

  const duplicate = existing.rows[0];
  if (duplicate) {
    // The same words again, but this time for a mission: that part is new.
    const link = await linkCapture(client, input, duplicate.id);
    return {
      ...link,
      aggregateType: 'evidence',
      aggregateId: duplicate.id,
      // Still an event: the fact that this content was captured again, by whom and when, is
      // real history even though no new evidence row was created.
      events: [
        {
          type: 'capture.deduplicated',
          payload: { evidence_id: duplicate.id, content_hash: contentHash },
        },
        ...link.events,
      ],
      audit: {
        action: 'capture.create',
        resourceType: 'evidence',
        resourceId: duplicate.id,
        detail: { deduplicated: true, content_hash: contentHash },
      },
      result: {
        evidenceId: duplicate.id,
        contentHash,
        ingestState: duplicate.ingest_state,
        createdAt: duplicate.created_at,
        deduplicated: true,
      },
    };
  }

  const inserted = await client.query<{ id: string; created_at: string }>(
    `INSERT INTO evidence (organization_id, space_id, kind, title, media_type, ingest_state,
                           created_by, source_type, source_id, sensitivity, content_hash,
                           valid_from, metadata, mission_id, created_by_sp)
     VALUES ($1,$2,'text',$3,$11,'stored',$4,$5,$6,$7,$8,$9,$10,$12,$13)
     RETURNING id, created_at`,
    [
      input.organizationId,
      input.spaceId,
      title,
      author,
      sourceType,
      input.actor.deviceId ?? input.actor.id,
      payload.sensitivity ?? 'internal',
      contentHash,
      payload.occurredAt ?? null,
      JSON.stringify(payload.metadata ?? {}),
      mediaType,
      payload.missionId ?? null,
      byAgent ? input.actor.id : null,
    ],
  );
  const evidence = inserted.rows[0];
  if (!evidence) throw new Error('Failed to insert evidence');

  // Version 1 holds the original text. Corrections append versions; the original is never
  // overwritten (§1 "provenance, vigencia, corrección, retractación y olvido").
  await client.query(
    `INSERT INTO evidence_versions (evidence_id, version, text_content, byte_size, created_by)
     VALUES ($1, 1, $2, $3, $4)`,
    [evidence.id, text, Buffer.byteLength(text, 'utf8'), author],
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
          kind: 'text',
          title: payload.title ?? null,
          content_hash: contentHash,
          sensitivity: payload.sensitivity ?? 'internal',
          source_type: sourceType,
        },
      },
      ...link.events,
    ],
    // Step 9 of §10.2. This is what carries the capture on to `segmented` and `indexed`.
    jobs: [{ type: 'capture.index', payload: { evidence_id: evidence.id } }],
    audit: {
      action: 'capture.create',
      resourceType: 'evidence',
      resourceId: evidence.id,
      // Non-sensitive detail only: the hash and size, never the captured text (§24).
      detail: {
        content_hash: contentHash,
        bytes: Buffer.byteLength(text, 'utf8'),
        source_type: sourceType,
      },
    },
    result: {
      evidenceId: evidence.id,
      contentHash,
      ingestState: 'stored',
      createdAt: evidence.created_at,
      deduplicated: false,
    },
  };
}
