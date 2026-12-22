import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { NoteDeletionPreview } from '@robbie-brain/contracts';
import {
  migrateDown,
  migrateUp,
  objectFilePath,
  OBJECT_LOCK_KEY_SQL,
  withTenantTransaction,
} from '@robbie-brain/db';
import { linkEntities } from '../../services/brain-api/src/modules/cognition/application/handlers.js';
import { audioTranscribeHandler } from '../../services/brain-worker/src/handlers/audio-transcribe.js';
import { captureIndexHandler } from '../../services/brain-worker/src/handlers/capture-index.js';
import { objectRemoveHandler } from '../../services/brain-worker/src/handlers/object-remove.js';
import { transcriptExtractHandler } from '../../services/brain-worker/src/handlers/transcript-extract.js';
import { transcriptReembedHandler } from '../../services/brain-worker/src/handlers/transcript-reembed.js';
import { transcriptRereadHandler } from '../../services/brain-worker/src/handlers/transcript-reread.js';
import { leaseJobs, runJob, type JobHandler } from '../../services/brain-worker/src/queue.js';
import { startTestDatabase, type TestDatabase } from '../helpers/database.js';
import { as, createHousehold, type Household, type Person } from '../helpers/household.js';
import { productionApp, sender, type Send } from '../helpers/production-app.js';

/**
 * ADR 0031 — deleting a note for good, over HTTP with the real worker roles.
 */

/** One invented word, in everything a note says. Nothing else in the database contains it. */
const MARK = 'xqzanfora';

const HANDLERS: Record<string, JobHandler> = {
  'capture.index': captureIndexHandler,
  'audio.transcribe': audioTranscribeHandler,
  'transcript.reembed': transcriptReembedHandler,
  'transcript.extract': transcriptExtractHandler,
  'transcript.reread': transcriptRereadHandler,
  'object.remove': objectRemoveHandler,
};
const CAPABILITIES = ['transcribe', 'embed', 'title_note', 'extract_claims', 'extract_entities'];

let db: TestDatabase;
let app: FastifyInstance;
let home: Household;
let send: Send;
let worker: { token: string };
let workerId: string;
let ines: Person;
let lucia: Person;
let mariana: Person;
let space: string;
let storeRoot: string;

const sql = async <T extends Record<string, unknown>>(text: string, values: unknown[] = []) =>
  (await db.migratorPool.query<T>(text, values)).rows;
const count = async (from: string, values: unknown[] = []) =>
  Number((await sql<{ n: string }>(`SELECT count(*) AS n FROM ${from}`, values))[0]!.n);

async function ok(response: ReturnType<Send>, status = 200) {
  const done = await response;
  expect(done.statusCode, done.body).toBe(status);
  return done.body ? done.json() : undefined;
}

/** Everything brain-worker has queued, run as `robbie_worker`, until nothing is due. */
async function brainWorker() {
  for (;;) {
    const jobs = await leaseJobs(db.workerPool, Object.keys(HANDLERS), {
      workerId: 'test',
      batchSize: 20,
    });
    if (jobs.length === 0) break;
    for (const job of jobs) await runJob(db.workerPool, job, HANDLERS[job.jobType]!, () => {});
  }
  expect(await sql(`SELECT last_error FROM outbox_jobs WHERE last_error IS NOT NULL`)).toEqual([]);
}

interface Leased {
  id: string;
  job_type: string;
  payload: {
    evidence_id?: string;
    segments?: { segment_id: string; text: string }[];
  };
}

async function lease(capabilities = CAPABILITIES): Promise<Leased[]> {
  const response = await ok(
    send(worker, 'POST', '/v1/workers/jobs/lease', {
      worker_id: workerId,
      capabilities,
      max_jobs: 10,
    }),
  );
  return response.jobs;
}

const complete = (job: Leased, output: object) =>
  send(worker, 'POST', `/v1/workers/jobs/${job.id}/complete`, {
    model_id: 'test-model',
    prompt_version: 'test',
    output,
  });

const transcript = (lines: string[]) => ({
  language: 'en',
  language_confidence: 0.9,
  duration_seconds: 4,
  speaker_count: 0,
  text: lines.join(' '),
  segments: lines.map((text, i) => ({ start: i, end: i + 1, text })),
});

const vectors = (job: Leased) => ({
  embeddings: job.payload.segments!.map((s) => ({
    segment_id: s.segment_id,
    vector: Array.from({ length: 384 }, () => 0.1),
  })),
});

interface Said {
  statement: string;
  quote: string;
}

const claimsOf = (job: Leased, said: Said[], entities: { name: string; kind: string }[] = []) => ({
  claims: said.map((claim) => ({ ...claim, segment_id: job.payload.segments![0]!.segment_id })),
  entities,
});

/** Answers every model job there is, the way a worker would. */
async function models(say: {
  transcript?: string[];
  title?: string;
  claims?: Said[];
  entities?: { name: string; kind: string }[];
}) {
  for (let round = 0; round < 8; round += 1) {
    await brainWorker();
    const jobs = await lease();
    if (jobs.length === 0) return;
    for (const job of jobs) {
      const output =
        job.job_type === 'transcribe'
          ? transcript(say.transcript ?? ['nothing'])
          : job.job_type === 'embed'
            ? vectors(job)
            : job.job_type === 'title_note'
              ? { title: say.title ?? 'A title' }
              : job.job_type === 'extract_claims'
                ? claimsOf(job, say.claims ?? [], say.entities)
                : { entities: [] };
      await ok(complete(job, output));
    }
  }
}

