import type { TenantClient } from '@robbie-brain/db';
import type { Job } from './queue.js';

/** Claim extraction is off unless the operator turned it on (ADR 0022). */
export function extractionEnabled(): boolean {
  return process.env.ROBBIE_EXTRACTION_ENABLED === '1';
}

/**
 * Queue one `extract_claims` job for every live segment of a piece of evidence (ADR 0022).
 *
 * Shared by the text path (`capture.index`) and the voice path (`transcript.extract`): a voice
 * note is a document like any other once it has been transcribed, and the person should be
 * offered what it says for review just as for a typed note. Only segment ids and the redacted
 * text cross the boundary (`egress_text`, ADR 0021), and the evidence's sensitivity travels
 * with the job so §15.2 can keep a confidential note away from a cloud endpoint.
 */
export async function enqueueClaimExtraction(
  client: TenantClient,
  job: Job,
  evidenceId: string,
): Promise<void> {
  await client.query(
    `INSERT INTO ai_jobs (organization_id, space_id, job_type, payload, sensitivity,
                          required_capability, trace_id)
     SELECT $1, $2, 'extract_claims',
            jsonb_build_object(
              'segments', (
                SELECT jsonb_agg(
                         jsonb_build_object('segment_id', s.id,
                                            'text', COALESCE(s.egress_text, s.content),
                                            -- Who said this line of a diarized recording.
                                            -- Without it a model reads another voice's "I
                                            -- have to" as the note-taker's commitment.
                                            -- A person can type a label when correcting a
                                            -- transcript, so it is redacted like the text
                                            -- (ADR 0021).
                                            'speaker', redact_secrets(s.speaker))
                         ORDER BY s.ordinal)
                FROM document_segments s
                WHERE s.evidence_id = $3 AND s.deleted_at IS NULL
              )
            ),
            e.sensitivity, 'extract_claims', $4
     FROM evidence e
     WHERE e.id = $3 AND e.deleted_at IS NULL
       AND EXISTS (SELECT 1 FROM document_segments s
                    WHERE s.evidence_id = e.id AND s.deleted_at IS NULL)`,
    [job.organizationId, job.spaceId, evidenceId, job.traceId],
  );
}
