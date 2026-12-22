import type { TenantClient } from '@robbie-brain/db';
import type { NoteDeletionPreview, NoteDeletionResult } from '@robbie-brain/contracts';
import { dependentsOf, flagDependents } from '../../cognition/application/handlers.js';
import type { CommandInput, HandlerOutcome } from '../../journal/application/command-bus.js';
import { notFound } from '../../../platform/problem.js';

/**
 * Deleting a note for good (ADR 0031). What is erased, and who may, is decided by the database
 * functions of migration 0037; doubt reaches dependent claims the way a withdrawal's does.
 */

const DEPENDENT_REASON = 'A claim this one depends on was deleted with its source.';

async function noteClaims(
  client: TenantClient,
  evidenceId: string,
): Promise<{ erased: string[]; cited: string[] }> {
  const { rows } = await client.query<{ claim_id: string; erased: boolean }>(
    'SELECT claim_id, erased FROM app_note_claims($1)',
    [evidenceId],
  );
  return {
    erased: rows.filter((row) => row.erased).map((row) => row.claim_id),
    cited: rows.filter((row) => !row.erased).map((row) => row.claim_id),
  };
}

export async function previewDeletion(
  client: TenantClient,
  evidenceId: string,
): Promise<NoteDeletionPreview> {
  const may = await client.query<{ can_delete: boolean | null }>(
    'SELECT app_can_delete_note($1) AS can_delete',
    [evidenceId],
  );
  const canDelete = may.rows[0]?.can_delete ?? null;
  if (canDelete === null) throw notFound();

  const { erased, cited } = await noteClaims(client, evidenceId);
  const touched = new Set(cited);
  for (const claimId of erased) {
    const cascade = await dependentsOf(client, claimId, evidenceId);
    for (const id of cascade.flagged) touched.add(id);
  }
  for (const id of erased) touched.delete(id);
  const flagged = await client.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM claims
      WHERE id = ANY($1::uuid[]) AND deleted_at IS NULL AND retracted_at IS NULL
        AND review_state NOT IN ('retracted', 'rejected', 'superseded')`,
    [[...touched]],
  );
  const missions = await client.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM mission_evidence
      WHERE evidence_id = $1 AND standing = 'confirmed'`,
    [evidenceId],
  );
  return {
    can_delete: canDelete,
    claims_deleted: erased.length,
    claims_flagged: flagged.rows[0]?.n ?? 0,
    missions: missions.rows[0]?.n ?? 0,
  };
}

export async function deleteNoteHandler(
  client: TenantClient,
  input: CommandInput<{ evidenceId: string }>,
): Promise<HandlerOutcome<NoteDeletionResult>> {
  const { evidenceId } = input.payload;
  // Refuses, then holds the note. Nothing else runs in the space until the commit, so what is
  // read here is what gets erased.
  await client.query('SELECT app_lock_note($1)', [evidenceId]);
  const { erased } = await noteClaims(client, evidenceId);

  const dependents = new Set<string>();
  for (const claimId of erased) {
    const { flagged } = await flagDependents(
      client,
      claimId,
      DEPENDENT_REASON,
      undefined,
      false,
      evidenceId,
    );
    for (const claim of flagged) dependents.add(claim.claim_id);
  }

  const { rows } = await client.query<{
    erased_claims: string[];
    flagged_claims: string[];
    missions: string[];
  }>('SELECT * FROM app_erase_note($1)', [evidenceId]);
  const outcome = rows[0];
  if (!outcome) throw new Error('Erasing a note returned nothing.');

  const flagged = new Set([...outcome.flagged_claims, ...dependents]);
  for (const id of outcome.erased_claims) flagged.delete(id);

  return {
    aggregateType: 'evidence',
    aggregateId: evidenceId,
    events: [
      {
        type: 'evidence.deleted',
        payload: {
          evidence_id: evidenceId,
          deleted_claim_ids: outcome.erased_claims,
          flagged_claim_ids: [...flagged],
        },
      },
    ],
    related: outcome.missions.map((missionId) => ({
      aggregateType: 'mission',
      aggregateId: missionId,
      missionId,
      events: [
        {
          type: 'mission.evidence_removed',
          payload: { mission_id: missionId, evidence_id: evidenceId },
        },
      ],
    })),
    // The audit keeps who and when, by id. Nothing of the content.
    audit: { action: 'evidence.delete', resourceType: 'evidence', resourceId: evidenceId },
    result: { claims_deleted: outcome.erased_claims.length, claims_flagged: flagged.size },
  };
}
