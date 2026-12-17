import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SEED, withTenantTransaction } from '@robbie-brain/db';
import { executeCommand } from '../../services/brain-api/src/modules/journal/application/command-bus.js';
import {
  acceptClaimHandler,
  proposeClaimHandler,
  retractClaimHandler,
} from '../../services/brain-api/src/modules/cognition/application/handlers.js';
import { getBeliefGraph } from '../../services/brain-api/src/modules/cognition/application/queries.js';
import { startTestDatabase, type TestDatabase } from '../helpers/database.js';

/**
 * Entities are what let two notes about the same person meet in the graph (§9.4, 0026). So the
 * same name written differently must land on one entity, a withdrawn claim must not keep its
 * entities on screen, and a client that did not ask for entities must not receive them.
 */

let db: TestDatabase;
const ORG = SEED.alice.organizationId;
const SPACE = SEED.alice.spaceId;
const ctx = { userId: SEED.alice.userId, organizationId: ORG, spaceIds: [SPACE] };
const human = { type: 'user' as const, id: SEED.alice.userId, deviceId: SEED.alice.deviceId };

const run = <P, R>(
  commandType: string,
  payload: P,
  handler: Parameters<typeof executeCommand<P, R>>[2],
) =>
  executeCommand<P, R>(
    db.appPool,
    {
      clientCommandId: crypto.randomUUID(),
      commandType,
      organizationId: ORG,
      spaceId: SPACE,
      actor: human,
      payload,
    },
    handler,
  );

async function accepted(statement: string, entities: { name: string; kind: string }[]) {
  const proposed = await run('claim.propose', { statement, entities }, proposeClaimHandler);
  const claimId = (proposed.result as { claimId: string }).claimId;
  await run('claim.accept', { claimId, userAssertion: true }, acceptClaimHandler);
  return claimId;
}

let first: string;
let second: string;
let withdrawn: string;

beforeAll(async () => {
  db = await startTestDatabase();
  first = await accepted('Mariana owns the Atlas rollout.', [
    { name: 'Mariana', kind: 'person' },
    { name: 'Atlas', kind: 'project' },
  ]);
  // Same person, different case and accent: one entity, not two.
  second = await accepted('MARIÁNA reviews the budget on Fridays.', [
    { name: 'MARIÁNA', kind: 'person' },
    { name: 'bogus', kind: 'nonsense' },
  ]);
  withdrawn = await accepted('The Orion team takes over Atlas.', [
    { name: 'Orion', kind: 'organization' },
    { name: 'Atlas', kind: 'project' },
  ]);
  await run(
    'claim.retract',
    { claimId: withdrawn, reason: 'Did not happen.' },
    retractClaimHandler,
  );
}, 120_000);

afterAll(async () => {
  await db?.stop();
});

describe('entities in the belief graph', () => {
  it('joins two claims that name the same person, however it was written', async () => {
    const graph = await getBeliefGraph(db.appPool, ctx, { entities: true });
    const people = graph.nodes.filter((n) => n.kind === 'entity' && n.detail === 'person');
    expect(people).toHaveLength(1);
    expect(people[0]!.label).toBe('Mariana');
    const mentions = graph.edges.filter((e) => e.kind === 'mentions' && e.target === people[0]!.id);
    expect(mentions.map((e) => e.source).sort()).toEqual([first, second].sort());
  });

  it('drops an unknown kind instead of storing it', async () => {
    const { rows } = await db.migratorPool.query(
      `SELECT 1 FROM entities WHERE space_id = $1 AND name_key = 'bogus'`,
      [SPACE],
    );
    expect(rows).toHaveLength(0);
  });

  it('shows no entity that only a withdrawn claim named', async () => {
    const graph = await getBeliefGraph(db.appPool, ctx, { entities: true });
    const labels = graph.nodes.filter((n) => n.kind === 'entity').map((n) => n.label);
    expect(labels).toEqual(expect.arrayContaining(['Atlas', 'Mariana']));
    expect(labels).not.toContain('Orion');
    expect(graph.edges.some((e) => e.source === withdrawn)).toBe(false);
  });

  it('sends no entities to a caller that did not ask for them', async () => {
    const graph = await getBeliefGraph(db.appPool, ctx);
    expect(graph.nodes.some((n) => n.kind === 'entity')).toBe(false);
    expect(graph.edges.some((e) => e.kind === 'mentions')).toBe(false);
  });

  it('refuses to link a claim to an entity in another space (0026 trigger)', async () => {
    const bobEntity = await db.migratorPool.query<{ id: string }>(
      `INSERT INTO entities (organization_id, space_id, entity_type, canonical_name, name_key)
       VALUES ($1,$2,'person','Someone','someone') RETURNING id`,
      [SEED.bob.organizationId, SEED.bob.spaceId],
    );
    // As the migrator, so RLS is not what stops it: the trigger has to.
    await expect(
      db.migratorPool.query(
        `INSERT INTO claim_entities (organization_id, space_id, claim_id, entity_id)
         VALUES ($1,$2,$3,$4)`,
        [ORG, SPACE, first, bobEntity.rows[0]!.id],
      ),
    ).rejects.toThrow(/share one space/);
  });

  it('keeps another tenant’s entities and links out of sight', async () => {
    await db.migratorPool.query(
      `INSERT INTO claim_entities (organization_id, space_id, claim_id, entity_id)
       SELECT c.organization_id, c.space_id, c.id, e.id
         FROM claims c, entities e
        WHERE c.space_id = $1 AND e.space_id = $1
        LIMIT 1`,
      [SEED.bob.spaceId],
    );
    const seen = await withTenantTransaction(db.appPool, ctx, async (client) => ({
      entities: (await client.query<{ space_id: string }>('SELECT space_id FROM entities')).rows,
      links: (await client.query<{ space_id: string }>('SELECT space_id FROM claim_entities')).rows,
    }));
    expect(seen.entities.length).toBeGreaterThan(0);
    expect(seen.links.length).toBeGreaterThan(0);
    expect([...seen.entities, ...seen.links].every((r) => r.space_id === SPACE)).toBe(true);
  });
});
