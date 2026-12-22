import { afterAll, beforeAll, expect, it } from 'vitest';
import { SEED, migrateDown, migrateUp } from '@robbie-brain/db';
import { startTestDatabase, type TestDatabase } from '../helpers/database.js';

/** Migration 0030: proposed answers on open loops. Its own database, because it rolls back. */

let db: TestDatabase;

beforeAll(async () => {
  db = await startTestDatabase();
}, 180_000);

afterAll(async () => {
  await db?.stop();
});

const columns = async () =>
  (
    await db.migratorPool.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns
        WHERE table_name = 'open_loops' AND column_name LIKE 'proposed\\_%'
        ORDER BY column_name`,
    )
  ).rows.map((r) => r.column_name);

it('rolls back without touching a loop or its answer, and comes back clean', async () => {
  const { rows } = await db.migratorPool.query<{ id: string }>(
    `INSERT INTO open_loops (organization_id, space_id, question, proposed_answer, proposed_by_sp,
                             proposed_at)
     VALUES ($1,$2,'Which account?','Maybe this one.',$3, now()) RETURNING id`,
    [SEED.alice.organizationId, SEED.alice.spaceId, SEED.alice.servicePrincipalId],
  );
  const id = rows[0]!.id;
  expect(await columns()).toEqual(['proposed_answer', 'proposed_at', 'proposed_by_sp']);

  await migrateDown(db.migratorPool, 9); // 0038, 0037, 0036, 0035, 0034, 0033, 0032, 0031 and 0030 off
  expect(await columns()).toEqual([]);
  const kept = await db.migratorPool.query<{ status: string }>(
    'SELECT status FROM open_loops WHERE id = $1',
    [id],
  );
  expect(kept.rows).toEqual([{ status: 'open' }]);

  await migrateUp(db.migratorPool);
  expect(await columns()).toEqual(['proposed_answer', 'proposed_at', 'proposed_by_sp']);
  const after = await db.migratorPool.query<{ proposed_answer: string | null }>(
    'SELECT proposed_answer FROM open_loops WHERE id = $1',
    [id],
  );
  // The proposal was unconfirmed agent text and does not survive a rollback.
  expect(after.rows[0]!.proposed_answer).toBeNull();
});
