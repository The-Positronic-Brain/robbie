import { afterAll, beforeAll, expect, it } from 'vitest';
import { SEED, migrateDown, migrateUp } from '@robbie-brain/db';
import { startTestDatabase, type TestDatabase } from '../helpers/database.js';

/**
 * Entity jobs must only ever reach a worker that announces `extract_entities` (migrations 0027,
 * 0028). A worker from before the backfill announces `extract_claims` and has no handler for
 * them, so any entity job still asking for that capability can be leased and failed for good —
 * including one that was leased, or failed with retries left, when the routing changed.
 */

let db: TestDatabase;

beforeAll(async () => {
  db = await startTestDatabase();
}, 180_000);

afterAll(async () => {
  await db?.stop();
});

it('routes every entity job to extract_entities, whatever state it was in', async () => {
  await migrateDown(db.migratorPool, 6); // 0033, 0032, 0031, 0030, 0029 and 0028 off: back to 0027
  for (const status of ['pending', 'leased', 'failed', 'succeeded']) {
    await db.migratorPool.query(
      `INSERT INTO ai_jobs (organization_id, space_id, job_type, payload, required_capability,
                            status)
       VALUES ($1,$2,'extract_entities','{"claims":[]}'::jsonb,'extract_claims',$3)`,
      [SEED.alice.organizationId, SEED.alice.spaceId, status],
    );
  }
  await migrateUp(db.migratorPool);

  const { rows } = await db.migratorPool.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM ai_jobs
      WHERE job_type = 'extract_entities' AND required_capability <> 'extract_entities'`,
  );
  expect(rows[0]!.n).toBe(0);
});

it('cancels unfinished entity jobs on rollback instead of handing them to old workers', async () => {
  await migrateDown(db.migratorPool, 7); // back to 0026: the grant is gone
  const { rows } = await db.migratorPool.query<{ status: string; n: number }>(
    `SELECT status, count(*)::int AS n FROM ai_jobs
      WHERE job_type = 'extract_entities' GROUP BY status ORDER BY status`,
  );
  // pending, leased and failed (retryable) are cancelled; the finished one keeps its record.
  expect(rows).toEqual([
    { status: 'cancelled', n: 3 },
    { status: 'succeeded', n: 1 },
  ]);
  const granted = await db.migratorPool.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM service_principals WHERE capabilities ? 'extract_entities'`,
  );
  expect(granted.rows[0]!.n).toBe(0);
  await migrateUp(db.migratorPool);
});
