import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withTenantTransaction, type TenantClient } from '@robbie-brain/db';
import { startTestDatabase, type TestDatabase } from '../helpers/database.js';
import { createHousehold, type Household } from '../helpers/household.js';
import { addSpace } from '../helpers/spaces.js';

/**
 * What migration 0033 holds by itself, with no application in front of it: direct SQL as the
 * runtime roles. The handlers refuse all of this earlier; these are the reasons it would not
 * matter if one of them forgot to.
 */

let db: TestDatabase;
let home: Household;
let shared: string;
let agentId: string;
/** In the shared space, and in Lucia's own. */
const there = { mission: '', note: '', entity: '' };
const own = { mission: '', note: '', entity: '' };

const DENIED = /row-level security|permission denied/;
const BROKEN_LINK = /foreign key/;

async function things(spaceId: string, into: typeof there) {
  const insert = async (sql: string) =>
    (await db.migratorPool.query<{ id: string }>(sql, [home.organizationId, spaceId])).rows[0]!.id;
  into.mission = await insert(
    `INSERT INTO missions (organization_id, space_id, title, objective)
     VALUES ($1, $2, 'Halcyon', 'Fly') RETURNING id`,
  );
  into.note = await insert(
    `INSERT INTO evidence (organization_id, space_id, kind) VALUES ($1, $2, 'text') RETURNING id`,
  );
  into.entity = await insert(
    `INSERT INTO entities (organization_id, space_id, entity_type, canonical_name, name_key)
     VALUES ($1, $2, 'project', 'Halcyon', 'halcyon') RETURNING id`,
  );
}

beforeAll(async () => {
  db = await startTestDatabase();
  home = await createHousehold(db);
  shared = await addSpace(db.migratorPool, {
    organizationId: home.organizationId,
    ownerId: home.lucia.userId,
    slug: 'porto',
  });
  await db.migratorPool.query(
    `INSERT INTO space_memberships (space_id, user_id, role) VALUES ($1, $2, 'reader')`,
    [shared, home.mariana.userId],
  );
  await things(shared, there);
  await things(home.lucia.personalSpaceId, own);
  const agent = await db.migratorPool.query<{ id: string }>(
    `INSERT INTO service_principals (organization_id, name, kind, client_id, secret_hash)
     VALUES ($1, 'Agent', 'integration', 'agent', 'x') RETURNING id`,
    [home.organizationId],
  );
  agentId = agent.rows[0]!.id;
  await db.migratorPool.query(
    `INSERT INTO grants (organization_id, space_id, subject_type, subject_id, permission)
     VALUES ($1, $2, 'service_principal', $3, 'write')`,
    [home.organizationId, shared, agentId],
  );
}, 180_000);

afterAll(async () => {
  await db?.stop();
});

const LINK = `INSERT INTO mission_evidence (organization_id, space_id, mission_id, evidence_id,
                                            standing, decided_by)
              VALUES ($1, $2, $3, $4, 'confirmed', $5)`;
const TIE = `INSERT INTO mission_entities (organization_id, space_id, mission_id, entity_id,
                                           decided_by)
             VALUES ($1, $2, $3, $4, $5)`;

/** Runs as somebody and undoes it, so no case leans on another. */
async function attempt<T>(
  who: { userId?: string; servicePrincipalId?: string },
  work: (client: TenantClient) => Promise<T>,
  pool = db.appPool,
): Promise<T> {
  const undo = new Error('undo');
  let result: T;
  await withTenantTransaction(
    pool,
    {
      userId: who.userId ?? null,
      servicePrincipalId: who.servicePrincipalId ?? null,
      organizationId: home.organizationId,
      // Both, as a caller who writes in both would ask for them.
      spaceIds: [shared, home.lucia.personalSpaceId],
    },
    async (client) => {
      result = await work(client);
      throw undo;
    },
  ).catch((error: unknown) => {
    if (error !== undo) throw error;
  });
  return result!;
}

