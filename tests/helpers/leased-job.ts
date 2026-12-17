import type { TestDatabase } from './database.js';

/**
 * An ai_jobs row leased, right now, to a worker of `servicePrincipalId`.
 *
 * Tests that drive a completion's apply step directly need one: every write of a completion
 * holds the job's lease first (migration 0024), so a made-up job id would be refused, as it
 * would be in production.
 */
export async function leasedJob(
  db: TestDatabase,
  scope: { organizationId: string; spaceId: string; servicePrincipalId: string },
  jobType = 'extract_claims',
): Promise<string> {
  const worker = await db.migratorPool.query<{ id: string }>(
    `SELECT register_compute_worker($1, 'test-worker', $2::jsonb, 'secret', 'test') AS id`,
    [scope.servicePrincipalId, JSON.stringify([jobType])],
  );
  const job = await db.migratorPool.query<{ id: string }>(
    `INSERT INTO ai_jobs (organization_id, space_id, job_type, payload, sensitivity,
                          required_capability, status, attempts, leased_by_worker, leased_at,
                          lease_until)
     VALUES ($1, $2, $3, '{}'::jsonb, 'internal', $3, 'leased', 1, $4, now(),
             now() + interval '1 hour')
     RETURNING id`,
    [scope.organizationId, scope.spaceId, jobType, worker.rows[0]!.id],
  );
  return job.rows[0]!.id;
}