/** A recording sent the way a phone sends it. */
async function record(
  who: Person,
  bytes = Buffer.from(`audio ${MARK} ${randomUUID()}`),
  extra: object = {},
  spaceId = space,
) {
  const upload = await ok(
    send(who, 'POST', '/v1/uploads', {
      space_id: spaceId,
      kind: 'audio',
      media_type: 'audio/webm',
      byte_size: bytes.length,
      content_hash: createHash('sha256').update(bytes).digest('hex'),
      ...extra,
    }),
    201,
  );
  const done = await ok(send(who, 'PATCH', `/v1/uploads/${upload.upload_id}?offset=0`, bytes));
  return { id: done.evidence_id as string, uploadId: upload.upload_id as string, bytes };
}

async function write(who: Person, text: string, extra: object = {}) {
  const body = {
    client_command_id: randomUUID(),
    device_id: '00000000-0000-4000-8000-000000000000',
    space_id: space,
    kind: 'text',
    text,
    ...extra,
  };
  const response = await send(who, 'POST', '/v1/captures', body);
  expect(response.statusCode, response.body).toBeLessThan(300);
  return { id: response.json().evidence_id as string, body };
}

const preview = (who: Person | null, id: string) => send(who, 'GET', `/v1/evidence/${id}/deletion`);
const remove = (who: Person | null, id: string) => send(who, 'DELETE', `/v1/evidence/${id}`);

/** The preview, the deletion, and that they agree. */
async function deleted(who: Person, id: string) {
  const before = (await ok(preview(who, id))) as NoteDeletionPreview;
  expect(before.can_delete).toBe(true);
  const after = await ok(remove(who, id));
  expect(after).toEqual({
    claims_deleted: before.claims_deleted,
    claims_flagged: before.claims_flagged,
  });
  return before;
}

const propose = async (who: Person, body: object) =>
  (
    await ok(
      send(who, 'POST', '/v1/claims/proposals', {
        client_command_id: randomUUID(),
        space_id: space,
        ...body,
      }),
      201,
    )
  ).claim_id as string;
const accept = (who: Person, id: string, body: object = {}) =>
  send(who, 'POST', `/v1/claims/${id}/accept`, { client_command_id: randomUUID(), ...body });
const claim = async (id: string) =>
  (
    await sql<{ needs_review_reason: string | null; review_state: string }>(
      'SELECT needs_review_reason, review_state FROM claims WHERE id = $1',
      [id],
    )
  )[0];

async function mission(who: Person, title: string) {
  const created = await ok(
    send(who, 'POST', '/v1/missions', {
      client_command_id: randomUUID(),
      space_id: space,
      title,
      objective: 'Get it done',
    }),
    201,
  );
  return created.mission_id as string;
}
const link = (who: Person, missionId: string, evidenceId: string) =>
  ok(
    send(who, 'POST', `/v1/missions/${missionId}/notes`, {
      client_command_id: randomUUID(),
      evidence_id: evidenceId,
    }),
  );

const addMember = (who: Person, role: string) =>
  sql(`INSERT INTO space_memberships (space_id, user_id, role) VALUES ($1, $2, $3)`, [
    space,
    who.userId,
    role,
  ]);

/** Every table and column of the schema that could hold a word, and where the marker is. */
async function sweep(): Promise<string[]> {
  const columns = await sql<{ t: string; c: string }>(
    `SELECT c.table_name AS t, c.column_name AS c
       FROM information_schema.columns c
       JOIN information_schema.tables t
         ON t.table_schema = c.table_schema AND t.table_name = c.table_name
      WHERE c.table_schema = 'public' AND t.table_type = 'BASE TABLE'
        AND c.data_type IN ('text', 'character varying', 'character', 'json', 'jsonb', 'ARRAY',
                            'tsvector', 'USER-DEFINED')`,
  );
  expect(columns.length).toBeGreaterThan(100);
  const found: string[] = [];
  for (const { t, c } of columns) {
    if ((await count(`"${t}" WHERE "${c}"::text ILIKE $1`, [`%${MARK}%`])) > 0) {
      found.push(`${t}.${c}`);
    }
  }
  return found.sort();
}

async function filesWith(needle: string): Promise<string[]> {
  const entries = await readdir(storeRoot, { recursive: true, withFileTypes: true });
  const found: string[] = [];
  for (const entry of entries.filter((e) => e.isFile())) {
    const path = join(entry.parentPath, entry.name);
    if ((await readFile(path)).includes(needle)) found.push(path);
  }
  return found;
}

const envBefore = { ...process.env };

beforeAll(async () => {
  storeRoot = mkdtempSync(join(tmpdir(), 'robbie-deletion-'));
  process.env.ROBBIE_EXTRACTION_ENABLED = '1';
  process.env.ROBBIE_MODEL_TITLES_ENABLED = '1';
  process.env.ROBBIE_OBJECT_STORE_ROOT = storeRoot;
  db = await startTestDatabase();
  home = await createHousehold(db);
  ({ ines, lucia, mariana } = home);
  app = (await productionApp(db, { objectStoreRoot: storeRoot })).app;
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
    capabilities: CAPABILITIES,
  });
  workerId = registered.json().worker_id;
}, 240_000);

afterAll(async () => {
  process.env = envBefore;
  await app?.close();
  await db?.stop();
});

beforeEach(async () => {
  const created = await ok(
    send(lucia, 'POST', '/v1/spaces', { name: 'Porto', kind: 'project' }),
    201,
  );
  space = created.id;
});
afterEach(async () => {
  await sql(`UPDATE ai_jobs SET status = 'cancelled' WHERE status IN ('pending','leased')`);
  await sql(`UPDATE outbox_jobs SET status = 'succeeded' WHERE status IN ('pending','leased')`);
});