describe('a link', () => {
  const link = (space: string, mission: string, note: string, by: string) => (c: TenantClient) =>
    c.query(LINK, [home.organizationId, space, mission, note, by]);

  it('is written by a person who may write there, in their own name', async () => {
    const lucia = home.lucia.userId;
    const done = await attempt({ userId: lucia }, link(shared, there.mission, there.note, lucia));
    expect(done.rowCount).toBe(1);
    await expect(
      attempt({ userId: lucia }, link(shared, there.mission, there.note, home.mariana.userId)),
    ).rejects.toThrow(DENIED);
  });

  it('is refused to a reader, a stranger, an agent with write access and the worker', async () => {
    for (const userId of [home.mariana.userId, home.ines.userId]) {
      await expect(
        attempt({ userId }, link(shared, there.mission, there.note, userId)),
      ).rejects.toThrow(DENIED);
    }
    const lucia = home.lucia.userId;
    // An agent, one that names a person, and one whose session claims to be a person's as well.
    for (const who of [
      { servicePrincipalId: agentId },
      { servicePrincipalId: agentId, userId: lucia },
    ]) {
      await expect(attempt(who, link(shared, there.mission, there.note, lucia))).rejects.toThrow(
        DENIED,
      );
    }
    await expect(
      attempt({ userId: lucia }, link(shared, there.mission, there.note, lucia), db.workerPool),
    ).rejects.toThrow(DENIED);
  });

  it('cannot join two spaces, whichever of the two it is filed under', async () => {
    // Lucia reads and writes in both, so row security has nothing to object to.
    const lucia = home.lucia.userId;
    for (const space of [shared, home.lucia.personalSpaceId]) {
      for (const [mission, note] of [
        [there.mission, own.note],
        [own.mission, there.note],
      ] as const) {
        await expect(attempt({ userId: lucia }, link(space, mission, note, lucia))).rejects.toThrow(
          BROKEN_LINK,
        );
      }
      await expect(
        attempt({ userId: lucia }, link(space, there.mission, randomUUID(), lucia)),
      ).rejects.toThrow(BROKEN_LINK);
    }
  });

  it('keeps both ends where they are', async () => {
    await expect(
      attempt({ userId: home.lucia.userId }, async (c) => {
        await link(shared, there.mission, there.note, home.lucia.userId)(c);
        await c.query('UPDATE evidence SET space_id = $1 WHERE id = $2', [
          home.lucia.personalSpaceId,
          there.note,
        ]);
      }),
    ).rejects.toThrow(BROKEN_LINK);
  });

  it('is changed by a person only, and erased by nobody', async () => {
    const lucia = home.lucia.userId;
    await expect(
      attempt({ userId: lucia }, (c) => c.query('DELETE FROM mission_evidence')),
    ).rejects.toThrow(DENIED);
    await db.migratorPool.query(LINK, [
      home.organizationId,
      shared,
      there.mission,
      there.note,
      lucia,
    ]);
    const dismiss = `UPDATE mission_evidence SET standing = 'dismissed'`;
    const changed = async (who: Parameters<typeof attempt>[0]) =>
      (await attempt(who, (c) => c.query(dismiss))).rowCount;
    expect(await changed({ userId: lucia })).toBe(1);
    expect(await changed({ userId: home.mariana.userId })).toBe(0);
    expect(await changed({ servicePrincipalId: agentId })).toBe(0);

    // Read by whoever reads the space, an agent compiling a pack included, and by nobody else.
    const seen = async (who: Parameters<typeof attempt>[0]) =>
      (await attempt(who, (c) => c.query('SELECT 1 FROM mission_evidence'))).rowCount;
    expect(await seen({ userId: home.mariana.userId })).toBe(1);
    expect(await seen({ servicePrincipalId: agentId })).toBe(1);
    expect(await seen({ userId: home.ines.userId })).toBe(0);
  });
});

describe('what a mission is about', () => {
  const tie = (entity: string, by: string) => (c: TenantClient) =>
    c.query(TIE, [home.organizationId, shared, there.mission, entity, by]);

  it('is said by a person, about an entity of the same space', async () => {
    const lucia = home.lucia.userId;
    expect((await attempt({ userId: lucia }, tie(there.entity, lucia))).rowCount).toBe(1);
    await expect(attempt({ userId: lucia }, tie(own.entity, lucia))).rejects.toThrow(BROKEN_LINK);
    await expect(
      attempt({ userId: home.mariana.userId }, tie(there.entity, home.mariana.userId)),
    ).rejects.toThrow(DENIED);
    await expect(
      attempt({ servicePrincipalId: agentId }, tie(there.entity, lucia)),
    ).rejects.toThrow(DENIED);
  });

  it('is taken back by a person only', async () => {
    const lucia = home.lucia.userId;
    await db.migratorPool.query(TIE, [
      home.organizationId,
      shared,
      there.mission,
      there.entity,
      lucia,
    ]);
    const removed = async (who: Parameters<typeof attempt>[0]) =>
      (await attempt(who, (c) => c.query('DELETE FROM mission_entities'))).rowCount;
    expect(await removed({ servicePrincipalId: agentId })).toBe(0);
    expect(await removed({ userId: home.mariana.userId })).toBe(0);
    expect(await removed({ userId: lucia })).toBe(1);
  });
});
