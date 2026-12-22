import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startTestDatabase, type TestDatabase } from '../helpers/database.js';
import { createHousehold, type Household } from '../helpers/household.js';
import { productionApp, sender, type Send } from '../helpers/production-app.js';

/**
 * ADR 0022, addendum: a compute worker that cannot reach its model reports nothing and lets the
 * lease run out. What the real queue then does.
 */

let db: TestDatabase;
let app: FastifyInstance;
let home: Household;
let send: Send;
let token: string;
let workerId: string;

beforeAll(async () => {
  db = await startTestDatabase();
  home = await createHousehold(db);
  app = (await productionApp(db)).app;
  send = sender(app, home.organizationId);
  const auth = await send(null, 'POST', '/v1/auth/token', {
    grant_type: 'client_credentials',
    client_id: 'meridian-worker',
    client_secret: 'household-worker-secret',
  });
  token = auth.json().access_token;
  const registered = await send({ token }, 'POST', '/v1/workers/register', {
    name: 'gpu',
    capabilities: ['title_note'],
  });
  workerId = registered.json().worker_id;
}, 240_000);

afterAll(async () => {
  await app?.close();
  await db?.stop();
});

const lease = async () =>
  (
    await send({ token }, 'POST', '/v1/workers/jobs/lease', {
      worker_id: workerId,
      capabilities: ['title_note'],
    })
  ).json().jobs as { id: string }[];

describe('a job whose lease runs out', () => {
  it('is handed out again past its attempts, which it uses up all the same', async () => {
    const { rows } = await db.migratorPool.query<{ id: string }>(
      `INSERT INTO ai_jobs (organization_id, space_id, job_type, payload, required_capability)
       VALUES ($1, $2, 'title_note', '{"text":"Porto."}', 'title_note') RETURNING id`,
      [home.organizationId, home.lucia.personalSpaceId],
    );
    const id = rows[0]!.id;
    const row = async () =>
      (
        await db.migratorPool.query<{ status: string; attempts: number; max_attempts: number }>(
          'SELECT status, attempts, max_attempts FROM ai_jobs WHERE id = $1',
          [id],
        )
      ).rows[0]!;

    for (let held = 1; held <= 8; held += 1) {
      expect((await lease()).map((job) => job.id)).toEqual([id]);
      expect(await row()).toMatchObject({ status: 'leased', attempts: held, max_attempts: 3 });
      await db.migratorPool.query(
        `UPDATE ai_jobs SET lease_until = now() - interval '1 second' WHERE id = $1`,
        [id],
      );
    }

    // Still to be had, but a failure that is reported now has no retry left.
    await lease();
    await send({ token }, 'POST', `/v1/workers/jobs/${id}/fail`, {
      error_code: 'handler_error',
      message: 'timed out',
      retryable: true,
    });
    expect((await row()).status).toBe('dead');
  });
});