describe('nothing of a deleted note stays anywhere', () => {
  it('is gone from every table and from the store', async () => {
    const spoken = `The ${MARK} wings of Halcyon are printing`;
    const fixed = `The ${MARK} tail of Halcyon is printing`;
    const voice = await record(lucia, undefined, { title: `Wings ${MARK}` });
    await models({
      transcript: [spoken],
      title: `Printing ${MARK}`,
      claims: [{ statement: `The wings ${MARK} are printing.`, quote: spoken }],
      entities: [{ name: MARK, kind: 'project' }],
    });
    const [line] = await sql<{ id: string }>(
      'SELECT id FROM document_segments WHERE evidence_id = $1',
      [voice.id],
    );
    await ok(
      send(lucia, 'PATCH', `/v1/evidence/${voice.id}/transcript`, {
        client_command_id: randomUUID(),
        segments: [{ id: line!.id, content: fixed, speaker: `Ines ${MARK}` }],
      }),
    );
    await sql(`UPDATE evidence SET reading_requested_at = NULL WHERE id = $1`, [voice.id]);
    await models({
      claims: [{ statement: `The tail ${MARK} is printing.`, quote: fixed }],
      entities: [{ name: MARK, kind: 'project' }],
    });

    const written = await write(lucia, `# Plan ${MARK}\n\nBuy the ${MARK} cutter tomorrow.`, {
      title: `Cutter ${MARK}`,
      metadata: { path: `notes/${MARK}.md` },
    });
    await models({});

    const plain = await write(lucia, `${MARK} ferry leaves at noon.`);
    await models({ title: `Ferry ${MARK}` });
    const [entity] = await sql<{ id: string }>('SELECT id FROM entities WHERE space_id = $1', [
      space,
    ]);
    await ok(
      send(lucia, 'POST', `/v1/entities/${entity!.id}/names`, {
        client_command_id: randomUUID(),
        space_id: space,
        name: `${MARK} craft`,
      }),
    );

    // Renamed twice: the name given while sending, the one after it and the last must all go.
    for (const title of [`Rotor ${MARK}`, `Propeller ${MARK}`]) {
      await ok(send(lucia, 'PATCH', `/v1/evidence/${voice.id}`, { title }));
    }
    await ok(send(lucia, 'PATCH', `/v1/evidence/${written.id}`, { title: null }));

    const missionId = await mission(lucia, 'Build the wings');
    await link(lucia, missionId, voice.id);
    await link(lucia, missionId, written.id);
    const extracted = await sql<{ id: string }>(
      `SELECT id FROM claims WHERE space_id = $1 AND review_state = 'proposed'`,
      [space],
    );
    expect(extracted.length).toBeGreaterThan(0);
    for (const { id } of extracted) await ok(accept(lucia, id));
    const pack = await ok(
      send(lucia, 'POST', '/v1/context/compile', {
        mission_id: missionId,
        space_ids: [space],
        consumer: { type: 'human' },
      }),
    );
    expect(JSON.stringify(pack)).toContain(MARK);
    await ok(
      send(lucia, 'POST', `/v1/claims/${extracted[0]!.id}/retract`, {
        client_command_id: randomUUID(),
        reason: `No longer ${MARK}`,
      }),
    );

    expect(await sweep()).toEqual(
      expect.arrayContaining([
        'ai_jobs.payload',
        'claim_support.excerpt',
        'claims.statement',
        'claims.retraction_reason',
        'commands.payload',
        'context_compilations.content',
        'document_segments.content',
        'document_segments.original_content',
        'document_segments.search_vector',
        'entities.canonical_name',
        'evidence.auto_title',
        'evidence.metadata',
        'evidence.title',
        'events.payload',
        'evidence_versions.text_content',
        'notifications.title',
        'upload_sessions.title',
      ]),
    );
    expect(await filesWith(MARK)).toHaveLength(1);

    const first = await deleted(lucia, voice.id);
    expect(first.missions).toBe(1);
    await deleted(lucia, written.id);
    await deleted(lucia, plain.id);
    await brainWorker();

    expect(await sweep()).toEqual([]);
    expect(await filesWith(MARK)).toEqual([]);
    for (const table of [
      'claims',
      'entities',
      'segment_embeddings',
      'objects',
      'mission_evidence',
    ]) {
      expect(await count(`${table} WHERE space_id = $1`, [space]), table).toBe(0);
    }
    await ok(send(lucia, 'GET', `/v1/missions/${missionId}?space_ids=${space}`));
    await ok(send(lucia, 'GET', `/v1/notes/${voice.id}`), 404);

    // Who and when, by id; and the change feed says which note.
    expect(
      await sql(
        `SELECT actor_id, detail::text AS detail FROM audit_entries
          WHERE action = 'evidence.delete' AND resource_id = $1`,
        [voice.id],
      ),
    ).toEqual([{ actor_id: lucia.userId, detail: '{}' }]);
    expect(
      await sql(
        `SELECT aggregate_type, aggregate_id FROM events
          WHERE event_type = 'evidence.deleted' AND aggregate_id = $1`,
        [voice.id],
      ),
    ).toEqual([{ aggregate_type: 'evidence', aggregate_id: voice.id }]);
  });
});

