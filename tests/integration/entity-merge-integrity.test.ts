import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SEED, migrateDown, migrateUp, withTenantTransaction } from '@robbie-brain/db';
import { loadEntityGroups } from '../../services/brain-api/src/modules/cognition/application/entity-handlers.js';
import { listEntities } from '../../services/brain-api/src/modules/cognition/application/queries.js';
import { startTestDatabase, type TestDatabase } from '../helpers/database.js';

/**
 * Migration 0029 at the SQL level: what the trigger guarantees whatever the application does,
 * two real concurrent transactions merging in opposite directions, and a down/up round trip.
 */

let db: TestDatabase;
const ORG = SEED.alice.organizationId;
const SPACE = SEED.alice.spaceId;
const alice = { userId: SEED.alice.userId, organizationId: ORG, spaceIds: [SPACE] };

let counter = 0;
const entity = async (name: string, space = SPACE, org = ORG) =>
  (
    await db.migratorPool.query<{ id: string }>(
      `INSERT INTO entities (organization_id, space_id, entity_type, canonical_name, name_key)
       VALUES ($1,$2,'person',$3,$4) RETURNING id`,
      [org, space, name, `${name.toLowerCase()}-${(counter += 1)}`],
    )
  ).rows[0]!.id;
const pointer = async (id: string) =>
  (
    await db.migratorPool.query<{ merged_into: string | null }>(
      `SELECT merged_into FROM entities WHERE id = $1`,
      [id],
    )
  ).rows[0]!.merged_into;
const merge = (source: string, target: string) =>
  withTenantTransaction(db.appPool, alice, (client) =>
    client.query(`UPDATE entities SET merged_into = $2 WHERE id = $1`, [source, target]),
  );

beforeAll(async () => {
  db = await startTestDatabase();
}, 180_000);

afterAll(async () => {
  await db?.stop();
});

describe('what the trigger refuses, even to a writer that sees both rows', () => {
  it('refuses a merge into itself, into another space, and into another tenant', async () => {
    const ines = await entity('Ines');
    await expect(merge(ines, ines)).rejects.toThrow(/not_merged_into_self|violates check/);

    const second = await db.migratorPool.query<{ id: string }>(
      `INSERT INTO spaces (organization_id, slug, name, kind)
       VALUES ($1,'another','another','project') RETURNING id`,
      [ORG],
    );
    const elsewhere = await entity('Lucia', second.rows[0]!.id);
    // As the schema owner nothing is hidden by RLS: the trigger is what refuses.
    await expect(
      db.migratorPool.query(`UPDATE entities SET merged_into = $2 WHERE id = $1`, [
        ines,
        elsewhere,
      ]),
    ).rejects.toThrow(/within its own space/);
    await expect(
      db.migratorPool.query(
        `INSERT INTO entities (organization_id, space_id, entity_type, canonical_name, name_key,
                               merged_into)
         VALUES ($1,$2,'person','Copy','copy',$3)`,
        [ORG, second.rows[0]!.id, ines],
      ),
    ).rejects.toThrow(/within its own space/);

    const foreign = await entity('Halcyon', SEED.bob.spaceId, SEED.bob.organizationId);
    await expect(
      db.migratorPool.query(`UPDATE entities SET merged_into = $2 WHERE id = $1`, [ines, foreign]),
    ).rejects.toThrow(/within its own space/);
    // As the tenant, the other tenant's row is not even visible.
    await expect(merge(ines, foreign)).rejects.toThrow(/not visible/);
    await expect(merge(ines, crypto.randomUUID())).rejects.toThrow(/not visible|foreign key/);
    expect(await pointer(ines)).toBeNull();
  });

  it('refuses a target that is deleted or is itself another name, and re-pointing', async () => {
    const [a, b, c, gone] = [
      await entity('A'),
      await entity('B'),
      await entity('C'),
      await entity('Gone'),
    ];
    await db.migratorPool.query(`UPDATE entities SET deleted_at = now() WHERE id = $1`, [gone]);
    await expect(merge(a, gone)).rejects.toThrow(/is deleted/);

    await merge(b, c);
    await expect(merge(a, b)).rejects.toThrow(/itself another name/);
    await expect(merge(b, a)).rejects.toThrow(/split .* before merging it again/);
    expect(await pointer(b)).toBe(c);
  });

  it('keeps names from dangling: no delete or move of an entity others point at', async () => {
    const [root, name] = [await entity('Root'), await entity('Name')];
    await merge(name, root);
    await expect(
      db.migratorPool.query(`UPDATE entities SET deleted_at = now() WHERE id = $1`, [root]),
    ).rejects.toThrow(/other names pointing at it/);
    const other = await db.migratorPool.query<{ id: string }>(
      `INSERT INTO spaces (organization_id, slug, name, kind)
       VALUES ($1,'moved','moved','project') RETURNING id`,
      [ORG],
    );
    await expect(
      db.migratorPool.query(`UPDATE entities SET space_id = $2 WHERE id = $1`, [
        root,
        other.rows[0]!.id,
      ]),
    ).rejects.toThrow(/other names pointing at it/);
    // And a name cannot be moved away from its root either.
    await expect(
      db.migratorPool.query(`UPDATE entities SET space_id = $2 WHERE id = $1`, [
        name,
        other.rows[0]!.id,
      ]),
    ).rejects.toThrow(/within its own space/);
    // Split first, and it is free to go.
    await db.migratorPool.query(`UPDATE entities SET merged_into = NULL WHERE id = $1`, [name]);
    await db.migratorPool.query(`UPDATE entities SET deleted_at = now() WHERE id = $1`, [root]);
  });
});

