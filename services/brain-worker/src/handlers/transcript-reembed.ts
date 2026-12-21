import { enqueueTitleJob, type TenantClient } from '@robbie-brain/db';
import { modelTitlesEnabled } from '../titles.js';
import type { Job } from '../queue.js';

/**
 * transcript.reembed — put a corrected transcript back into the retrieval index (§11.2 step 8).
 *
 * A person fixing "Robbie" where the model heard "Rob easy" has changed what the recording
 * says as far as every reader is concerned. Full-text search follows for free — `search_vector`
 * is generated from `content` — but the embedding does not, and a stale one keeps the note
 * findable by words nobody said while hiding it from the words they did.
 *
 * Scoped by `embedded_at IS NULL` rather than by a list of segment ids in the payload. The
 * correction nulls that column on the lines it touched, so this job asks the database what
 * still needs work instead of trusting a list that was assembled before the transaction
 * committed. A retry after a partial failure then does exactly the remaining work (§15.4), and
 * two corrections in quick succession collapse into one embedding pass rather than racing.
 */
export async function transcriptReembedHandler(client: TenantClient, job: Job): Promise<void> {
  const payload = job.payload as { evidence_id?: string };
  const evidenceId = payload.evidence_id;
  if (!evidenceId) throw new Error('transcript.reembed job has no evidence_id');

  const evidence = await client.query<{ id: string }>(
    `SELECT id FROM evidence WHERE id = $1 AND deleted_at IS NULL`,
    [evidenceId],
  );
  // Deleted between the correction and this lease. §19.5 expects deletion to race with
  // in-flight jobs, and no number of retries would find it again.
  if (!evidence.rows[0]) return;

  // The correction re-derived the deterministic title; a model title for the corrected words
  // replaces it when model titles are on. Skipped by the enqueue itself if a person titled it.
  if (modelTitlesEnabled()) await enqueueTitleJob(client, job, evidenceId);

  const pending = await client.query<{ count: string }>(
    `SELECT count(*)::text AS count FROM document_segments
      WHERE evidence_id = $1 AND deleted_at IS NULL AND embedded_at IS NULL`,
    [evidenceId],
  );
  if (Number(pending.rows[0]?.count ?? '0') === 0) return;

  // The same enqueue `capture.index` performs, narrowed to the segments that need it. Only
  // ids and text cross the boundary, and sensitivity travels with the job so §15.2 can keep a
  // confidential recording away from a cloud endpoint.
  await client.query(
    `INSERT INTO ai_jobs (organization_id, space_id, job_type, payload, sensitivity,
                          required_capability, trace_id)
     SELECT $1, $2, 'embed',
            jsonb_build_object(
              'segments', (
                SELECT jsonb_agg(jsonb_build_object('segment_id', s.id, 'text', COALESCE(s.egress_text, s.content))
                                 ORDER BY s.ordinal)
                FROM document_segments s
                WHERE s.evidence_id = $3 AND s.deleted_at IS NULL AND s.embedded_at IS NULL
              ),
              'dimensions', 384
            ),
            e.sensitivity, 'embed', $4
     FROM evidence e
     WHERE e.id = $3`,
    [job.organizationId, job.spaceId, evidenceId, job.traceId],
  );
}
