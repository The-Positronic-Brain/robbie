import type { Pool } from 'pg';
import { Value } from '@sinclair/typebox/value';
import { withSystemTransaction, withTenantTransaction } from '@robbie/db';
import { verifyClientSecret } from '@robbie/domain';
import { EmbedJobOutput, type LeasedJob } from '@robbie/contracts';
import { badRequest, forbidden, notFound, unauthenticated } from '../../../platform/problem.js';

/**
 * The server half of the compute worker protocol (spec §15.3, Epic G03/G04).
 *
 * Every function here is written from one assumption: the caller is outside the trust
 * boundary and may be compromised (§19.1, "worker comprometido"). So a worker can only ever
 * see the payload of a job it currently holds a lease on, can only complete a job it leased,
 * and cannot widen its own sensitivity ceiling.
 */

/**
 * Ordering is enforced in SQL now (migration 0016 clamps a worker's requested ceiling against
 * its principal's limit), so this is only a type here. Keeping the clamp in one place means
 * the two layers cannot disagree about which ceiling is higher.
 */
type Sensitivity = 'public' | 'internal' | 'confidential' | 'secret';

export interface AuthenticatedWorker {
  servicePrincipalId: string;
  organizationId: string;
  capabilities: readonly string[];
}

/** Client-credentials grant (§7.5). Never a reused human session. */
export async function authenticateClient(
  pool: Pool,
  clientId: string,
  clientSecret: string,
): Promise<AuthenticatedWorker> {
  return withSystemTransaction(pool, async (client) => {
    // Via the bootstrap resolver (migration 0016): at this point no tenant context exists —
    // resolving the tenant is precisely what this call is for — so a direct SELECT would be
    // filtered to nothing by RLS.
    const { rows } = await client.query<{
      id: string;
      organization_id: string;
      secret_hash: string;
      capabilities: string[];
      revoked_at: string | null;
    }>('SELECT * FROM resolve_service_principal($1)', [clientId]);
    const principal = rows[0];

    // An unknown client and a wrong secret must be indistinguishable, including in timing:
    // verifying against a dummy hash keeps the work comparable either way.
    const stored = principal?.secret_hash ?? 'scrypt$16384$00$00';
    const ok = verifyClientSecret(clientSecret, stored);

    if (!principal || !ok || principal.revoked_at) {
      throw unauthenticated('Invalid client credentials.');
    }

    return {
      servicePrincipalId: principal.id,
      organizationId: principal.organization_id,
      capabilities: principal.capabilities ?? [],
    };
  });
}

/**
 * Register a worker process (§15.3 step 1–2).
 *
 * The requested ceiling is CLAMPED to what the service principal was granted, never taken at
 * face value. A worker that could declare `secret` would be able to route the owner's most
 * protected documents to itself simply by asking (§15.2).
 */
export async function registerWorker(
  pool: Pool,
  worker: AuthenticatedWorker,
  registration: {
    name: string;
    capabilities: readonly string[];
    sensitivityCeiling?: string;
    version?: string;
  },
): Promise<{ workerId: string; organizationId: string; sensitivityCeiling: Sensitivity }> {
  // Capabilities are intersected with what the principal is allowed to advertise, so a
  // worker cannot volunteer for job types it was never approved for.
  const capabilities =
    worker.capabilities.length > 0
      ? registration.capabilities.filter((c) => worker.capabilities.includes(c))
      : [...registration.capabilities];

  if (capabilities.length === 0) {
    throw forbidden('None of the requested capabilities are granted to this service principal.');
  }

  const requested = (registration.sensitivityCeiling ?? 'internal') as Sensitivity;

  return withSystemTransaction(pool, async (client) => {
    // The function clamps the ceiling against the principal's own limit and reads the
    // organization from the principal — neither is taken from the request (§15.2).
    const { rows } = await client.query<{ register_compute_worker: string | null }>(
      'SELECT register_compute_worker($1,$2,$3::jsonb,$4,$5)',
      [
        worker.servicePrincipalId,
        registration.name,
        JSON.stringify(capabilities),
        requested,
        registration.version ?? null,
      ],
    );
    const workerId = rows[0]?.register_compute_worker;
    if (!workerId) throw forbidden('This service principal cannot register a worker.');

    const granted = await client.query<{ ceiling: Sensitivity }>(
      'SELECT sensitivity_ceiling AS ceiling FROM compute_workers WHERE id = $1',
      [workerId],
    );
    return {
      workerId,
      organizationId: worker.organizationId,
      // Echoed after clamping, so a worker can see what it was actually granted rather than
      // assuming it got what it asked for.
      sensitivityCeiling: granted.rows[0]?.ceiling ?? 'internal',
    };
  });
}

