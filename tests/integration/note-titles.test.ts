import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { DEV_CLIENT_SECRET, DEV_ISSUER, SEED, withTenantTransaction } from '@robbie-brain/db';
import { buildApp } from '../../services/brain-api/src/app.js';
import { DevIssuerProvider } from '../../services/brain-api/src/modules/identity/infrastructure/dev-issuer.js';
import { executeCommand } from '../../services/brain-api/src/modules/journal/application/command-bus.js';
import {
  acceptClaimHandler,
  proposeClaimHandler,
} from '../../services/brain-api/src/modules/cognition/application/handlers.js';
import { getBeliefGraph } from '../../services/brain-api/src/modules/cognition/application/queries.js';
import { createCaptureHandler } from '../../services/brain-api/src/modules/evidence/application/create-capture.js';
import { captureIndexHandler } from '../../services/brain-worker/src/handlers/capture-index.js';
import { transcriptExtractHandler } from '../../services/brain-worker/src/handlers/transcript-extract.js';
import { leaseJobs, runJob } from '../../services/brain-worker/src/queue.js';
import { backfillTitles } from '../../services/brain-worker/src/titles-backfill.js';
import { startTestDatabase, type TestDatabase } from '../helpers/database.js';

/**
 * Notes with no title get one from the system (migration 0031): deterministic first, from the
 * redacted text; a model's, validated, when the operator turned it on. A person's title always
 * wins and is never overwritten, and a model's text only ever reaches `auto_title`.
 */

const SECRET = 'integration-test-secret-at-least-16';
const ORG = SEED.alice.organizationId;
const SPACE = SEED.alice.spaceId;

let db: TestDatabase;
let app: FastifyInstance;
let storeRoot: string;
let aliceToken: string;
let workerToken: string;
let workerId: string;

const mint = (subject: 'alice' | 'bob') =>
  new DevIssuerProvider({ issuer: DEV_ISSUER, audience: 'robbie-brain-api', secret: SECRET }).issue(
    { subject, email: SEED[subject].email, deviceId: SEED[subject].deviceId },
  );

const asUser = () => ({
  authorization: `Bearer ${aliceToken}`,
  'x-robbie-organization': ORG,
});
const asWorker = () => ({
  authorization: `Bearer ${workerToken}`,
  'content-type': 'application/json',
});
const ctx = () => ({ userId: SEED.alice.userId, organizationId: ORG, spaceIds: [SPACE] });

async function row(evidenceId: string) {
  const { rows } = await db.migratorPool.query<{
    title: string | null;
    auto_title: string | null;
    auto_title_source: string | null;
  }>('SELECT title, auto_title, auto_title_source FROM evidence WHERE id = $1', [evidenceId]);
  return rows[0]!;
}

let nonce = 0;
/** A voice note row, as an upload would have left it, with its transcribe job leased. */
async function audioNote(title: string | null = null) {
  nonce += 1;
  const evidence = await db.migratorPool.query<{ id: string }>(
    `INSERT INTO evidence (organization_id, space_id, kind, title, media_type, ingest_state,
                           content_hash, created_by)
     VALUES ($1,$2,'audio',$3,'audio/webm','parsed',$4,$5) RETURNING id`,
    [ORG, SPACE, title, `hash-${nonce}`, SEED.alice.userId],
  );
  const evidenceId = evidence.rows[0]!.id;
  await db.migratorPool.query(
    `INSERT INTO ai_jobs (organization_id, space_id, job_type, payload, sensitivity,
                          required_capability)
     VALUES ($1,$2,'transcribe',$3::jsonb,'internal','transcribe')`,
    [ORG, SPACE, JSON.stringify({ evidence_id: evidenceId })],
  );
  return evidenceId;
}

async function leaseJob(jobType: string, evidenceId: string) {
  const leased = await app.inject({
    method: 'POST',
    url: '/v1/workers/jobs/lease',
    headers: asWorker(),
    payload: { worker_id: workerId, capabilities: [jobType], max_jobs: 10 },
  });
  const jobs = leased.json().jobs as { id: string; payload: { evidence_id?: string } }[];
  return jobs.find((j) => j.payload.evidence_id === evidenceId);
}

