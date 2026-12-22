import { afterAll, beforeAll, expect, it } from 'vitest';
import { SEED, migrateDown, migrateUp } from '@robbie-brain/db';
import { startTestDatabase, type TestDatabase } from '../helpers/database.js';

/** Migration 0035 on a database that was in use before it. Its own, because it rolls back. */

let db: TestDatabase;
const ORG = SEED.alice.organizationId;
const SPACE = SEED.alice.spaceId;

beforeAll(async () => {
  db = await startTestDatabase();
}, 180_000);

afterAll(async () => {
  await db?.stop();
});

const query = async <T extends object>(sql: string, params: unknown[] = []) =>
  (await db.migratorPool.query<T>(sql, params)).rows;

/** Columns, constraints, indexes, policies, triggers, functions and who may run or read them. */
const shape = () =>
  query(
    `SELECT 'column' AS what, table_name || '.' || column_name AS name,
            concat(data_type, is_nullable) AS detail
       FROM information_schema.columns WHERE table_schema = 'public'
     UNION ALL SELECT 'constraint', conrelid::regclass || '.' || conname, pg_get_constraintdef(oid)
       FROM pg_constraint WHERE connamespace = 'public'::regnamespace
     UNION ALL SELECT 'index', indexname, indexdef FROM pg_indexes WHERE schemaname = 'public'
     UNION ALL SELECT 'policy', tablename || '.' || policyname, concat(cmd, qual, with_check)
       FROM pg_policies WHERE schemaname = 'public'
     UNION ALL SELECT 'trigger', tgrelid::regclass || '.' || tgname, pg_get_triggerdef(oid)
       FROM pg_trigger WHERE NOT tgisinternal
     UNION ALL SELECT 'function', p.oid::regprocedure::text, concat(md5(p.prosrc), p.proacl)
       FROM pg_proc p LEFT JOIN pg_depend d ON d.objid = p.oid AND d.deptype = 'e'
      WHERE p.pronamespace = 'public'::regnamespace AND d.objid IS NULL
     UNION ALL SELECT 'column grant', table_name || '.' || column_name, grantee || privilege_type
       FROM information_schema.column_privileges
      WHERE table_name = 'service_principals' AND grantee LIKE 'robbie_%'
     ORDER BY 1, 2, 3`,
  );

it('goes up over data in use, refuses to drop a live agent, and goes down and up', async () => {
  // This file is about 0035, so what came after is taken off first and again after each way up.
  const latest = await shape();
  await migrateDown(db.migratorPool, 2);
  const after = await shape();
  await migrateDown(db.migratorPool, 1);
  const before = await shape();
  expect(JSON.stringify(before)).not.toMatch(/agent/);

  // In use: a worker with its grant, a note, and an outcome a person vouched for.
  const [note] = await query<{ id: string }>(
    `INSERT INTO evidence (organization_id, space_id, kind, created_by)
     VALUES ($1, $2, 'text', $3) RETURNING id`,
    [ORG, SPACE, SEED.alice.userId],
  );
  const [outcome] = await query<{ id: string }>(
    `INSERT INTO outcomes (organization_id, space_id, statement, result, created_by)
     VALUES ($1, $2, 'It flew.', 'success', $3) RETURNING id`,
    [ORG, SPACE, SEED.alice.userId],
  );
  const kept = () =>
    query(
      `SELECT sp.id, sp.kind, sp.client_id, sp.secret_hash,
              has_space_permission_sp(sp.id, $1, 'write') AS writes
         FROM service_principals sp WHERE sp.id = $2`,
      [SPACE, SEED.alice.servicePrincipalId],
    );
  const worker = await kept();
  expect(worker).toMatchObject([{ writes: true }]);

  await migrateUp(db.migratorPool);
  expect(await shape()).toEqual(latest);
  await migrateDown(db.migratorPool, 2);
  expect(await shape()).toEqual(after);
  expect(await kept()).toEqual(worker);
  expect(await query('SELECT created_by_sp FROM evidence WHERE id = $1', [note!.id])).toEqual([
    { created_by_sp: null },
  ]);

  const [agent] = await query<{ id: string }>(
    `INSERT INTO service_principals (organization_id, name, kind, acts_for, token_hash)
     VALUES ($1, 'Planner', 'agent', $2, 'digest') RETURNING id`,
    [ORG, SEED.alice.userId],
  );
  await query(
    `INSERT INTO grants (organization_id, space_id, subject_type, subject_id, permission,
                         granted_by)
     VALUES ($1, $2, 'service_principal', $3, 'write', $4)`,
    [ORG, SPACE, agent!.id, SEED.alice.userId],
  );
  const [captured] = await query<{ id: string }>(
    `INSERT INTO evidence (organization_id, space_id, kind, source_type, source_id, created_by_sp)
     VALUES ($1, $2, 'text', 'model', $3, $3) RETURNING id`,
    [ORG, SPACE, agent!.id],
  );
  const [claim] = await query<{ id: string }>(
    `INSERT INTO claims (organization_id, space_id, statement, source_type, created_by_sp)
     VALUES ($1, $2, 'Foam is light.', 'model', $3) RETURNING id`,
    [ORG, SPACE, agent!.id],
  );
  const [reported] = await query<{ id: string }>(
    `INSERT INTO outcomes (organization_id, space_id, statement, result, created_by_sp,
                           source_type, verified_by, verification_note)
     VALUES ($1, $2, 'It landed.', 'success', $3, 'model', 'agent_report', 'Seen on video.')
     RETURNING id`,
    [ORG, SPACE, agent!.id],
  );

  await expect(migrateDown(db.migratorPool, 1)).rejects.toThrow(/live agent.*nothing was changed/);
  expect(await shape()).toEqual(after);
  await query(`UPDATE service_principals SET revoked_at = now(), token_hash = NULL WHERE id = $1`, [
    agent!.id,
  ]);
  // What the agent wrote cannot be said in the schema before, so it is not said wrongly.
  for (const [table, id] of [
    ['outcomes', reported!.id],
    ['evidence', captured!.id],
  ] as const) {
    await expect(migrateDown(db.migratorPool, 1)).rejects.toThrow(
      /written by an agent.*nothing was changed/,
    );
    expect(await shape()).toEqual(after);
    await query(`DELETE FROM ${table} WHERE id = $1`, [id]);
  }
  await migrateDown(db.migratorPool, 1);
  expect(await shape()).toEqual(before);
  // Still the author, and unable to act or sign in.
  expect(
    await query(
      `SELECT sp.name, sp.kind, sp.client_id, sp.revoked_at IS NOT NULL AS revoked,
              has_space_permission_sp(sp.id, $2, 'read') AS reads
         FROM claims c JOIN service_principals sp ON sp.id = c.created_by_sp WHERE c.id = $1`,
      [claim!.id, SPACE],
    ),
  ).toEqual([
    {
      name: 'Planner',
      kind: 'integration',
      client_id: `revoked-agent-${agent!.id}`,
      revoked: true,
      reads: false,
    },
  ]);
  expect(await query('SELECT verified_by FROM outcomes WHERE id = $1', [outcome!.id])).toEqual([
    { verified_by: 'user_assertion' },
  ]);

  await migrateUp(db.migratorPool);
  expect(await shape()).toEqual(latest);
  expect(await kept()).toEqual(worker);
});
