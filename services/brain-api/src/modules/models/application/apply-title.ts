import type { Pool } from 'pg';
import { setAutoTitle, titleSourceText, withTenantTransaction } from '@robbie-brain/db';
import { sanitizeModelTitle } from '@robbie-brain/domain';
import { holdJobLease } from './lease-fence.js';

/**
 * Apply a `title_note` result: a title a model proposed for a note that has none.
 *
 * The model is untrusted and this is the only thing its result can do: fill the note's
 * `auto_title` (never `title`, never anything else), and only if the text passes
 * `sanitizeModelTitle` and no person has set a title in the meantime (the UPDATE is guarded by
 * `title IS NULL`). A reply that fails either check is ignored: the deterministic title the note
 * already has stays, and the job still succeeds, because a model that wrote something unusable is
 * not a fault to retry. The job's own payload names the note; the worker never chooses it.
 *
 * Nothing of the note or the title goes into the audit entry or the job's outcome — only that a
 * title was set, and its length (§24).
 */
export interface TitleJob {
  id: string;
  attempts: number;
  organization_id: string;
  space_id: string;
  payload: { evidence_id?: string; text?: string };
}

export type TitleOutcome = {
  applied: boolean;
  reason?: 'invalid_title' | 'has_title' | 'unchanged' | 'gone' | 'stale';
  length?: number;
};

export async function applyTitle(
  pool: Pool,
  job: TitleJob,
  worker: { servicePrincipalId: string },
  proposed: unknown,
): Promise<TitleOutcome> {
  const title = sanitizeModelTitle(proposed);
  if (title === null || !job.payload.evidence_id)
    return { applied: false, reason: 'invalid_title' };
  const evidenceId = job.payload.evidence_id;

  return withTenantTransaction(
    pool,
    {
      userId: null,
      organizationId: job.organization_id,
      spaceIds: [job.space_id],
      servicePrincipalId: worker.servicePrincipalId,
    },
    async (client): Promise<TitleOutcome> => {
      await holdJobLease(client, job, worker.servicePrincipalId);
      const note = await client.query<{ title: string | null }>(
        // Locked so a transcript correction cannot commit between the staleness check below
        // and the write: the correction takes the same row lock first (correct-transcript.ts).
        `SELECT title FROM evidence WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`,
        [evidenceId],
      );
      if (!note.rows[0]) return { applied: false, reason: 'gone' };
      if (note.rows[0].title !== null) return { applied: false, reason: 'has_title' };
      // A person corrected the words after this job was queued: the title describes text the
      // note no longer holds. The correction already queued a job for the current text.
      if ((job.payload.text ?? '') !== (await titleSourceText(client, evidenceId))) {
        return { applied: false, reason: 'stale' };
      }

      if (!(await setAutoTitle(client, evidenceId, title, 'model'))) {
        return { applied: false, reason: 'unchanged' };
      }
      await client.query(
        `INSERT INTO audit_entries (organization_id, space_id, actor_type, actor_id, action,
                                    resource_type, resource_id, outcome, detail)
         VALUES ($1,$2,'service_principal',$3,'evidence.auto_title','evidence',$4,'allowed',$5)`,
        [
          job.organization_id,
          job.space_id,
          worker.servicePrincipalId,
          evidenceId,
          JSON.stringify({ source: 'model', length: Array.from(title).length, job_id: job.id }),
        ],
      );
      return { applied: true, length: Array.from(title).length };
    },
  );
}