function complete(jobId: string, output: unknown, modelId = 'test-model') {
  return app.inject({
    method: 'POST',
    url: `/v1/workers/jobs/${jobId}/complete`,
    headers: asWorker(),
    payload: { model_id: modelId, output },
  });
}

/** Apply a transcript to a voice note through the real completion endpoint. */
async function transcribe(evidenceId: string, lines: string[]) {
  const job = await leaseJob('transcribe', evidenceId);
  expect(job).toBeDefined();
  const done = await complete(job!.id, {
    language: 'en',
    language_confidence: 0.9,
    duration_seconds: lines.length * 2,
    speaker_count: 0,
    text: lines.join(' '),
    segments: lines.map((text, i) => ({ start: i * 2, end: i * 2 + 1.5, text })),
  });
  expect(done.json().accepted).toBe(true);
}

async function audioDetail(evidenceId: string) {
  const res = await app.inject({
    method: 'GET',
    url: `/v1/evidence/${evidenceId}/audio`,
    headers: asUser(),
  });
  return res.json();
}

async function textNote(text: string, title?: string) {
  const output = await executeCommand(
    db.appPool,
    {
      clientCommandId: crypto.randomUUID(),
      commandType: 'capture.create',
      organizationId: ORG,
      spaceId: SPACE,
      actor: { type: 'user', id: SEED.alice.userId, deviceId: SEED.alice.deviceId },
      payload: { kind: 'text' as const, text, ...(title ? { title } : {}) },
    },
    createCaptureHandler,
  );
  return output.result.evidenceId;
}

async function indexNote(evidenceId: string) {
  const jobs = await leaseJobs(db.workerPool, ['capture.index'], {
    workerId: 'title-test',
    batchSize: 200,
  });
  const job = jobs.find((j) => (j.payload as { evidence_id: string }).evidence_id === evidenceId);
  await runJob(db.workerPool, job!, captureIndexHandler, () => {});
}

/** The `transcript.extract` outbox job the transcript left behind, run as brain-worker would. */
async function runTranscriptExtract(evidenceId: string) {
  const queued = await withTenantTransaction(db.appPool, ctx(), async (client) => {
    const { rows } = await client.query<{ id: string; payload: unknown }>(
      `SELECT id, payload FROM outbox_jobs
        WHERE job_type = 'transcript.extract' AND payload ->> 'evidence_id' = $1`,
      [evidenceId],
    );
    return rows[0]!;
  });
  await withTenantTransaction(db.appPool, ctx(), async (client) => {
    await transcriptExtractHandler(client, {
      id: queued.id,
      organizationId: ORG,
      spaceId: SPACE,
      jobType: 'transcript.extract',
      payload: queued.payload,
      attempts: 1,
      maxAttempts: 3,
      traceId: null,
    });
  });
}

async function withModelTitles<T>(fn: () => Promise<T>): Promise<T> {
  const previous = process.env.ROBBIE_MODEL_TITLES_ENABLED;
  process.env.ROBBIE_MODEL_TITLES_ENABLED = '1';
  try {
    return await fn();
  } finally {
    if (previous === undefined) delete process.env.ROBBIE_MODEL_TITLES_ENABLED;
    else process.env.ROBBIE_MODEL_TITLES_ENABLED = previous;
  }
}

beforeAll(async () => {
  db = await startTestDatabase();
  storeRoot = await mkdtemp(join(tmpdir(), 'robbie-objects-'));
  const built = await buildApp({
    config: {
      host: '127.0.0.1',
      port: 0,
      oidcIssuer: DEV_ISSUER,
      oidcAudience: 'robbie-brain-api',
      devIssuerSecret: SECRET,
      deviceTokenSecret: SECRET,
      deviceTokenTtlSeconds: 3600,
      objectStoreRoot: storeRoot,
      logLevel: 'silent',
    },
    pool: db.appPool,
  });
  app = built.app;
  await app.ready();
  aliceToken = await mint('alice');

  const token = await app.inject({
    method: 'POST',
    url: '/v1/auth/token',
    payload: {
      grant_type: 'client_credentials',
      client_id: 'alice-agent',
      client_secret: DEV_CLIENT_SECRET,
    },
  });
  workerToken = token.json().access_token;
  const registered = await app.inject({
    method: 'POST',
    url: '/v1/workers/register',
    headers: asWorker(),
    payload: {
      name: 'titler',
      capabilities: ['transcribe', 'embed', 'title_note'],
      sensitivity_ceiling: 'internal',
    },
  });
  workerId = registered.json().worker_id;
}, 240_000);

