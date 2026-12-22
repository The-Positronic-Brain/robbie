import type { TenantClient } from '@robbie-brain/db';
import {
  MAX_ENTITIES_PER_CLAIM,
  claimIsAcceptable,
  cleanEntityName,
  collectDependents,
  entityKey,
  isEntityKind,
  orderContradictionPair,
} from '@robbie-brain/domain';
import type { ClaimNode } from '@robbie-brain/domain';
import type {
  CommandInput,
  HandlerOutcome,
  RelatedChange,
} from '../../journal/application/command-bus.js';
import { requireInSpace } from '../../journal/application/require-in-space.js';
import {
  badRequest,
  conflict,
  forbidden,
  notFound,
  sourceCorrected,
} from '../../../platform/problem.js';

/**
 * Claim commands and truth maintenance (spec §9.4, §11.3, Epic E).
 *
 * The rule running through all of it (§3.4): a model may propose, a person accepts. Nothing
 * here lets a proposal become believed state without either evidence or a human signature.
 */

interface SupportInput {
  evidenceId?: string;
  segmentId?: string;
  excerpt?: string;
  supportType?: 'supports' | 'refutes';
}

/** How often a set of claims is locked again because it grew before all of it was held. */
const LOCK_ATTEMPTS = 20;

/**
 * Lock these claims and every claim whose doubt can follow from them, in id order.
 *
 * Retracting, correcting, replacing and re-reading all write to a set of claims, and two of them
 * that overlap must take the shared ones in one order or each can hold what the other needs. The
 * set is what rests on the claims, directly or not, plus what was put in doubt because of them.
 * It is read before it is locked, so it can grow meanwhile; then the locks are given back (a
 * savepoint) and the larger set is taken from the start, never out of order. A proposal that
 * rests on a claim locks that claim too (`proposeClaimHandler`), so once the set is held nothing
 * can be added to it. Claims outside it stay free, so unrelated work in the space never waits.
 *
 * After any evidence and segment locks, before any other claim lock and before entities:
 * evidence, segments, claims, entities is the order everywhere (ADR 0028).
 */
export async function lockClaims(client: TenantClient, seeds: readonly string[]): Promise<void> {
  if (seeds.length === 0) return;
  const affected = async (): Promise<string[]> =>
    (
      await client.query<{ id: string }>(
        `WITH RECURSIVE reach AS (
           SELECT unnest($1::uuid[]) AS id
           UNION
           SELECT next.id FROM reach r CROSS JOIN LATERAL (
             SELECT d.dependent_claim_id AS id FROM claim_dependencies d
              WHERE d.depends_on_claim_id = r.id
             UNION ALL
             SELECT c.id FROM claims c WHERE c.needs_review_origin = r.id
           ) next
         )
         SELECT id FROM reach`,
        [seeds],
      )
    ).rows.map((row) => row.id);

  let wanted = await affected();
  for (let attempt = 0; attempt < LOCK_ATTEMPTS; attempt += 1) {
    await client.query('SAVEPOINT claim_locks');
    // NO KEY UPDATE conflicts with deciding a claim and with resting a new one on it, and not
    // with a row that merely references it.
    await client.query(
      'SELECT id FROM claims WHERE id = ANY($1::uuid[]) ORDER BY id FOR NO KEY UPDATE',
      [wanted],
    );
    const held = new Set(wanted);
    const current = await affected();
    if (current.every((id) => held.has(id))) {
      await client.query('RELEASE SAVEPOINT claim_locks');
      return;
    }
    await client.query('ROLLBACK TO SAVEPOINT claim_locks');
    await client.query('RELEASE SAVEPOINT claim_locks');
    wanted = [...new Set([...wanted, ...current])];
  }
  throw conflict('These claims are being changed by somebody else. Try again.');
}

