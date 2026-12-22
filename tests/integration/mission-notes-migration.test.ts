import { afterAll, beforeAll, expect, it } from 'vitest';
import { SEED, migrateDown, migrateUp } from '@robbie-brain/db';
import { startTestDatabase, type TestDatabase } from '../helpers/database.js';
import { addSpace } from '../helpers/spaces.js';

/** Migration 0033 on a database that was in use before it. Its own, because it rolls back. */

/** Migrations after it: 0034 and 0035. They come off first, and go on again with it. */
const SINCE = 2;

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

const shape = () =>
  query(
    `SELECT 'table' AS what, relname::text AS name, relforcerowsecurity::text AS detail
       FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r'
     UNION ALL SELECT 'index', indexname, indexdef FROM pg_indexes WHERE schemaname = 'public'
     UNION ALL SELECT 'constraint', conrelid::regclass || '.' || conname, pg_get_constraintdef(oid)
       FROM pg_constraint WHERE connamespace = 'public'::regnamespace
     UNION ALL SELECT 'policy', tablename || '.' || policyname, concat(cmd, qual, with_check)
       FROM pg_policies WHERE schemaname = 'public'
     ORDER BY 1, 2, 3`,
  );

it('turns what captures were made for into links, down and up again', async () => {
  const after = await shape();
  await migrateDown(db.migratorPool, SINCE + 1);
  const before = await shape();
  expect(JSON.stringify(before)).not.toMatch(
    /mission_evidence|mission_entities|_id_scope|newest_in_space/,
  );

  const other = await addSpace(db.migratorPool, {
    organizationId: ORG,
    ownerId: SEED.alice.userId,
    slug: 'porto',
  });
  const mission = async (space: string) =>
    (
      await query<{ id: string }>(
        `INSERT INTO missions (organization_id, space_id, title, objective)
         VALUES ($1, $2, 'Halcyon', 'Fly') RETURNING id`,
        [ORG, space],
      )
    )[0]!.id;
  const [here, elsewhere] = [await mission(SPACE), await mission(other)];
  const note = async (
    missionId: string | null,
    by: string | null,
    source = 'user',
    deleted = false,
  ) =>
    (
      await query<{ id: string }>(
        `INSERT INTO evidence (organization_id, space_id, kind, mission_id, created_by, created_at,
                               source_type, deleted_at)
         VALUES ($1, $2, 'audio', $3, $4, '2026-01-02T03:04:05Z', $5,
                 CASE WHEN $6 THEN now() END) RETURNING id`,
        [ORG, SPACE, missionId, by, source, deleted],
      )
    )[0]!.id;
  const hers = await note(here, SEED.alice.userId);
  const phone = await note(here, SEED.alice.userId, 'device');
  // Nobody is known to have said these belong: no author, an agent on her credential, an import.
  const nobodys = await note(here, null);
  await note(here, SEED.alice.userId, 'model');
  await note(here, SEED.alice.userId, 'import');
  await note(here, SEED.alice.userId, 'user', true);
  const crossed = await note(elsewhere, SEED.alice.userId);
  await note(null, SEED.alice.userId);

  const links = () =>
    query<{ evidence_id: string }>(
      `SELECT space_id, mission_id, evidence_id, standing, decided_by, decided_at, version
         FROM mission_evidence ORDER BY evidence_id`,
    );
  const expected = [hers, phone]
    .map((evidence_id) => ({
      space_id: SPACE,
      mission_id: here,
      evidence_id,
      standing: 'confirmed',
      decided_by: SEED.alice.userId,
      decided_at: new Date('2026-01-02T03:04:05Z'),
      version: 1,
    }))
    .sort((a, b) => (a.evidence_id < b.evidence_id ? -1 : 1));

  await migrateUp(db.migratorPool);
  expect(await shape()).toEqual(after);
  // The one that named a mission of another space stays out; it would have joined the two.
  expect(await links()).toEqual(expected);

  // What was decided since does not survive the way down, and the captures' own record does.
  await query(`UPDATE mission_evidence SET standing = 'dismissed'`);
  await migrateDown(db.migratorPool, SINCE + 1);
  expect(await shape()).toEqual(before);
  expect(
    await query('SELECT mission_id FROM evidence WHERE id = ANY($1::uuid[]) ORDER BY id', [
      [hers, nobodys, crossed],
    ]),
  ).toEqual([{ mission_id: here }, { mission_id: here }, { mission_id: elsewhere }]);
  await migrateUp(db.migratorPool);
  expect(await shape()).toEqual(after);
  expect(await links()).toEqual(expected);
});
