import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SEED, migrateDown, migrateUp, withTenantTransaction } from '@robbie-brain/db';
import { executeCommand } from '../../services/brain-api/src/modules/journal/application/command-bus.js';
import { createCaptureHandler } from '../../services/brain-api/src/modules/evidence/application/create-capture.js';
import { captureIndexHandler } from '../../services/brain-worker/src/handlers/capture-index.js';
import { leaseJobs, runJob } from '../../services/brain-worker/src/queue.js';
import { search } from '../../services/brain-api/src/modules/retrieval/application/search.js';
import { startTestDatabase, type TestDatabase } from '../helpers/database.js';

/**
 * The walking skeleton, asserted end to end against a real PostgreSQL:
 * capture → command + event + outbox + audit in one transaction → worker → segments → search.
 */

let db: TestDatabase;
const ctx = {
  userId: SEED.alice.userId,
  organizationId: SEED.alice.organizationId,
  spaceIds: [SEED.alice.spaceId],
};

const capture = (clientCommandId: string, text: string, title = 'Test capture') =>
  executeCommand(
    db.appPool,
    {
      clientCommandId,
      commandType: 'capture.create',
      organizationId: SEED.alice.organizationId,
      spaceId: SEED.alice.spaceId,
      actor: { type: 'user', id: SEED.alice.userId, deviceId: SEED.alice.deviceId },
      payload: { kind: 'text' as const, text, title },
    },
    createCaptureHandler,
  );

beforeAll(async () => {
  db = await startTestDatabase();
}, 180_000);

afterAll(async () => {
  await db?.stop();
});

describe('§10.2 — the write transaction', () => {
  it('writes command, event, outbox job and audit entry atomically', async () => {
    const id = crypto.randomUUID();
    const output = await capture(id, 'The mission is to prove the journal works.');

    expect(output.status).toBe('accepted');
    expect(output.eventIds).toHaveLength(1);
    expect(output.aggregateVersion).toBe(1);

    const counts = await withTenantTransaction(db.appPool, ctx, async (client) => {
      const { rows } = await client.query<{
        commands: string;
        events: string;
        jobs: string;
        audit: string;
      }>(
        `SELECT (SELECT count(*) FROM commands      WHERE id = $1)::text AS commands,
                (SELECT count(*) FROM events        WHERE command_id = $1)::text AS events,
                (SELECT count(*) FROM outbox_jobs   WHERE command_id = $1)::text AS jobs,
                (SELECT count(*) FROM audit_entries WHERE command_id = $1)::text AS audit`,
        [output.commandId],
      );
      return rows[0]!;
    });

    expect(counts).toEqual({ commands: '1', events: '1', jobs: '1', audit: '1' });
  });

  it('records no content in the audit detail (spec §24)', async () => {
    const secret = 'SUPERSECRETPHRASE';
    const output = await capture(crypto.randomUUID(), `A capture containing ${secret}.`);

    const detail = await withTenantTransaction(db.appPool, ctx, async (client) => {
      const { rows } = await client.query<{ detail: Record<string, unknown> }>(
        'SELECT detail FROM audit_entries WHERE command_id = $1',
        [output.commandId],
      );
      return rows[0]!.detail;
    });

    expect(JSON.stringify(detail)).not.toContain(secret);
    expect(detail).toHaveProperty('content_hash');
  });
});

describe('§10.4 — idempotency', () => {
  it('replays the original result without doing the work twice', async () => {
    const id = crypto.randomUUID();
    const text = 'An idempotent capture.';

    const first = await capture(id, text);
    const second = await capture(id, text);

    expect(first.status).toBe('accepted');
    expect(second.status).toBe('replayed');
    expect(second.result.evidenceId).toBe(first.result.evidenceId);
    expect(second.commandId).toBe(first.commandId);
    // A replay must not re-broadcast: subscribers already received the original.
    expect(second.published).toHaveLength(0);

    const commands = await withTenantTransaction(db.appPool, ctx, async (client) => {
      const { rows } = await client.query<{ n: string }>(
        'SELECT count(*)::text AS n FROM commands WHERE client_command_id = $1',
        [id],
      );
      return Number(rows[0]!.n);
    });
    expect(commands).toBe(1);
  });

  it('rejects a reused id carrying a different payload', async () => {
    const id = crypto.randomUUID();
    await capture(id, 'original content');
    // Assert on the RFC 9457 type, which is the contract, rather than on the human-readable
    // title, which is prose and may be reworded.
    await expect(capture(id, 'different content')).rejects.toMatchObject({
      problem: { status: 409, type: expect.stringContaining('idempotency-key-reused') },
    });
  });
});

