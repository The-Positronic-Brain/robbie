import type { TenantClient } from '@robbie-brain/db';
import type { Job } from '../queue.js';

/**
 * audio.transcribe — hand a recording to a compute worker (spec §18, §15.2).
 *
 * This handler does no work itself. It turns an outbox job into an `ai_jobs` row, which is a
 * different queue on purpose: `outbox_jobs` is internal work run by this process with a live
 * database connection, and `ai_jobs` is leased over HTTP by a process with no database
 * credentials at all (§2.5). Merging them would make it easy to hand an external worker an
 * internal job by mistake.
 *
 * Everything §15.2 needs to route the job correctly is set here — the capability, and the
 * sensitivity carried over from the evidence — so a `secret` recording can only ever be leased
 * by a worker whose ceiling admits it, which in practice means the owner's own machine.
 *
 * Idempotent (§15.4): a retry after a partial failure finds the job it already enqueued rather
 * than transcribing the same audio twice.
 */

export async function audioTranscribeHandler(client: TenantClient, job: Job): Promise<void> {
  const payload = job.payload as {
    evidence_id?: string;
    language?: string;
    diarize?: boolean;
    max_speakers?: number;
  };
  const evidenceId = payload.evidence_id;
  if (!evidenceId) throw new Error('audio.transcribe job has no evidence_id');

  const evidence = await client.query<{ id: string; sensitivity: string; content_hash: string }>(
    `SELECT id, sensitivity, content_hash FROM evidence
     WHERE id = $1 AND kind = 'audio' AND deleted_at IS NULL`,
    [evidenceId],
  );
  const row = evidence.rows[0];
  if (!row) {
    // Deleted between enqueue and lease. §19.5 deletion is expected to race with in-flight
    // jobs, and a retry would never succeed.
    return;
  }

  const existing = await client.query<{ id: string }>(
    `SELECT id FROM ai_jobs
     WHERE job_type = 'transcribe'
       AND payload ->> 'evidence_id' = $1
       AND status IN ('pending', 'leased', 'succeeded')
     LIMIT 1`,
    [evidenceId],
  );
  if (existing.rows[0]) return;

  /**
   * The payload carries no audio and no URL — only what the worker must decide with. The bytes
   * are fetched separately from `GET /v1/workers/jobs/{id}/inputs/audio`, which checks the
   * worker's lease at the moment of the request. That is why `input_urls` is assembled at lease
   * time rather than stored here: a URL written into the row now would still resolve after the
   * lease it belonged to had expired.
   */
  await client.query(
    `INSERT INTO ai_jobs (organization_id, space_id, job_type, payload, sensitivity,
                          required_capability, trace_id)
     VALUES ($1, $2, 'transcribe', $3::jsonb, $4, 'transcribe', $5)`,
    [
      job.organizationId,
      job.spaceId,
      JSON.stringify({
        evidence_id: evidenceId,
        ...(payload.language !== undefined ? { language: payload.language } : {}),
        ...(payload.diarize ? { diarize: true } : {}),
        ...(payload.max_speakers !== undefined ? { max_speakers: payload.max_speakers } : {}),
      }),
      row.sensitivity,
      job.traceId,
    ],
  );

  await client.query(
    `UPDATE evidence SET ingest_state = 'parsed', updated_at = now()
     WHERE id = $1 AND ingest_state = 'stored'`,
    [evidenceId],
  );
}
