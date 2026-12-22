import { enqueueTitleJob, type TenantClient } from '@robbie-brain/db';
import { modelTitlesEnabled } from '../titles.js';
import type { Job } from '../queue.js';

/** A note's given name was taken away: ask for a model title if it never had one. */
export async function evidenceRetitleHandler(client: TenantClient, job: Job): Promise<void> {
  const { evidence_id: evidenceId } = job.payload as { evidence_id?: string };
  if (!evidenceId) throw new Error('evidence.retitle job has no evidence_id');
  if (modelTitlesEnabled()) await enqueueTitleJob(client, job, evidenceId);
}
