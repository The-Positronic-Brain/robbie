import type { Pool } from 'pg';
import { withTenantTransaction, type TenantClient, type TenantContext } from '@robbie-brain/db';
import { nearlyIdenticalNames } from '@robbie-brain/domain';
import type { ClaimProvenance } from '@robbie-brain/contracts';
import { notFound } from '../../../platform/problem.js';
import type { QueryContext } from '../../missions/application/queries.js';

/**
 * Claim reads (spec §20.2 `/v1/objects/{id}/provenance`).
 */

/**
 * What a corrected source means for a claim (ADR 0028), for a row `c` of `claims`:
 *
 * - `version`: what a command on this claim names as `expected_version`;
 * - `version_required`: a source of it was corrected at some point, so an accept has to name the
 *   version, even after a new reading has lifted `source_corrected`;
 * - `source_corrected`: the note was corrected after the claim was made from it, and neither a
 *   new reading nor a person has looked at the claim since. Accepting it needs the version;
 * - `replaces`: the earlier claims this one took the place of;
 * - `correction_of`: the accepted claim this proposal is a new wording of, while that claim is
 *   still accepted.
 */
const CORRECTED_SOURCE_COLUMNS = `
              COALESCE((SELECT v.version FROM aggregate_versions v
                         WHERE v.aggregate_type = 'claim' AND v.aggregate_id = c.id), 0) AS version,
              src.corrected_at IS NOT NULL AS source_corrected,
              src.corrected_at AS source_corrected_at,
              (c.retracted_at IS NULL AND c.review_state IN ('proposed','tentative','accepted')
               AND (c.accept_needs_version OR src.corrected_at IS NOT NULL)) AS version_required,
              COALESCE((SELECT json_agg(json_build_object('claim_id', p.id,
                                                          'statement', p.statement)
                                        ORDER BY p.created_at, p.id)
                          FROM claims p
                         WHERE p.superseded_by = c.id AND p.deleted_at IS NULL),
                       '[]'::json) AS replaces,
              (SELECT json_build_object('claim_id', o.id, 'statement', o.statement)
                 FROM claims o
                WHERE o.id = c.proposed_correction_of
                  AND c.review_state IN ('proposed','tentative')
                  AND o.review_state = 'accepted' AND o.retracted_at IS NULL
                  AND o.deleted_at IS NULL) AS correction_of`;
