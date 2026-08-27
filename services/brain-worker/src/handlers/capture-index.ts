import { segmentText } from '@robbie/domain';
import type { TenantClient } from '@robbie/db';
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

const PARSER = 'text/plain';
const PARSER_VERSION = '0.1.0';

export async function captureIndexHandler(client: TenantClient, job: Job): Promise<void> {
  const payload = job.payload as { evidence_id?: string };
  const evidenceId = payload.evidence_id;
  if (!evidenceId) throw new Error('capture.index job has no evidence_id');

  const evidence = await client.query<{ id: string; current_version: number; kind: string }>(
    `SELECT id, current_version, kind FROM evidence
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
  await client.query('DELETE FROM document_segments WHERE evidence_id = $1', [evidenceId]);

  const document = await client.query<{ id: string }>(
    `INSERT INTO documents (evidence_id, organization_id, space_id, parser, parser_version,
                            language)
     VALUES ($1,$2,$3,$4,$5,$6)
     RETURNING id`,
    [evidenceId, job.organizationId, job.spaceId, PARSER, PARSER_VERSION, 'und'],
  );
  const documentId = document.rows[0]?.id;
  if (!documentId) throw new Error('failed to create document');

  const segments = segmentText(text);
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
      JSON.stringify({ segment_count: segments.length, parser: PARSER }),
    ],
  );
}