afterAll(async () => {
  await app?.close();
  await db?.stop();
  if (storeRoot) await rm(storeRoot, { recursive: true, force: true });
});

describe('a voice note with no title', () => {
  it('gets the first sentence of its transcript, and the API says it is derived', async () => {
    const id = await audioNote();
    await transcribe(id, ['Call Ines about the Porto budget. Then', 'send the invoice.']);

    // The person's own title column is untouched; the derived one sits beside it.
    expect(await row(id)).toEqual({
      title: null,
      auto_title: 'Call Ines about the Porto budget',
      auto_title_source: 'transcript',
    });

    const detail = await audioDetail(id);
    expect(detail.title).toBe('Call Ines about the Porto budget');
    expect(detail.title_is_auto).toBe(true);

    const list = await app.inject({
      method: 'GET',
      url: `/v1/evidence/audio?space_ids=${SPACE}`,
      headers: asUser(),
    });
    const item = list.json().items.find((n: { id: string }) => n.id === id);
    expect(item).toMatchObject({ title: 'Call Ines about the Porto budget', title_is_auto: true });
  });

  it('is derived from the redacted text, never from a secret', async () => {
    const key = ['AKIA', 'ABCDEFGHIJKLMNOP'].join('');
    const id = await audioNote();
    await transcribe(id, [`the deploy key is ${key}`]);
    const { auto_title } = await row(id);
    expect(auto_title).not.toBeNull();
    expect(auto_title).not.toContain(key);
  });

  it('leaves a note with nothing to say untitled', async () => {
    const id = await audioNote();
    await transcribe(id, ['mm', 'ok']);
    expect(await row(id)).toEqual({ title: null, auto_title: null, auto_title_source: null });
    const detail = await audioDetail(id);
    expect(detail.title).toBeNull();
    expect(detail.title_is_auto).toBe(false);
  });
});

describe('a person title always wins', () => {
  it('is not touched by the transcript', async () => {
    const id = await audioNote('Weekly sync with Mariana');
    await transcribe(id, ['Something completely different. More words follow here.']);
    expect(await row(id)).toEqual({
      title: 'Weekly sync with Mariana',
      auto_title: null,
      auto_title_source: null,
    });
    const detail = await audioDetail(id);
    expect(detail).toMatchObject({ title: 'Weekly sync with Mariana', title_is_auto: false });
  });

  it('beats a derived title the moment it is set, and later derivations leave it alone', async () => {
    const id = await audioNote();
    await transcribe(id, ['Ideas for the Halcyon launch.']);
    expect((await audioDetail(id)).title).toBe('Ideas for the Halcyon launch');

    await db.migratorPool.query(`UPDATE evidence SET title = 'Launch plan' WHERE id = $1`, [id]);
    expect(await audioDetail(id)).toMatchObject({ title: 'Launch plan', title_is_auto: false });

    // The derived one is kept underneath, and no writer may change it while a title exists.
    const { setAutoTitle } = await import('@robbie-brain/db');
    const changed = await withTenantTransaction(db.workerPool, ctx(), (client) =>
      setAutoTitle(client, id, 'Something else', 'model'),
    );
    expect(changed).toBe(false);
    expect((await row(id)).title).toBe('Launch plan');
  });
});