describe('concurrent opposite merges', () => {
  it('serialises two real transactions: the second waits, then is refused', async () => {
    const [a, b] = [await entity('Left'), await entity('Right')];
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let firstWrote!: () => void;
    const wrote = new Promise<void>((resolve) => (firstWrote = resolve));

    const first = withTenantTransaction(db.appPool, alice, async (client) => {
      await client.query(`UPDATE entities SET merged_into = $2 WHERE id = $1`, [a, b]);
      firstWrote();
      await held; // still open: A -> B is not committed
    });
    await wrote;

    let secondSettled = false;
    const second = merge(b, a).finally(() => (secondSettled = true));
    const outcome = second.then(
      () => 'merged',
      (error: Error) => error.message,
    );
    // Without the lock the second would read A as a root and commit at once.
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(secondSettled).toBe(false);

    release();
    await first;
    expect(await outcome).toMatch(/itself another name/);
    expect(await pointer(a)).toBe(b);
    expect(await pointer(b)).toBeNull();
  });

  it('never forms a cycle under many simultaneous opposite merges, and never deadlocks', async () => {
    const pairs = await Promise.all(
      Array.from({ length: 12 }, async (_, i) => [await entity(`L${i}`), await entity(`R${i}`)]),
    );
    const results = await Promise.allSettled(
      pairs.flatMap(([a, b]) => [merge(a!, b!), merge(b!, a!)]),
    );
    for (const [index, [a, b]] of pairs.entries()) {
      const pair = results.slice(index * 2, index * 2 + 2);
      expect(pair.map((r) => r.status).sort(), `pair ${index}`).toEqual(['fulfilled', 'rejected']);
      const [pa, pb] = [await pointer(a!), await pointer(b!)];
      expect([pa === b, pb === a].filter(Boolean)).toHaveLength(1);
    }
    for (const r of results) {
      if (r.status === 'rejected') {
        expect((r.reason as Error).message).toMatch(/itself another name/);
      }
    }
    // No chain loops, anywhere.
    const { rows } = await db.migratorPool.query<{ n: number }>(
      `WITH RECURSIVE walk(start_id, id, depth) AS (
         SELECT id, merged_into, 1 FROM entities WHERE merged_into IS NOT NULL
         UNION ALL
         SELECT w.start_id, e.merged_into, w.depth + 1
           FROM walk w JOIN entities e ON e.id = w.id
          WHERE e.merged_into IS NOT NULL AND w.depth < 50
       )
       SELECT count(*)::int AS n FROM walk WHERE id = start_id`,
    );
    expect(rows[0]!.n).toBe(0);
  });
});

