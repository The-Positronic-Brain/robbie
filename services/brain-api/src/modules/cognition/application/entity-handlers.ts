import type { TenantClient } from '@robbie-brain/db';
import { ProblemType, type ProblemDetails } from '@robbie-brain/contracts';
import { cleanEntityName, entityKey, type EntityGroups } from '@robbie-brain/domain';
import type { CommandInput, HandlerOutcome } from '../../journal/application/command-bus.js';
import {
  ProblemError,
  badRequest,
  conflict,
  forbidden,
  notFound,
} from '../../../platform/problem.js';

/**
 * Merging, splitting, renaming and other names for entities (ADR 0025, migration 0029).
 *
 * One mechanism: `entities.merged_into`. A root has none; any other row is another name for the
 * entity it points to. `claim_entities` is never touched, so every one of these is reversible
 * and a claim keeps pointing at the row whose key its text matched.
 *
 * Entities are people's names, so only a person changes them: a service principal is refused
 * here as well as at the route. Invisible entities (another space, another tenant) are reported
 * exactly like missing ones.
 */

interface EntityRow {
  id: string;
  entity_type: string;
  canonical_name: string;
  name_key: string;
  merged_into: string | null;
}

/**
 * Every entity command takes this first, before any row lock. The trigger of 0029 takes the
 * same lock when a pointer is written (it is re-entrant within a transaction), and that is
 * what makes concurrent opposite merges safe; taking it here as well means the lock is always
 * the first one a command holds, so no two commands can wait on each other.
 */
export async function lockSpaceEntities(client: TenantClient, spaceId: string): Promise<void> {
  await client.query(`SELECT pg_advisory_xact_lock(hashtextextended('entities-merge:' || $1, 0))`, [
    spaceId,
  ]);
}

function requirePerson(input: CommandInput<unknown>): string {
  if (input.actor.type !== 'user' || !input.actor.id) {
    throw forbidden('Only a person can change entities.');
  }
  return input.actor.id;
}

async function loadEntity(
  client: TenantClient,
  spaceId: string,
  id: string,
): Promise<EntityRow | undefined> {
  const { rows } = await client.query<EntityRow>(
    `SELECT id, entity_type, canonical_name, name_key, merged_into
       FROM entities WHERE id = $1 AND space_id = $2 AND deleted_at IS NULL`,
    [id, spaceId],
  );
  return rows[0];
}

async function loadRoot(client: TenantClient, spaceId: string, id: string): Promise<EntityRow> {
  const row = await loadEntity(client, spaceId, id);
  if (!row) throw notFound();
  if (row.merged_into !== null) {
    throw conflict('That entity is another name for something else. Use the entity it points to.');
  }
  return row;
}

/** The root that a name key resolves to in this space, if the key is in use. */
async function rootOfKey(
  client: TenantClient,
  spaceId: string,
  key: string,
): Promise<{ id: string; canonical_name: string } | undefined> {
  const { rows } = await client.query<{ id: string; canonical_name: string }>(
    `WITH RECURSIVE chain(id, merged_into) AS (
       SELECT id, merged_into FROM entities
        WHERE space_id = $1 AND name_key = $2 AND deleted_at IS NULL
       UNION
       SELECT p.id, p.merged_into
         FROM chain c JOIN entities p ON p.id = c.merged_into AND p.deleted_at IS NULL
     )
     SELECT e.id, e.canonical_name FROM chain c JOIN entities e ON e.id = c.id
      WHERE c.merged_into IS NULL LIMIT 1`,
    [spaceId, key],
  );
  return rows[0];
}

/**
 * The 409 for a name that already belongs to a different entity. It carries that entity's id
 * and name so a client can offer the merge instead of just failing; the caller can already read
 * it (RLS), so nothing is disclosed.
 */
function nameTaken(root: { id: string; canonical_name: string }): ProblemError {
  const problem = {
    type: ProblemType.CONFLICT,
    title: 'Conflict',
    status: 409,
    detail: `That name already belongs to "${root.canonical_name}". Merge the two entities instead.`,
    entity_id: root.id,
    entity_name: root.canonical_name,
  };
  return new ProblemError(problem as ProblemDetails);
}