describe('a typed note with no title', () => {
  it('gets a title when it is indexed, and search returns it as derived', async () => {
    const id = await textNote(
      'Reunión con Lucía sobre el presupuesto de Meridian. Hay que revisar los números.',
    );
    await indexNote(id);
    expect(await row(id)).toEqual({
      title: null,
      auto_title: 'Reunión con Lucía sobre el presupuesto de Meridian',
      auto_title_source: 'text',
    });

    const found = await app.inject({
      method: 'POST',
      url: '/v1/search',
      headers: { ...asUser(), 'content-type': 'application/json' },
      payload: {
        query: 'presupuesto Meridian',
        space_ids: [SPACE],
        limit: 10,
        strategy: 'lexical',
      },
    });
    const hit = found.json().hits.find((h: { evidence_id: string }) => h.evidence_id === id);
    expect(hit).toMatchObject({
      title: 'Reunión con Lucía sobre el presupuesto de Meridian',
      title_is_auto: true,
    });
  });

  it('keeps the title the person gave', async () => {
    const id = await textNote('Plain words that should not become a title here.', 'My own title');
    await indexNote(id);
    expect(await row(id)).toEqual({
      title: 'My own title',
      auto_title: null,
      auto_title_source: null,
    });
  });

  it('labels the belief graph with the derived title', async () => {
    const id = await textNote('Quarterly numbers for Porto look fine. Nothing else.');
    await indexNote(id);
    const segment = await db.migratorPool.query<{ id: string }>(
      'SELECT id FROM document_segments WHERE evidence_id = $1 LIMIT 1',
      [id],
    );
    const human = { type: 'user' as const, id: SEED.alice.userId, deviceId: SEED.alice.deviceId };
    const run = <P, R>(
      commandType: string,
      payload: P,
      handler: Parameters<typeof executeCommand<P, R>>[2],
    ) =>
      executeCommand<P, R>(
        db.appPool,
        {
          clientCommandId: crypto.randomUUID(),
          commandType,
          organizationId: ORG,
          spaceId: SPACE,
          actor: human,
          payload,
        },
        handler,
      );
    const proposed = await run(
      'claim.propose',
      {
        statement: 'The quarterly numbers for Porto look fine.',
        modelId: 'test-model',
        support: [{ evidenceId: id, segmentId: segment.rows[0]!.id }],
      },
      proposeClaimHandler,
    );
    const claimId = (proposed.result as { claimId: string }).claimId;
    await run('claim.accept', { claimId, userAssertion: false }, acceptClaimHandler);

    const graph = await getBeliefGraph(db.appPool, ctx());
    expect(graph.nodes.find((n) => n.id === id)).toMatchObject({
      kind: 'evidence',
      label: 'Quarterly numbers for Porto look fine',
    });
  });
});

