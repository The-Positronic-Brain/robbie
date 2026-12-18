import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SEED, withTenantTransaction } from '@robbie-brain/db';
import { executeCommand } from '../../services/brain-api/src/modules/journal/application/command-bus.js';
import {
  addEntityNameHandler,
  mergeEntityHandler,
  renameEntityHandler,
  splitEntityHandler,
} from '../../services/brain-api/src/modules/cognition/application/entity-handlers.js';
import { listEntities } from '../../services/brain-api/src/modules/cognition/application/queries.js';
import { startTestDatabase, type TestDatabase } from '../helpers/database.js';

/**
 * Merging entities (0029) across the tenancy boundary and below write access (§8.4). Both rows
 * of a merge are visible to whoever writes the pointer, so the trigger, not RLS, has to refuse
 * a cross-space merge; and a user who cannot write the space, or cannot see it, must not be able
 * to run any of the four commands, or learn anything from how they fail.
 */

let db: TestDatabase;
const ORG = SEED.alice.organizationId;
const SPACE = SEED.alice.spaceId;
const bob = {
  userId: SEED.bob.userId,
  organizationId: SEED.bob.organizationId,
  spaceIds: [SEED.bob.spaceId],
};
let readerId: string;
let ines: string;
let lucia: string;
let porto: string;
let bobEntity: string;

const entity = async (name: string, space: string, org: string, mergedInto?: string) =>
  (
    await db.migratorPool.query<{ id: string }>(
      `INSERT INTO entities (organization_id, space_id, entity_type, canonical_name, name_key,
                             merged_into)
       VALUES ($1,$2,'person',$3,$4,$5) RETURNING id`,
      [org, space, name, name.toLowerCase(), mergedInto ?? null],
    )
  ).rows[0]!.id;

const as = (
  actorId: string,
  organizationId: string,
  spaceId: string,
  commandType: string,
  payload: object,
  handler: never,
) =>
  executeCommand(
    db.appPool,
    {
      clientCommandId: crypto.randomUUID(),
      commandType,
      organizationId,
      spaceId,
      actor: { type: 'user', id: actorId },
      payload,
    },
    handler,
  );

const state = async () =>
  (await db.migratorPool.query(`SELECT id, canonical_name, merged_into FROM entities ORDER BY id`))
    .rows;

beforeAll(async () => {
  db = await startTestDatabase();
  const reader = await db.migratorPool.query<{ id: string }>(
    `INSERT INTO users (display_name, email) VALUES ('reader','reader@example.test') RETURNING id`,
  );
  readerId = reader.rows[0]!.id;
  await db.migratorPool.query(
    `INSERT INTO organization_memberships (organization_id, user_id, role)
     VALUES ($1,$2,'member')`,
    [ORG, readerId],
  );
  await db.migratorPool.query(
    `INSERT INTO space_memberships (space_id, user_id, role) VALUES ($1,$2,'reader')`,
    [SPACE, readerId],
  );
  ines = await entity('Ines', SPACE, ORG);
  lucia = await entity('Lucia', SPACE, ORG);
  porto = await entity('Porto', SPACE, ORG, lucia);
  bobEntity = await entity('Halcyon', SEED.bob.spaceId, SEED.bob.organizationId);
}, 180_000);

afterAll(async () => {
  await db?.stop();
});

const operations = () =>
  [
    ['entity.merge', { sourceId: ines, targetId: lucia }, mergeEntityHandler],
    ['entity.split', { entityId: porto }, splitEntityHandler],
    ['entity.add_name', { entityId: ines, name: 'Inês M.' }, addEntityNameHandler],
    ['entity.rename', { entityId: ines, name: 'Ines Prime' }, renameEntityHandler],
  ] as const;

describe('entity commands', () => {
  it('are refused to a user of another tenant, as if the entities did not exist', async () => {
    const before = await state();
    for (const [type, payload, handler] of operations()) {
      // Bob in his own space, naming Alice's ids; and Bob claiming Alice's space.
      for (const [org, space] of [
        [SEED.bob.organizationId, SEED.bob.spaceId],
        [ORG, SPACE],
      ] as const) {
        await expect(
          as(SEED.bob.userId, org, space, type, payload, handler as never),
          `${type} in ${space}`,
        ).rejects.toThrow();
      }
    }
    // Alice cannot touch Bob's entity from her own space either.
    await expect(
      as(
        SEED.alice.userId,
        ORG,
        SPACE,
        'entity.merge',
        { sourceId: ines, targetId: bobEntity },
        mergeEntityHandler as never,
      ),
    ).rejects.toMatchObject({ problem: { status: 404 } });
    expect(await state()).toEqual(before);
  });

  it('are refused to a member who can only read the space', async () => {
    const before = await state();
    for (const [type, payload, handler] of operations()) {
      await expect(
        as(readerId, ORG, SPACE, type, payload, handler as never),
        type,
      ).rejects.toThrow();
    }
    expect(await state()).toEqual(before);
  });

  it('see nothing of another tenant in the list', async () => {
    const mine = await listEntities(db.appPool, {
      userId: SEED.alice.userId,
      organizationId: ORG,
      spaceIds: [SPACE, SEED.bob.spaceId],
    });
    expect(mine.items.map((e) => e.name).sort()).toEqual(['Ines', 'Lucia']);
    expect(mine.items.find((e) => e.name === 'Lucia')!.other_names).toEqual([
      { id: porto, name: 'Porto' },
    ]);
    const theirs = await listEntities(db.appPool, bob);
    expect(theirs.items.map((e) => e.name)).toEqual(['Halcyon']);
  });
});

describe('direct SQL', () => {
  it('cannot merge across spaces, even when the writer can see both rows', async () => {
    // A user with write access to two spaces of one organisation: RLS lets the UPDATE through.
    const second = await db.migratorPool.query<{ id: string }>(
      `INSERT INTO spaces (organization_id, slug, name, kind)
       VALUES ($1,'second','second','project') RETURNING id`,
      [ORG],
    );
    await db.migratorPool.query(
      `INSERT INTO space_memberships (space_id, user_id, role) VALUES ($1,$2,'owner')`,
      [second.rows[0]!.id, SEED.alice.userId],
    );
    const elsewhere = await entity('Meridian', second.rows[0]!.id, ORG);
    await expect(
      withTenantTransaction(
        db.appPool,
        { userId: SEED.alice.userId, organizationId: ORG, spaceIds: [SPACE, second.rows[0]!.id] },
        (client) =>
          client.query(`UPDATE entities SET merged_into = $2 WHERE id = $1`, [ines, elsewhere]),
      ),
    ).rejects.toThrow(/within its own space/);
  });

  it('cannot point at another tenant’s entity', async () => {
    await expect(
      withTenantTransaction(
        db.appPool,
        { userId: SEED.alice.userId, organizationId: ORG, spaceIds: [SPACE] },
        (client) =>
          client.query(`UPDATE entities SET merged_into = $2 WHERE id = $1`, [ines, bobEntity]),
      ),
    ).rejects.toThrow(/not visible/);
  });

  it('cannot let a reader write the pointer', async () => {
    const { rowCount } = await withTenantTransaction(
      db.appPool,
      { userId: readerId, organizationId: ORG, spaceIds: [SPACE] },
      (client) => client.query(`UPDATE entities SET merged_into = $2 WHERE id = $1`, [ines, lucia]),
    );
    expect(rowCount).toBe(0);
  });
});
