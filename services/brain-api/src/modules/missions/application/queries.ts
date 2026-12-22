import type { Pool } from 'pg';
import { withTenantTransaction } from '@robbie-brain/db';
import type { MissionSnapshot, TimelineEntry } from '@robbie-brain/contracts';
import { badRequest, notFound } from '../../../platform/problem.js';

/**
 * Mission reads (spec §9.5 F08, §17.2).
 */

export interface QueryContext {
  userId: string;
  organizationId: string;
  spaceIds: readonly string[];
}

/**
 * Everything needed to resume a mission, in one round trip.
 *
 * §26 measures the system partly by "tiempo de reanudación" — how long it takes to pick work
 * back up. That is a product requirement with a direct technical consequence: resuming must
 * not mean replaying a timeline. So this returns current state, what is believed, what is
 * doubted, what is unresolved and what was decided, and nothing else.
 *
 * It is also the input the Fase 4 context compiler will project into a context pack, which is
 * why `revision` is here: it is the cache key that a correction invalidates (§13.5).
 */
export async function getMissionSnapshot(
  pool: Pool,
  ctx: QueryContext,
  missionId: string,
): Promise<MissionSnapshot> {
  return withTenantTransaction(pool, ctx, async (client) => {
    /**
     * The aggregate version a command on this mission names as `expected_version`. It is not
     * `revision` below, which is a journal position and moves with anything linked to the mission.
     *
     * Read before the row: a move landing in between then costs a refused command, never a
     * command accepted against a state the person did not see.
     */
    const version = await client.query<{ version: number }>(
      `SELECT version FROM aggregate_versions
       WHERE aggregate_type = 'mission' AND aggregate_id = $1`,
      [missionId],
    );

    const mission = await client.query<Record<string, unknown>>(
      `SELECT id, organization_id, space_id, intent_id, title, objective, definition_of_done,
              state, state_reason, priority, due_at, closed_at, created_by, created_at,
              updated_at, sensitivity
       FROM missions
       WHERE id = $1 AND deleted_at IS NULL`,
      [missionId],
    );
    const row = mission.rows[0];
    if (!row) throw notFound();

    /**
     * The same definition the context compiler uses: the journal position this mission was
     * last touched at. Two notions of "revision" would be worse than one imperfect one — a
     * client passing a snapshot revision back as `known_revision` must get a correct delta.
     */
    const revision = await client.query<{ revision: string | null }>(
      'SELECT max(sequence)::text AS revision FROM events WHERE mission_id = $1',
      [missionId],
    );

    const openLoops = await client.query<Record<string, unknown>>(
      `SELECT id, question, loop_type, blocked_on, due_at, proposed_answer, proposed_at
       FROM open_loops
       WHERE mission_id = $1 AND status = 'open' AND deleted_at IS NULL
       ORDER BY COALESCE(due_at, 'infinity'::timestamptz), created_at`,
      [missionId],
    );

    const decisions = await client.query<Record<string, unknown>>(
      `SELECT id, title, statement, decided_at
       FROM decisions
       WHERE mission_id = $1 AND status = 'decided' AND deleted_at IS NULL
       ORDER BY decided_at DESC
       LIMIT 20`,
      [missionId],
    );

    /**
     * Believed claims. The predicate mirrors `isCurrentlyBelieved` in @robbie-brain/domain — three
     * separate ways a claim can stop holding (retracted, superseded, out of its validity
     * window), and §28 requires a retracted premise to disappear from the next context.
     *
     * Claims flagged for review are deliberately INCLUDED: they are still the best current
     * answer, just no longer unexamined. Dropping them would let one correction blank out a
     * mission's working state.
     */
    const verified = await client.query<Record<string, unknown>>(
      `SELECT id, statement, confidence
       FROM claims
       WHERE mission_id = $1
         AND deleted_at IS NULL
         AND retracted_at IS NULL
         AND superseded_by IS NULL
         AND review_state = 'accepted'
         AND (valid_from IS NULL OR valid_from <= now())
         AND (valid_to IS NULL OR valid_to > now())
       ORDER BY confidence DESC NULLS LAST, created_at
       LIMIT 100`,
      [missionId],
    );

    const needsReview = await client.query<Record<string, unknown>>(
      `SELECT id, statement, needs_review_reason AS reason
       FROM claims
       WHERE mission_id = $1
         AND needs_review_since IS NOT NULL
         AND retracted_at IS NULL
         AND deleted_at IS NULL
       ORDER BY needs_review_since DESC`,
      [missionId],
    );

    const contradictions = await client.query<Record<string, unknown>>(
      `SELECT c.id, c.claim_a_id, c.claim_b_id,
              a.statement AS claim_a_statement,
              b.statement AS claim_b_statement
       FROM claim_contradictions c
       JOIN claims a ON a.id = c.claim_a_id
       JOIN claims b ON b.id = c.claim_b_id
       WHERE c.status = 'open'
         AND (a.mission_id = $1 OR b.mission_id = $1)
       ORDER BY c.created_at DESC`,
      [missionId],
    );

    const artifacts = await client.query<Record<string, unknown>>(
      `SELECT id, name, artifact_type, uri
       FROM artifacts
       WHERE mission_id = $1 AND deleted_at IS NULL
       ORDER BY created_at DESC`,
      [missionId],
    );

    return {
      mission: row,
      version: version.rows[0]?.version ?? 0,
      revision: Number(revision.rows[0]?.revision ?? 0),
      open_loops: openLoops.rows,
      recent_decisions: decisions.rows,
      verified_claims: verified.rows,
      claims_needing_review: needsReview.rows,
      open_contradictions: contradictions.rows,
      artifacts: artifacts.rows,
    } as unknown as MissionSnapshot;
  });
}

