import { enqueueTitleJob, type TenantClient } from '@robbie-brain/db';
import { enqueueClaimExtraction, extractionEnabled } from '../extraction.js';
import type { Job } from '../queue.js';
import { modelTitlesEnabled } from '../titles.js';

/**
 * transcript.extract — offer what a voice note says for review (ADR 0022).
 *
 * The Brain Server enqueues this when it applies a transcript. It lives here rather than in
 * the server because brain-worker is where the operator's extraction switch is read: one
 * process decides whether notes go to a model, for typed and spoken notes alike. With the
 * switch off this job does nothing, which costs one row and keeps the server free of the
 * setting. The same job also queues the model title when that switch is on (`titles.ts`).
 */
export async function transcriptExtractHandler(client: TenantClient, job: Job): Promise<void> {
  const payload = job.payload as { evidence_id?: string };
  const evidenceId = payload.evidence_id;
  if (!evidenceId) throw new Error('transcript.extract job has no evidence_id');
  // A better title than the deterministic one the server already set, if the operator turned
  // model titles on. Independent of claim extraction: either switch works alone.
  if (modelTitlesEnabled()) await enqueueTitleJob(client, job, evidenceId);
  if (!extractionEnabled()) return;
  // Deleted, or transcribed to nothing, between the transcript and this lease: the query
  // finds no segments and inserts nothing, which is the right outcome for both.
  await enqueueClaimExtraction(client, job, evidenceId);
}
