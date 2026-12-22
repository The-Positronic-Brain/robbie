import { segmentText } from '@robbie-brain/domain';
import { applyDerivedTitle, enqueueTitleJob, type TenantClient } from '@robbie-brain/db';
import { enqueueClaimExtraction, extractionEnabled } from '../extraction.js';
import { modelTitlesEnabled } from '../titles.js';
import type { Job } from '../queue.js';

/**
 * capture.index — carries a stored capture through the rest of the §11.1 pipeline:
 * stored → parsed → segmented → indexed → available.
 *
 * This is the job that closes the walking skeleton's loop. Until it runs, a capture exists
 * and is durable but is not findable; after it runs, `POST /v1/search` returns it with a
 * citation pointing at the exact span that matched.
 *
 * Idempotent by construction (§15.4 requires it): existing segments for the evidence are
 * deleted and rebuilt, so a retry after a partial failure converges rather than duplicating.
 * Segments are derived data and always reconstructible from evidence (§3.9), which is what
 * makes deleting them safe.
 */

const PARSER_VERSION = '0.2.0';

export async function captureIndexHandler(client: TenantClient, job: Job): Promise<void> {
  const payload = job.payload as { evidence_id?: string };
  const evidenceId = payload.evidence_id;
  if (!evidenceId) throw new Error('capture.index job has no evidence_id');

  const evidence = await client.query<{
    id: string;
    current_version: number;
    kind: string;
    media_type: string | null;
  }>(
    `SELECT id, current_version, kind, media_type FROM evidence
     WHERE id = $1 AND deleted_at IS NULL`,
    [evidenceId],
  );
  const row = evidence.rows[0];
  if (!row) {
    // Deleted between enqueue and lease. Not an error — §19.5 deletion is expected to race
    // with in-flight jobs, and a retry would never succeed.
    return;
  }

  const version = await client.query<{ text_content: string | null }>(
    `SELECT text_content FROM evidence_versions
     WHERE evidence_id = $1 AND version = $2`,
    [evidenceId, row.current_version],
  );
  const text = version.rows[0]?.text_content;
  if (text === null || text === undefined) {
    throw new Error(`evidence ${evidenceId} version ${row.current_version} has no text content`);
  }

  // Rebuild rather than patch: see the idempotency note above.
  const rebuilt = await client.query('DELETE FROM document_segments WHERE evidence_id = $1', [
    evidenceId,
  ]);
  if (rebuilt.rowCount > 0) {
    // New segments, so an extraction made from the old ones cites lines that are gone (ADR 0028).
    await client.query('UPDATE evidence SET text_version = text_version + 1 WHERE id = $1', [
      evidenceId,
    ]);
  }

  const document = await client.query<{ id: string }>(
    `INSERT INTO documents (evidence_id, organization_id, space_id, parser, parser_version,
                            language)
     VALUES ($1,$2,$3,$4,$5,$6)
     RETURNING id`,
    [
      evidenceId,
      job.organizationId,
      job.spaceId,
      row.media_type === 'text/markdown' ? 'text/markdown' : 'text/plain',
      PARSER_VERSION,
      'und',
    ],
  );
  const documentId = document.rows[0]?.id;
  if (!documentId) throw new Error('failed to create document');

  // Issue #2: a Markdown note keeps fenced code whole and leaves its front matter uncited.
  const markdown = row.media_type === 'text/markdown';
  const segments = segmentText(text, { markdown });
  for (const segment of segments) {
    await client.query(
      `INSERT INTO document_segments (organization_id, space_id, evidence_id, document_id,
                                      ordinal, heading_path, content, start_offset, end_offset,
                                      token_count)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [
        job.organizationId,
        job.spaceId,
        evidenceId,
        documentId,
        segment.ordinal,
        segment.headingPath,
        segment.content,
        segment.startOffset,
        segment.endOffset,
        // A rough proxy until a real tokenizer arrives with the context compiler's budgeting
        // in Fase 4. Labelled as an estimate rather than presented as a token count.
        Math.ceil(segment.content.length / 4),
      ],
    );
  }

  /**
   * Enqueue embedding as an AI job (§11.2 step 8).
   *
   * Deliberately a separate queue from outbox_jobs: this work is leased over HTTP by a
   * process with no database credentials (§2.5), whereas outbox_jobs is internal work that
   * brain-worker runs with a live connection. Merging the two queues would make it easy to
   * hand an external worker an internal job by mistake.
   *
   * The job carries only segment ids and their text — never the evidence, the space, or
   * anything the worker was not asked to look at. Sensitivity travels with it so §15.2's
   * routing rule can keep a `secret` document away from a cloud endpoint.
   */
  if (segments.length > 0) {
    await client.query(
      `INSERT INTO ai_jobs (organization_id, space_id, job_type, payload, sensitivity,
                            required_capability, trace_id)
       SELECT $1, $2, 'embed',
              jsonb_build_object(
                'segments', (
                  SELECT jsonb_agg(jsonb_build_object('segment_id', s.id, 'text', COALESCE(s.egress_text, s.content))
                                   ORDER BY s.ordinal)
                  FROM document_segments s
                  WHERE s.evidence_id = $3 AND s.deleted_at IS NULL
                ),
                'dimensions', 384
              ),
              e.sensitivity, 'embed', $4
       FROM evidence e
       WHERE e.id = $3`,
      [job.organizationId, job.spaceId, evidenceId, job.traceId],
    );
  }

  // Claim extraction (ADR 0022). Off unless configured: it needs a model somebody chose and
  // is running, and what it produces is proposals for review, not knowledge.
  if (segments.length > 0 && extractionEnabled()) {
    await enqueueClaimExtraction(client, job, evidenceId);
  }

  // A note with no title of its own gets one from what it says, so no client has to show
  // "Untitled note": first the deterministic one (always), then, if the operator turned it on,
  // a model's, which replaces it when it arrives. `title` itself is never written; both go to
  // `auto_title` and only while `title` is null.
  if (segments.length > 0) {
    await applyDerivedTitle(client, evidenceId, 'text');
    if (modelTitlesEnabled()) await enqueueTitleJob(client, job, evidenceId);
  }

  // `available` is the terminal state of §11.1 for the text path. A capture that also needed
  // enrichment or review would stop at `proposed` and wait for a decision instead.
  await client.query(
    `UPDATE evidence SET ingest_state = 'available', updated_at = now() WHERE id = $1`,
    [evidenceId],
  );

  await client.query(
    `INSERT INTO events (organization_id, space_id, event_type, aggregate_type, aggregate_id,
                         aggregate_version, payload)
     VALUES ($1,$2,'capture.indexed','evidence',$3,
             (SELECT version FROM aggregate_versions
              WHERE aggregate_type = 'evidence' AND aggregate_id = $3),
             $4)`,
    [
      job.organizationId,
      job.spaceId,
      evidenceId,
      JSON.stringify({ evidence_id: evidenceId, segment_count: segments.length }),
    ],
  );

  await client.query(
    `INSERT INTO audit_entries (organization_id, space_id, actor_type, actor_id, action,
                                resource_type, resource_id, outcome, trace_id, detail)
     VALUES ($1,$2,'system',NULL,'capture.index','evidence',$3,'allowed',$4,$5)`,
    [
      job.organizationId,
      job.spaceId,
      evidenceId,
      job.traceId,
      JSON.stringify({
        segment_count: segments.length,
        parser: markdown ? 'text/markdown' : 'text/plain',
      }),
    ],
  );
}