export async function heartbeat(
  pool: Pool,
  worker: AuthenticatedWorker,
  workerId: string,
): Promise<void> {
  await withSystemTransaction(pool, async (client) => {
    const { rows } = await client.query<{ worker_heartbeat: boolean }>(
      'SELECT worker_heartbeat($1,$2)',
      [workerId, worker.servicePrincipalId],
    );
    // A worker id belonging to someone else must look exactly like one that does not exist.
    if (!rows[0]?.worker_heartbeat) throw notFound();
  });
}

/**
 * Lease jobs (§15.3 step 3–4, §15.4).
 *
 * Three filters decide what a worker may take, and all three are in SQL rather than in the
 * caller's request:
 *
 *   1. the job's organization must match the worker's principal — §15.3, a worker registered
 *      by one organization cannot process another's memory;
 *   2. the job's required capability must be one the worker actually holds;
 *   3. the job's sensitivity must not exceed the worker's ceiling — §15.2's routing rule,
 *      enforced rather than trusted.
 */
export async function leaseJobs(
  pool: Pool,
  worker: AuthenticatedWorker,
  request: {
    workerId: string;
    capabilities: readonly string[];
    maxJobs?: number;
    leaseSeconds?: number;
  },
): Promise<LeasedJob[]> {
  const maxJobs = Math.min(request.maxJobs ?? 1, 10);
  const leaseSeconds = Math.min(Math.max(request.leaseSeconds ?? 300, 30), 3600);

  return withSystemTransaction(pool, async (client) => {
    // Capability intersection, organization matching and the sensitivity ceiling are all
    // enforced inside lease_ai_jobs (migration 0016) — the queue is installation-wide and a
    // job's space is unknown until it is claimed, so this cannot be a space-scoped query.
    const { rows } = await client.query<{
      id: string;
      job_type: string;
      payload: unknown;
      lease_until: string;
      attempts: number;
    }>('SELECT * FROM lease_ai_jobs($1,$2,$3::text[],$4,$5)', [
      request.workerId,
      worker.servicePrincipalId,
      request.capabilities,
      maxJobs,
      leaseSeconds,
    ]);

    return rows.map((row) => ({
      id: row.id,
      job_type: row.job_type,
      payload: row.payload,
      lease_until: row.lease_until,
      attempt: row.attempts,
    }));
  });
}