describe('what a claim rested on', () => {
  const cite = (evidenceId: string) => [{ evidence_id: evidenceId }];
  /** A claim as a model leaves it: nobody's own word. */
  async function modelClaim(noteId: string, statement: string, extra: object = {}) {
    const id = await propose(lucia, { statement, support: cite(noteId), ...extra });
    await sql(`UPDATE claims SET source_type = 'model' WHERE id = $1`, [id]);
    return id;
  }
  const restsOn = (dependent: string, on: string) =>
    sql(
      `INSERT INTO claim_dependencies (organization_id, space_id, dependent_claim_id,
                                       depends_on_claim_id)
       VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`,
      [home.organizationId, space, dependent, on],
    );

  it('erases the sole-source claim and keeps the others, marked', async () => {
    const note = await write(lucia, 'The hinge is brass.');
    const other = await write(lucia, 'The hinge came in brass.');
    const sole = await modelClaim(note.id, 'The hinge is brass.');
    const vouched = await modelClaim(note.id, 'The hinge was ordered.');
    await ok(accept(lucia, vouched, { user_assertion: true }));
    const both = await modelClaim(note.id, 'The hinge is metal.');
    await sql(
      `INSERT INTO claim_support (organization_id, space_id, claim_id, evidence_id)
       VALUES ($1, $2, $3, $4)`,
      [home.organizationId, space, both, other.id],
    );
    const typed = await propose(lucia, { statement: 'I chose it.', support: cite(note.id) });
    const derived = await propose(lucia, { statement: 'It will not rust.' });
    const further = await propose(lucia, { statement: 'No paint.' });
    await restsOn(derived, sole);
    await restsOn(further, derived);
    await ok(
      send(lucia, 'POST', '/v1/decisions', {
        client_command_id: randomUUID(),
        space_id: space,
        title: 'Use brass',
        statement: 'We use the brass hinge.',
      }),
      201,
    );

    const counts = await deleted(lucia, note.id);
    expect(counts.claims_deleted).toBe(1);
    expect(counts.claims_flagged).toBe(5);
    expect(await claim(sole)).toBeUndefined();
    for (const id of [vouched, both, typed]) {
      expect((await claim(id))!.needs_review_reason).toBe('One of its sources was deleted.');
    }
    for (const id of [derived, further]) {
      expect((await claim(id))!.needs_review_reason).toBe(
        'A claim this one depends on was deleted with its source.',
      );
    }
    expect(await count('claim_support WHERE claim_id = $1', [both])).toBe(1);
    expect(await count('claim_support WHERE claim_id = $1', [vouched])).toBe(0);
    // A decision somebody wrote down is theirs, not the note's.
    expect(await count("decisions WHERE space_id = $1 AND title = 'Use brass'", [space])).toBe(1);
  });

  it('keeps an entity something else still names', async () => {
    const note = await write(lucia, 'Halcyon and Porto.');
    const other = await write(lucia, 'Porto again.');
    const gone = await modelClaim(note.id, 'Halcyon is in Porto.');
    const stays = await propose(lucia, { statement: 'Porto is near.', support: cite(other.id) });
    const scope = { organizationId: home.organizationId, spaceId: space, actorId: lucia.userId };
    await as(db.appPool, home.organizationId, lucia.userId, [space], async (client) => {
      await linkEntities(client, scope, gone, [
        { name: 'Halcyon', kind: 'project' },
        { name: 'Porto', kind: 'place' },
      ]);
      await linkEntities(client, scope, stays, [{ name: 'Porto', kind: 'place' }]);
    });
    await deleted(lucia, note.id);
    expect(await sql('SELECT canonical_name FROM entities WHERE space_id = $1', [space])).toEqual([
      { canonical_name: 'Porto' },
    ]);
  });

  it('keeps a claim accepted on a word while the note is being deleted', async () => {
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const note = await write(lucia, `The door is open, take ${attempt}.`);
      const id = await modelClaim(note.id, `The door is open (${attempt}).`);
      const [accepted, removed] = await Promise.all([
        accept(lucia, id, { user_assertion: true }),
        remove(lucia, note.id),
      ]);
      expect(removed.statusCode, removed.body).toBe(200);
      const left = await claim(id);
      if (accepted.statusCode === 200) {
        expect(left!.review_state).toBe('accepted');
        expect(removed.json().claims_deleted).toBe(0);
      } else {
        expect(accepted.statusCode, accepted.body).toBe(404);
        expect(left).toBeUndefined();
      }
    }
  });
});

describe('support held through a segment or an observation', () => {
  const observed = async (noteId: string | null, content: string, segmentOf?: string) =>
    (
      await sql<{ id: string }>(
        `INSERT INTO observations (organization_id, space_id, evidence_id, segment_id, content)
         VALUES ($1, $2, $3,
                 (SELECT id FROM document_segments WHERE evidence_id = $4 LIMIT 1), $5)
         RETURNING id`,
        [home.organizationId, space, noteId, segmentOf ?? null, content],
      )
    )[0]!.id;
  const rests = (claimId: string, column: string, id: string) =>
    sql(
      `INSERT INTO claim_support (organization_id, space_id, claim_id, ${column})
       VALUES ($1, $2, $3, $4)`,
      [home.organizationId, space, claimId, id],
    );
  const byModel = async (statement: string) => {
    const id = await propose(lucia, { statement });
    await sql(`UPDATE claims SET source_type = 'model' WHERE id = $1`, [id]);
    return id;
  };

  it('counts an observation of another note as another source', async () => {
    const note = await write(lucia, 'The mast is oak.');
    const other = await write(lucia, 'I saw the oak mast.');
    await models({});
    const kept = await byModel('The mast is oak.');
    await rests(kept, 'evidence_id', note.id);
    await rests(kept, 'observation_id', await observed(other.id, 'An oak mast.'));
    // Another live note reached only through one of its segments.
    const alsoKept = await byModel('The mast is tall.');
    await rests(alsoKept, 'evidence_id', note.id);
    await rests(alsoKept, 'observation_id', await observed(null, 'Tall.', other.id));
    // Observations of the deleted note alone, and no evidence id of their own.
    const gone = await byModel(`The mast is ${MARK}.`);
    await rests(gone, 'observation_id', await observed(note.id, `${MARK} seen.`));
    const alsoGone = await byModel(`The mast was ${MARK}.`);
    await rests(alsoGone, 'observation_id', await observed(null, `${MARK} again.`, note.id));

    const counts = await deleted(lucia, note.id);
    expect(counts).toMatchObject({ claims_deleted: 2, claims_flagged: 2 });
    for (const id of [kept, alsoKept]) {
      expect((await claim(id))!.needs_review_reason).toBe('One of its sources was deleted.');
      expect(await count('claim_support WHERE claim_id = $1', [id])).toBe(1);
    }
    expect(await claim(gone)).toBeUndefined();
    expect(await claim(alsoGone)).toBeUndefined();
    expect(await sweep()).toEqual([]);
  });
});