describe('delete, restore and merge race on the same lock', () => {
  const hold = () => {
    let release!: () => void;
    let started!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const wrote = new Promise<void>((resolve) => (started = resolve));
    return { held, wrote, release, started };
  };
  const waits = async (promise: Promise<unknown>) => {
    let settled = false;
    void promise.then(
      () => (settled = true),
      () => (settled = true),
    );
    await new Promise((resolve) => setTimeout(resolve, 600));
    return !settled;
  };

  it('delete(B) holding first: merge(A -> B) waits, then sees B deleted', async () => {
    const [a, b] = [await entity('RaceA'), await entity('RaceB')];
    const gate = hold();
    const deleting = withTenantTransaction(db.appPool, alice, async (client) => {
      await client.query(`UPDATE entities SET deleted_at = now() WHERE id = $1`, [b]);
      gate.started();
      await gate.held;
    });
    await gate.wrote;
    const merging = merge(a, b).then(
      () => 'merged',
      (error: Error) => error.message,
    );
    expect(await waits(merging)).toBe(true);
    gate.release();
    await deleting;
    expect(await merging).toMatch(/is deleted/);
    expect(await pointer(a)).toBeNull();
  });

  it('merge(A -> B) holding first: delete(B) waits, then sees its new name', async () => {
    const [a, b] = [await entity('RaceC'), await entity('RaceD')];
    const gate = hold();
    const merging = withTenantTransaction(db.appPool, alice, async (client) => {
      await client.query(`UPDATE entities SET merged_into = $2 WHERE id = $1`, [a, b]);
      gate.started();
      await gate.held;
    });
    await gate.wrote;
    const deleting = withTenantTransaction(db.appPool, alice, (client) =>
      client.query(`UPDATE entities SET deleted_at = now() WHERE id = $1`, [b]),
    ).then(
      () => 'deleted',
      (error: Error) => error.message,
    );
    expect(await waits(deleting)).toBe(true);
    gate.release();
    await merging;
    expect(await deleting).toMatch(/other names pointing at it/);
    expect(await pointer(a)).toBe(b);
  });

  it('refuses to restore a name whose target is still deleted', async () => {
    const [root, name] = [await entity('RestoreRoot'), await entity('RestoreName')];
    await merge(name, root);
    const del = (id: string) =>
      db.migratorPool.query(`UPDATE entities SET deleted_at = now() WHERE id = $1`, [id]);
    const restore = (id: string) =>
      withTenantTransaction(db.appPool, alice, (client) =>
        client.query(`UPDATE entities SET deleted_at = NULL WHERE id = $1`, [id]),
      );
    await del(name);
    await del(root);
    await expect(restore(name)).rejects.toThrow(/is deleted/);
    await restore(root);
    // The target need not be a root: it may have been merged into something since.
    const other = await entity('RestoreOther');
    await merge(root, other);
    await restore(name);
    expect(await pointer(name)).toBe(root);
  });
});

describe('chains have no depth limit', () => {
  it('resolves a chain of 80 names to its root, in the list, the groups and a lookup', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 80; i += 1) ids.push(await entity(`Link${i}`));
    // Each step merges a root into a root: Link0 -> Link1 -> ... -> Link79.
    for (let i = 0; i < 79; i += 1) await merge(ids[i]!, ids[i + 1]!);
    const { rows: keys } = await db.migratorPool.query<{ name_key: string }>(
      `SELECT name_key FROM entities WHERE id = $1`,
      [ids[0]],
    );

    const listed = await listEntities(db.appPool, alice, { limit: 500 });
    const root = listed.items.find((e) => e.id === ids[79])!;
    expect(root.other_names).toHaveLength(79);
    expect(listed.items.some((e) => ids.slice(0, 79).includes(e.id))).toBe(false);

    const client = await db.migratorPool.connect();
    try {
      const groups = await loadEntityGroups(client as never, SPACE, [keys[0]!.name_key]);
      expect(groups.get(keys[0]!.name_key)).toEqual(expect.arrayContaining(['Link0', 'Link79']));
      expect(groups.get(keys[0]!.name_key)!.length).toBeGreaterThanOrEqual(80);
    } finally {
      client.release();
    }
  });
});

