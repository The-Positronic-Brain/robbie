import type { Pool } from 'pg';
import { withTenantTransaction } from '@robbie-brain/db';
import { entitiesForClaim, entityKey, isEntityKind } from '@robbie-brain/domain';
import { linkEntities } from '../../cognition/application/handlers.js';
import { loadEntityGroups } from '../../cognition/application/entity-handlers.js';
import { holdJobLease } from './lease-fence.js';

/**
 * Entities for claims that existed before entities did (ADR 0025).
 *
 * Re-running extraction would not do it: a claim the brain already holds comes back as a
 * duplicate and is dropped, entities and all, and the reworded ones would land in Review as
 * near-duplicates. So this is its own job: the worker is sent the statements of existing claims
 * and returns the names in them; the server links each name under the same rule as fresh
 * extraction (the statement names it AND a segment the claim cites contains it, or contains
 * another name a person declared to be the same thing in this space). Nothing here creates or
 * changes a claim.
 */

export const BACKFILL_BATCH = 40;

export interface BackfillQueued {
  jobs: number;
  claims: number;
}

/**
 * Queue `extract_entities` jobs for the live claims in [spaceIds] that have no entity yet and
 * are not already waiting in such a job. Runs as the person asking: RLS refuses a space they
 * cannot write to, and the jobs carry each claim's sensitivity so §15.2 routes them.
 *
 * The capability is `extract_entities` (migration 0027), not `extract_claims`: a worker from
 * before this job announces only the latter, and must never be handed one it cannot run.
 */
export async function enqueueEntityBackfill(
  pool: Pool,
  ctx: { userId: string; organizationId: string; spaceIds: readonly string[] },
): Promise<BackfillQueued> {
  return withTenantTransaction(pool, ctx, async (client) => {
    const { rows } = await client.query<{
      id: string;
      space_id: string;
      sensitivity: string;
      statement: string;
    }>(
      `SELECT c.id, c.space_id, c.sensitivity, redact_secrets(c.statement) AS statement
         FROM claims c
        WHERE c.space_id = ANY($1::uuid[])
          AND c.deleted_at IS NULL AND c.retracted_at IS NULL
          AND c.review_state IN ('proposed','tentative','accepted')
          AND NOT EXISTS (SELECT 1 FROM claim_entities ce WHERE ce.claim_id = c.id)
          AND EXISTS (SELECT 1 FROM claim_support s
                       WHERE s.claim_id = c.id AND s.segment_id IS NOT NULL
                         AND s.deleted_at IS NULL)
          AND NOT EXISTS (
            SELECT 1 FROM ai_jobs j
             WHERE j.job_type = 'extract_entities' AND j.status IN ('pending','leased')
               AND j.space_id = c.space_id
               AND j.payload -> 'claims' @> jsonb_build_array(jsonb_build_object('claim_id', c.id)))
        ORDER BY c.space_id, c.sensitivity, c.created_at`,
      [ctx.spaceIds],
    );
    const groups = new Map<string, typeof rows>();
    for (const row of rows) {
      const key = `${row.space_id}:${row.sensitivity}`;
      groups.set(key, [...(groups.get(key) ?? []), row]);
    }
    let jobs = 0;
    for (const group of groups.values()) {
      for (let i = 0; i < group.length; i += BACKFILL_BATCH) {
        const batch = group.slice(i, i + BACKFILL_BATCH);
        await client.query(
          `INSERT INTO ai_jobs (organization_id, space_id, job_type, payload, sensitivity,
                                required_capability)
           VALUES ($1,$2,'extract_entities',$3::jsonb,$4,'extract_entities')`,
          [
            ctx.organizationId,
            batch[0]!.space_id,
            JSON.stringify({
              claims: batch.map((c) => ({ claim_id: c.id, statement: c.statement })),
            }),
            batch[0]!.sensitivity,
          ],
        );
        jobs += 1;
      }
    }
    return { jobs, claims: rows.length };
  });
}

export interface BackfillJob {
  id: string;
  attempts: number;
  organization_id: string;
  space_id: string;
  payload: { claims?: { claim_id: string }[] };
}

export interface BackfillOutcome {
  claims: number;
  linked: number;
  entitiesUnlinked: number;
}

/**
 * Link the names a worker returned to the claims of its job. The sources are read again from
 * the database, not from anything the worker sent: it only ever saw the statements.
 */
export async function applyEntityBackfill(
  pool: Pool,
  job: BackfillJob,
  worker: { servicePrincipalId: string },
  listed: readonly { name: string; kind: string }[],
): Promise<BackfillOutcome> {
  const tenant = {
    userId: null,
    organizationId: job.organization_id,
    spaceIds: [job.space_id],
    servicePrincipalId: worker.servicePrincipalId,
  };
  const claimIds = (job.payload.claims ?? []).map((c) => c.claim_id);
  return withTenantTransaction(pool, tenant, async (client) => {
    await holdJobLease(client, job, worker.servicePrincipalId);
    const { rows } = await client.query<{ id: string; statement: string; sources: string }>(
      `SELECT c.id, c.statement,
              string_agg(COALESCE(s.egress_text, s.content) || E'\\n' ||
                         COALESCE(redact_secrets(s.speaker), ''), E'\\n') AS sources
         FROM claims c
         JOIN claim_support cs ON cs.claim_id = c.id AND cs.deleted_at IS NULL
         JOIN document_segments s ON s.id = cs.segment_id AND s.deleted_at IS NULL
        WHERE c.id = ANY($1::uuid[]) AND c.space_id = $2
          AND c.deleted_at IS NULL AND c.retracted_at IS NULL
        GROUP BY c.id, c.statement`,
      [claimIds, job.space_id],
    );
    const groups = await loadEntityGroups(
      client,
      job.space_id,
      listed.flatMap((e) =>
        typeof e.name === 'string' && entityKey(e.name) ? [entityKey(e.name)] : [],
      ),
    );
    const outcome: BackfillOutcome = { claims: rows.length, linked: 0, entitiesUnlinked: 0 };
    const used = new Set<string>();
    for (const claim of rows) {
      const { kept } = entitiesForClaim(listed, claim.statement, claim.sources, groups);
      for (const e of kept) used.add(entityKey(e.name));
      outcome.linked += await linkEntities(
        client,
        { organizationId: job.organization_id, spaceId: job.space_id, actorId: null },
        claim.id,
        kept,
      );
    }
    const listedKeys = new Set(
      listed.flatMap((e) =>
        typeof e.name === 'string' && isEntityKind(e.kind) && entityKey(e.name)
          ? [entityKey(e.name)]
          : [],
      ),
    );
    outcome.entitiesUnlinked = [...listedKeys].filter((k) => !used.has(k)).length;
    return outcome;
  });
}
