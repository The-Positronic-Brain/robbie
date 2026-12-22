import type { TenantClient } from '@robbie-brain/db';
import { enqueueClaimExtraction, extractionEnabled } from '../extraction.js';
import type { Job } from '../queue.js';

/**
 * transcript.reread — read a corrected note again, from its present words (ADR 0028).
 *
 * The Brain Server enqueues one with every correction that changes words. The text is read when
 * this runs and not when the correction was made, so the first of several quick corrections
 * already reads the last text and the others find it queued. With extraction off nothing is
 * read, and the proposals the correction marked stay in review with their warning.
 */
export async function transcriptRereadHandler(client: TenantClient, job: Job): Promise<void> {
  const payload = job.payload as { evidence_id?: string };
  const evidenceId = payload.evidence_id;
  if (!evidenceId) throw new Error('transcript.reread job has no evidence_id');
  if (!extractionEnabled()) return;
  await enqueueClaimExtraction(client, job, evidenceId);
}