describe('migration 0029 down and up', () => {
  it('rolls back without losing a claim link and comes back clean', async () => {
    const [root, alias, renamed] = [
      await entity('Roundtrip'),
      await entity('Alias'),
      await entity('Dup'),
    ];
    await merge(alias, root);
    // A renamed root and the row registering its new name: same name and kind, on purpose.
    const twin = await db.migratorPool.query<{ id: string }>(
      `INSERT INTO entities (organization_id, space_id, entity_type, canonical_name, name_key,
                             merged_into)
       VALUES ($1,$2,'person','Dup','twin-key',$3) RETURNING id`,
      [ORG, SPACE, renamed],
    );
    // A soft-deleted third row with the same name, and a row already named like the old
    // short suffix would have produced: neither may collide with what the down migration writes.
    const ghost = await db.migratorPool.query<{ id: string }>(
      `INSERT INTO entities (organization_id, space_id, entity_type, canonical_name, name_key,
                             merged_into, deleted_at)
       VALUES ($1,$2,'person','Dup','ghost-key',$3, now()) RETURNING id`,
      [ORG, SPACE, renamed],
    );
    const shortName = `Dup [${twin.rows[0]!.id.slice(0, 8)}]`;
    const shortOwner = await db.migratorPool.query<{ id: string }>(
      `INSERT INTO entities (organization_id, space_id, entity_type, canonical_name, name_key)
       VALUES ($1,$2,'person',$3,'short-owner') RETURNING id`,
      [ORG, SPACE, shortName],
    );
    const claim = await db.migratorPool.query<{ id: string }>(
      `INSERT INTO claims (organization_id, space_id, statement, review_state)
       VALUES ($1,$2,'Alias is mentioned.','accepted') RETURNING id`,
      [ORG, SPACE],
    );
    await db.migratorPool.query(
      `INSERT INTO claim_entities (organization_id, space_id, claim_id, entity_id)
       VALUES ($1,$2,$3,$4)`,
      [ORG, SPACE, claim.rows[0]!.id, alias],
    );
    const entitiesBefore = (await db.migratorPool.query(`SELECT count(*)::int AS n FROM entities`))
      .rows[0].n;

    await migrateDown(db.migratorPool, 3); // 0031, 0030 and 0029 off
    const column = await db.migratorPool.query(
      `SELECT 1 FROM information_schema.columns
        WHERE table_name = 'entities' AND column_name = 'merged_into'`,
    );
    expect(column.rows).toHaveLength(0);
    const after = await db.migratorPool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM entities`,
    );
    expect(after.rows[0]!.n).toBe(entitiesBefore);
    // The link is where it was; the merged entity is simply a separate one again.
    const link = await db.migratorPool.query(
      `SELECT entity_id FROM claim_entities WHERE claim_id = $1`,
      [claim.rows[0]!.id],
    );
    expect(link.rows).toEqual([{ entity_id: alias }]);
    // The duplicate display name was disambiguated so 0008's constraint could come back.
    const names = await db.migratorPool.query<{ id: string; canonical_name: string }>(
      `SELECT id, canonical_name FROM entities WHERE id = ANY($1::uuid[])`,
      [[renamed, twin.rows[0]!.id, ghost.rows[0]!.id, shortOwner.rows[0]!.id]],
    );
    const nameOf = (id: string) => names.rows.find((r) => r.id === id)!.canonical_name;
    expect(nameOf(renamed)).toBe('Dup');
    expect(nameOf(shortOwner.rows[0]!.id)).toBe(shortName);
    for (const id of [twin.rows[0]!.id, ghost.rows[0]!.id]) {
      expect(nameOf(id)).toBe(`Dup [${id}]`);
    }
    expect(new Set(names.rows.map((r) => r.canonical_name)).size).toBe(4);

    await migrateUp(db.migratorPool);
    const roots = await db.migratorPool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM entities WHERE merged_into IS NOT NULL`,
    );
    expect(roots.rows[0]!.n).toBe(0);
    // Working again.
    await merge(alias, root);
    expect(await pointer(alias)).toBe(root);
  });
});
