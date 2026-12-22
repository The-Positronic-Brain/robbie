import { afterAll, beforeAll, expect, it } from 'vitest';
import pg from 'pg';
import { SEED, initializeInstallation, migrateDown, migrateUp } from '@robbie-brain/db';
import { hashSetupCode } from '@robbie-brain/domain';
import { startTestDatabase, type TestDatabase } from '../helpers/database.js';
import { addPerson } from '../helpers/household.js';

/**
 * Migration 0032 on a database that was in use before it. Its own database, because it rolls
 * back. The point is that nobody loses a space they could reach explicitly, no space is left
 * without an owner, and rolling back restores the old schema exactly.
 */

let db: TestDatabase;
/** Migrations newer than 0032: 0033 and 0034. */
const SINCE = 2;

beforeAll(async () => {
  db = await startTestDatabase();
}, 180_000);

afterAll(async () => {
  await db?.stop();
});

const query = async <T extends object = Record<string, unknown>>(
  sql: string,
  params: unknown[] = [],
) => (await db.migratorPool.query<T>(sql, params)).rows;
const insert = async (sql: string, params: unknown[] = []) =>
  (await query<{ id: string }>(`${sql} RETURNING id`, params))[0]!.id;

/** Everything about the schema that a migration can change, in a form that can be compared. */
const schema = async () =>
  Object.fromEntries(
    await Promise.all(
      Object.entries({
        columns: `SELECT table_name, column_name, data_type, is_nullable, column_default
                    FROM information_schema.columns WHERE table_schema = 'public' ORDER BY 1, 2`,
        constraints: `SELECT conrelid::regclass::text AS t, conname, pg_get_constraintdef(oid) AS def
                        FROM pg_constraint WHERE connamespace = 'public'::regnamespace
                       ORDER BY 1, 2`,
        indexes: `SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'public' ORDER BY 1`,
        policies: `SELECT tablename, policyname, cmd, roles::text, qual, with_check
                     FROM pg_policies WHERE schemaname = 'public' ORDER BY 1, 2`,
        triggers: `SELECT tgrelid::regclass::text AS t, tgname, pg_get_triggerdef(oid) AS def
                     FROM pg_trigger WHERE NOT tgisinternal ORDER BY 1, 2`,
        functions: `SELECT p.oid::regprocedure::text AS f, pg_get_functiondef(p.oid) AS def,
                           ARRAY(SELECT unnest(p.proacl)::text ORDER BY 1) AS acl
                      FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace
                       AND p.prokind = 'f' AND NOT EXISTS (
                         SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')
                     ORDER BY 1`,
        tables: `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity,
                        ARRAY(SELECT unnest(c.relacl)::text ORDER BY 1) AS acl
                   FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace
                    AND c.relkind = 'r' ORDER BY 1`,
      }).map(async ([name, sql]) => [name, await query(sql)] as const),
    ),
  );

const membersOf = async (space: string) =>
  Object.fromEntries(
    (
      await query<{ user_id: string; role: string }>(
        'SELECT user_id, role FROM space_memberships WHERE space_id = $1',
        [space],
      )
    ).map((row) => [row.user_id, row.role]),
  );

