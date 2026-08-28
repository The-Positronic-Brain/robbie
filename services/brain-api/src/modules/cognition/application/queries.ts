import type { Pool } from 'pg';
import { withTenantTransaction } from '@robbie/db';
import type { ClaimProvenance } from '@robbie/contracts';
import { notFound } from '../../../platform/problem.js';
import type { QueryContext } from '../../missions/application/queries.js';

/**
 * Claim reads (spec §20.2 `/v1/objects/{id}/provenance`).
 */

/**
 * Where a claim came from and what leans on it.
 *
 * §1 keeps "provenance, vigencia, corrección, retractación y olvido" from the original
 * design, and this is where a person actually exercises it: what evidence supports this,
 * what did it come from, what breaks if it turns out to be wrong, and what has the system
 * already recorded about it.
 *
 * The `dependents` list is the honest answer to "what happens if I retract this" — the same
 * set the cascade will flag.
 */
export async function getClaimProvenance(
  pool: Pool,
  ctx: QueryContext,
  claimId: string,
): Promise<ClaimProvenance> {
  return withTenantTransaction(pool, ctx, async (client) => {
    const claim = await client.query<Record<string, unknown>>(
      `SELECT id, organization_id, space_id, mission_id, statement, claim_type, review_state,
              confidence, sensitivity, superseded_by, retracted_at, retraction_reason,
              needs_review_reason, needs_review_since, source_type, model_id, created_at,
              updated_at
       FROM claims
       WHERE id = $1 AND deleted_at IS NULL`,
      [claimId],
    );
    const row = claim.rows[0];
    if (!row) throw notFound();

    const support = await client.query<Record<string, unknown>>(
      `SELECT evidence_id, segment_id, support_type, excerpt
       FROM claim_support
       WHERE claim_id = $1 AND deleted_at IS NULL
       ORDER BY created_at`,
      [claimId],
    );

    const dependsOn = await client.query<Record<string, unknown>>(
      `SELECT d.depends_on_claim_id AS claim_id, c.statement
       FROM claim_dependencies d
       JOIN claims c ON c.id = d.depends_on_claim_id
       WHERE d.dependent_claim_id = $1`,
      [claimId],
    );

    const dependents = await client.query<Record<string, unknown>>(
      `SELECT d.dependent_claim_id AS claim_id, c.statement
       FROM claim_dependencies d
       JOIN claims c ON c.id = d.dependent_claim_id
       WHERE d.depends_on_claim_id = $1`,
      [claimId],
    );

    const contradictions = await client.query<Record<string, unknown>>(
      `SELECT id,
              CASE WHEN claim_a_id = $1 THEN claim_b_id ELSE claim_a_id END AS other_claim_id,
              status
       FROM claim_contradictions
       WHERE claim_a_id = $1 OR claim_b_id = $1`,
      [claimId],
    );

    // The journal is the history; there is no separate audit-of-the-claim table to drift.
    const history = await client.query<{
      sequence: string;
      event_type: string;
      occurred_at: string;
    }>(
      `SELECT sequence, event_type, occurred_at
       FROM events
       WHERE aggregate_type = 'claim' AND aggregate_id = $1
       ORDER BY sequence`,
      [claimId],
    );

    return {
      claim: row,
      support: support.rows,
      depends_on: dependsOn.rows,
      dependents: dependents.rows,
      contradictions: contradictions.rows,
      history: history.rows.map((h) => ({
        sequence: Number(h.sequence),
        event_type: h.event_type,
        occurred_at: h.occurred_at,
      })),
    } as unknown as ClaimProvenance;
  });
}

/**
 * The review queue (§11.2 step 10, K03).
 *
 * Two things a person must be able to find: proposals awaiting a decision, and claims a
 * retraction upstream has cast doubt on. Both are surfaced here because both are the same
 * user action — look at this, decide whether it holds.
 */
export async function listClaimsForReview(
  pool: Pool,
  ctx: QueryContext,
  options: { missionId?: string; limit?: number } = {},
): Promise<{ items: Record<string, unknown>[]; next_cursor: null }> {
  return withTenantTransaction(pool, ctx, async (client) => {
    const { rows } = await client.query<Record<string, unknown>>(
      `SELECT c.id, c.space_id, c.mission_id, c.statement, c.claim_type, c.review_state,
              c.confidence, c.source_type, c.model_id, c.needs_review_reason,
              c.needs_review_since, c.created_at,
              (SELECT count(*) FROM claim_support s
                WHERE s.claim_id = c.id AND s.support_type = 'supports'
                  AND s.deleted_at IS NULL) AS support_count
       FROM claims c
       WHERE c.organization_id = $1
         AND c.space_id = ANY($2::uuid[])
         AND c.deleted_at IS NULL
         AND c.retracted_at IS NULL
         AND ($3::uuid IS NULL OR c.mission_id = $3::uuid)
         AND (c.review_state IN ('proposed', 'tentative') OR c.needs_review_since IS NOT NULL)
       ORDER BY c.needs_review_since DESC NULLS LAST, c.created_at DESC
       LIMIT $4`,
      [
        ctx.organizationId,
        ctx.spaceIds,
        options.missionId ?? null,
        Math.min(options.limit ?? 50, 200),
      ],
    );
    return { items: rows, next_cursor: null };
  });
}
