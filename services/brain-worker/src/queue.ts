import type { Pool } from 'pg';
import { withSystemTransaction, withTenantTransaction, type TenantClient } from '@robbie-brain/db';
import { backoffDelayMs } from '@robbie-brain/domain';

/**
 * The outbox consumer (spec §15.4).
 *
 * Leasing, not locking. A worker claims a job with FOR UPDATE SKIP LOCKED and holds a
 * time-bounded lease; if the process dies, the lease expires and the job returns to the pool
 * rather than being stranded until someone notices. PostgreSQL's own documentation notes that
 * SKIP LOCKED gives an inconsistent view for general queries but is exactly right for queue
 * tables — which is what this is.
 *
 * The two-transaction shape is deliberate and is the security-relevant part:
 *
 *   1. LEASE  — as robbie_worker, across tenants, because the queue is installation-wide and
 *               a job's owner is unknown until it is claimed. Touches only outbox_jobs.
 *   2. WORK   — in a fresh transaction carrying THAT job's organization and space context, so
 *               every row the handler reads or writes passes the same RLS policies as a user
 *               request. A handler cannot reach beyond the tenant that enqueued its job.
 */

export interface Job {
  id: string;
  organizationId: string;
  spaceId: string;
  jobType: string;
  payload: unknown;
  attempts: number;
  maxAttempts: number;
  traceId: string | null;
}

export type JobHandler = (client: TenantClient, job: Job) => Promise<void>;

export interface QueueOptions {
  workerId: string;
  leaseSeconds?: number;
  batchSize?: number;
}

interface JobRow {
  id: string;
  organization_id: string;
  space_id: string;
  job_type: string;
  payload: unknown;
  attempts: number;
  max_attempts: number;
  trace_id: string | null;
}

/** Claim up to `batchSize` runnable jobs of the given types. */
export async function leaseJobs(
  pool: Pool,
  jobTypes: readonly string[],
  options: QueueOptions,
): Promise<Job[]> {
  const { workerId, leaseSeconds = 60, batchSize = 5 } = options;

  return withSystemTransaction(pool, async (client) => {
    const { rows } = await client.query<JobRow>(
      `WITH claimable AS (
         SELECT id FROM outbox_jobs
         WHERE job_type = ANY($1::text[])
           AND run_after <= now()
           AND (
             status = 'pending'
             -- Reclaim jobs whose worker died mid-flight; the expired lease is the signal.
             OR (status = 'leased' AND lease_until < now())
           )
         ORDER BY run_after
         FOR UPDATE SKIP LOCKED
         LIMIT $2
       )
       UPDATE outbox_jobs o
       SET status = 'leased',
           leased_by = $3,
           leased_at = now(),
           lease_until = now() + make_interval(secs => $4::double precision),
           attempts = o.attempts + 1,
           updated_at = now()
       FROM claimable c
       WHERE o.id = c.id
       RETURNING o.id, o.organization_id, o.space_id, o.job_type, o.payload,
                 o.attempts, o.max_attempts, o.trace_id`,
      [jobTypes, batchSize, workerId, leaseSeconds],
    );

    return rows.map((row) => ({
      id: row.id,
      organizationId: row.organization_id,
      spaceId: row.space_id,
      jobType: row.job_type,
      payload: row.payload,
      attempts: row.attempts,
      maxAttempts: row.max_attempts,
      traceId: row.trace_id,
    }));
  });
}

/**
 * Execute one job under its own tenant context, then record the outcome.
 *
 * `userId: null` is intentional: the worker is not acting as a person. Under the policies in
 * migration 0005 that means has_space_permission() returns false, so a handler CANNOT write
 * to tenant tables through the normal user policies — which is why `capture.index` runs its
 * writes through a system context on tables it is explicitly permitted to touch. Making the
 * worker impersonate the capturing user would have been easier and wrong: §3.4 says models
 * and background processes produce proposals, they do not inherit a human's authority.
 */
export async function runJob(
  pool: Pool,
  job: Job,
  handler: JobHandler,
  log: (message: string, fields: Record<string, unknown>) => void,
): Promise<void> {
  try {
    await withTenantTransaction(
      pool,
      { userId: null, organizationId: job.organizationId, spaceIds: [job.spaceId] },
      async (client) => handler(client, job),
    );

    const held = await recordOutcome(pool, job, 'succeeded', null, 0);
    if (!held) return log('job no longer held, outcome dropped', { job_id: job.id });
    log('job succeeded', { job_id: job.id, job_type: job.jobType, trace_id: job.traceId });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const dead = job.attempts >= job.maxAttempts;

    const held = await recordOutcome(
      pool,
      job,
      dead ? 'dead' : 'pending',
      message.slice(0, 2000),
      dead ? 0 : backoffDelayMs(job.attempts) / 1000,
    );
    // Its words may be of a note that has since been deleted, so they are not logged either.
    if (!held) return log('job no longer held, outcome dropped', { job_id: job.id });

    log(dead ? 'job dead-lettered' : 'job failed, will retry', {
      job_id: job.id,
      job_type: job.jobType,
      attempts: job.attempts,
      trace_id: job.traceId,
      error: message,
    });
  }
}

/**
 * Write how a job went, only while this run still holds it: `attempts` names the lease. A job
 * closed meanwhile (its note was deleted, ADR 0031) or taken again by another worker is left as
 * it is.
 */
async function recordOutcome(
  pool: Pool,
  job: Job,
  status: 'succeeded' | 'pending' | 'dead',
  error: string | null,
  delaySeconds: number,
): Promise<boolean> {
  return withSystemTransaction(pool, async (client) => {
    const { rowCount } = await client.query(
      `UPDATE outbox_jobs
          SET status = $3,
              last_error = $4,
              run_after = CASE WHEN $3 = 'succeeded' THEN run_after
                               ELSE now() + make_interval(secs => $5::double precision) END,
              lease_until = NULL,
              updated_at = now()
        WHERE id = $1 AND status = 'leased' AND attempts = $2`,
      [job.id, job.attempts, status, error, delaySeconds],
    );
    return rowCount === 1;
  });
}
