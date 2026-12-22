import { afterAll, beforeAll, expect, it } from 'vitest';
import { migrateDown, migrateUp } from '@robbie-brain/db';
import { startTestDatabase, type TestDatabase } from '../helpers/database.js';
import { call, createHousehold, type Household } from '../helpers/household.js';

/** Migration 0036: whom a member can see. Its own database, because it rolls back. */

let db: TestDatabase;
let home: Household;

beforeAll(async () => {
  db = await startTestDatabase();
  home = await createHousehold(db);
}, 180_000);

afterAll(async () => {
  await db?.stop();
});

const functions = async () =>
  (
    await db.migratorPool.query(
      `SELECT p.oid::regprocedure::text AS name, md5(p.prosrc) AS body, p.proacl::text AS acl
         FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace ORDER BY 1`,
    )
  ).rows;

const listed = async () =>
  (await call(db, home.organizationId, home.lucia.userId, 'SELECT * FROM list_people()')).length;

it('goes down to the old functions and up again', async () => {
  const after = await functions();
  expect(await listed()).toBe(1);

  await migrateDown(db.migratorPool, 2); // 0038 and 0037 off
  const at0036 = await functions();
  await migrateDown(db.migratorPool, 1);
  expect(await listed()).toBe(3);
  expect((await functions()).length).toBe(at0036.length - 4);

  await migrateUp(db.migratorPool);
  expect(await functions()).toEqual(after);
  expect(await listed()).toBe(1);
});
