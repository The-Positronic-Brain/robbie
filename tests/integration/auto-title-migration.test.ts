import { afterAll, beforeAll, expect, it } from 'vitest';
import { SEED, migrateDown, migrateUp } from '@robbie-brain/db';
import { startTestDatabase, type TestDatabase } from '../helpers/database.js';

/** Migration 0031: derived note titles. Its own database, because it rolls back. */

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
        WHERE table_name = 'evidence' AND column_name LIKE 'auto\\_title%'
        ORDER BY column_name`,
    )
  ).rows.map((r) => r.column_name);

const holders = async () =>
  (
    await db.migratorPool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM service_principals WHERE capabilities ? 'title_note'`,
    )
  ).rows[0]!.n;

it('adds the columns and grants the capability to extraction workers only', async () => {
  expect(await columns()).toEqual(['auto_title', 'auto_title_source']);
  // The dev seed gives the agent `extract_claims`, so it holds the new capability too.
  expect(await holders()).toBeGreaterThan(0);
  const strangers = await db.migratorPool.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM service_principals
      WHERE capabilities ? 'title_note' AND NOT capabilities ? 'extract_claims'`,
  );
  expect(strangers.rows[0]!.n).toBe(0);
});

it('rolls back without touching a title a person wrote, and comes back clean', async () => {
  const evidence = await db.migratorPool.query<{ id: string }>(
    `INSERT INTO evidence (organization_id, space_id, kind, title, auto_title, auto_title_source)
     VALUES ($1,$2,'text','Mine','derived','text') RETURNING id`,
    [SEED.alice.organizationId, SEED.alice.spaceId],
  );
  const id = evidence.rows[0]!.id;
  const job = (status: string) =>
    db.migratorPool.query<{ id: string }>(
      `INSERT INTO ai_jobs (organization_id, space_id, job_type, payload, required_capability,
                            status)
       VALUES ($1,$2,'title_note','{}'::jsonb,'title_note',$3) RETURNING id`,
      [SEED.alice.organizationId, SEED.alice.spaceId, status],
    );
  const pending = (await job('pending')).rows[0]!.id;
  const finished = (await job('succeeded')).rows[0]!.id;

  await migrateDown(db.migratorPool, 8); // 0038, 0037, 0036, 0035, 0034, 0033, 0032 and 0031 off
  expect(await columns()).toEqual([]);
  expect(await holders()).toBe(0);
  const kept = await db.migratorPool.query<{ title: string }>(
    'SELECT title FROM evidence WHERE id = $1',
    [id],
  );
  expect(kept.rows).toEqual([{ title: 'Mine' }]);
  const jobs = await db.migratorPool.query<{ id: string; status: string }>(
    'SELECT id, status FROM ai_jobs WHERE id = ANY($1::uuid[]) ORDER BY status',
    [[pending, finished]],
  );
  expect(jobs.rows.map((j) => j.status).sort()).toEqual(['cancelled', 'succeeded']);

  await migrateUp(db.migratorPool);
  expect(await columns()).toEqual(['auto_title', 'auto_title_source']);
  // The columns come back empty: a derived title is derived data and the backfill makes it again.
  const again = await db.migratorPool.query<{ auto_title: string | null }>(
    'SELECT auto_title FROM evidence WHERE id = $1',
    [id],
  );
  expect(again.rows).toEqual([{ auto_title: null }]);
});

it('lets the runtime roles write the columns under the same row policies, and no others', async () => {
  const note = await db.migratorPool.query<{ id: string }>(
    `INSERT INTO evidence (organization_id, space_id, kind) VALUES ($1,$2,'text') RETURNING id`,
    [SEED.alice.organizationId, SEED.alice.spaceId],
  );
  const id = note.rows[0]!.id;
  const set = (pool: typeof db.workerPool, space: string) =>
    pool.query('BEGIN').then(async () => {
      try {
        await pool.query(`SELECT set_config('app.organization_id', $1, true)`, [
          SEED.alice.organizationId,
        ]);
        await pool.query(`SELECT set_config('app.space_ids', $1, true)`, [space]);
        const r = await pool.query(
          `UPDATE evidence SET auto_title = 'x', auto_title_source = 'text' WHERE id = $1`,
          [id],
        );
        return r.rowCount;
      } finally {
        await pool.query('ROLLBACK');
      }
    });
  // The worker, inside the space it was given: allowed. Inside another space: no row is visible.
  expect(await set(db.workerPool, SEED.alice.spaceId)).toBe(1);
  expect(await set(db.workerPool, SEED.bob.spaceId)).toBe(0);
});
