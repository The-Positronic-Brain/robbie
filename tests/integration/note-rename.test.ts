import { createHash, randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { evidenceRetitleHandler } from '../../services/brain-worker/src/handlers/evidence-retitle.js';
import { audioTranscribeHandler } from '../../services/brain-worker/src/handlers/audio-transcribe.js';
import { captureIndexHandler } from '../../services/brain-worker/src/handlers/capture-index.js';
import { transcriptReembedHandler } from '../../services/brain-worker/src/handlers/transcript-reembed.js';
import { transcriptExtractHandler } from '../../services/brain-worker/src/handlers/transcript-extract.js';
import { leaseJobs, runJob, type JobHandler } from '../../services/brain-worker/src/queue.js';
import { startTestDatabase, type TestDatabase } from '../helpers/database.js';
import { createHousehold, OUTSIDER, type Household, type Person } from '../helpers/household.js';
import { productionApp, sender, type Send } from '../helpers/production-app.js';

/** Naming a note at any time (`PATCH /v1/evidence/{id}`). */

const HANDLERS: Record<string, JobHandler> = {
  'capture.index': captureIndexHandler,
  'audio.transcribe': audioTranscribeHandler,
  'transcript.reembed': transcriptReembedHandler,
  'transcript.extract': transcriptExtractHandler,
  'evidence.retitle': evidenceRetitleHandler,
};

let db: TestDatabase;
let app: FastifyInstance;
let home: Household;
let send: Send;
let worker: { token: string };
let workerId: string;
let lucia: Person;
let mariana: Person;
let space: string;

const sql = async <T extends Record<string, unknown>>(text: string, values: unknown[] = []) =>
  (await db.migratorPool.query<T>(text, values)).rows;

async function ok(response: ReturnType<Send>, status = 200) {
  const done = await response;
  expect(done.statusCode, done.body).toBe(status);
  return done.body ? done.json() : undefined;
}

async function brainWorker() {
  for (;;) {
    const jobs = await leaseJobs(db.workerPool, Object.keys(HANDLERS), {
      workerId: 'test',
      batchSize: 20,
    });
    if (jobs.length === 0) return;
    for (const job of jobs) await runJob(db.workerPool, job, HANDLERS[job.jobType]!, () => {});
  }
}

async function lease(capability: string) {
  const response = await ok(
    send(worker, 'POST', '/v1/workers/jobs/lease', {
      worker_id: workerId,
      capabilities: [capability],
      max_jobs: 10,
    }),
  );
  return response.jobs as { id: string }[];
}
const complete = (id: string, output: object) =>
  ok(
    send(worker, 'POST', `/v1/workers/jobs/${id}/complete`, {
      model_id: 'test-model',
      prompt_version: 'test',
      output,
    }),
  );

async function write(text: string, extra: object = {}) {
  const response = await send(lucia, 'POST', '/v1/captures', {
    client_command_id: randomUUID(),
    device_id: '00000000-0000-4000-8000-000000000000',
    space_id: space,
    kind: 'text',
    text,
    ...extra,
  });
  expect(response.statusCode, response.body).toBeLessThan(300);
  const id = response.json().evidence_id as string;
  await brainWorker();
  return id;
}

/** A recording that has been transcribed as one line. */
async function heard(text: string, title?: string) {
  const bytes = Buffer.from(`audio ${randomUUID()}`);
  const upload = await ok(
    send(lucia, 'POST', '/v1/uploads', {
      space_id: space,
      kind: 'audio',
      media_type: 'audio/webm',
      byte_size: bytes.length,
      content_hash: createHash('sha256').update(bytes).digest('hex'),
      ...(title ? { title } : {}),
    }),
    201,
  );
  const done = await ok(send(lucia, 'PATCH', `/v1/uploads/${upload.upload_id}?offset=0`, bytes));
  await brainWorker();
  const [job] = await lease('transcribe');
  await complete(job!.id, {
    language: 'en',
    language_confidence: 0.9,
    duration_seconds: 1,
    speaker_count: 0,
    text,
    segments: [{ start: 0, end: 1, text }],
  });
  await brainWorker();
  return { id: done.evidence_id as string };
}
const banners = async (id: string) =>
  (await ok(send(lucia, 'GET', '/v1/notifications?status=all'))).items
    .filter((n: { subject_id: string }) => n.subject_id === id)
    .map((n: { title: string }) => n.title);

const rename = (who: Person | { token: string } | null, id: string, title: string | null) =>
  send(who, 'PATCH', `/v1/evidence/${id}`, { title });
const shown = async (id: string) => {
  const note = await ok(send(lucia, 'GET', `/v1/notes/${id}`));
  return { title: note.title, title_is_auto: note.title_is_auto };
};
const found = async (q: string) =>
  (await ok(send(lucia, 'GET', `/v1/notes?space_ids=${space}&q=${encodeURIComponent(q)}`))).items
    .length as number;

const before = process.env.ROBBIE_MODEL_TITLES_ENABLED;

beforeAll(async () => {
  process.env.ROBBIE_MODEL_TITLES_ENABLED = '1';
  db = await startTestDatabase();
  home = await createHousehold(db);
  ({ lucia, mariana } = home);
  app = (await productionApp(db)).app;
  send = sender(app, home.organizationId);
  const token = await ok(
    send(null, 'POST', '/v1/auth/token', {
      grant_type: 'client_credentials',
      client_id: 'meridian-worker',
      client_secret: 'household-worker-secret',
    }),
  );
  worker = { token: token.access_token };
  const registered = await send(worker, 'POST', '/v1/workers/register', {
    name: 'gpu',
    capabilities: ['transcribe', 'title_note'],
  });
  workerId = registered.json().worker_id;
}, 240_000);

afterAll(async () => {
  if (before === undefined) delete process.env.ROBBIE_MODEL_TITLES_ENABLED;
  else process.env.ROBBIE_MODEL_TITLES_ENABLED = before;
  await app?.close();
  await db?.stop();
});

beforeEach(async () => {
  space = (await ok(send(lucia, 'POST', '/v1/spaces', { name: 'Porto', kind: 'project' }), 201)).id;
  await sql(`UPDATE ai_jobs SET status = 'cancelled' WHERE status IN ('pending','leased')`);
});

describe('who may name a note', () => {
  it('is whoever may write there', async () => {
    const id = await write('The gate is shut.');
    await ok(rename(mariana, id, 'Gate'), 404);
    await sql(`INSERT INTO space_memberships (space_id, user_id, role) VALUES ($1, $2, 'reader')`, [
      space,
      mariana.userId,
    ]);
    await ok(rename(mariana, id, 'Gate'), 403);
    await sql(`UPDATE space_memberships SET role = 'editor' WHERE space_id = $1 AND user_id = $2`, [
      space,
      mariana.userId,
    ]);
    expect(await ok(rename(mariana, id, 'Gate'))).toEqual({ title: 'Gate', title_is_auto: false });
    await ok(rename(home.ines, id, 'Mine'), 404);
    await ok(rename(null, id, 'Mine'), 401);
  });

  it('is never an agent', async () => {
    const id = await write('The gate is open.');
    const agent = await ok(
      send(lucia, 'POST', '/v1/agents', {
        name: 'Planner',
        spaces: [{ space_id: space, permission: 'write' }],
      }),
      201,
    );
    await ok(rename({ token: agent.token }, id, 'Mine'), 403);
  });

  it('is nobody for a note that is deleted, or of another organization', async () => {
    const id = await write('Gone soon.');
    await ok(send(lucia, 'DELETE', `/v1/evidence/${id}`));
    await ok(rename(lucia, id, 'Back'), 404);
    const [theirs] = await sql<{ id: string }>(
      `INSERT INTO evidence (organization_id, space_id, kind) VALUES ($1, $2, 'text')
       RETURNING id`,
      [OUTSIDER.organizationId, OUTSIDER.spaceId],
    );
    await ok(rename(lucia, theirs!.id, 'Mine'), 404);
  });
});

describe('the name', () => {
  it('replaces the automatic one, and blank goes back to it', async () => {
    const id = await write('The ferry leaves at noon.');
    const automatic = await shown(id);
    expect(automatic.title_is_auto).toBe(true);

    expect(await ok(rename(lucia, id, '  Crossing  '))).toEqual({
      title: 'Crossing',
      title_is_auto: false,
    });
    expect(await shown(id)).toEqual({ title: 'Crossing', title_is_auto: false });
    for (const blank of ['   ', null]) {
      await ok(rename(lucia, id, 'Crossing'));
      expect(await ok(rename(lucia, id, blank))).toEqual(automatic);
    }
  });

  it('gets an automatic one when there was none, and asks the model for one', async () => {
    const id = await write('The crane is yellow.', { title: 'Crane' });
    await sql(`UPDATE ai_jobs SET status = 'cancelled' WHERE status = 'pending'`);
    await sql(`UPDATE evidence SET auto_title = NULL, auto_title_source = NULL WHERE id = $1`, [
      id,
    ]);
    expect(await ok(rename(lucia, id, null))).toMatchObject({ title_is_auto: true });
    await brainWorker();
    expect(await lease('title_note')).toHaveLength(1);
  });

  it('is not overwritten by an automatic title that arrives late', async () => {
    const id = await write('The crane is red.');
    const [job] = await lease('title_note');
    await ok(rename(lucia, id, 'Given'));
    await complete(job!.id, { title: 'A model title' });
    expect(await shown(id)).toEqual({ title: 'Given', title_is_auto: false });
  });

  it('is what search finds, and the old one is not', async () => {
    const id = await write('Nothing to see.', { title: 'Zebrawood' });
    expect(await found('zebrawood')).toBe(1);
    await ok(rename(lucia, id, 'Ironbark'));
    expect(await found('zebrawood')).toBe(0);
    expect(await found('ironbark')).toBe(1);
    expect(await found('nothing to see')).toBe(1);

    // A model title hidden behind a given name is not the note's name either.
    await sql(
      `UPDATE evidence SET auto_title = 'Quillback', auto_title_source = 'model' WHERE id = $1`,
      [id],
    );
    expect(await found('quillback')).toBe(0);
  });

  it('is changed once however often it is sent, and the feed carries no words', async () => {
    const id = await write('Again and again.');
    for (let i = 0; i < 3; i += 1) await ok(rename(lucia, id, 'Sandalwood'));
    expect(
      await sql(
        `SELECT aggregate_id, payload FROM events
          WHERE event_type = 'evidence.renamed' AND aggregate_id = $1`,
        [id],
      ),
    ).toEqual([{ aggregate_id: id, payload: { evidence_id: id } }]);
    const audit = await sql(
      `SELECT detail FROM audit_entries WHERE action = 'evidence.rename' AND resource_id = $1`,
      [id],
    );
    expect(JSON.stringify(audit)).not.toContain('Sandalwood');
  });

  it('is refused when it is too long or holds a control character', async () => {
    const id = await write('Plain.');
    await ok(rename(lucia, id, 'x'.repeat(501)), 400);
    await ok(rename(lucia, id, 'two\nlines'), 400);
    await ok(rename(lucia, id, 'nul\u0000'), 400);
    await ok(rename(lucia, id, 'x'.repeat(500)));
  });

  it('is the one an earlier notification shows', async () => {
    const { id } = await heard('Hello.', 'First name');
    expect(await banners(id)).toEqual(['First name is ready to read']);
    await ok(rename(lucia, id, 'Second name'));
    expect(await banners(id)).toEqual(['Second name is ready to read']);
  });

  it('forgets a model title written before the words were corrected, and asks again', async () => {
    const { id } = await heard('The buoy is green.');
    const [first] = await lease('title_note');
    await complete(first!.id, { title: 'Green buoy' });
    expect(await shown(id)).toEqual({ title: 'Green buoy', title_is_auto: true });

    // Unchanged words: taking a name away brings the model's title back, and asks nothing.
    await ok(rename(lucia, id, 'Given'));
    await ok(rename(lucia, id, null));
    await brainWorker();
    expect(await shown(id)).toEqual({ title: 'Green buoy', title_is_auto: true });
    expect(await lease('title_note')).toHaveLength(0);

    await ok(rename(lucia, id, 'Given'));
    const [line] = await sql<{ id: string }>(
      'SELECT id FROM document_segments WHERE evidence_id = $1',
      [id],
    );
    await ok(
      send(lucia, 'PATCH', `/v1/evidence/${id}/transcript`, {
        client_command_id: randomUUID(),
        segments: [{ id: line!.id, content: 'The buoy is orange.' }],
      }),
    );
    await brainWorker();
    expect(await ok(rename(lucia, id, null))).toEqual({
      title: 'The buoy is orange',
      title_is_auto: true,
    });
    await brainWorker();
    const [again] = await lease('title_note');
    await complete(again!.id, { title: 'Orange buoy' });
    expect(await shown(id)).toEqual({ title: 'Orange buoy', title_is_auto: true });
  });

  it('is never the automatic one in a notification: that is the words of the note', async () => {
    const { id } = await heard('The lamp is out.', 'Lamp');
    await ok(rename(lucia, id, null));
    expect(await banners(id)).toEqual(['Your voice note is ready to read']);
  });
});