/**
 * Make [name] resolve to [root]: nothing to do when it already does, a new row (the root's kind,
 * pointing at it) when no live entity has the key, and a 409 when it belongs to another root.
 */
async function registerName(
  client: TenantClient,
  input: { organizationId: string; spaceId: string; actorId: string },
  root: EntityRow,
  name: string,
  key: string,
): Promise<{ created: boolean; nameId: string | null }> {
  const existing = await rootOfKey(client, input.spaceId, key);
  if (existing) {
    if (existing.id === root.id) return { created: false, nameId: null };
    throw nameTaken(existing);
  }
  const { rows } = await client.query<{ id: string }>(
    `INSERT INTO entities (organization_id, space_id, entity_type, canonical_name, name_key,
                           merged_into, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7)
     ON CONFLICT DO NOTHING
     RETURNING id`,
    [input.organizationId, input.spaceId, root.entity_type, name, key, root.id, input.actorId],
  );
  if (rows[0]) return { created: true, nameId: rows[0].id };
  // A worker linked a claim to the same key between the lookup and the insert.
  const raced = await rootOfKey(client, input.spaceId, key);
  if (raced && raced.id === root.id) return { created: false, nameId: null };
  if (raced) throw nameTaken(raced);
  throw conflict('That name could not be registered. Try again.');
}

function cleanName(raw: string): { name: string; key: string } {
  const name = cleanEntityName(raw);
  const key = entityKey(name);
  if (!key) throw badRequest('That name has nothing usable in it.');
  return { name, key };
}

/**
 * One event for each mission that is about [entityId] or anything it is one with, so the missions'
 * revisions move: what a mission is about, and what it is called, has just changed for whoever
 * holds an older snapshot (ADR 0027). Call it while the group is whole, so after a merge and
 * before a split. The lock above keeps a mission from being tied to the group meanwhile.
 */
async function tellMissions(
  client: TenantClient,
  entityId: string,
): Promise<{ type: string; payload: unknown; missionId: string }[]> {
  const { rows } = await client.query<{ mission_id: string }>(
    `WITH RECURSIVE up(id, merged_into) AS (
       SELECT id, merged_into FROM entities WHERE id = $1
       UNION
       SELECT p.id, p.merged_into FROM up JOIN entities p ON p.id = up.merged_into
     ), member(id) AS (
       SELECT id FROM up WHERE merged_into IS NULL
       UNION
       SELECT e.id FROM member m JOIN entities e ON e.merged_into = m.id
     )
     SELECT DISTINCT t.mission_id FROM mission_entities t JOIN member m ON m.id = t.entity_id
      ORDER BY t.mission_id`,
    [entityId],
  );
  return rows.map(({ mission_id }) => ({
    type: 'mission.entities_changed',
    payload: { mission_id, entity_id: entityId },
    missionId: mission_id,
  }));
}

// ---------------------------------------------------------------------------------------------

export interface MergeEntityPayload {
  sourceId: string;
  targetId: string;
}

/** Make [sourceId] (a root) another name for [targetId] (a root). Undone by a split. */
export async function mergeEntityHandler(
  client: TenantClient,
  input: CommandInput<MergeEntityPayload>,
): Promise<HandlerOutcome<{ sourceId: string; targetId: string }>> {
  requirePerson(input);
  const { sourceId, targetId } = input.payload;
  if (sourceId === targetId) throw badRequest('An entity cannot be merged into itself.');
  await lockSpaceEntities(client, input.spaceId);
  // The command's space is the scope: an entity in any other space is "not found" here, the
  // same as one that never existed. 0029's trigger is the backstop for direct SQL.
  const source = await loadEntity(client, input.spaceId, sourceId);
  const target = await loadEntity(client, input.spaceId, targetId);
  if (!source || !target) throw notFound();
  if (source.merged_into !== null) {
    throw conflict('The entity to merge is already another name. Split it first.');
  }
  if (target.merged_into !== null) {
    throw conflict('The target is another name for something else. Merge into its root.');
  }
  const updated = await client.query(
    `UPDATE entities SET merged_into = $2, updated_at = now() WHERE id = $1`,
    [sourceId, targetId],
  );
  if (updated.rowCount !== 1) throw notFound();
  return {
    aggregateType: 'entity',
    aggregateId: sourceId,
    events: [
      { type: 'entity.merged', payload: { source_id: sourceId, target_id: targetId } },
      ...(await tellMissions(client, sourceId)),
    ],
    audit: {
      action: 'entity.merge',
      resourceType: 'entity',
      resourceId: sourceId,
      detail: { target_id: targetId },
    },
    result: { sourceId, targetId },
  };
}