it('goes up on existing data, down, and up again', async () => {
  // This file is about 0032, so what came later is taken off first and again after each way up.
  const latest = await schema();
  await migrateDown(db.migratorPool, SINCE);
  const after = await schema();
  await migrateDown(db.migratorPool, 1);
  const before = await schema();

  // --- What an installation could hold before 0032 ---
  const org = await insert(
    `INSERT INTO organizations (slug, name, kind) VALUES ('meridian', 'Meridian', 'shared')`,
  );
  const person = async (name: string, role: string) => {
    const id = await insert('INSERT INTO users (display_name) VALUES ($1)', [name]);
    await query(
      'INSERT INTO organization_memberships (organization_id, user_id, role) VALUES ($1, $2, $3)',
      [org, id, role],
    );
    return id;
  };
  const ines = await person('Ines', 'owner');
  const lucia = await person('Lucia', 'admin');
  const mariana = await person('Mariana', 'member');
  const deleted = await person('Deleted', 'member');
  const left = await person('Left', 'member');
  const space = async (kind: string, members: Record<string, string>) => {
    const id = await insert(
      `INSERT INTO spaces (organization_id, slug, name, kind) VALUES ($1, $2, 'A space', $3)`,
      [org, `s-${crypto.randomUUID()}`, kind],
    );
    for (const [user, role] of Object.entries(members)) {
      await query('INSERT INTO space_memberships (space_id, user_id, role) VALUES ($1, $2, $3)', [
        id,
        user,
        role,
      ]);
    }
    return id;
  };
  const nobodys = await space('project', {});
  const ownerless = await space('project', { [ines]: 'reader', [mariana]: 'editor' });
  const owned = await space('project', { [mariana]: 'owner' });
  const crowded = await space('personal', { [mariana]: 'owner', [lucia]: 'editor' });
  const reader = await space('personal', { [mariana]: 'reader' });
  const emptyPersonal = await space('personal', {});
  // Owned, on paper, by people who are not here any more.
  const deletedPersonal = await space('personal', { [deleted]: 'owner' });
  const leftPersonal = await space('personal', { [left]: 'owner' });
  const leftProject = await space('project', { [left]: 'owner', [mariana]: 'editor' });
  const inherited = await space('personal', {
    [deleted]: 'owner',
    [lucia]: 'reader',
    [mariana]: 'editor',
  });
  const allGone = await space('personal', { [deleted]: 'owner', [left]: 'editor' });
  await query('UPDATE users SET deleted_at = now() WHERE id = $1', [deleted]);
  await query('DELETE FROM organization_memberships WHERE user_id = $1', [left]);

  // A mission with a version, and content whose keys change shape.
  const mission = crypto.randomUUID();
  await query(
    `INSERT INTO events (organization_id, space_id, event_type, aggregate_type, aggregate_id,
                         aggregate_version, payload)
     VALUES ($1, $2, 'mission.created', 'mission', $3, 1, '{}')`,
    [org, owned, mission],
  );
  await query(
    `INSERT INTO aggregate_versions (organization_id, aggregate_type, aggregate_id, version)
     VALUES ($1, 'mission', $2, 7)`,
    [org, mission],
  );
  const hash = 'a'.repeat(64);
  const store = (spaceId: string) =>
    query(
      `INSERT INTO objects (content_hash, organization_id, space_id, byte_size, media_type,
                            storage_backend, storage_key)
       VALUES ($1, $2, $3, 1, 'audio/webm', 'filesystem', $1)`,
      [hash, org, spaceId],
    );
  await store(owned);
  const commandId = crypto.randomUUID();
  const remember = (spaceId: string) =>
    query(
      `INSERT INTO idempotency_keys (organization_id, space_id, client_command_id, payload_hash,
                                     command_id, result)
       VALUES ($1, $2, $3, 'h', gen_random_uuid(), '{}')`,
      [org, spaceId, commandId],
    );
  await remember(owned);

  // --- Up ---
  await migrateUp(db.migratorPool);
  expect(await schema()).toEqual(latest);
  await migrateDown(db.migratorPool, SINCE);
  expect(await schema()).toEqual(after);

  // Whoever administered a space nobody owned still does, now with a row that says so.
  expect(await membersOf(nobodys)).toEqual({ [ines]: 'owner' });
  expect(await membersOf(ownerless)).toEqual({ [ines]: 'owner', [mariana]: 'editor' });
  expect(await membersOf(leftProject)).toEqual({
    [ines]: 'owner',
    [left]: 'owner',
    [mariana]: 'editor',
  });
  // What was somebody's own goes to no administrator, whether its person is gone or unknown.
  expect(await membersOf(emptyPersonal)).toEqual({});
  expect(await membersOf(deletedPersonal)).toEqual({ [deleted]: 'owner' });
  expect(await membersOf(leftPersonal)).toEqual({ [left]: 'owner' });
  expect(await membersOf(allGone)).toEqual({ [deleted]: 'owner', [left]: 'editor' });
  // Shared under the wrong name: the member who could do most in it takes over.
  expect(await membersOf(inherited)).toEqual({
    [deleted]: 'owner',
    [lucia]: 'reader',
    [mariana]: 'owner',
  });
  // A space with an owner gains nobody. This is the reach the migration takes away.
  expect(await membersOf(owned)).toEqual({ [mariana]: 'owner' });
  // Nobody is removed from a "personal" space people were sharing; it stops being called one.
  expect(await membersOf(crowded)).toEqual({ [mariana]: 'owner', [lucia]: 'editor' });
  expect(await membersOf(reader)).toEqual({ [mariana]: 'owner' });
  const kinds = await query<{ id: string; kind: string }>('SELECT id, kind FROM spaces');
  expect(kinds.find((row) => row.id === crowded)!.kind).toBe('project');
  expect(kinds.find((row) => row.id === inherited)!.kind).toBe('project');
  expect(kinds.find((row) => row.id === allGone)!.kind).toBe('personal');
  expect(kinds.find((row) => row.id === reader)!.kind).toBe('personal');

  const reach = async (user: string) =>
    (await query<{ id: string }>('SELECT id FROM list_user_spaces($1, $2)', [user, org]))
      .map((row) => row.id)
      .sort();
  expect(await reach(ines)).toEqual([nobodys, ownerless, leftProject].sort());
  expect(await reach(lucia)).toEqual([crowded, inherited].sort());
  expect(await reach(mariana)).toEqual(
    [ownerless, owned, crowded, reader, leftProject, inherited].sort(),
  );

  expect(
    await query('SELECT space_id, version FROM aggregate_versions WHERE aggregate_id = $1', [
      mission,
    ]),
  ).toEqual([{ space_id: owned, version: 7 }]);
  // No existing principal becomes the compute worker by itself.
  expect(await query('SELECT 1 FROM service_principals WHERE is_compute_worker')).toEqual([]);

  // --- Things only possible after it, which the way down has to fold back ---
  await store(crowded);
  await remember(crowded);
  const local = await addPerson(db, org, 'Newcomer', 'member');

  // One row per recording is all the old schema can hold, and the other note would lose its audio.
  await expect(migrateDown(db.migratorPool, 1)).rejects.toThrow(/more than one space/);
  expect(await schema()).toEqual(after);
  await query('DELETE FROM objects WHERE space_id = $1', [crowded]);

  await migrateDown(db.migratorPool, 1);
  expect(await schema()).toEqual(before);
  expect(await query('SELECT space_id FROM objects WHERE content_hash = $1', [hash])).toEqual([
    { space_id: owned },
  ]);
  expect(
    await query('SELECT space_id FROM idempotency_keys WHERE client_command_id = $1', [commandId]),
  ).toEqual([{ space_id: owned }]);
  expect(await query('SELECT display_name FROM users WHERE id = $1', [local.userId])).toEqual([
    { display_name: 'Newcomer' },
  ]);

  await migrateUp(db.migratorPool);
  expect(await schema()).toEqual(latest);
  expect(await reach(mariana)).toEqual(
    [ownerless, owned, crowded, reader, leftProject, inherited].sort(),
  );
  expect(await reach(local.userId)).toEqual([local.personalSpaceId]);
  expect(
    await query('SELECT role FROM space_memberships WHERE space_id = $1', [SEED.alice.spaceId]),
  ).toEqual([{ role: 'owner' }]);
});