export async function completeJob(
  pool: Pool,
  worker: AuthenticatedWorker,
  jobId: string,
  completion: { output: unknown; modelId?: string; promptVersion?: string; durationMs?: number },
): Promise<{ accepted: boolean }> {
  const job = await withSystemTransaction(pool, async (client) => {
    const { rows } = await client.query<{
      id: string;
      organization_id: string;
      space_id: string;
      job_type: string;
      payload: { segments?: { segment_id: string }[]; dimensions?: number };
      attempts: number;
      leased_by_worker: string | null;
    }>('SELECT * FROM resolve_leased_job($1,$2,true)', [jobId, worker.servicePrincipalId]);
    return rows[0] ?? null;
  });

  // No lease, an expired lease, or someone else's job — all the same answer, because telling
  // them apart tells a caller which job ids exist (§8.4).
  if (!job) throw notFound();

  if (job.job_type !== 'embed') {
    throw badRequest(`Unsupported job type '${job.job_type}'.`);
  }

  if (!Value.Check(EmbedJobOutput, completion.output)) {
    return recordFailure(
      pool,
      job,
      worker,
      'schema_validation_failed',
      'Result did not match the schema for an embed job.',
      false,
    );
  }

  const output = completion.output as { embeddings: { segment_id: string; vector: number[] }[] };
  const requested = new Set((job.payload.segments ?? []).map((s) => s.segment_id));
  const dimensions = job.payload.dimensions ?? 384;

  for (const embedding of output.embeddings) {
    // A returned segment_id that was not in the job is either a bug or an attempt to write
    // a vector over a segment the worker was never shown.
    if (!requested.has(embedding.segment_id)) {
      return recordFailure(
        pool,
        job,
        worker,
        'segment_not_in_job',
        'Result referenced a segment that was not part of this job.',
        false,
      );
    }
    if (embedding.vector.length !== dimensions) {
      return recordFailure(
        pool,
        job,
        worker,
        'wrong_dimensions',
        `Expected ${dimensions}-dimensional vectors, got ${embedding.vector.length}.`,
        false,
      );
    }
    if (embedding.vector.some((v) => !Number.isFinite(v))) {
      return recordFailure(
        pool,
        job,
        worker,
        'non_finite_values',
        'Vector contained NaN or Infinity.',
        false,
      );
    }
  }

  // The write happens under the JOB's tenant context, not the worker's request — the worker
  // never chooses which space it writes into.
  await withTenantTransaction(
    pool,
    {
      userId: null,
      organizationId: job.organization_id,
      spaceIds: [job.space_id],
      servicePrincipalId: worker.servicePrincipalId,
    },
    async (client) => {
      for (const embedding of output.embeddings) {
        await client.query(
          `INSERT INTO segment_embeddings (segment_id, model_id, organization_id, space_id,
                                           embedding)
           VALUES ($1,$2,$3,$4,$5::vector)
           ON CONFLICT (segment_id, model_id)
           DO UPDATE SET embedding = EXCLUDED.embedding, created_at = now()`,
          [
            embedding.segment_id,
            completion.modelId ?? 'unknown',
            job.organization_id,
            job.space_id,
            `[${embedding.vector.join(',')}]`,
          ],
        );
        await client.query('UPDATE document_segments SET embedded_at = now() WHERE id = $1', [
          embedding.segment_id,
        ]);
      }
    },
  );

  await withSystemTransaction(pool, async (client) => {
    // G08 — one row per attempt, recording which model and prompt produced what. Vectors are
    // not kept here: they are large, and the accepted ones already live in segment_embeddings.
    await client.query('SELECT finish_ai_job($1,true,false,NULL,NULL,$2,$3,$4,$5::jsonb)', [
      job.id,
      completion.modelId ?? null,
      completion.promptVersion ?? null,
      completion.durationMs ?? null,
      JSON.stringify({ embedded_segments: output.embeddings.length }),
    ]);
  });

  return { accepted: true };
}

async function recordFailure(
  pool: Pool,
  job: { id: string; organization_id: string; attempts: number; leased_by_worker: string | null },
  _worker: AuthenticatedWorker,
  errorCode: string,
  message: string,
  retryable: boolean,
): Promise<{ accepted: false }> {
  await withSystemTransaction(pool, async (client) => {
    await client.query('SELECT finish_ai_job($1,false,$2,$3,$4,NULL,NULL,NULL,NULL)', [
      job.id,
      retryable,
      errorCode,
      message.slice(0, 2000),
    ]);
  });
  return { accepted: false };
}

export async function failJob(
  pool: Pool,
  worker: AuthenticatedWorker,
  jobId: string,
  failure: { errorCode: string; message: string; retryable?: boolean },
): Promise<void> {
  const job = await withSystemTransaction(pool, async (client) => {
    // require_unexpired = false: a worker reporting its own failure after a lease lapsed is
    // still useful information, and refusing it would only lose the error message.
    const { rows } = await client.query<{
      id: string;
      organization_id: string;
      attempts: number;
      leased_by_worker: string | null;
    }>('SELECT * FROM resolve_leased_job($1,$2,false)', [jobId, worker.servicePrincipalId]);
    return rows[0] ?? null;
  });
  if (!job) throw notFound();

  await recordFailure(
    pool,
    job,
    worker,
    failure.errorCode,
    failure.message,
    failure.retryable ?? true,
  );
}