export async function insertSupport(
  client: TenantClient,
  input: { organizationId: string; spaceId: string; actorId: string | null },
  claimId: string,
  support: readonly SupportInput[],
): Promise<void> {
  // claim_support.created_by references users; an agent-attached support row records no
  // human author rather than pretending to have one.
  for (const item of support) {
    try {
      await client.query(
        `INSERT INTO claim_support (organization_id, space_id, claim_id, evidence_id, segment_id,
                                    support_type, excerpt, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [
          input.organizationId,
          input.spaceId,
          claimId,
          item.evidenceId ?? null,
          item.segmentId ?? null,
          item.supportType ?? 'supports',
          item.excerpt ?? null,
          input.actorId,
        ],
      );
    } catch (error) {
      // 0022's trigger rejects support that does not belong to the claim (mismatched segment,
      // evidence in another space). That is the caller's mistake, not a server fault.
      if ((error as { code?: string }).code === '23000') {
        throw badRequest((error as Error).message.replace(/^claim_support: /, ''));
      }
      throw error;
    }
  }
}

// ---------------------------------------------------------------------------
// claim.propose
// ---------------------------------------------------------------------------

export interface ProposeClaimPayload {
  statement: string;
  claimType?: string;
  missionId?: string;
  confidence?: number;
  sensitivity?: string;
  modelId?: string;
  promptVersion?: string;
  jobId?: string;
  support?: SupportInput[];
  dependsOn?: string[];
  /**
   * People, organisations, projects and places the claim names (§9.4, migration 0026).
   * Extraction grounds them in the source before they get here; this handler only refuses
   * what could never be stored — an unknown kind or a name with nothing left in it.
   */
  entities?: { name: string; kind: string }[];
}

/**
 * Link a claim to the entities it names, creating each entity the first time its space sees
 * it. Matching is by key within the claim's own space; 0026's trigger refuses a link across
 * spaces whatever this code does.
 */
export async function linkEntities(
  client: TenantClient,
  input: { organizationId: string; spaceId: string; actorId: string | null },
  claimId: string,
  entities: readonly { name: string; kind: string }[],
): Promise<number> {
  const wanted = linkable(entities);
  const known = await ensureEntities(client, input, wanted);
  let linked = 0;
  for (const { key } of wanted) {
    const entityId = known.get(key);
    if (!entityId) continue;
    const inserted = await client.query(
      `INSERT INTO claim_entities (organization_id, space_id, claim_id, entity_id)
       VALUES ($1,$2,$3,$4)
       ON CONFLICT (claim_id, entity_id) DO NOTHING`,
      [input.organizationId, input.spaceId, claimId, entityId],
    );
    linked += inserted.rowCount ?? 0;
  }
  return linked;
}

/** The entities of one claim that can be stored, once each. */
export function linkable(
  entities: readonly { name: string; kind: string }[],
): { name: string; kind: string; key: string }[] {
  const byKey = new Map<string, { name: string; kind: string; key: string }>();
  for (const entity of entities) {
    if (byKey.size >= MAX_ENTITIES_PER_CLAIM) break;
    const name = cleanEntityName(entity.name);
    const key = entityKey(name);
    if (!key || !isEntityKind(entity.kind) || byKey.has(key)) continue;
    byKey.set(key, { name, kind: entity.kind, key });
  }
  return [...byKey.values()];
}

/**
 * Create the entities that are missing and return the ids of all of them by key.
 *
 * In key order: two transactions that name the same new people then wait for each other at the
 * first one they share, and not each for what the other holds. A transaction that links several claims calls this once
 * first with the names of all of them.
 */
export async function ensureEntities(
  client: TenantClient,
  input: { organizationId: string; spaceId: string; actorId: string | null },
  entities: readonly { name: string; kind: string; key: string }[],
): Promise<Map<string, string>> {
  if (entities.length === 0) return new Map();
  for (const { name, kind, key } of [...entities].sort((a, b) => (a.key < b.key ? -1 : 1))) {
    // No conflict target: either unique index (the key, or 0008's type+name) means "it is
    // already there", and the lookup below finds the live one or nothing.
    await client.query(
      `INSERT INTO entities (organization_id, space_id, entity_type, canonical_name, name_key,
                             created_by)
       VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT DO NOTHING`,
      [input.organizationId, input.spaceId, kind, name, key, input.actorId],
    );
  }
  const { rows } = await client.query<{ id: string; name_key: string }>(
    `SELECT id, name_key FROM entities
      WHERE space_id = $1 AND name_key = ANY($2::text[]) AND deleted_at IS NULL`,
    [input.spaceId, entities.map((entity) => entity.key)],
  );
  return new Map(rows.map((row) => [row.name_key, row.id]));
}

export async function proposeClaimHandler(
  client: TenantClient,
  input: CommandInput<ProposeClaimPayload>,
): Promise<HandlerOutcome<{ claimId: string; reviewState: string; supportCount: number }>> {
  const { payload } = input;
  await requireInSpace(client, input, 'missions', payload.missionId);

  // Spec §3.4 — a proposal lands in 'proposed' no matter how confident its source was, and
  // no matter who is asking. There is no parameter here that creates an accepted claim.
  const isAgent = input.actor.type === 'service_principal';
  const sourceType = isAgent ? 'model' : 'user';

  const { rows } = await client.query<{ id: string }>(
    `INSERT INTO claims (organization_id, space_id, mission_id, statement, claim_type,
                         confidence, sensitivity, created_by, created_by_sp, source_type,
                         source_id, model_id, prompt_version, job_id, review_state)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,'proposed')
     RETURNING id`,
    [
      input.organizationId,
      input.spaceId,
      payload.missionId ?? null,
      payload.statement,
      payload.claimType ?? 'fact',
      payload.confidence ?? null,
      payload.sensitivity ?? 'internal',
      // Exactly one author column is set, so "person or agent" stays answerable (§0.5).
      isAgent ? null : input.actor.id,
      isAgent ? input.actor.id : null,
      sourceType,
      input.actor.id,
      payload.modelId ?? null,
      payload.promptVersion ?? null,
      payload.jobId ?? null,
    ],
  );
  const claim = rows[0];
  if (!claim) throw new Error('Failed to propose claim');

  const support = payload.support ?? [];
  await insertSupport(
    client,
    {
      organizationId: input.organizationId,
      spaceId: input.spaceId,
      actorId: input.actor.type === 'user' ? input.actor.id : null,
    },
    claim.id,
    support,
  );

  // What this claim rests on is held while the edges are written: a retraction or a corrected
  // source either sees this claim among the dependents, or finishes first (`lockClaims`). One it
  // may read but not write is not locked, and is checked below like any other.
  if (payload.dependsOn && payload.dependsOn.length > 0) {
    await client.query('SELECT id FROM claims WHERE id = ANY($1::uuid[]) ORDER BY id FOR SHARE', [
      payload.dependsOn,
    ]);
  }

  await linkEntities(
    client,
    {
      organizationId: input.organizationId,
      spaceId: input.spaceId,
      actorId: input.actor.type === 'user' ? input.actor.id : null,
    },
    claim.id,
    payload.entities ?? [],
  );

  // Dependency edges. These are what a later retraction walks, so recording them at proposal
  // time is what makes the cascade possible at all.
  for (const dependsOn of payload.dependsOn ?? []) {
    const exists = await client.query<{ id: string }>('SELECT id FROM claims WHERE id = $1', [
      dependsOn,
    ]);
    // Silently skipping an unreadable claim would let a caller probe for existence by
    // watching which edges appear (§8.4).
    if (!exists.rows[0]) throw notFound();

    await client.query(
      `INSERT INTO claim_dependencies (organization_id, space_id, dependent_claim_id,
                                       depends_on_claim_id, created_by)
       VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (dependent_claim_id, depends_on_claim_id) DO NOTHING`,
      [
        input.organizationId,
        input.spaceId,
        claim.id,
        dependsOn,
        input.actor.type === 'user' ? input.actor.id : null,
      ],
    );
  }

  return {
    aggregateType: 'claim',
    aggregateId: claim.id,
    events: [
      {
        type: 'claim.proposed',
        payload: {
          claim_id: claim.id,
          mission_id: payload.missionId ?? null,
          claim_type: payload.claimType ?? 'fact',
          source_type: sourceType,
          model_id: payload.modelId ?? null,
          support_count: support.length,
        },
      },
    ],
    audit: {
      action: 'claim.propose',
      resourceType: 'claim',
      resourceId: claim.id,
      // No statement text: audit records that it happened, not what was said (§24).
      detail: { source_type: sourceType, support_count: support.length },
    },
    result: { claimId: claim.id, reviewState: 'proposed', supportCount: support.length },
    ...(payload.missionId ? { missionId: payload.missionId } : {}),
  };
}

/**
 * What an agent may do to a claim: nothing destructive to a belief a person holds, and nothing to
 * a proposal it did not make. Taking a belief away (retracting it) or replacing it (correcting it)
 * is as much a decision as accepting one, and an agent that obeys a poisoned document could
 * otherwise erase a true constraint and leave the attacker's replacement waiting in `proposed`.
 * An agent may withdraw or reword only its OWN unaccepted proposals: letting it touch anyone
 * else's would let a poisoned agent hide a proposal from the person's review queue. A claim made
 * by a person (no `created_by_sp`) is never an agent's to alter. An agent may still flag a
 * contradiction for a person to look at (ADR 0023).
 *
 * The caller must hold the row (`FOR NO KEY UPDATE`). Otherwise a person could accept the claim between
 * this check and the write, and the agent would take away an accepted belief.
 */
function requirePersonForBelief(
  actor: CommandInput['actor'],
  claim: { review_state: string; created_by_sp: string | null },
  verb: 'retract' | 'correct',
): void {
  if (actor.type === 'user') return;
  if (claim.review_state !== 'proposed' && claim.review_state !== 'tentative') {
    throw forbidden(
      `An agent cannot ${verb} a claim a person has accepted. Flag a contradiction or propose a ` +
        `new claim, and a person will decide (§3.4).`,
    );
  }
  if (claim.created_by_sp !== actor.id) {
    throw forbidden(
      `An agent can ${verb} only a proposal it made itself. This one was made by a person or ` +
        `another agent, and a person will decide what happens to it (§3.4).`,
    );
  }
}

// ---------------------------------------------------------------------------
// claim.accept
// ---------------------------------------------------------------------------

export interface AcceptClaimPayload {
  claimId: string;
  userAssertion?: boolean;
  note?: string;
  /**
   * The accepted claim this proposal is a new wording of, when the person decided to put this one
   * in its place. Named by the caller, because taking a belief away has to be something the
   * person saw (ADR 0028).
   */
  replacesClaimId?: string;
}

export async function acceptClaimHandler(
  client: TenantClient,
  input: CommandInput<AcceptClaimPayload>,
): Promise<HandlerOutcome<{ claimId: string; reviewState: string; supersededClaimId?: string }>> {
  const { payload } = input;

  /**
   * §3.4 — models propose, people accept. Evidence is not enough on its own: an attacker who can
   * get a document into the memory gets "evidence" for whatever the document says, and an agent
   * that obeys the document could cite it and accept its own claim. The evidence rule below
   * decides whether a claim MAY be accepted; this decides WHO accepts. A service principal can
   * propose and attach support, never accept (tests/integration/poisoning-write-path.test.ts).
   */
  if (input.actor.type !== 'user') {
    throw forbidden(
      'Claims are accepted by a person. An agent may propose a claim and attach evidence to it, ' +
        'but acceptance is a human decision (§3.4).',
    );
  }

  // Set once, when the claim is proposed, so it can be read before the lock it decides on.
  const link = await client.query<{ proposed_correction_of: string | null }>(
    'SELECT proposed_correction_of FROM claims WHERE id = $1 AND deleted_at IS NULL',
    [payload.claimId],
  );
  const correctionOf = link.rows[0]?.proposed_correction_of ?? null;
  if (payload.replacesClaimId !== undefined && payload.replacesClaimId !== correctionOf) {
    // The same answer whether or not the named claim exists (§8.4).
    if (!link.rows[0]) throw notFound();
    throw badRequest('replaces_claim_id must be the claim this proposal is a correction of.');
  }
  if (correctionOf !== null) await lockClaims(client, [payload.claimId, correctionOf]);

  const { rows } = await client.query<{
    review_state: string;
    source_type: string;
    mission_id: string | null;
    needs_review_since: string | null;
    accept_needs_version: boolean;
  }>(
    `SELECT review_state, source_type, mission_id, needs_review_since, accept_needs_version
       FROM claims
     WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`,
    [payload.claimId],
  );
  const claim = rows[0];
  if (!claim) throw notFound();

  /**
   * The note was corrected after this claim was read from it (ADR 0028). A tap made before that,
   * or by a client that does not know, was aimed at a claim the note may no longer support. The
   * version is how a person says they saw it as it is now; `executeCommand` compares it. A model
   * that repeats the claim lifts the warning, never this: `accept_needs_version` is cleared here
   * and nowhere else.
   */
  const live = ['proposed', 'tentative', 'accepted'].includes(claim.review_state);
  if (live && (claim.accept_needs_version || (await sourceWasCorrected(client, payload.claimId)))) {
    if (input.expectedVersion === undefined) {
      throw sourceCorrected(
        'The note behind this claim was corrected after the claim was made. Read it again, and ' +
          'send expected_version with the version you saw.',
      );
    }
    await client.query(
      `UPDATE claim_support SET source_corrected_at = NULL, source_hash = NULL,
                                source_meaning_changed = false
        WHERE claim_id = $1 AND source_hash IS NOT NULL`,
      [payload.claimId],
    );
    await client.query('UPDATE claims SET accept_needs_version = false WHERE id = $1', [
      payload.claimId,
    ]);
  }

  if (claim.review_state === 'accepted' && claim.needs_review_since !== null) {
    // ADR 0012 — a premise beneath this claim moved and it was flagged, not retracted. A person
    // accepting it again is the answer the flag asks for: "I re-read it and it still holds".
    // The original acceptance stands (as-of queries keep reading it); only the doubt is cleared.
    await client.query(
      `UPDATE claims SET needs_review_reason = NULL, needs_review_since = NULL,
                         needs_review_origin = NULL, updated_at = now()
       WHERE id = $1`,
      [payload.claimId],
    );
    return {
      aggregateType: 'claim',
      aggregateId: payload.claimId,
      events: [
        {
          type: 'claim.reaffirmed',
          payload: { claim_id: payload.claimId, note: payload.note ?? null },
        },
      ],
      audit: {
        action: 'claim.reaffirm',
        resourceType: 'claim',
        resourceId: payload.claimId,
        detail: {},
      },
      result: { claimId: payload.claimId, reviewState: 'accepted' },
      ...(claim.mission_id ? { missionId: claim.mission_id } : {}),
    };
  }
  if (claim.review_state === 'accepted') {
    throw badRequest('This claim is already accepted.');
  }
  if (['retracted', 'superseded'].includes(claim.review_state)) {
    throw badRequest(
      `A '${claim.review_state}' claim cannot be accepted. Propose a new claim instead — ` +
        `history is preserved rather than rewritten.`,
    );
  }

  const support = await client.query<{ n: string }>(
    `SELECT count(*)::text AS n FROM claim_support
     WHERE claim_id = $1 AND support_type = 'supports' AND deleted_at IS NULL`,
    [payload.claimId],
  );
  const supportCount = Number(support.rows[0]?.n ?? '0');

  /**
   * Spec §11.3 — evidence, or an explicit human assertion. A service principal cannot assert:
   * honouring `user_assertion` from a model would turn the rule into a flag any model output
   * could set, which is precisely the bypass it exists to prevent.
   */
  const userAsserted = payload.userAssertion === true && input.actor.type === 'user';
  const acceptability = claimIsAcceptable({
    supportCount,
    sourceType: claim.source_type,
    userAsserted,
  });
  if (!acceptability.acceptable) throw badRequest(acceptability.reason);

  await client.query(
    `UPDATE claims
     SET review_state = 'accepted',
         source_type = CASE WHEN $2 THEN 'user' ELSE source_type END,
         valid_from = COALESCE(valid_from, now()),
         updated_at = now()
     WHERE id = $1`,
    [payload.claimId, userAsserted],
  );

  const correction =
    correctionOf === null
      ? null
      : await settleCorrected(client, {
          claimId: payload.claimId,
          correctedId: correctionOf,
          replace: payload.replacesClaimId !== undefined,
        });

  return {
    aggregateType: 'claim',
    aggregateId: payload.claimId,
    events: [
      {
        type: 'claim.accepted',
        payload: {
          claim_id: payload.claimId,
          support_count: supportCount,
          user_assertion: userAsserted,
        },
      },
    ],
    ...(correction ? { related: [correction] } : {}),
    audit: {
      action: 'claim.accept',
      resourceType: 'claim',
      resourceId: payload.claimId,
      detail: { support_count: supportCount, user_assertion: userAsserted },
    },
    result: {
      claimId: payload.claimId,
      reviewState: 'accepted',
      ...(payload.replacesClaimId !== undefined
        ? { supersededClaimId: payload.replacesClaimId }
        : {}),
    },
    ...(claim.mission_id ? { missionId: claim.mission_id } : {}),
  };
}

/** Whether a live citation of the claim points at words corrected since, and not re-examined. */
async function sourceWasCorrected(client: TenantClient, claimId: string): Promise<boolean> {
  const { rows } = await client.query(
    `SELECT 1 FROM claim_support
      WHERE claim_id = $1 AND deleted_at IS NULL AND source_corrected_at IS NOT NULL LIMIT 1`,
    [claimId],
  );
  return rows.length > 0;
}

/**
 * What accepting a proposed correction does to the claim it corrects.
 *
 * Only a person who named that claim takes it away. A client that does not know about proposed
 * corrections accepts the new wording and leaves the old claim believed; two versions of one
 * thing are then standing, so the old one is put in doubt for the person to settle, never
 * withdrawn behind their back. The caller holds both claims (`lockClaims`).
 */
async function settleCorrected(
  client: TenantClient,
  input: { claimId: string; correctedId: string; replace: boolean },
): Promise<RelatedChange | null> {
  const { rows } = await client.query<{
    review_state: string;
    retracted_at: string | null;
    mission_id: string | null;
    needs_review_since: string | null;
    needs_review_origin: string | null;
  }>(
    `SELECT review_state, retracted_at, mission_id, needs_review_since, needs_review_origin
       FROM claims WHERE id = $1 AND deleted_at IS NULL FOR NO KEY UPDATE`,
    [input.correctedId],
  );
  const corrected = rows[0];
  const believed = corrected?.review_state === 'accepted' && corrected.retracted_at === null;
  if (!corrected || !believed) {
    if (input.replace) {
      throw conflict('The claim this one was to replace is no longer accepted. Read it again.');
    }
    return null;
  }
  const mission = corrected.mission_id ? { missionId: corrected.mission_id } : {};

  if (!input.replace) {
    // A doubt that came from the corrected source could be lifted by undoing the correction, and
    // two versions would still stand. This one replaces it.
    if (corrected.needs_review_since !== null && corrected.needs_review_origin === null) {
      return null;
    }
    const reason = 'A proposed correction of this claim was accepted beside it. Keep one of them.';
    await client.query(
      `UPDATE claims SET needs_review_reason = $2, needs_review_since = now(),
                         needs_review_origin = NULL, updated_at = now()
        WHERE id = $1`,
      [input.correctedId, reason],
    );
    return {
      aggregateType: 'claim',
      aggregateId: input.correctedId,
      events: [
        {
          type: 'claim.doubted',
          payload: { claim_id: input.correctedId, reason, corrected_by: input.claimId },
        },
      ],
      ...mission,
    };
  }

  const reason = 'Replaced by the wording its corrected source supports.';
  await client.query(
    `UPDATE claims
        SET review_state = 'superseded', superseded_by = $2, valid_to = now(),
            retraction_reason = $3, needs_review_reason = NULL, needs_review_since = NULL,
            needs_review_origin = NULL, updated_at = now()
      WHERE id = $1`,
    [input.correctedId, input.claimId, reason],
  );
  await client.query('UPDATE claims SET supersedes = $2 WHERE id = $1', [
    input.claimId,
    input.correctedId,
  ]);
  const { flagged, truncated, spared } = await flagDependents(
    client,
    input.correctedId,
    `A claim this one depends on was corrected: ${reason}`,
  );
  return {
    aggregateType: 'claim',
    aggregateId: input.correctedId,
    events: [
      {
        type: 'claim.corrected',
        payload: {
          claim_id: input.correctedId,
          superseded_by: input.claimId,
          reason,
          flagged_dependent_ids: flagged.map((f) => f.claim_id),
          truncated,
          spared_grounded_ids: spared,
        },
      },
    ],
    audit: {
      action: 'claim.correct',
      detail: { superseded_by: input.claimId, flagged_dependents: flagged.length },
    },
    ...mission,
  };
}

// ---------------------------------------------------------------------------
// The cascade shared by retraction and correction
// ---------------------------------------------------------------------------

export interface FlaggedDependent {
  claim_id: string;
  statement: string;
  depth: number;
}

/** What leans on a claim, as far as the caller can read. */
export async function dependentsOf(client: TenantClient, claimId: string, without?: string) {
  // Load the dependency edges for this space. RLS confines the result to what the caller can
  // read, so the cascade can never reach into another tenant's beliefs.
  const { rows: edges } = await client.query<{
    dependent_claim_id: string;
    depends_on_claim_id: string;
  }>('SELECT dependent_claim_id, depends_on_claim_id FROM claim_dependencies');

  const graph = new Map<string, ClaimNode>();
  for (const edge of edges) {
    const node = graph.get(edge.dependent_claim_id) ?? {
      id: edge.dependent_claim_id,
      dependsOn: [] as string[],
    };
    (node.dependsOn as string[]).push(edge.depends_on_claim_id);
    graph.set(edge.dependent_claim_id, node);
    if (!graph.has(edge.depends_on_claim_id)) {
      graph.set(edge.depends_on_claim_id, { id: edge.depends_on_claim_id, dependsOn: [] });
    }
  }

  // The traversal runs over an in-memory graph with a visited set, so depth costs nothing and
  // cannot loop. The earlier default of 5 was a recursion guard that did not apply, and it had
  // a visible cost: the retraction benchmark showed claims six or more steps downstream being
  // presented as settled after their premise was withdrawn. The cap stays, as a backstop that
  // still reports `truncated`, but far beyond any real derivation chain.
  const { rows: groundedRows } = await client.query<{ claim_id: string }>(
    `SELECT DISTINCT claim_id FROM app_support_notes()
     WHERE support_type = 'supports' AND live AND note_id IS DISTINCT FROM $1::uuid`,
    [without ?? null],
  );
  return collectDependents(claimId, graph, {
    maxDepth: CASCADE_MAX_DEPTH,
    grounded: new Set(groundedRows.map((r) => r.claim_id)),
  });
}

/**
 * Walk everything that leans on a claim and FLAG it — never retract it.
 *
 * This is the Fase 2 gate (§27): "marca las claims dependientes". A retraction propagates
 * doubt, not falsehood. Auto-retracting would mean one correction to a widely-used premise
 * silently empties the knowledge base, and would destroy claims that happen to also be true
 * for independent reasons. See ADR 0012.
 */
const CASCADE_MAX_DEPTH = 1000;

export async function flagDependents(
  client: TenantClient,
  claimId: string,
  reason: string,
  /**
   * A doubt that began with a corrected source remembers where, so that it can be cleared if
   * the passage returns (ADR 0028). It never overwrites a doubt that is already there, and
   * `only` limits it to claims whose doubt was just cleared.
   */
  source?: { origin: string; only?: readonly string[] },
  /**
   * An agent took back a proposal of its own. What a person has settled does not change how it is
   * presented because of that, or proposing a premise and withdrawing it would be a way to put any
   * accepted claim that rests on it in doubt. Those are reported and left alone (ADR 0029).
   */
  byAgent = false,
  /** A note about to be deleted: it no longer keeps a claim standing (ADR 0031). */
  without?: string,
): Promise<{
  flagged: FlaggedDependent[];
  truncated: boolean;
  spared: string[];
  settled: string[];
}> {
  const cascade = await dependentsOf(client, claimId, without);
  if (cascade.flagged.length === 0) {
    return { flagged: [], truncated: cascade.truncated, spared: cascade.spared, settled: [] };
  }

  // The caller holds them all (`lockClaims`), so none is accepted between this and the update.
  const settled = byAgent
    ? (
        await client.query<{ id: string }>(
          `SELECT id FROM claims
            WHERE id = ANY($1::uuid[]) AND review_state = 'accepted' AND deleted_at IS NULL
            ORDER BY id`,
          [cascade.flagged],
        )
      ).rows.map((row) => row.id)
    : [];

  const { rows: flagged } = await client.query<{ id: string; statement: string }>(
    `UPDATE claims
     SET needs_review_reason = $2, needs_review_since = now(), needs_review_origin = $3,
         updated_at = now()
     WHERE id = ANY($1::uuid[])
       AND retracted_at IS NULL
       AND review_state NOT IN ('retracted', 'rejected', 'superseded')
       AND ($3::uuid IS NULL OR needs_review_since IS NULL)
       AND ($4::uuid[] IS NULL OR id = ANY($4::uuid[]))
       AND id <> ALL($5::uuid[])
     RETURNING id, statement`,
    [cascade.flagged, reason, source?.origin ?? null, source?.only ?? null, settled],
  );

  return {
    flagged: flagged.map((row) => ({
      claim_id: row.id,
      statement: row.statement,
      depth: cascade.depth.get(row.id) ?? 1,
    })),
    truncated: cascade.truncated,
    spared: cascade.spared,
    settled,
  };
}

// ---------------------------------------------------------------------------
// claim.retract
// ---------------------------------------------------------------------------

export interface RetractClaimPayload {
  claimId: string;
  reason: string;
}

export async function retractClaimHandler(
  client: TenantClient,
  input: CommandInput<RetractClaimPayload>,
): Promise<
  HandlerOutcome<{
    claimId: string;
    supersededBy: null;
    flaggedDependents: FlaggedDependent[];
    truncated: boolean;
    sparedGrounded: string[];
    sparedSettled: string[];
  }>
> {
  const { payload } = input;

  await lockClaims(client, [payload.claimId]);
  const { rows } = await client.query<{
    retracted_at: string | null;
    mission_id: string | null;
    review_state: string;
    created_by_sp: string | null;
  }>(
    `SELECT retracted_at, mission_id, review_state, created_by_sp
     FROM claims WHERE id = $1 AND deleted_at IS NULL FOR NO KEY UPDATE`,
    [payload.claimId],
  );
  const claim = rows[0];
  if (!claim) throw notFound();
  if (claim.retracted_at) throw badRequest('This claim is already retracted.');
  requirePersonForBelief(input.actor, claim, 'retract');

  // The row is kept and marked, never deleted: §19.5 separates withdrawing a belief from
  // erasing the record that it was once held.
  await client.query(
    `UPDATE claims
     SET review_state = 'retracted', retracted_at = now(), retracted_by = $2,
         retraction_reason = $3, valid_to = now(), updated_at = now()
     WHERE id = $1`,
    [payload.claimId, input.actor.type === 'user' ? input.actor.id : null, payload.reason],
  );

  const { flagged, truncated, spared, settled } = await flagDependents(
    client,
    payload.claimId,
    `A claim this one depends on was retracted: ${payload.reason}`,
    undefined,
    input.actor.type !== 'user',
  );

  return {
    aggregateType: 'claim',
    aggregateId: payload.claimId,
    events: [
      {
        type: 'claim.retracted',
        payload: {
          claim_id: payload.claimId,
          reason: payload.reason,
          flagged_dependent_ids: flagged.map((f) => f.claim_id),
          truncated,
          spared_grounded_ids: spared,
          ...(settled.length > 0 ? { spared_settled_ids: settled } : {}),
        },
      },
    ],
    audit: {
      action: 'claim.retract',
      resourceType: 'claim',
      resourceId: payload.claimId,
      detail: { flagged_dependents: flagged.length, truncated },
    },
    result: {
      claimId: payload.claimId,
      supersededBy: null,
      flaggedDependents: flagged,
      truncated,
      sparedGrounded: spared,
      sparedSettled: settled,
    },
    ...(claim.mission_id ? { missionId: claim.mission_id } : {}),
  };
}

// ---------------------------------------------------------------------------
// claim.correct
// ---------------------------------------------------------------------------

export interface CorrectClaimPayload {
  claimId: string;
  statement: string;
  reason: string;
  confidence?: number;
  support?: SupportInput[];
}

/**
 * Correction = supersede, not edit.
 *
 * The original claim stays, marked superseded and pointing at its replacement. Editing the
 * row in place would rewrite what the system believed at the time past decisions were made,
 * which is exactly the history §1 requires to survive.
 */
export async function correctClaimHandler(
  client: TenantClient,
  input: CommandInput<CorrectClaimPayload>,
): Promise<
  HandlerOutcome<{
    claimId: string;
    supersededBy: string;
    flaggedDependents: FlaggedDependent[];
    truncated: boolean;
    sparedGrounded: string[];
    sparedSettled: string[];
  }>
> {
  const { payload } = input;

  // The replacement's citations take a key lock on their notes. Taken first, because a note
  // being corrected holds its row and then waits for its claims.
  const cited = (payload.support ?? []).flatMap((s) => s.evidenceId ?? []);
  const citedLines = (payload.support ?? []).flatMap((s) => s.segmentId ?? []);
  if (cited.length + citedLines.length > 0) {
    await client.query(
      `SELECT id FROM evidence
        WHERE id = ANY($1::uuid[])
           OR id IN (SELECT evidence_id FROM document_segments WHERE id = ANY($2::uuid[]))
        ORDER BY id FOR KEY SHARE`,
      [cited, citedLines],
    );
  }
  // Set once, when the claim is proposed, so it can be read before the locks.
  const link = await client.query<{ proposed_correction_of: string | null }>(
    'SELECT proposed_correction_of FROM claims WHERE id = $1 AND deleted_at IS NULL',
    [payload.claimId],
  );
  await lockClaims(
    client,
    [payload.claimId, link.rows[0]?.proposed_correction_of ?? null].filter((id) => id !== null),
  );
  const { rows } = await client.query<{
    id: string;
    claim_type: string;
    mission_id: string | null;
    sensitivity: string;
    review_state: string;
    created_by_sp: string | null;
    retracted_at: string | null;
    proposed_correction_of: string | null;
  }>(
    `SELECT id, claim_type, mission_id, sensitivity, review_state, created_by_sp, retracted_at,
            proposed_correction_of
     FROM claims WHERE id = $1 AND deleted_at IS NULL FOR NO KEY UPDATE`,
    [payload.claimId],
  );
  const original = rows[0];
  if (!original) throw notFound();
  if (original.retracted_at) {
    throw badRequest('A retracted claim cannot be corrected. Propose a new claim instead.');
  }
  requirePersonForBelief(input.actor, original, 'correct');
  if (original.review_state === 'superseded') {
    // Something took its place since the person looked: another correction, or a new reading of
    // the note (ADR 0028). Correcting the old one would leave two replacements standing.
    throw conflict('This claim has already been replaced. Correct the one that replaced it.');
  }

  const replacement = await client.query<{ id: string }>(
    `INSERT INTO claims (organization_id, space_id, mission_id, statement, claim_type,
                         confidence, sensitivity, created_by, created_by_sp, source_type,
                         source_id, supersedes, proposed_correction_of, review_state,
                         valid_from)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$14,
             -- A correction by a person is believed immediately; one proposed by an agent is
             -- still a proposal (§3.4).
             CASE WHEN $13 = 'user' THEN 'accepted' ELSE 'proposed' END,
             now())
     RETURNING id`,
    [
      input.organizationId,
      input.spaceId,
      original.mission_id,
      payload.statement,
      original.claim_type,
      payload.confidence ?? null,
      original.sensitivity,
      input.actor.type === 'service_principal' ? null : input.actor.id,
      input.actor.type === 'service_principal' ? input.actor.id : null,
      input.actor.type === 'service_principal' ? 'model' : 'user',
      input.actor.id,
      payload.claimId,
      input.actor.type,
      // An agent's new wording of a proposed correction is still a proposal to correct the same
      // claim. A person's is accepted, and `settleCorrected` below deals with that claim.
      input.actor.type === 'user' ? null : original.proposed_correction_of,
    ],
  );
  const newClaim = replacement.rows[0];
  if (!newClaim) throw new Error('Failed to create corrected claim');

  await insertSupport(
    client,
    {
      organizationId: input.organizationId,
      spaceId: input.spaceId,
      actorId: input.actor.type === 'user' ? input.actor.id : null,
    },
    newClaim.id,
    payload.support ?? [],
  );

  await client.query(
    `UPDATE claims
     SET review_state = 'superseded', superseded_by = $2, valid_to = now(),
         retraction_reason = $3, needs_review_reason = NULL, needs_review_since = NULL,
         needs_review_origin = NULL, updated_at = now()
     WHERE id = $1`,
    [payload.claimId, newClaim.id, payload.reason],
  );

  // A person rewording a proposed correction has accepted a version of it; the claim it was
  // about still stands and has to be looked at.
  const beside =
    input.actor.type === 'user' && original.proposed_correction_of !== null
      ? await settleCorrected(client, {
          claimId: newClaim.id,
          correctedId: original.proposed_correction_of,
          replace: false,
        })
      : null;

  // Dependents of the OLD claim need re-examination against the new statement. They are not
  // moved onto the replacement automatically: whether the new wording still supports them is
  // a judgement, not a rewrite.
  const { flagged, truncated, spared, settled } = await flagDependents(
    client,
    payload.claimId,
    `A claim this one depends on was corrected: ${payload.reason}`,
    undefined,
    input.actor.type !== 'user',
  );

  return {
    aggregateType: 'claim',
    aggregateId: payload.claimId,
    events: [
      {
        type: 'claim.corrected',
        payload: {
          claim_id: payload.claimId,
          superseded_by: newClaim.id,
          reason: payload.reason,
          flagged_dependent_ids: flagged.map((f) => f.claim_id),
          truncated,
          spared_grounded_ids: spared,
          ...(settled.length > 0 ? { spared_settled_ids: settled } : {}),
        },
      },
    ],
    ...(beside ? { related: [beside] } : {}),
    audit: {
      action: 'claim.correct',
      resourceType: 'claim',
      resourceId: payload.claimId,
      detail: { superseded_by: newClaim.id, flagged_dependents: flagged.length },
    },
    result: {
      claimId: payload.claimId,
      supersededBy: newClaim.id,
      flaggedDependents: flagged,
      truncated,
      sparedGrounded: spared,
      sparedSettled: settled,
    },
    ...(original.mission_id ? { missionId: original.mission_id } : {}),
  };
}

// ---------------------------------------------------------------------------
// contradiction.flag / contradiction.resolve
// ---------------------------------------------------------------------------

export interface FlagContradictionPayload {
  claimAId: string;
  claimBId: string;
  note?: string;
}

export async function flagContradictionHandler(
  client: TenantClient,
  input: CommandInput<FlagContradictionPayload>,
): Promise<HandlerOutcome<{ contradictionId: string; status: string }>> {
  const { payload } = input;

  if (payload.claimAId === payload.claimBId) {
    throw badRequest('A claim cannot contradict itself.');
  }
  const [a, b] = orderContradictionPair(payload.claimAId, payload.claimBId);

  const { rows: found } = await client.query<{ id: string; mission_id: string | null }>(
    'SELECT id, mission_id FROM claims WHERE id = ANY($1::uuid[]) AND deleted_at IS NULL',
    [[a, b]],
  );
  // Both must be readable in this scope. Reporting which one was missing would leak
  // existence across the tenancy boundary (§8.4).
  if (found.length !== 2) throw notFound();

  const { rows } = await client.query<{ id: string; status: string }>(
    `INSERT INTO claim_contradictions (organization_id, space_id, claim_a_id, claim_b_id,
                                       detected_by, note, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7)
     ON CONFLICT (claim_a_id, claim_b_id) DO UPDATE SET note = COALESCE(EXCLUDED.note,
                                                                       claim_contradictions.note)
     RETURNING id, status`,
    [
      input.organizationId,
      input.spaceId,
      a,
      b,
      input.actor.type === 'service_principal' ? 'model' : 'user',
      payload.note ?? null,
      input.actor.type === 'user' ? input.actor.id : null,
    ],
  );
  const contradiction = rows[0];
  if (!contradiction) throw new Error('Failed to flag contradiction');

  const missionId = found.find((row) => row.mission_id)?.mission_id ?? null;

  return {
    aggregateType: 'contradiction',
    aggregateId: contradiction.id,
    events: [
      {
        type: 'contradiction.flagged',
        payload: { contradiction_id: contradiction.id, claim_a_id: a, claim_b_id: b },
      },
    ],
    audit: {
      action: 'contradiction.flag',
      resourceType: 'claim_contradiction',
      resourceId: contradiction.id,
      detail: { claim_a_id: a, claim_b_id: b },
    },
    result: { contradictionId: contradiction.id, status: contradiction.status },
    ...(missionId ? { missionId } : {}),
  };
}

export interface ResolveContradictionPayload {
  contradictionId: string;
  resolution: string;
  resolvedClaimId?: string;
}

/**
 * Resolving records the judgement; it does not retract the losing claim on the caller's
 * behalf. Retraction is its own command with its own reason and its own cascade — collapsing
 * the two would hide a knowledge-base-wide change inside what looks like a bookkeeping call.
 */
export async function resolveContradictionHandler(
  client: TenantClient,
  input: CommandInput<ResolveContradictionPayload>,
): Promise<HandlerOutcome<{ contradictionId: string; status: string }>> {
  const { payload } = input;

  // Choosing which side of a contradiction stands is a person's call (§9.4); an agent may flag.
  if (input.actor.type !== 'user') {
    throw forbidden('A contradiction is resolved by a person. An agent may flag one (§9.4).');
  }

  const { rows } = await client.query<{
    status: string;
    claim_a_id: string;
    claim_b_id: string;
  }>('SELECT status, claim_a_id, claim_b_id FROM claim_contradictions WHERE id = $1', [
    payload.contradictionId,
  ]);
  const contradiction = rows[0];
  if (!contradiction) throw notFound();
  if (contradiction.status !== 'open') {
    throw badRequest(`This contradiction is already '${contradiction.status}'.`);
  }
  if (
    payload.resolvedClaimId &&
    ![contradiction.claim_a_id, contradiction.claim_b_id].includes(payload.resolvedClaimId)
  ) {
    throw badRequest('resolved_claim_id must be one of the two claims in this contradiction.');
  }

  const status = payload.resolvedClaimId ? 'resolved' : 'dismissed';
  await client.query(
    `UPDATE claim_contradictions
     SET status = $2, resolution = $3, resolved_claim_id = $4, resolved_by = $5,
         resolved_at = now()
     WHERE id = $1`,
    [
      payload.contradictionId,
      status,
      payload.resolution,
      payload.resolvedClaimId ?? null,
      input.actor.type === 'user' ? input.actor.id : null,
    ],
  );

  return {
    aggregateType: 'contradiction',
    aggregateId: payload.contradictionId,
    events: [
      {
        type: 'contradiction.resolved',
        payload: {
          contradiction_id: payload.contradictionId,
          status,
          resolved_claim_id: payload.resolvedClaimId ?? null,
        },
      },
    ],
    audit: {
      action: 'contradiction.resolve',
      resourceType: 'claim_contradiction',
      resourceId: payload.contradictionId,
      detail: { status },
    },
    result: { contradictionId: payload.contradictionId, status },
  };
}