/**
 * A rename leaves the old display name's key where it was, and registers the new name's key on
 * a row under the entity. Splitting that row (or an ancestor of it) would leave the entity
 * showing, and grounding on, a name whose key now belongs to another root. So: refuse when, for
 * any ancestor of the row being split, the row that owns the key of the ancestor's display name
 * lies in the subtree being detached.
 */
async function refuseSplitThatStrandsAName(
  client: TenantClient,
  spaceId: string,
  row: EntityRow,
): Promise<void> {
  const ancestors = await client.query<{ canonical_name: string }>(
    `WITH RECURSIVE up(id, merged_into) AS (
       SELECT id, merged_into FROM entities WHERE id = $1 AND deleted_at IS NULL
       UNION
       SELECT p.id, p.merged_into FROM up u JOIN entities p ON p.id = u.merged_into
        WHERE p.deleted_at IS NULL
     )
     SELECT e.canonical_name FROM up JOIN entities e ON e.id = up.id`,
    [row.merged_into],
  );
  const subtree = await client.query<{ name_key: string }>(
    `WITH RECURSIVE sub(id) AS (
       SELECT id FROM entities WHERE id = $1
       UNION
       SELECT c.id FROM sub s JOIN entities c ON c.merged_into = s.id AND c.deleted_at IS NULL
        WHERE c.space_id = $2
     )
     SELECT e.name_key FROM sub JOIN entities e ON e.id = sub.id`,
    [row.id, spaceId],
  );
  const detached = new Set(subtree.rows.map((r) => r.name_key));
  if (ancestors.rows.some((a) => detached.has(entityKey(a.canonical_name)))) {
    throw conflict(
      'That name is what the entity is called now. Rename the entity first, then split it.',
    );
  }
}

export interface SplitEntityPayload {
  entityId: string;
}

/** Clear the pointer: undoes a merge, or removes another name from its entity. */
export async function splitEntityHandler(
  client: TenantClient,
  input: CommandInput<SplitEntityPayload>,
): Promise<HandlerOutcome<{ entityId: string; formerRootId: string }>> {
  requirePerson(input);
  const { entityId } = input.payload;
  await lockSpaceEntities(client, input.spaceId);
  const row = await loadEntity(client, input.spaceId, entityId);
  if (!row) throw notFound();
  if (row.merged_into === null) throw conflict('That entity is not another name for anything.');
  await refuseSplitThatStrandsAName(client, input.spaceId, row);
  const missionEvents = await tellMissions(client, entityId);
  const updated = await client.query(
    `UPDATE entities SET merged_into = NULL, updated_at = now() WHERE id = $1`,
    [entityId],
  );
  if (updated.rowCount !== 1) throw notFound();
  return {
    aggregateType: 'entity',
    aggregateId: entityId,
    events: [
      { type: 'entity.split', payload: { entity_id: entityId, former_root_id: row.merged_into } },
      ...missionEvents,
    ],
    audit: {
      action: 'entity.split',
      resourceType: 'entity',
      resourceId: entityId,
      detail: { former_target_id: row.merged_into },
    },
    result: { entityId, formerRootId: row.merged_into },
  };
}

export interface AddEntityNamePayload {
  entityId: string;
  name: string;
}