it('needs a role that row security does not bind, and says so', async () => {
  // Everything but that: owner of its own database, able to create roles, and not a superuser.
  const { host, port } = {
    host: db.container.getHost(),
    port: db.container.getMappedPort(5432),
  };
  await query(`CREATE ROLE plain_owner LOGIN CREATEROLE PASSWORD 'test-plain'`);
  await query('CREATE DATABASE plain OWNER plain_owner');
  const admin = new pg.Pool({
    connectionString: `postgres://robbie_migrator:test-migrator@${host}:${port}/plain`,
  });
  const plain = new pg.Pool({
    connectionString: `postgres://plain_owner:test-plain@${host}:${port}/plain`,
  });
  const app = new pg.Pool({
    connectionString: `postgres://robbie_app:test-app@${host}:${port}/plain`,
  });
  // Their sockets may still be closing when this database stops.
  for (const pool of [admin, plain, app]) pool.on('error', () => {});
  try {
    for (const name of ['pgcrypto', 'citext', 'vector']) {
      await admin.query(`CREATE EXTENSION ${name}`);
    }
    await expect(migrateUp(plain)).rejects.toThrow(
      /0032_local_accounts failed: The migration role "plain_owner" must be .* BYPASSRLS/,
    );
    await admin.query('ALTER ROLE plain_owner BYPASSRLS');
    await migrateUp(plain);

    // And then it is enough: the tables nobody has a policy for answer through their functions.
    const made = await initializeInstallation(plain, {
      organization: 'Meridian',
      displayName: 'Ines',
      username: 'ines',
    });
    const redeemed = await app.query(
      `SELECT user_id FROM redeem_setup_code($1, 'scrypt$x', 'token', 60, 60)`,
      [hashSetupCode(made.setupCode)],
    );
    expect(redeemed.rows).toEqual([{ user_id: made.userId }]);
    const session = await app.query(`SELECT user_id FROM resolve_local_session('token')`);
    expect(session.rows).toHaveLength(1);
    await migrateDown(plain, SINCE + 1);
  } finally {
    await Promise.allSettled([admin.end(), plain.end(), app.end()]);
  }
});
