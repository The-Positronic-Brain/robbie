import { afterAll, beforeAll, expect, it } from 'vitest';
import { createPool } from '@robbie-brain/db';
import { startTestDatabase, type TestDatabase } from '../helpers/database.js';

let db: TestDatabase;

beforeAll(async () => {
  db = await startTestDatabase();
});

afterAll(async () => {
  await db?.stop();
});

it('survives losing a connection in the middle of a transaction, and works afterwards', async () => {
  const lost: Error[] = [];
  const pool = createPool(
    {
      connectionString: db.migratorPool.options.connectionString!,
      applicationName: 'pool-resilience',
      maxConnections: 1,
      statementTimeoutMs: 5_000,
    },
    (error) => lost.push(error),
  );
  try {
    const client = await pool.connect();
    await client.query('BEGIN');
    const { rows } = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
    // Nothing is running on it when it goes: without a listener this ends the process.
    const gone = new Promise((resolve) => client.once('end', resolve));
    await db.migratorPool.query('SELECT pg_terminate_backend($1)', [rows[0]!.pid]);
    await gone;
    await expect(client.query('SELECT 1')).rejects.toThrow();
    client.release(true);

    expect((await pool.query<{ one: number }>('SELECT 1 AS one')).rows[0]!.one).toBe(1);
  } finally {
    await pool.end();
  }
});