describe('a row of support that names two notes', () => {
  it('loses the deleted one and its excerpt, and keeps the other', async () => {
    const note = await write(lucia, `The keel is ${MARK}.`);
    const other = await write(lucia, 'I saw the keel.');
    await models({});
    const lineOf = async (noteId: string) =>
      (
        await sql<{ id: string }>('SELECT id FROM document_segments WHERE evidence_id = $1', [
          noteId,
        ])
      )[0]!.id;
    const observed = async (noteId: string) =>
      (
        await sql<{ id: string }>(
          `INSERT INTO observations (organization_id, space_id, evidence_id, content)
           VALUES ($1, $2, $3, 'Seen.') RETURNING id`,
          [home.organizationId, space, noteId],
        )
      )[0]!.id;
    const [ofNote, ofOther] = [await observed(note.id), await observed(other.id)];
    const [noteLine, otherLine] = [await lineOf(note.id), await lineOf(other.id)];

    const rows = [
      { evidence: other.id, segment: null, observation: ofNote },
      { evidence: other.id, segment: otherLine, observation: ofNote },
      { evidence: note.id, segment: null, observation: ofOther },
      { evidence: note.id, segment: noteLine, observation: ofOther },
    ];
    const claims: string[] = [];
    for (const [i, row] of rows.entries()) {
      const id = await propose(lucia, { statement: `The keel holds, ${i}.` });
      await sql(`UPDATE claims SET source_type = 'model' WHERE id = $1`, [id]);
      await sql(
        `INSERT INTO claim_support (organization_id, space_id, claim_id, evidence_id, segment_id,
                                    observation_id, excerpt)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          home.organizationId,
          space,
          id,
          row.evidence,
          row.segment,
          row.observation,
          `keel is ${MARK}`,
        ],
      );
      claims.push(id);
    }

    const counts = await deleted(lucia, note.id);
    expect(counts).toMatchObject({ claims_deleted: 0, claims_flagged: 4 });
    const left = await Promise.all(
      claims.map(async (id) => {
        expect((await claim(id))!.needs_review_reason).toBe('One of its sources was deleted.');
        return sql(
          `SELECT evidence_id AS evidence, segment_id AS segment, observation_id AS observation,
                  excerpt
             FROM claim_support WHERE claim_id = $1`,
          [id],
        );
      }),
    );
    expect(left).toEqual(
      [
        { evidence: other.id, segment: null, observation: null },
        { evidence: other.id, segment: otherLine, observation: null },
        { evidence: null, segment: null, observation: ofOther },
        { evidence: null, segment: null, observation: ofOther },
      ].map((row) => [{ ...row, excerpt: null }]),
    );
    expect(await sweep()).toEqual([]);
  });
});

describe('a queue outcome recorded after the job was closed', () => {
  const failing: JobHandler = () => Promise.reject(new Error(`could not read ${MARK}`));
  const state = async (id: string) =>
    (
      await sql<{ status: string; last_error: string | null }>(
        'SELECT status, last_error FROM outbox_jobs WHERE id = $1',
        [id],
      )
    )[0];
  async function leased() {
    const note = await write(lucia, 'The anchor is down.');
    const jobs = await leaseJobs(db.workerPool, ['capture.index'], { workerId: 'test' });
    expect(jobs).toHaveLength(1);
    return { note, job: jobs[0]! };
  }

  it.each([
    ['a failure to retry', failing, 5],
    ['a dead letter', failing, 1],
    ['a success', (() => Promise.resolve()) as JobHandler, 5],
  ])('changes nothing: %s', async (_, handler, maxAttempts) => {
    const { note, job } = await leased();
    await deleted(lucia, note.id);
    await sql(`UPDATE outbox_jobs SET updated_at = now() - interval '1 day' WHERE id = $1`, [
      job.id,
    ]);
    const before = await sql('SELECT * FROM outbox_jobs WHERE id = $1', [job.id]);
    await runJob(db.workerPool, { ...job, maxAttempts }, handler, () => {});
    expect(await sql('SELECT * FROM outbox_jobs WHERE id = $1', [job.id])).toEqual(before);
    expect(await sweep()).toEqual([]);
  });

  it('nor does one from a lease that passed to another attempt', async () => {
    const { job } = await leased();
    await sql('UPDATE outbox_jobs SET attempts = attempts + 1 WHERE id = $1', [job.id]);
    await runJob(db.workerPool, job, failing, () => {});
    expect(await state(job.id)).toEqual({ status: 'leased', last_error: null });
  });
});

describe('a writer that read the note before it was deleted', () => {
  const GATE = 4242;
  const waiting = () => count(`pg_locks WHERE locktype = 'advisory' AND NOT granted`);

  /**
   * Stops `writer` just as it inserts into `table`, its reading done, and deletes the note
   * meanwhile. Whichever way the two go, nothing of the note may be left.
   */
  async function meanwhile(table: string, noteId: string, writer: () => PromiseLike<unknown>) {
    await sql(`CREATE OR REPLACE FUNCTION test_pause() RETURNS trigger LANGUAGE plpgsql AS
                 $$ BEGIN PERFORM pg_advisory_xact_lock_shared(${GATE}); RETURN NEW; END $$`);
    await sql(`CREATE TRIGGER test_pause BEFORE INSERT ON ${table}
                 FOR EACH ROW EXECUTE FUNCTION test_pause()`);
    const gate = await db.migratorPool.connect();
    let written: Promise<unknown>;
    let removed: ReturnType<typeof remove>;
    try {
      await gate.query('BEGIN');
      await gate.query(`SELECT pg_advisory_xact_lock(${GATE})`);
      written = Promise.resolve(writer());
      await expect.poll(waiting).toBe(1);
      let done = false;
      removed = Promise.resolve(remove(lucia, noteId)).finally(() => (done = true)) as never;
      await expect.poll(async () => done || (await waiting()) > 1).toBe(true);
    } finally {
      await gate.query('COMMIT');
      gate.release();
    }
    await written!;
    const response = await removed!;
    expect(response.statusCode, response.body).toBe(200);
    await sql(`DROP TRIGGER test_pause ON ${table}`);
    expect(await sweep()).toEqual([]);
  }

  afterEach(() => sql(`DROP FUNCTION IF EXISTS test_pause() CASCADE`));

  const cited = async () => {
    const note = await write(lucia, `The ${MARK} buoy is green.`, { title: `Buoy ${MARK}` });
    await models({});
    const id = await propose(lucia, {
      statement: `The buoy ${MARK} is green.`,
      support: [{ evidence_id: note.id }],
    });
    await sql(`UPDATE claims SET source_type = 'model' WHERE id = $1`, [id]);
    return { note, id };
  };

  it('but not a search, which cannot write and is not waited for', async () => {
    const note = await write(lucia, 'The lamp is on.');
    const reader = {
      userId: lucia.userId,
      organizationId: home.organizationId,
      spaceIds: [space],
      readOnly: true,
    };
    await withTenantTransaction(db.appPool, reader, async (client) => {
      await client.query('SELECT 1 FROM evidence');
      await ok(remove(lucia, note.id));
    });
    await expect(
      withTenantTransaction(db.appPool, reader, (client) =>
        client.query('UPDATE evidence SET title = title'),
      ),
    ).rejects.toMatchObject({ code: '25006' });
  });

  it('compiling a context pack', async () => {
    const { note, id } = await cited();
    await ok(accept(lucia, id));
    const missionId = await mission(lucia, 'Paint the buoy');
    await link(lucia, missionId, note.id);
    await meanwhile('context_compilations', note.id, () =>
      ok(
        send(lucia, 'POST', '/v1/context/compile', {
          mission_id: missionId,
          space_ids: [space],
          consumer: { type: 'human' },
        }),
      ),
    );
  });

  it('saying a transcript is ready', async () => {
    const note = await record(lucia, undefined, { title: `Buoy ${MARK}` });
    await brainWorker();
    const [job] = await lease(['transcribe']);
    await meanwhile('notifications', note.id, () => ok(complete(job!, transcript(['Green.']))));
  });

  it('saying a transcription failed', async () => {
    const note = await record(lucia, undefined, { title: `Buoy ${MARK}` });
    await brainWorker();
    const [job] = await lease(['transcribe']);
    await meanwhile('notifications', note.id, () =>
      ok(
        send(worker, 'POST', `/v1/workers/jobs/${job!.id}/fail`, {
          error_code: 'boom',
          message: `unreadable ${MARK}`,
          retryable: false,
        }),
        204,
      ),
    );
  });

  it('capturing the same text again', async () => {
    const note = await write(lucia, `The ${MARK} bell rang.`);
    await meanwhile('commands', note.id, () => write(lucia, `The ${MARK} bell rang.`));
  });

  it('retracting a claim of the note with a reason', async () => {
    const { note, id } = await cited();
    await meanwhile('commands', note.id, () =>
      send(lucia, 'POST', `/v1/claims/${id}/retract`, {
        client_command_id: randomUUID(),
        reason: `Not ${MARK}`,
      }),
    );
  });

  it('proposing a claim that cites the note', async () => {
    const note = await write(lucia, 'The bell rang.');
    await meanwhile('commands', note.id, () =>
      send(lucia, 'POST', '/v1/claims/proposals', {
        client_command_id: randomUUID(),
        space_id: space,
        statement: 'It rang.',
        support: [{ evidence_id: note.id, excerpt: MARK }],
      }),
    );
  });
});

describe('two notes with the same recording', () => {
  it('keeps the file until the last one goes', async () => {
    const bytes = Buffer.from(`identical ${randomUUID()}`);
    const other = await ok(
      send(lucia, 'POST', '/v1/spaces', { name: 'Halcyon', kind: 'project' }),
      201,
    );
    const first = await record(lucia, bytes);
    const second = await record(lucia, bytes, {}, other.id);
    expect(second.id).not.toBe(first.id);
    await deleted(lucia, first.id);
    await brainWorker();
    expect(await filesWith(bytes.toString())).toHaveLength(1);
    await deleted(lucia, second.id);
    await brainWorker();
    expect(await filesWith(bytes.toString())).toEqual([]);
  });

  it('keeps trying to remove the file while the store is not configured', async () => {
    const note = await record(lucia);
    await deleted(lucia, note.id);
    delete process.env.ROBBIE_OBJECT_STORE_ROOT;
    try {
      const jobs = await leaseJobs(db.workerPool, ['object.remove'], { workerId: 'test' });
      expect(jobs).toHaveLength(1);
      await sql('UPDATE outbox_jobs SET attempts = 500 WHERE id = $1', [jobs[0]!.id]);
      await runJob(db.workerPool, { ...jobs[0]!, attempts: 500 }, objectRemoveHandler, () => {});
      expect(await sql(`SELECT status FROM outbox_jobs WHERE id = $1`, [jobs[0]!.id])).toEqual([
        { status: 'pending' },
      ]);
    } finally {
      process.env.ROBBIE_OBJECT_STORE_ROOT = storeRoot;
    }
    await sql(
      `UPDATE outbox_jobs SET run_after = now(), last_error = NULL WHERE job_type = 'object.remove'`,
    );
    await brainWorker();
    expect(await filesWith(note.bytes.toString())).toEqual([]);
  });
});

describe('who may delete', () => {
  it('is the author while they can write, or an owner of the space', async () => {
    // Lucia owns the space; Mariana writes in it; Ines runs the installation and is not in it.
    await addMember(mariana, 'editor');
    const hers = await write(mariana, 'Mariana wrote this.');
    const second = await write(mariana, 'Mariana wrote this too.');
    const luciaOwn = await write(lucia, 'Lucia wrote this.');

    expect((await ok(preview(mariana, luciaOwn.id))).can_delete).toBe(false);
    await ok(remove(mariana, luciaOwn.id), 403);

    await ok(preview(ines, hers.id), 404);
    await ok(remove(ines, hers.id), 404);

    await sql(`UPDATE space_memberships SET role = 'reader' WHERE space_id = $1 AND user_id = $2`, [
      space,
      mariana.userId,
    ]);
    expect((await ok(preview(mariana, hers.id))).can_delete).toBe(false);
    await ok(remove(mariana, hers.id), 403);
    await deleted(lucia, hers.id);

    await sql(`DELETE FROM space_memberships WHERE space_id = $1 AND user_id = $2`, [
      space,
      mariana.userId,
    ]);
    await ok(preview(mariana, second.id), 404);
    await ok(remove(mariana, second.id), 404);
    await ok(remove(null, second.id), 401);
    expect(await count('evidence WHERE space_id = $1', [space])).toBe(2);
  });

  it('includes their own phone, and no agent', async () => {
    const pairing = await ok(
      send(lucia, 'POST', '/v1/devices/enrollments', { device_name: 'phone' }),
      201,
    );
    const keys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const enrolled = await ok(
      send(null, 'POST', '/v1/devices/enroll', {
        code: pairing.code,
        name: 'phone',
        platform: 'mobile',
        key_algorithm: 'ecdsa-p256',
        public_key: keys.publicKey.export({ format: 'der', type: 'spki' }).toString('base64'),
      }),
      201,
    );
    const challenge = await ok(
      send(null, 'POST', '/v1/devices/challenges', { device_id: enrolled.device_id }),
      201,
    );
    const token = await ok(
      send(null, 'POST', '/v1/devices/tokens', {
        device_id: enrolled.device_id,
        nonce: challenge.nonce,
        signature: sign('sha256', Buffer.from(challenge.nonce), {
          key: keys.privateKey,
          dsaEncoding: 'der',
        }).toString('base64'),
      }),
      201,
    );
    const phone = { ...lucia, token: token.access_token as string };
    const note = await write(phone, 'Said to the phone.');

    const agent = await ok(
      send(lucia, 'POST', '/v1/agents', {
        name: 'Planner',
        spaces: [{ space_id: space, permission: 'write' }],
      }),
      201,
    );
    const bot = { ...lucia, token: agent.token as string };
    await ok(preview(bot, note.id), 403);
    await ok(remove(bot, note.id), 403);
    expect(await count('evidence WHERE id = $1', [note.id])).toBe(1);

    await deleted(phone, note.id);
  });
});

describe('work that finishes after the note is gone', () => {
  it('cannot bring a transcript back', async () => {
    const note = await record(lucia);
    await brainWorker();
    const [job] = await lease(['transcribe']);
    await deleted(lucia, note.id);

    await ok(complete(job!, transcript([`said ${MARK}`])), 404);
    await ok(
      send(worker, 'POST', `/v1/workers/jobs/${job!.id}/fail`, {
        error_code: 'boom',
        message: `could not read ${MARK}`,
      }),
      404,
    );
    await brainWorker();
    expect(await sweep()).toEqual([]);
  });

  it('cannot bring claims, vectors or a title back', async () => {
    const note = await write(lucia, `The ${MARK} is here.`);
    await brainWorker();
    const jobs = await lease();
    expect(jobs.map((j) => j.job_type).sort()).toEqual(['embed', 'extract_claims', 'title_note']);
    await deleted(lucia, note.id);
    for (const job of jobs) {
      const output =
        job.job_type === 'embed'
          ? vectors(job)
          : job.job_type === 'title_note'
            ? { title: `Late ${MARK}` }
            : claimsOf(job, [{ statement: `Late ${MARK}.`, quote: `The ${MARK} is here.` }]);
      await ok(complete(job, output), 404);
    }
    await brainWorker();
    expect(await sweep()).toEqual([]);
    expect(await count('claims WHERE space_id = $1', [space])).toBe(0);
  });
});

describe('work shared with other notes', () => {
  it('keeps the other claims of a batch, and hands a held batch out again', async () => {
    const note = await write(lucia, 'The ferry is red.');
    const gone = await propose(lucia, {
      statement: `Ferry ${MARK}.`,
      support: [{ evidence_id: note.id }],
    });
    await sql(`UPDATE claims SET source_type = 'model' WHERE id = $1`, [gone]);
    const stays = await propose(lucia, { statement: 'The pier is wet.' });
    const [job] = await sql<{ id: string }>(
      `INSERT INTO ai_jobs (organization_id, space_id, job_type, payload, sensitivity,
                            required_capability, status, lease_until)
       VALUES ($1, $2, 'extract_entities', $3, 'internal', 'extract_entities', 'leased',
               now() + interval '1 hour')
       RETURNING id`,
      [
        home.organizationId,
        space,
        JSON.stringify({
          claims: [
            { claim_id: gone, statement: `Ferry ${MARK}.` },
            { claim_id: stays, statement: 'The pier is wet.' },
          ],
        }),
      ],
    );
    await deleted(lucia, note.id);
    expect(await sql('SELECT status, payload FROM ai_jobs WHERE id = $1', [job!.id])).toEqual([
      {
        status: 'pending',
        payload: { claims: [{ claim_id: stays, statement: 'The pier is wet.' }] },
      },
    ]);
    expect(await sweep()).toEqual([]);
  });

  it('refuses an upload whose file was removed before it was recorded', async () => {
    const bytes = Buffer.from(`racing ${randomUUID()}`);
    const hash = createHash('sha256').update(bytes).digest('hex');
    const upload = await ok(
      send(lucia, 'POST', '/v1/uploads', {
        space_id: space,
        kind: 'audio',
        media_type: 'audio/webm',
        byte_size: bytes.length,
      }),
      201,
    );
    // Stand where the removal stands: holding the object's lock while the upload arrives.
    const removal = await db.migratorPool.connect();
    try {
      await removal.query('BEGIN');
      await removal.query(`SELECT pg_advisory_xact_lock(${OBJECT_LOCK_KEY_SQL})`, [hash]);
      const last = send(lucia, 'PATCH', `/v1/uploads/${upload.upload_id}?offset=0`, bytes);
      const answered = Promise.resolve(last);
      await expect
        .poll(() => count(`pg_locks WHERE locktype = 'advisory' AND NOT granted`))
        .toBeGreaterThan(0);
      await rm(objectFilePath(storeRoot, hash));
      await removal.query('COMMIT');
      expect((await answered).statusCode).toBe(409);
    } finally {
      removal.release();
    }
    expect(await count('evidence WHERE space_id = $1', [space])).toBe(0);
  });
});

describe('asked twice, and replayed', () => {
  it('is a 404 the second time, and two at once delete once', async () => {
    const note = await write(lucia, 'Twice.');
    const [a, b] = await Promise.all([remove(lucia, note.id), remove(lucia, note.id)]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([200, 404]);
    await ok(remove(lucia, note.id), 404);
    await ok(preview(lucia, note.id), 404);
    await ok(remove(lucia, randomUUID()), 404);
  });

  it('does not create the note again from the command that made it', async () => {
    const note = await write(lucia, `Once ${MARK}.`, { title: MARK });
    await deleted(lucia, note.id);
    const again = await ok(send(lucia, 'POST', '/v1/captures', note.body));
    expect(again.evidence_id).toBe(note.id);
    expect(await count('evidence WHERE space_id = $1', [space])).toBe(0);
    expect(await sweep()).toEqual([]);
  });

  it('does not create a recording again from its last chunk', async () => {
    const note = await record(lucia, undefined, { title: MARK });
    expect(await sweep()).toContain('upload_sessions.title');
    await deleted(lucia, note.id);
    await brainWorker();
    const again = await ok(
      send(lucia, 'PATCH', `/v1/uploads/${note.uploadId}?offset=0`, note.bytes),
    );
    expect(again.status).toBe('completed');
    expect(again.evidence_id).toBeUndefined();
    expect(await count('evidence WHERE space_id = $1', [space])).toBe(0);
    expect(await filesWith(note.bytes.toString())).toEqual([]);
    expect(await sweep()).toEqual([]);
  });
});

describe('the database holds the rule itself', () => {
  it('refuses somebody else, whoever calls the function', async () => {
    const note = await write(lucia, 'Held.');
    const eraseAs = async (userId: string) => {
      const client = await db.appPool.connect();
      try {
        await client.query('BEGIN');
        await client.query(
          `SELECT set_config('app.user_id', $1, true), set_config('app.organization_id', $2, true),
                  set_config('app.space_ids', $3, true)`,
          [userId, home.organizationId, `{${space}}`],
        );
        await client.query('SELECT * FROM app_erase_note($1)', [note.id]);
      } finally {
        await client.query('ROLLBACK');
        client.release();
      }
    };
    await addMember(mariana, 'editor');
    await expect(eraseAs(mariana.userId)).rejects.toMatchObject({ code: 'RB403' });
    await expect(eraseAs(ines.userId)).rejects.toMatchObject({ code: 'RB404' });
    await expect(eraseAs('')).rejects.toMatchObject({ code: 'RB404' });

    expect(
      await sql(
        `SELECT proname FROM pg_proc
          WHERE proname IN ('app_without_words', 'app_note_claims', 'app_can_delete_note',
                            'app_lock_note', 'app_erase_note', 'app_object_in_use')
            AND has_function_privilege('public', oid, 'EXECUTE')`,
      ),
    ).toEqual([]);
    expect(
      await count(
        `pg_policies WHERE cmd IN ('UPDATE', 'DELETE', 'ALL')
           AND tablename IN ('commands', 'events', 'audit_entries', 'idempotency_keys')`,
      ),
    ).toBe(0);
  });

  it('does not go down while files still wait to be removed', async () => {
    const note = await record(lucia);
    await deleted(lucia, note.id);
    await migrateDown(db.migratorPool, 1); // 0038 off
    await expect(migrateDown(db.migratorPool, 1)).rejects.toThrow(
      /waiting to be removed.*nothing was changed/,
    );
    await migrateUp(db.migratorPool);
    await brainWorker();
  });

  it('goes down and up again', async () => {
    const functions = () =>
      count(`pg_proc WHERE proname IN ('app_erase_note', 'app_lock_note', 'app_note_claims')`);
    expect(await functions()).toBe(3);
    await migrateDown(db.migratorPool, 2); // 0038 and 0037
    expect(await functions()).toBe(0);
    await migrateUp(db.migratorPool);
    expect(await functions()).toBe(3);
  });
});