/** Another name for a root. A no-op when the name already resolves to it. */
export async function addEntityNameHandler(
  client: TenantClient,
  input: CommandInput<AddEntityNamePayload>,
): Promise<HandlerOutcome<{ entityId: string; nameId: string | null; created: boolean }>> {
  const actorId = requirePerson(input);
  const { name, key } = cleanName(input.payload.name);
  await lockSpaceEntities(client, input.spaceId);
  const root = await loadRoot(client, input.spaceId, input.payload.entityId);
  const registered = await registerName(client, { ...input, actorId }, root, name, key);
  return {
    aggregateType: 'entity',
    aggregateId: root.id,
    events: registered.created
      ? [
          {
            type: 'entity.name_added',
            payload: { entity_id: root.id, name_id: registered.nameId },
          },
          ...(await tellMissions(client, root.id)),
        ]
      : [],
    audit: {
      action: 'entity.add_name',
      resourceType: 'entity',
      resourceId: root.id,
      detail: { name_id: registered.nameId, created: registered.created },
    },
    result: { entityId: root.id, nameId: registered.nameId, created: registered.created },
  };
}

export interface RenameEntityPayload {
  entityId: string;
  name: string;
}

/**
 * Change what a root is called. The row's key stays, so claims that used the old name still
 * land on it; the new name's key is registered like any other name (and may 409). Renaming
 * back to an earlier name works because that key already resolves here.
 */
export async function renameEntityHandler(
  client: TenantClient,
  input: CommandInput<RenameEntityPayload>,
): Promise<HandlerOutcome<{ entityId: string; name: string; nameId: string | null }>> {
  const actorId = requirePerson(input);
  const { name, key } = cleanName(input.payload.name);
  await lockSpaceEntities(client, input.spaceId);
  const root = await loadRoot(client, input.spaceId, input.payload.entityId);
  const registered = await registerName(client, { ...input, actorId }, root, name, key);
  const updated = await client.query(
    `UPDATE entities SET canonical_name = $2, updated_at = now() WHERE id = $1`,
    [root.id, name],
  );
  if (updated.rowCount !== 1) throw notFound();
  return {
    aggregateType: 'entity',
    aggregateId: root.id,
    events: [
      { type: 'entity.renamed', payload: { entity_id: root.id, name_id: registered.nameId } },
      ...(await tellMissions(client, root.id)),
    ],
    audit: {
      action: 'entity.rename',
      resourceType: 'entity',
      resourceId: root.id,
      detail: { name_id: registered.nameId },
    },
    result: { entityId: root.id, name, nameId: registered.nameId },
  };
}

// ---------------------------------------------------------------------------------------------

/**
 * The group of names behind each key, for grounding (ADR 0025): for every key that already
 * has a live entity in [spaceId], the canonical names and keys of the whole group it belongs
 * to (its root and every name that resolves to it). Chains have no depth limit; UNION (not
 * UNION ALL) makes even an impossible cycle terminate. Keys with no entity are absent, so they are
 * grounded only by themselves. Reads one space; never another.
 */
export async function loadEntityGroups(
  client: TenantClient,
  spaceId: string,
  keys: readonly string[],
): Promise<EntityGroups> {
  const groups = new Map<string, string[]>();
  if (keys.length === 0) return groups;
  const { rows } = await client.query<{ key: string; names: string[] }>(
    `WITH RECURSIVE up(start_id, id, merged_into) AS (
       SELECT e.id, e.id, e.merged_into FROM entities e
        WHERE e.space_id = $1 AND e.name_key = ANY($2::text[]) AND e.deleted_at IS NULL
       UNION
       SELECT u.start_id, p.id, p.merged_into
         FROM up u JOIN entities p ON p.id = u.merged_into AND p.deleted_at IS NULL
     ),
     roots AS (SELECT start_id, id AS root_id FROM up WHERE merged_into IS NULL),
     members(root_id, id) AS (
       SELECT root_id, root_id FROM roots
       UNION
       SELECT m.root_id, c.id FROM members m
         JOIN entities c ON c.merged_into = m.id AND c.deleted_at IS NULL AND c.space_id = $1
     )
     SELECT s.name_key AS key,
            array_agg(DISTINCT n) AS names
       FROM roots r
       JOIN entities s ON s.id = r.start_id
       JOIN members m ON m.root_id = r.root_id
       JOIN entities e ON e.id = m.id
       CROSS JOIN LATERAL unnest(ARRAY[e.canonical_name, e.name_key]) AS n
      GROUP BY s.name_key`,
    [spaceId, keys],
  );
  for (const row of rows) groups.set(row.key, row.names);
  return groups;
}