/**
 * The mission timeline, read straight from the journal.
 *
 * No separate timeline table: the journal already records every state change in order, and a
 * second store would be a copy that can disagree with it. `events.mission_id` makes that
 * ordering addressable in one indexed scan.
 */
export async function getMissionTimeline(
  pool: Pool,
  ctx: QueryContext,
  missionId: string,
  options: { limit?: number; afterSequence?: string } = {},
): Promise<{ items: TimelineEntry[]; next_cursor: string | null }> {
  const limit = Math.min(options.limit ?? 100, 500);

  return withTenantTransaction(pool, ctx, async (client) => {
    const exists = await client.query<{ id: string }>(
      'SELECT id FROM missions WHERE id = $1 AND deleted_at IS NULL',
      [missionId],
    );
    if (!exists.rows[0]) throw notFound();

    const { rows } = await client.query<{
      sequence: string;
      event_type: string;
      aggregate_type: string;
      aggregate_id: string;
      actor_id: string | null;
      occurred_at: string;
      payload: unknown;
    }>(
      `SELECT sequence, event_type, aggregate_type, aggregate_id, actor_id, occurred_at, payload
       FROM events
       WHERE mission_id = $1 AND sequence > $2::bigint
       ORDER BY sequence
       LIMIT $3`,
      [missionId, options.afterSequence ?? '0', limit],
    );

    const items: TimelineEntry[] = rows.map((row) => ({
      sequence: Number(row.sequence),
      event_type: row.event_type,
      aggregate_type: row.aggregate_type,
      aggregate_id: row.aggregate_id,
      actor_id: row.actor_id,
      occurred_at: row.occurred_at,
      payload: row.payload,
    }));

    const last = rows.at(-1);
    return {
      items,
      next_cursor:
        last && rows.length === limit
          ? Buffer.from(`v1:${last.sequence}`, 'utf8').toString('base64url')
          : null,
    };
  });
}

export async function listMissions(
  pool: Pool,
  ctx: QueryContext,
  options: { states?: readonly string[]; limit?: number } = {},
): Promise<{ items: Record<string, unknown>[]; next_cursor: null }> {
  return withTenantTransaction(pool, ctx, async (client) => {
    const { rows } = await client.query<Record<string, unknown>>(
      `SELECT m.id, m.space_id, m.title, m.objective, m.state, m.priority, m.due_at,
              m.created_at, m.updated_at,
              (SELECT count(*) FROM open_loops o
                WHERE o.mission_id = m.id AND o.status = 'open') AS open_loop_count,
              (SELECT count(*) FROM claims c
                WHERE c.mission_id = m.id AND c.needs_review_since IS NOT NULL
                  AND c.retracted_at IS NULL) AS claims_needing_review
       FROM missions m
       WHERE m.organization_id = $1
         AND m.space_id = ANY($2::uuid[])
         AND m.deleted_at IS NULL
         AND ($3::text[] IS NULL OR m.state = ANY($3::text[]))
       ORDER BY m.priority DESC, m.updated_at DESC
       LIMIT $4`,
      [
        ctx.organizationId,
        ctx.spaceIds,
        options.states && options.states.length > 0 ? options.states : null,
        Math.min(options.limit ?? 50, 200),
      ],
    );
    return { items: rows, next_cursor: null };
  });
}

