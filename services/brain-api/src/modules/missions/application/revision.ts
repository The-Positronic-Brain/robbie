import type { TenantClient } from '@robbie-brain/db';

/**
 * The mission's revision: the journal position at which what an agent is told about it last
 * changed. The snapshot and the context compiler must agree on it, because a client passes one's
 * back to the other as `known_revision`.
 *
 * Mostly that is the last event carrying the mission's id. Linked notes add a second source
 * (ADR 0027): their accepted claims are in the pack, and accepting, correcting or retracting one
 * is an event of the claim, which knows nothing of the missions its note was linked to. Without
 * them a claim could be withdrawn and an agent told that nothing had changed. The same goes for
 * a contradiction flagged on one, and for a premise beneath one that falls, which puts it in
 * doubt. Both can also happen to the mission's own claims from outside it.
 *
 * The command bus lets one command of a space at a time write its events, so a later commit
 * always has the higher sequence. Read the revision BEFORE what it describes: a change landing in
 * between then shows up as a newer revision next time, instead of hiding behind this one.
 *
 * Unlinking a note takes its events out of the second source and is itself a later event of the
 * first, so the revision never goes back.
 */
export async function missionRevision(client: TenantClient, missionId: string): Promise<number> {
  const { rows } = await client.query<{ revision: string }>(
    `WITH RECURSIVE claim_ids(id) AS (
       SELECT s.claim_id
         FROM mission_evidence l JOIN claim_support s ON s.evidence_id = l.evidence_id
        WHERE l.mission_id = $1 AND l.standing = 'confirmed'
       UNION
       SELECT id FROM claims WHERE mission_id = $1
       UNION
       SELECT d.depends_on_claim_id
         FROM claim_ids c JOIN claim_dependencies d ON d.dependent_claim_id = c.id
     )
     SELECT greatest(
       (SELECT max(sequence) FROM events WHERE mission_id = $1),
       (SELECT max(e.sequence) FROM claim_ids c
          JOIN events e ON e.aggregate_type = 'claim' AND e.aggregate_id = c.id),
       (SELECT max(e.sequence) FROM claim_ids c
          JOIN claim_contradictions x ON c.id IN (x.claim_a_id, x.claim_b_id)
          JOIN events e ON e.aggregate_type = 'contradiction' AND e.aggregate_id = x.id),
       0
     )::text AS revision`,
    [missionId],
  );
  return Number(rows[0]?.revision ?? 0);
}