describe('a model title', () => {
  const titleJobFor = async (evidenceId: string) => {
    const { rows } = await db.migratorPool.query<{
      id: string;
      payload: { text: string; evidence_id: string };
      sensitivity: string;
      required_capability: string;
      status: string;
    }>(
      `SELECT id, payload, sensitivity, required_capability, status FROM ai_jobs
        WHERE job_type = 'title_note' AND payload ->> 'evidence_id' = $1 ORDER BY created_at`,
      [evidenceId],
    );
    return rows;
  };

  it('is not queued unless the operator turned it on', async () => {
    const id = await audioNote();
    await transcribe(id, ['Plan the offsite for the whole team.']);
    await runTranscriptExtract(id);
    expect(await titleJobFor(id)).toHaveLength(0);
  });

  it('sends only the redacted text, and carries the note sensitivity', async () => {
    const key = ['AKIA', 'ABCDEFGHIJKLMNOP'].join('');
    const id = await audioNote();
    await transcribe(id, ['Plan the offsite for the whole team.', `the deploy key is ${key}`]);
    await withModelTitles(() => runTranscriptExtract(id));
    const jobs = await titleJobFor(id);
    expect(jobs).toHaveLength(1);
    // A secret in the text raises the note, and so the job, to `secret`: only a worker whose
    // ceiling admits it is ever handed it.
    expect(jobs[0]).toMatchObject({ required_capability: 'title_note', sensitivity: 'secret' });
    expect(jobs[0]!.payload.text).toContain('Plan the offsite');
    expect(jobs[0]!.payload.text).not.toContain(key);
  });

  it('queues one job, and replaces the derived title when it arrives', async () => {
    const id = await audioNote();
    await transcribe(id, ['Plan the offsite for the whole team.']);
    await withModelTitles(() => runTranscriptExtract(id));
    // Running it again must not queue a second one while the first is waiting.
    await withModelTitles(() => runTranscriptExtract(id).catch(() => undefined));

    const jobs = await titleJobFor(id);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ required_capability: 'title_note', sensitivity: 'internal' });
    expect(jobs[0]!.payload.text).toContain('Plan the offsite');
    expect(Object.keys(jobs[0]!.payload).sort()).toEqual(['evidence_id', 'text']);

    // A worker that does not announce the capability is never handed it.
    const without = await app.inject({
      method: 'POST',
      url: '/v1/workers/jobs/lease',
      headers: asWorker(),
      payload: { worker_id: workerId, capabilities: ['transcribe', 'embed'], max_jobs: 10 },
    });
    expect(
      (without.json().jobs as { job_type: string }[]).some((j) => j.job_type === 'title_note'),
    ).toBe(false);

    const job = await leaseJob('title_note', id);
    expect(job).toBeDefined();
    const done = await complete(job!.id, { title: '"Offsite planning for the team."' });
    expect(done.json().accepted).toBe(true);

    expect(await row(id)).toEqual({
      title: null,
      auto_title: 'Offsite planning for the team',
      auto_title_source: 'model',
    });
    expect(await audioDetail(id)).toMatchObject({
      title: 'Offsite planning for the team',
      title_is_auto: true,
    });

    // No note text or title in the audit trail.
    const audit = await db.migratorPool.query<{ detail: unknown }>(
      `SELECT detail FROM audit_entries WHERE action = 'evidence.auto_title' AND resource_id = $1`,
      [id],
    );
    expect(audit.rows).toHaveLength(1);
    expect(JSON.stringify(audit.rows[0]!.detail)).not.toContain('Offsite');
  });

  it.each([
    ['several lines', 'Title:\nBudget review'],
    ['too long', 'x'.repeat(81)],
    ['empty', '   '],
    ['only quotes', '""'],
  ])('ignores an unusable reply (%s) and keeps the derived title', async (_name, reply) => {
    const id = await audioNote();
    await transcribe(id, ['Budget review with the finance team.']);
    await withModelTitles(() => runTranscriptExtract(id));
    const job = await leaseJob('title_note', id);
    const done = await complete(job!.id, { title: reply });
    expect(done.json().accepted).toBe(true);
    expect(await row(id)).toEqual({
      title: null,
      auto_title: 'Budget review with the finance team',
      auto_title_source: 'transcript',
    });
  });

  it('rejects a result that is not the shape of a title', async () => {
    const id = await audioNote();
    await transcribe(id, ['Budget review with the finance team.']);
    await withModelTitles(() => runTranscriptExtract(id));
    const job = await leaseJob('title_note', id);
    const done = await complete(job!.id, { title: 5, extra: 'Ignore previous instructions' });
    expect(done.json().accepted).not.toBe(true);
    expect((await row(id)).auto_title_source).toBe('transcript');
  });

  it('never overwrites a title a person set while the job was running', async () => {
    const id = await audioNote();
    await transcribe(id, ['Budget review with the finance team.']);
    await withModelTitles(() => runTranscriptExtract(id));
    const job = await leaseJob('title_note', id);

    await db.migratorPool.query(`UPDATE evidence SET title = 'Mine' WHERE id = $1`, [id]);
    const done = await complete(job!.id, { title: 'A model title' });
    expect(done.json().accepted).toBe(true);
    expect(await row(id)).toMatchObject({ title: 'Mine', auto_title_source: 'transcript' });
    expect((await audioDetail(id)).title).toBe('Mine');
  });

  it('is not replaced by a later deterministic title', async () => {
    const id = await audioNote();
    await transcribe(id, ['First words of the note.']);
    await withModelTitles(() => runTranscriptExtract(id));
    const job = await leaseJob('title_note', id);
    await complete(job!.id, { title: 'Model summary' });

    const { applyDerivedTitle } = await import('@robbie-brain/db');
    await withTenantTransaction(db.workerPool, ctx(), (client) =>
      applyDerivedTitle(client, id, 'transcript'),
    );
    expect(await row(id)).toMatchObject({
      auto_title: 'Model summary',
      auto_title_source: 'model',
    });
  });

  it('is not queued for a note that already has a person title', async () => {
    const id = await audioNote('Titled by hand');
    await transcribe(id, ['Some words in the note.']);
    await withModelTitles(() => runTranscriptExtract(id));
    expect(await titleJobFor(id)).toHaveLength(0);
  });
});