const CORRECTED_SOURCE_JOIN = `
       LEFT JOIN LATERAL (
         SELECT max(cs.source_corrected_at) AS corrected_at FROM claim_support cs
          WHERE cs.claim_id = c.id AND cs.deleted_at IS NULL
            AND c.review_state IN ('proposed','tentative','accepted') AND c.retracted_at IS NULL
       ) src ON true`;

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
  ctx: TenantContext,
  claimId: string,
): Promise<ClaimProvenance> {
  return withTenantTransaction(pool, ctx, async (client) => {
    const claim = await client.query<Record<string, unknown>>(
      `SELECT c.id, c.organization_id, c.space_id, c.mission_id, c.statement, c.claim_type,
              c.review_state, c.confidence, c.sensitivity, c.superseded_by, c.retracted_at,
              c.retraction_reason, c.needs_review_reason, c.needs_review_since, c.source_type,
              c.model_id, c.created_at, c.updated_at, agent_author(c.created_by_sp) AS agent,
              ${CORRECTED_SOURCE_COLUMNS}
       FROM claims c
       ${CORRECTED_SOURCE_JOIN}
       WHERE c.id = $1 AND c.deleted_at IS NULL`,
      [claimId],
    );
    const row = claim.rows[0];
    if (!row) throw notFound();

    const support = await client.query<Record<string, unknown>>(
      `SELECT evidence_id, segment_id, support_type, excerpt,
              source_corrected_at IS NOT NULL AS source_corrected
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
              c.needs_review_since, c.created_at, agent_author(c.created_by_sp) AS agent,
              (SELECT count(*) FROM claim_support s
                WHERE s.claim_id = c.id AND s.support_type = 'supports'
                  AND s.deleted_at IS NULL) AS support_count,
              -- Both tables under the caller's RLS: a note they cannot see is null.
              (SELECT e.id FROM claim_support s
                 JOIN evidence e ON e.id = s.evidence_id AND e.deleted_at IS NULL
                WHERE s.claim_id = c.id AND s.support_type = 'supports' AND s.deleted_at IS NULL
                ORDER BY s.created_at, s.id LIMIT 1) AS evidence_id,
              ${CORRECTED_SOURCE_COLUMNS}
       FROM claims c
       ${CORRECTED_SOURCE_JOIN}
       WHERE c.organization_id = $1
         AND c.space_id = ANY($2::uuid[])
         AND c.deleted_at IS NULL
         AND c.retracted_at IS NULL
         AND c.review_state NOT IN ('rejected', 'superseded')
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

/**
 * What the system believed, on two independent clocks (December review, finding 6).
 *
 * - **known at K** — the transaction axis: what had been recorded, accepted, corrected or
 *   retracted by K. "What did the agent think in March, before the budget changed?"
 * - **valid at V** — the world axis: whether the claim's own `valid_from`/`valid_to` window
 *   covers V. "Which constraints applied in Q1?"
 *
 * The current-state queries cannot answer either. `claims.review_state` is a *present* fact: a
 * claim corrected last week reads `superseded` today and would vanish from any "as of March"
 * query that filtered on it, which is exactly the belief the question asks about. So state
 * changes are reconstructed from their own timestamps instead: acceptance from the journal,
 * retraction from `retracted_at`, supersession from the successor's creation time.
 *
 * Rejected claims and erased rows (`deleted_at`) never appear: §19.5 separates withdrawing a
 * belief, which this can replay, from erasing the record, which it must not.
 */
export async function getBeliefsAsOf(
  pool: Pool,
  ctx: QueryContext,
  options: {
    missionId?: string;
    knownAt?: string;
    validAt?: string;
    limit?: number;
    order?: 'oldest' | 'newest';
  } = {},
): Promise<{
  known_at: string;
  valid_at: string;
  items: Record<string, unknown>[];
  /** True when more claims matched than `limit` allowed; absent-from-items is not absent-from-memory. */
  truncated: boolean;
  /**
   * The order applied, echoed so a client can tell which end a cut kept. A client must read
   * this rather than infer it from the items (ties on `accepted_at` make that ambiguous) or
   * assume its request was honoured (a server without the parameter ignores it).
   */
  order: 'oldest' | 'newest';
}> {
  return withTenantTransaction(pool, ctx, (client) => selectBeliefs(client, ctx, options));
}

/**
 * What counts as a belief, in SQL, so every reader of "live claims" agrees: the graph, the
 * review of what was believed as of a moment, and the claim counts of entities. Parameters:
 * $1 organisation, $2 spaces, $3 mission or null, $4 known at, $5 valid at.
 */
const BELIEF_TIMED_CTE = `timed AS (
       SELECT c.id, c.space_id, c.mission_id, c.statement, c.claim_type, c.confidence,
              c.sensitivity, c.supersedes, c.superseded_by, c.retracted_at,
              c.valid_from, c.valid_to, c.created_at,
              COALESCE(
                (SELECT min(e.occurred_at) FROM events e
                  WHERE e.aggregate_type = 'claim' AND e.aggregate_id = c.id
                    AND e.event_type = 'claim.accepted'),
                -- A correction by a person is accepted at creation and emits no
                -- claim.accepted event of its own.
                CASE WHEN c.supersedes IS NOT NULL AND c.source_type = 'user'
                     THEN c.created_at END
              ) AS accepted_at,
              -- A proposed correction takes its place when a person accepts it, not when it
              -- was proposed (ADR 0028); a person's own correction does so when it is made.
              (SELECT COALESCE(
                        (SELECT min(e.occurred_at) FROM events e
                          WHERE e.aggregate_type = 'claim' AND e.aggregate_id = s.id
                            AND e.event_type = 'claim.accepted'),
                        s.created_at)
                 FROM claims s WHERE s.id = c.superseded_by) AS superseded_at
       FROM claims c
       WHERE c.organization_id = $1
         AND c.space_id = ANY($2::uuid[])
         AND c.deleted_at IS NULL
         AND c.review_state <> 'rejected'
         AND ($3::uuid IS NULL OR c.mission_id = $3::uuid)
     )`;
const BELIEF_PREDICATE = `accepted_at IS NOT NULL AND accepted_at <= $4::timestamptz
       AND (retracted_at IS NULL OR retracted_at > $4::timestamptz)
       AND (superseded_at IS NULL OR superseded_at > $4::timestamptz)
       AND (valid_from IS NULL OR valid_from <= $5::timestamptz)
       AND (valid_to IS NULL OR valid_to > $5::timestamptz)`;

type BeliefOptions = Parameters<typeof getBeliefsAsOf>[2];

/** The body of [getBeliefsAsOf], inside a transaction the caller already holds. */
async function selectBeliefs(
  client: TenantClient,
  ctx: QueryContext,
  options: NonNullable<BeliefOptions>,
): Promise<Awaited<ReturnType<typeof getBeliefsAsOf>>> {
  const now = (await client.query<{ now: string }>('SELECT now()::text AS now')).rows[0]!.now;
  const knownAt = options.knownAt ?? now;
  const validAt = options.validAt ?? knownAt;

  const limit = Math.min(options.limit ?? 100, 500);
  const { rows } = await client.query<Record<string, unknown>>(
    `WITH ${BELIEF_TIMED_CTE}
     SELECT id, space_id, mission_id, statement, claim_type, confidence, sensitivity,
            accepted_at, retracted_at, superseded_at, valid_from, valid_to
     FROM timed
     WHERE ${BELIEF_PREDICATE}
     ORDER BY ${options.order === 'newest' ? 'accepted_at DESC, id DESC' : 'accepted_at, id'}
     LIMIT $6`,
    [ctx.organizationId, ctx.spaceIds, options.missionId ?? null, knownAt, validAt, limit + 1],
  );
  return {
    known_at: knownAt,
    valid_at: validAt,
    items: rows.slice(0, limit),
    truncated: rows.length > limit,
    order: options.order ?? 'oldest',
  };
}

/**
 * Kinds of node in the belief graph. `entity` (a person, organisation, project or place a claim
 * names) is only sent to a caller that asks for it: a client written before it existed may not
 * know how to draw a kind it has never seen.
 */
export type GraphNodeKind = 'claim' | 'evidence' | 'mission' | 'entity';
export type GraphEdgeKind =
  'supports' | 'refutes' | 'depends_on' | 'contradicts' | 'in_mission' | 'mentions';

export interface BeliefGraph {
  nodes: {
    id: string;
    kind: GraphNodeKind;
    label: string;
    space_id: string;
    detail: string | null;
    at: string | null;
    /** Claim nodes only: the claim's real state (`accepted`, or `proposed`/`tentative` when asked for). */
    review_state?: string;
    /** Claim nodes only: a person was asked to look at this claim again. */
    needs_review?: boolean;
    /** Claim nodes only: why, when `needs_review`. */
    needs_review_reason?: string | null;
    /** Claim nodes only: an open contradiction joins it to another claim in this graph. */
    contested?: boolean;
  }[];
  edges: { source: string; target: string; kind: GraphEdgeKind; detail: string | null }[];
  /** More claims were believed than `limit`; the newest were kept. */
  truncated: boolean;
}

/**
 * What the brain believes now, as a graph: accepted claims, the evidence that supports them,
 * the missions they belong to, and how claims rest on or contradict one another.
 *
 * Built from the same belief set as `getBeliefsAsOf` (newest kept past the limit), in one
 * transaction so the edges match the nodes. An edge appears only when both its ends are in
 * the graph: a dependency on a claim since withdrawn is not drawn as a line to nowhere.
 */
export async function getBeliefGraph(
  pool: Pool,
  ctx: QueryContext,
  options: { limit?: number; entities?: boolean; includeProposed?: boolean } = {},
): Promise<BeliefGraph> {
  return withTenantTransaction(pool, ctx, async (client) => {
    const limit = Math.min(options.limit ?? 200, 500);
    const beliefs = await selectBeliefs(client, ctx, { order: 'newest', limit });
    const claims = beliefs.items as {
      id: string;
      space_id: string;
      mission_id: string | null;
      statement: string;
      claim_type: string | null;
      accepted_at: string | Date | null;
    }[];
    let truncated = beliefs.truncated;
    if (options.includeProposed) {
      // Opt-in: claims still waiting for a person. Same organisation, same spaces, and the
      // same RLS-scoped client as the accepted set; only the state filter differs.
      const pending = await client.query<(typeof claims)[number]>(
        `SELECT id, space_id, mission_id, statement, claim_type, created_at AS accepted_at
           FROM claims
          WHERE organization_id = $1 AND space_id = ANY($2::uuid[])
            AND deleted_at IS NULL AND retracted_at IS NULL
            AND review_state IN ('proposed','tentative')
          ORDER BY created_at DESC, id DESC
          LIMIT $3`,
        [ctx.organizationId, ctx.spaceIds, limit + 1],
      );
      if (pending.rows.length > limit) truncated = true;
      claims.push(...pending.rows.slice(0, limit));
    }
    const standing = await client.query<{
      id: string;
      review_state: string;
      needs_review_since: Date | null;
      needs_review_reason: string | null;
    }>(
      `SELECT id, review_state, needs_review_since, needs_review_reason
         FROM claims
        WHERE id = ANY($1::uuid[]) AND organization_id = $2 AND space_id = ANY($3::uuid[])`,
      [claims.map((c) => c.id), ctx.organizationId, ctx.spaceIds],
    );
    const standingById = new Map(standing.rows.map((r) => [r.id, r]));
    const claimIds = claims.map((c) => c.id);
    const iso = (v: string | Date | null) =>
      v === null ? null : v instanceof Date ? v.toISOString() : v;

    const support = await client.query<{
      claim_id: string;
      evidence_id: string;
      support_type: string;
      space_id: string;
      title: string | null;
      kind: string;
      source_type: string;
      created_at: Date;
    }>(
      // One row per claim, evidence and direction: the same note can both support a claim (one
      // passage) and count against it (another), and collapsing the pair would hide one of them.
      `SELECT DISTINCT ON (s.claim_id, s.evidence_id, s.support_type)
              s.claim_id, s.evidence_id, s.support_type,
              e.space_id, COALESCE(e.title, e.auto_title) AS title, e.kind, e.source_type,
              e.created_at
         FROM claim_support s
         JOIN evidence e ON e.id = s.evidence_id
        WHERE s.claim_id = ANY($1::uuid[]) AND s.deleted_at IS NULL
          AND e.deleted_at IS NULL AND e.space_id = ANY($2::uuid[])
        ORDER BY s.claim_id, s.evidence_id, s.support_type, s.created_at`,
      [claimIds, ctx.spaceIds],
    );
    const dependencies = await client.query<{
      dependent_claim_id: string;
      depends_on_claim_id: string;
      dependency_type: string;
    }>(
      `SELECT dependent_claim_id, depends_on_claim_id, dependency_type
         FROM claim_dependencies
        WHERE dependent_claim_id = ANY($1::uuid[]) AND depends_on_claim_id = ANY($1::uuid[])`,
      [claimIds],
    );
    const contradictions = await client.query<{
      claim_a_id: string;
      claim_b_id: string;
      status: string;
    }>(
      `SELECT claim_a_id, claim_b_id, status
         FROM claim_contradictions
        WHERE claim_a_id = ANY($1::uuid[]) AND claim_b_id = ANY($1::uuid[])`,
      [claimIds],
    );
    // A note a person linked to a mission, for the notes in this graph (ADR 0027). It brings its
    // mission along: a mission may have no claim of its own.
    const linkedNotes = await client.query<{ mission_id: string; evidence_id: string }>(
      `SELECT mission_id, evidence_id FROM mission_evidence
        WHERE evidence_id = ANY($1::uuid[]) AND standing = 'confirmed'
          AND space_id = ANY($2::uuid[])
        ORDER BY mission_id, evidence_id`,
      [[...new Set(support.rows.map((r) => r.evidence_id))], ctx.spaceIds],
    );
    const missionIds = [
      ...new Set([
        ...claims.flatMap((c) => (c.mission_id ? [c.mission_id] : [])),
        ...linkedNotes.rows.map((l) => l.mission_id),
      ]),
    ];
    const missions = await client.query<{
      id: string;
      space_id: string;
      title: string;
      state: string;
      created_at: Date;
    }>(
      `SELECT id, space_id, title, state, created_at
         FROM missions
        WHERE id = ANY($1::uuid[]) AND deleted_at IS NULL AND space_id = ANY($2::uuid[])`,
      [missionIds, ctx.spaceIds],
    );

    const contested = new Set(
      contradictions.rows
        .filter((c) => c.status === 'open')
        .flatMap((c) => [c.claim_a_id, c.claim_b_id]),
    );
    const nodes: BeliefGraph['nodes'] = claims.map((c) => {
      const st = standingById.get(c.id);
      return {
        id: c.id,
        kind: 'claim' as const,
        label: c.statement,
        space_id: c.space_id,
        detail: c.claim_type,
        at: iso(c.accepted_at),
        review_state: st?.review_state ?? 'accepted',
        needs_review: st?.needs_review_since != null,
        needs_review_reason: st?.needs_review_reason ?? null,
        contested: contested.has(c.id),
      };
    });
    const evidenceSeen = new Set<string>();
    for (const row of support.rows) {
      if (evidenceSeen.has(row.evidence_id)) continue;
      evidenceSeen.add(row.evidence_id);
      nodes.push({
        id: row.evidence_id,
        kind: 'evidence',
        label: row.title ?? `Untitled ${row.kind}`,
        space_id: row.space_id,
        detail: row.source_type,
        at: row.created_at.toISOString(),
      });
    }
    const missionSeen = new Set<string>();
    for (const m of missions.rows) {
      missionSeen.add(m.id);
      nodes.push({
        id: m.id,
        kind: 'mission',
        label: m.title,
        space_id: m.space_id,
        detail: m.state,
        at: m.created_at.toISOString(),
      });
    }

    const edges: BeliefGraph['edges'] = [
      ...support.rows.map((r) => ({
        source: r.evidence_id,
        target: r.claim_id,
        // Evidence can count against a claim (`refutes`); drawing it as support would show the
        // opposite of what the record says.
        kind: r.support_type === 'refutes' ? ('refutes' as const) : ('supports' as const),
        detail: r.support_type,
      })),
      ...dependencies.rows.map((d) => ({
        source: d.dependent_claim_id,
        target: d.depends_on_claim_id,
        kind: 'depends_on' as const,
        detail: d.dependency_type,
      })),
      ...contradictions.rows.map((c) => ({
        source: c.claim_a_id,
        target: c.claim_b_id,
        kind: 'contradicts' as const,
        detail: c.status,
      })),
      ...claims
        .filter((c) => c.mission_id !== null && missionSeen.has(c.mission_id))
        .map((c) => ({
          source: c.id,
          target: c.mission_id!,
          kind: 'in_mission' as const,
          detail: null,
        })),
      ...linkedNotes.rows
        .filter((l) => missionSeen.has(l.mission_id))
        .map((l) => ({
          source: l.evidence_id,
          target: l.mission_id,
          kind: 'in_mission' as const,
          detail: 'linked_note',
        })),
    ];
    if (options.entities) {
      // Only entities a returned claim names, so every entity node has at least one line.
      // Each mention is shown on the ROOT of its entity's group (0029), once per claim and
      // root: two claim links that resolve to one root draw one line.
      const mentions = await client.query<{
        claim_id: string;
        entity_id: string;
        entity_type: string;
        canonical_name: string;
        space_id: string;
        created_at: Date;
      }>(
        `WITH RECURSIVE chain(start_id, id, merged_into) AS (
           SELECT en.id, en.id, en.merged_into
             FROM entities en
            WHERE en.id IN (SELECT ce.entity_id FROM claim_entities ce
                             WHERE ce.claim_id = ANY($1::uuid[]))
              AND en.deleted_at IS NULL AND en.space_id = ANY($2::uuid[])
           UNION
           SELECT c.start_id, p.id, p.merged_into
             FROM chain c JOIN entities p ON p.id = c.merged_into AND p.deleted_at IS NULL
         )
         SELECT DISTINCT ce.claim_id, root.id AS entity_id, root.entity_type,
                root.canonical_name, root.space_id, root.created_at
           FROM claim_entities ce
           JOIN chain ON chain.start_id = ce.entity_id AND chain.merged_into IS NULL
           JOIN entities root ON root.id = chain.id
          WHERE ce.claim_id = ANY($1::uuid[])
          ORDER BY root.canonical_name, root.id, ce.claim_id`,
        [claimIds, ctx.spaceIds],
      );
      const entitySeen = new Set<string>();
      for (const m of mentions.rows) {
        if (!entitySeen.has(m.entity_id)) {
          entitySeen.add(m.entity_id);
          nodes.push({
            id: m.entity_id,
            kind: 'entity',
            label: m.canonical_name,
            space_id: m.space_id,
            detail: m.entity_type,
            at: m.created_at.toISOString(),
          });
        }
        edges.push({ source: m.claim_id, target: m.entity_id, kind: 'mentions', detail: null });
      }
      // What a person said a mission is about. The kind is one clients already draw, told apart by
      // its source and `detail`: a kind they have never seen would leave them with no way to.
      const subjects = await client.query<{ mission_id: string; entity_id: string }>(
        `WITH RECURSIVE chain(mission_id, id, merged_into) AS (
           SELECT t.mission_id, e.id, e.merged_into
             FROM mission_entities t JOIN entities e ON e.id = t.entity_id
            WHERE t.mission_id = ANY($1::uuid[]) AND e.deleted_at IS NULL
           UNION
           SELECT c.mission_id, p.id, p.merged_into
             FROM chain c JOIN entities p ON p.id = c.merged_into AND p.deleted_at IS NULL
         )
         SELECT mission_id, id AS entity_id FROM chain
          WHERE merged_into IS NULL AND id = ANY($2::uuid[])
          ORDER BY mission_id, id`,
        [[...missionSeen], [...entitySeen]],
      );
      for (const s of subjects.rows) {
        edges.push({
          source: s.mission_id,
          target: s.entity_id,
          kind: 'mentions',
          detail: 'mission_subject',
        });
      }
    }
    return { nodes, edges, truncated };
  });
}

export interface EntitySummary {
  id: string;
  space_id: string;
  name: string;
  kind: string;
  /** Distinct live claims that name this entity or any of its other names. */
  claim_count: number;
  other_names: { id: string; name: string }[];
  /** Other roots of the space in this list whose name is nearly identical (ADR 0027). */
  similar: { id: string; name: string }[];
}

/**
 * The entities of the given spaces, roots only (ADR 0025, 0029): each with the other names that
 * resolve to it and the number of distinct live claims across the whole group. "Live" is the
 * belief set of the graph (accepted, not withdrawn, not superseded, valid now), so a count here
 * and the lines in the graph agree. Busiest first, then by name, then id, so the order is
 * stable; past `limit` the rest are cut and `truncated` says so.
 *
 * `similar` points out names that look like one name spelled twice. Nothing is merged for it.
 */
export async function listEntities(
  pool: Pool,
  ctx: QueryContext,
  options: { limit?: number } = {},
): Promise<{ items: EntitySummary[]; truncated: boolean }> {
  const limit = Math.min(options.limit ?? 200, 500);
  return withTenantTransaction(pool, ctx, async (client) => {
    const now = (await client.query<{ now: string }>('SELECT now()::text AS now')).rows[0]!.now;
    const { rows } = await client.query<Omit<EntitySummary, 'similar'>>(
      `WITH RECURSIVE ${BELIEF_TIMED_CTE},
       live AS (SELECT id FROM timed WHERE ${BELIEF_PREDICATE}),
       chain(start_id, id, merged_into) AS (
         SELECT e.id, e.id, e.merged_into FROM entities e
          WHERE e.space_id = ANY($2::uuid[]) AND e.deleted_at IS NULL
         UNION
         SELECT c.start_id, p.id, p.merged_into
           FROM chain c JOIN entities p ON p.id = c.merged_into AND p.deleted_at IS NULL
       ),
       member(root_id, member_id) AS (
         SELECT id, start_id FROM chain WHERE merged_into IS NULL
       ),
       counts AS (
         SELECT m.root_id, count(DISTINCT ce.claim_id)::int AS n
           FROM member m
           JOIN claim_entities ce ON ce.entity_id = m.member_id
           JOIN live ON live.id = ce.claim_id
          GROUP BY m.root_id
       )
       SELECT r.id, r.space_id, r.canonical_name AS name, r.entity_type AS kind,
              COALESCE(counts.n, 0) AS claim_count,
              COALESCE((SELECT jsonb_agg(jsonb_build_object('id', o.id, 'name', o.canonical_name)
                                         ORDER BY lower(o.canonical_name), o.id)
                          FROM member m JOIN entities o ON o.id = m.member_id
                         WHERE m.root_id = r.id AND o.id <> r.id), '[]'::jsonb) AS other_names
         FROM entities r
         LEFT JOIN counts ON counts.root_id = r.id
        WHERE r.space_id = ANY($2::uuid[]) AND r.deleted_at IS NULL AND r.merged_into IS NULL
        ORDER BY COALESCE(counts.n, 0) DESC, lower(r.canonical_name), r.id
        LIMIT $6`,
      [ctx.organizationId, ctx.spaceIds, null, now, now, limit + 1],
    );
    const items = rows.slice(0, limit).map((row): EntitySummary => ({ ...row, similar: [] }));
    for (const spaceId of new Set(items.map((item) => item.space_id))) {
      const inSpace = items
        .filter((item) => item.space_id === spaceId)
        .map((item) => ({ item, names: [item.name, ...item.other_names.map((o) => o.name)] }));
      for (const [{ item: a }, { item: b }] of nearlyIdenticalNames(inSpace)) {
        a.similar.push({ id: b.id, name: b.name });
        b.similar.push({ id: a.id, name: a.name });
      }
    }
    return { items, truncated: rows.length > limit };
  });
}