describe('§11 + §12 — capture becomes findable', () => {
  it('runs the outbox job and returns the capture with a citation', async () => {
    const output = await capture(
      crypto.randomUUID(),
      'The retrieval engine uses reciprocal rank fusion over lexical and vector arms.',
      'Retrieval design',
    );

    const jobs = await leaseJobs(db.workerPool, ['capture.index'], { workerId: 'test-worker' });
    const job = jobs.find(
      (j) => (j.payload as { evidence_id: string }).evidence_id === output.result.evidenceId,
    );
    expect(job, 'the capture should have enqueued an index job').toBeDefined();

    await runJob(db.workerPool, job!, captureIndexHandler, () => {});

    const results = await search(
      db.appPool,
      { userId: SEED.alice.userId, organizationId: SEED.alice.organizationId },
      { query: 'reciprocal rank fusion', spaceIds: [SEED.alice.spaceId] },
    );

    const hit = results.hits.find((h) => h.evidence_id === output.result.evidenceId);
    expect(hit, 'the indexed capture should be findable').toBeDefined();
    expect(hit!.citations.length).toBeGreaterThan(0);
    expect(hit!.citations[0]!.snippet).toContain('reciprocal');
    expect(results.searched_space_ids).toEqual([SEED.alice.spaceId]);
  });

  it('refuses a search with no scope', async () => {
    await expect(
      search(
        db.appPool,
        { userId: SEED.alice.userId, organizationId: SEED.alice.organizationId },
        { query: 'anything', spaceIds: [] },
      ),
    ).rejects.toMatchObject({
      problem: { status: 400, type: expect.stringContaining('explicit-scope-required') },
    });
  });

  it('is idempotent when the index job runs twice', async () => {
    const output = await capture(crypto.randomUUID(), 'Reindex me twice, carefully.');
    const evidenceId = output.result.evidenceId;

    for (let i = 0; i < 2; i++) {
      const jobs = await leaseJobs(db.workerPool, ['capture.index'], { workerId: 'test-worker' });
      const job = jobs.find(
        (j) => (j.payload as { evidence_id: string }).evidence_id === evidenceId,
      );
      if (job) await runJob(db.workerPool, job, captureIndexHandler, () => {});
      else {
        // Already consumed; run the handler directly to simulate a duplicate delivery.
        await withTenantTransaction(
          db.workerPool,
          { userId: null, organizationId: ctx.organizationId, spaceIds: ctx.spaceIds },
          (client) =>
            captureIndexHandler(client, {
              id: 'x',
              organizationId: ctx.organizationId,
              spaceId: SEED.alice.spaceId,
              jobType: 'capture.index',
              payload: { evidence_id: evidenceId },
              attempts: 1,
              maxAttempts: 5,
              traceId: null,
            }),
        );
      }
    }

    const segments = await withTenantTransaction(db.appPool, ctx, async (client) => {
      const { rows } = await client.query<{ n: string }>(
        'SELECT count(*)::text AS n FROM document_segments WHERE evidence_id = $1',
        [evidenceId],
      );
      return Number(rows[0]!.n);
    });
    // Rebuilt, not appended: a duplicate delivery must converge, not double the index.
    expect(segments).toBe(1);
  });
});

describe('§15.4 — queue semantics', () => {
  it('does not hand the same job to two workers', async () => {
    await capture(crypto.randomUUID(), 'A job that must be leased exactly once.');

    const [first, second] = await Promise.all([
      leaseJobs(db.workerPool, ['capture.index'], { workerId: 'w1', batchSize: 10 }),
      leaseJobs(db.workerPool, ['capture.index'], { workerId: 'w2', batchSize: 10 }),
    ]);

    const ids = [...first, ...second].map((j) => j.id);
    expect(new Set(ids).size, 'FOR UPDATE SKIP LOCKED must prevent double leasing').toBe(
      ids.length,
    );
  });
});

describe('§23 — migrations are reversible', () => {
  it('unwinds to zero and rebuilds cleanly', async () => {
    const fresh = await startTestDatabase();
    try {
      await migrateDown(fresh.migratorPool, 99);
      const { rows: empty } = await fresh.migratorPool.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM pg_class
         WHERE relkind = 'r' AND relnamespace = 'public'::regnamespace
           AND relname <> 'schema_migrations'`,
      );
      // Everything the migrations created is gone; only the runner's own bookkeeping remains.
      expect(Number(empty[0]!.n)).toBe(0);

      await migrateUp(fresh.migratorPool);
      const { rows: rebuilt } = await fresh.migratorPool.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM pg_class
         WHERE relkind = 'r' AND relnamespace = 'public'::regnamespace`,
      );
      expect(Number(rebuilt[0]!.n)).toBeGreaterThan(10);
    } finally {
      await fresh.stop();
    }
  }, 240_000);
});