export interface ListOpenLoopsOptions {
  status?: 'open' | 'answered' | 'dropped';
  missionId?: string;
  limit?: number;
  cursor?: string;
}

/**
 * Open loops across missions (and the ones that belong to none).
 *
 * Visibility is the one `listMissions` has: a tenant transaction (RLS) plus an explicit
 * organization and space filter, so a loop in another tenant or another space the caller did not
 * name never appears. Ordered newest first with a keyset cursor on (created_at, id); the cursor is
 * opaque to clients and only ever narrows the same filtered set.
 *
 * A pending agent answer is returned as `proposal`, never in `answer` (ADR 0023). `answer` is
 * filled only when a person confirmed it (`answered_by` set); a loop an agent closed before
 * migration 0030 (answered, `answered_by` NULL) exposes its text as `unconfirmed_answer`.
 *
 * `mission_id` comes from the joined mission row, not from the loop: when RLS hides that mission
 * the join finds nothing, so neither its id nor its title leaks.
 */
export async function listOpenLoops(
  pool: Pool,
  ctx: QueryContext,
  options: ListOpenLoopsOptions = {},
): Promise<{ items: Record<string, unknown>[]; next_cursor: string | null }> {
  const limit = Math.min(options.limit ?? 50, 200);

  let cursorTs: string | null = null;
  let cursorId: string | null = null;
  if (options.cursor !== undefined) {
    const decoded = Buffer.from(options.cursor, 'base64url').toString('utf8');
    const match = /^v1:(.+)\|([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(
      decoded,
    );
    // Both halves are cast in SQL, so a malformed one must be refused here as a 400 rather than
    // reach the cast and come back as a 500. The timestamp is the `created_at::text` form
    // (`2026-12-21 17:04:23.123456+00`), so it is checked by shape and by being a real date.
    const stamp =
      match?.[1] !== undefined
        ? /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(\.\d{1,6})?(Z|[+-]\d{2}(:?\d{2})?)$/.exec(
            match[1],
          )
        : null;
    if (!match || !stamp || Number.isNaN(Date.parse(match[1] as string))) {
      throw badRequest('`cursor` is not a valid cursor.');
    }
    cursorTs = match[1] ?? null;
    cursorId = match[2] ?? null;
  }

  return withTenantTransaction(pool, ctx, async (client) => {
    const { rows } = await client.query<Record<string, unknown>>(
      `SELECT o.id, o.space_id,
              m.id AS mission_id, m.title AS mission_title, o.question, o.loop_type,
              o.status, o.blocked_on, o.due_at,
              CASE WHEN o.answered_by IS NOT NULL THEN o.answer END AS answer,
              CASE WHEN o.status = 'answered' AND o.answered_by IS NULL AND o.answer IS NOT NULL
                   THEN jsonb_build_object('is_confirmed', false,
                                           'answer', o.answer,
                                           'answered_at', o.answered_at)
              END AS unconfirmed_answer,
              o.answered_at,
              CASE WHEN o.status = 'open' AND o.proposed_answer IS NOT NULL
                   THEN jsonb_build_object('is_proposal', true,
                                           'answer', o.proposed_answer,
                                           'proposed_at', o.proposed_at,
                                           'proposed_by_agent_id', o.proposed_by_sp)
              END AS proposal,
              o.created_at, o.updated_at, o.created_at::text AS cursor_ts
       FROM open_loops o
       LEFT JOIN missions m ON m.id = o.mission_id AND m.deleted_at IS NULL
       WHERE o.organization_id = $1
         AND o.space_id = ANY($2::uuid[])
         AND o.deleted_at IS NULL
         AND o.status = $3
         AND ($4::uuid IS NULL OR m.id = $4::uuid)
         AND ($5::timestamptz IS NULL OR (o.created_at, o.id) < ($5::timestamptz, $6::uuid))
       ORDER BY o.created_at DESC, o.id DESC
       LIMIT $7`,
      [
        ctx.organizationId,
        ctx.spaceIds,
        options.status ?? 'open',
        options.missionId ?? null,
        cursorTs,
        cursorId,
        limit + 1,
      ],
    );

    const page = rows.slice(0, limit);
    const last = page.at(-1);
    const next_cursor =
      rows.length > limit && last
        ? Buffer.from(`v1:${String(last.cursor_ts)}|${String(last.id)}`, 'utf8').toString(
            'base64url',
          )
        : null;
    const items = page.map(({ cursor_ts: _cursor, ...item }) => item);
    return { items, next_cursor };
  });
}