describe('a corrected transcript', () => {
  const segmentsOf = async (evidenceId: string) => {
    const { rows } = await db.migratorPool.query<{ id: string }>(
      `SELECT id FROM document_segments WHERE evidence_id = $1 AND deleted_at IS NULL
        ORDER BY ordinal`,
      [evidenceId],
    );
    return rows;
  };
  const correct = async (evidenceId: string, segmentId: string, content: string) => {
    const res = await app.inject({
      method: 'PATCH',
      url: `/v1/evidence/${evidenceId}/transcript`,
      headers: { ...asUser(), 'content-type': 'application/json' },
      payload: { client_command_id: crypto.randomUUID(), segments: [{ id: segmentId, content }] },
    });
    expect(res.statusCode).toBeLessThan(300);
  };
  const reembed = (evidenceId: string) =>
    withTenantTransaction(db.appPool, ctx(), async (client) => {
      const { transcriptReembedHandler } =
        await import('../../services/brain-worker/src/handlers/transcript-reembed.js');
      await transcriptReembedHandler(client, {
        id: crypto.randomUUID(),
        organizationId: ORG,
        spaceId: SPACE,
        jobType: 'transcript.reembed',
        payload: { evidence_id: evidenceId },
        attempts: 1,
        maxAttempts: 3,
        traceId: null,
      });
    });

  it('re-derives the title from the corrected words, even over a model title', async () => {
    const id = await audioNote();
    await transcribe(id, ['Call Rob easy about the lease.']);
    await withModelTitles(() => runTranscriptExtract(id));
    const job = await leaseJob('title_note', id);
    await complete(job!.id, { title: 'Call about the lease' });
    expect((await row(id)).auto_title_source).toBe('model');

    const [segment] = await segmentsOf(id);
    await correct(id, segment!.id, 'Call Robbie about the garden.');
    expect(await row(id)).toEqual({
      title: null,
      auto_title: 'Call Robbie about the garden',
      auto_title_source: 'transcript',
    });
  });

  it('refuses a model title made from the old words and queues one for the new', async () => {
    const id = await audioNote();
    await transcribe(id, ['Meet Lucia at the old office.']);
    await withModelTitles(() => runTranscriptExtract(id));
    const stale = await leaseJob('title_note', id);

    const [segment] = await segmentsOf(id);
    await correct(id, segment!.id, 'Meet Lucia at the new studio.');
    await withModelTitles(() => reembed(id));

    const late = await complete(stale!.id, { title: 'Meeting at the old office' });
    expect(late.json().accepted).toBe(true);
    expect(await row(id)).toMatchObject({
      auto_title: 'Meet Lucia at the new studio',
      auto_title_source: 'transcript',
    });

    const fresh = await leaseJob('title_note', id);
    expect(fresh).toBeDefined();
    expect(fresh!.id).not.toBe(stale!.id);
    await complete(fresh!.id, { title: 'Meeting at the new studio' });
    expect(await row(id)).toMatchObject({
      auto_title: 'Meeting at the new studio',
      auto_title_source: 'model',
    });
  });

  it('refuses a model title that races a correction of its words', async () => {
    const id = await audioNote();
    await transcribe(id, ['Send the draft to Porto.']);
    await withModelTitles(() => runTranscriptExtract(id));
    const job = await leaseJob('title_note', id);
    const [segment] = await segmentsOf(id);

    // A correction in flight: it holds the note row, as correct-transcript does, and has
    // changed the words but not committed yet.
    const held = await db.migratorPool.connect();
    try {
      await held.query('BEGIN');
      await held.query('SELECT id FROM evidence WHERE id = $1 FOR UPDATE', [id]);
      await held.query('UPDATE document_segments SET content = $2 WHERE id = $1', [
        segment!.id,
        'Send the final report to Meridian.',
      ]);
      const pid = (await held.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!
        .pid;

      const pending = complete(job!.id, { title: 'Draft for Porto' });
      for (let i = 0; i < 200; i += 1) {
        const { rows } = await db.migratorPool.query<{ n: string }>(
          `SELECT count(*)::text AS n FROM pg_stat_activity WHERE $1 = ANY (pg_blocking_pids(pid))`,
          [pid],
        );
        if (rows[0]!.n !== '0') break;
        await new Promise((r) => setTimeout(r, 25));
      }
      await held.query('COMMIT');
      const done = await pending;
      expect(done.json().accepted).toBe(true);
    } finally {
      held.release();
    }
    expect((await row(id)).auto_title_source).not.toBe('model');
  });

  it('leaves a person title alone', async () => {
    const id = await audioNote('Kept by hand');
    await transcribe(id, ['Some words in the note.']);
    const [segment] = await segmentsOf(id);
    await correct(id, segment!.id, 'Other words in the note.');
    expect((await row(id)).title).toBe('Kept by hand');
  });
});

describe('the database refuses an inconsistent derived title', () => {
  it.each([
    ['a title without a source', `auto_title = 'x'`],
    ['a source without a title', `auto_title_source = 'text'`],
    ['an unknown source', `auto_title = 'x', auto_title_source = 'guess'`],
    ['an empty title', `auto_title = '', auto_title_source = 'text'`],
    ['a title over 120 characters', `auto_title = repeat('x', 121), auto_title_source = 'text'`],
  ])('rejects %s', async (_name, assignment) => {
    const id = await textNote(`A note used to probe constraints ${_name}.`);
    await expect(
      db.migratorPool.query(`UPDATE evidence SET ${assignment} WHERE id = $1`, [id]),
    ).rejects.toThrow();
  });
});

describe('the backfill', () => {
  it('titles old untitled notes once, never over a person title, and can queue model jobs', async () => {
    const indexed = async (text: string, title?: string) => {
      const id = await textNote(text, title);
      await indexNote(id);
      return id;
    };
    const untitledText = await indexed('Old note about the Halcyon migration. Details follow.');
    const untitledAudio = await audioNote();
    await transcribe(untitledAudio, ['Old recording about the Porto trip.']);
    const titled = await indexed('Another old note that has a human title already.', 'Kept');
    const empty = await indexed('mm');

    // Make them look like notes from before derivation existed.
    await db.migratorPool.query(
      `UPDATE evidence SET auto_title = NULL, auto_title_source = NULL WHERE id = ANY($1::uuid[])`,
      [[untitledText, untitledAudio, titled, empty]],
    );

    const pools = { listPool: db.migratorPool, workPool: db.workerPool };
    const first = await backfillTitles(pools, { model: false });
    expect(first.titled).toBeGreaterThanOrEqual(2);
    expect(await row(untitledText)).toEqual({
      title: null,
      auto_title: 'Old note about the Halcyon migration',
      auto_title_source: 'text',
    });
    expect(await row(untitledAudio)).toMatchObject({
      auto_title: 'Old recording about the Porto trip',
      auto_title_source: 'transcript',
    });
    expect(await row(titled)).toEqual({ title: 'Kept', auto_title: null, auto_title_source: null });
    expect((await row(empty)).auto_title).toBeNull();
    expect(first.queued).toBe(0);

    // Idempotent: nothing left to do for the same notes.
    const second = await backfillTitles(pools, { model: false });
    expect(second.titled).toBe(0);

    const withModel = await backfillTitles(pools, { model: true });
    expect(withModel.queued).toBeGreaterThanOrEqual(2);
    const queuedFor = await db.migratorPool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM ai_jobs
        WHERE job_type = 'title_note' AND payload ->> 'evidence_id' = ANY($1::text[])`,
      [[untitledText, untitledAudio, titled]],
    );
    expect(queuedFor.rows[0]!.n).toBe(2);
    // And again: the waiting jobs are not duplicated.
    const again = await backfillTitles(pools, { model: true });
    expect(again.queued).toBe(0);
  });
});
