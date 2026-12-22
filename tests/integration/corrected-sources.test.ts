import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { hashPayload } from '@robbie-brain/domain';
import { runJob } from '../../services/brain-worker/src/queue.js';
import { transcriptRereadHandler } from '../../services/brain-worker/src/handlers/transcript-reread.js';
import { transcriptExtractHandler } from '../../services/brain-worker/src/handlers/transcript-extract.js';
import { startTestDatabase, type TestDatabase } from '../helpers/database.js';
import { createHousehold, type Household, type Person } from '../helpers/household.js';
import { productionApp, sender, type Send } from '../helpers/production-app.js';

/**
 * ADR 0028 — a corrected transcript reaches the claims made from it.
 *
 * Over HTTP, with the real worker roles: Lucia corrects a voice note, brain-worker queues the
 * new reading as `robbie_worker`, and a compute worker leases it and answers.
 */

const HEARD =
  'Para Halcion las partes grandes de las alas ya se están imprimiendo, pero agrega un ' +
  'recordatorio de que mañana debo ir al otro apartamento de Lucia a recoger el cortador de ' +
  'alambre caliente.';
const FIXED = HEARD.replace('Halcion', 'Halcyon');
const wings = (name: string) => ({
  statement: `Las partes grandes de las alas de ${name} ya se están imprimiendo.`,
  quote: `Para ${name} las partes grandes de las alas ya se están imprimiendo`,
});
const CUTTER = {
  statement: 'Mañana debo ir al otro apartamento de Lucia a recoger el cortador.',
  quote: 'mañana debo ir al otro apartamento de Lucia a recoger el cortador',
};
const names = (...list: string[]) =>
  list.map((name) => ({ name, kind: name === 'Lucia' ? 'person' : 'project' }));

let db: TestDatabase;
let app: FastifyInstance;
let home: Household;
let send: Send;
let worker: { token: string };
let workerId: string;
let lucia: Person;
let space: string;

interface QueueItem {
  id: string;
  statement: string;
  review_state: string;
  version: number;
  source_corrected: boolean;
  version_required: boolean;
  needs_review_reason: string | null;
  replaces: { claim_id: string; statement: string }[];
  correction_of: { claim_id: string; statement: string } | null;
}
interface Leased {
  id: string;
  payload: {
    evidence_id?: string;
    text_version?: number;
    segments: { segment_id: string; text: string }[];
  };
}
type Said = { statement: string; quote: string; line?: number };

const sql = async <T extends Record<string, unknown>>(text: string, values: unknown[] = []) =>
  (await db.migratorPool.query<T>(text, values)).rows;

/** A transcribed voice note, as applying a transcript leaves it. */
async function note(texts: string[], spaceId = space, speakers: (string | null)[] = []) {
  const [evidence] = await sql<{ id: string }>(
    `INSERT INTO evidence (organization_id, space_id, kind, ingest_state)
     VALUES ($1,$2,'audio','segmented') RETURNING id`,
    [home.organizationId, spaceId],
  );
  const lines: string[] = [];
  for (const [ordinal, text] of texts.entries()) {
    const [line] = await sql<{ id: string }>(
      `INSERT INTO document_segments (organization_id, space_id, evidence_id, ordinal, content,
                                      speaker)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
      [home.organizationId, spaceId, evidence!.id, ordinal, text, speakers[ordinal] ?? null],
    );
    lines.push(line!.id);
  }
  await sql(
    `INSERT INTO outbox_jobs (organization_id, space_id, job_type, payload)
     VALUES ($1,$2,'transcript.extract',$3)`,
    [home.organizationId, spaceId, JSON.stringify({ evidence_id: evidence!.id })],
  );
  return { id: evidence!.id, lines };
}
type Note = Awaited<ReturnType<typeof note>>;

/** What brain-worker does with what is queued, as `robbie_worker`. */
async function brainWorker() {
  const jobs = await sql<{
    id: string;
    organization_id: string;
    space_id: string;
    job_type: string;
    payload: unknown;
  }>(
    `UPDATE outbox_jobs SET status = 'leased'
      WHERE status = 'pending' AND job_type IN ('transcript.extract','transcript.reread')
      RETURNING id, organization_id, space_id, job_type, payload`,
  );
  for (const job of jobs) {
    await runJob(
      db.workerPool,
      {
        id: job.id,
        organizationId: job.organization_id,
        spaceId: job.space_id,
        jobType: job.job_type,
        payload: job.payload,
        attempts: 1,
        maxAttempts: 1,
        traceId: null,
      },
      job.job_type === 'transcript.reread' ? transcriptRereadHandler : transcriptExtractHandler,
      () => {},
    );
  }
  const failed = await sql(`SELECT last_error FROM outbox_jobs WHERE status = 'dead'`);
  expect(failed).toEqual([]);
}

async function lease(): Promise<Leased[]> {
  const response = await send(worker, 'POST', '/v1/workers/jobs/lease', {
    worker_id: workerId,
    capabilities: ['extract_claims'],
    max_jobs: 10,
  });
  expect(response.statusCode, response.body).toBe(200);
  return response.json().jobs;
}

async function answer(job: Leased, said: Said[], entities: ReturnType<typeof names> = []) {
  const response = await send(worker, 'POST', `/v1/workers/jobs/${job.id}/complete`, {
    model_id: 'test-model',
    prompt_version: 'extract-v4',
    output: {
      claims: said.map(({ line = 0, ...claim }) => ({
        ...claim,
        segment_id: job.payload.segments[line]?.segment_id ?? randomUUID(),
      })),
      entities,
    },
  });
  expect(response.statusCode, response.body).toBe(200);
  const [attempt] = await sql<{ result: Record<string, unknown> }>(
    'SELECT result FROM ai_job_attempts WHERE ai_job_id = $1 ORDER BY attempt DESC LIMIT 1',
    [job.id],
  );
  return attempt!.result;
}

/** One reading, start to end. */
async function read(said: Said[], entities: ReturnType<typeof names> = []) {
  await brainWorker();
  const jobs = await lease();
  expect(jobs).toHaveLength(1);
  return answer(jobs[0]!, said, entities);
}

const correct = (
  of: Note,
  line: number,
  content: string,
  who: Person | null = lucia,
  speaker?: string | null,
) =>
  send(who, 'PATCH', `/v1/evidence/${of.id}/transcript`, {
    client_command_id: randomUUID(),
    segments: [{ id: of.lines[line], content, ...(speaker !== undefined ? { speaker } : {}) }],
  });
const corrected = async (...args: Parameters<typeof correct>) => {
  const response = await correct(...args);
  expect(response.statusCode, response.body).toBe(200);
};

async function queue(who = lucia, spaceId = space): Promise<QueueItem[]> {
  const response = await send(who, 'GET', `/v1/claims/review-queue?space_ids=${spaceId}`);
  expect(response.statusCode, response.body).toBe(200);
  return response.json().items;
}
const inQueue = async (statement: string) => {
  const found = (await queue()).filter((item) => item.statement === statement);
  expect(found, statement).toHaveLength(1);
  return found[0]!;
};
const claimOf = async (id: string) => {
  const response = await send(lucia, 'GET', `/v1/claims/${id}/provenance?space_ids=${space}`);
  expect(response.statusCode, response.body).toBe(200);
  return response.json() as {
    claim: QueueItem & { superseded_by: string | null; needs_review_since: string | null };
    support: { segment_id: string; excerpt: string; source_corrected: boolean }[];
    history: { event_type: string }[];
  };
};
const accept = (id: string, body: object = {}, who = lucia) =>
  send(who, 'POST', `/v1/claims/${id}/accept`, { client_command_id: randomUUID(), ...body });
const accepted = async (id: string, body: object = {}) => {
  const response = await accept(id, body);
  expect(response.statusCode, response.body).toBe(200);
  return response.json();
};
const propose = async (body: object) => {
  const response = await send(lucia, 'POST', '/v1/claims/proposals', {
    client_command_id: randomUUID(),
    space_id: space,
    ...body,
  });
  expect(response.statusCode, response.body).toBe(201);
  return response.json().claim_id as string;
};
/** A queued command, as a phone that was offline sends it. */
async function batch(type: string, payload: object, envelope: object = {}) {
  const response = await send(lucia, 'POST', '/v1/client-commands/batch', {
    commands: [
      {
        client_command_id: randomUUID(),
        organization_id: home.organizationId,
        space_id: space,
        device_id: '00000000-0000-4000-8000-000000000000',
        command_type: type,
        payload,
        payload_hash: hashPayload(payload),
        issued_at: new Date().toISOString(),
        ...envelope,
      },
    ],
  });
  expect(response.statusCode, response.body).toBe(200);
  return response.json().results[0] as {
    status: string;
    retryable: boolean;
    problem: { status: number; type: string } | null;
  };
}

beforeAll(async () => {
  process.env.ROBBIE_EXTRACTION_ENABLED = '1';
  db = await startTestDatabase();
  home = await createHousehold(db);
  lucia = home.lucia;
  app = (await productionApp(db)).app;
  send = sender(app, home.organizationId);
  const token = await send(null, 'POST', '/v1/auth/token', {
    grant_type: 'client_credentials',
    client_id: 'meridian-worker',
    client_secret: 'household-worker-secret',
  });
  worker = { token: token.json().access_token };
  const registered = await send(worker, 'POST', '/v1/workers/register', {
    name: 'gpu',
    capabilities: ['extract_claims'],
  });
  workerId = registered.json().worker_id;
}, 240_000);

const switchBefore = process.env.ROBBIE_EXTRACTION_ENABLED;
afterAll(async () => {
  if (switchBefore === undefined) delete process.env.ROBBIE_EXTRACTION_ENABLED;
  else process.env.ROBBIE_EXTRACTION_ENABLED = switchBefore;
  await app?.close();
  await db?.stop();
});

beforeEach(async () => {
  const created = await send(lucia, 'POST', '/v1/spaces', { name: 'Porto', kind: 'project' });
  expect(created.statusCode, created.body).toBe(201);
  space = created.json().id;
});
afterEach(async () => {
  process.env.ROBBIE_EXTRACTION_ENABLED = '1';
  await sql(`UPDATE ai_jobs SET status = 'cancelled' WHERE status IN ('pending','leased')`);
  await sql(`UPDATE outbox_jobs SET status = 'succeeded' WHERE status IN ('pending','leased')`);
});

describe('a misheard name', () => {
  it('ends in a proposal that names it right, linked to it, and leaves the other alone', async () => {
    const voice = await note([HEARD]);
    await read([wings('Halcion'), CUTTER], names('Halcion', 'Lucia'));
    const old = await inQueue(wings('Halcion').statement);
    const cutter = await inQueue(CUTTER.statement);
    expect(old).toMatchObject({ version: 1, source_corrected: false, replaces: [] });

    await corrected(voice, 0, FIXED);
    // Before the model has answered: both cite the changed line, and both say so.
    for (const id of [old.id, cutter.id]) {
      expect((await claimOf(id)).claim).toMatchObject({ source_corrected: true, version: 2 });
    }

    const result = await read([wings('Halcyon'), CUTTER], names('Halcyon', 'Lucia'));
    expect(result).toMatchObject({ proposed: 1, kept: 1, superseded: 1, corrections: 0 });

    const now = await queue();
    expect(now.map((item) => item.statement).sort()).toEqual(
      [wings('Halcyon').statement, CUTTER.statement].sort(),
    );
    const renamed = await inQueue(wings('Halcyon').statement);
    expect(renamed).toMatchObject({
      source_corrected: false,
      correction_of: null,
      replaces: [{ claim_id: old.id, statement: old.statement }],
    });
    // Kept: the same id, clean again, and one version on, because it was looked at again.
    expect(await inQueue(CUTTER.statement)).toMatchObject({
      id: cutter.id,
      source_corrected: false,
      version: 3,
    });

    const linked = await sql<{ canonical_name: string }>(
      `SELECT e.canonical_name FROM claim_entities l JOIN entities e ON e.id = l.entity_id
        WHERE l.claim_id = $1`,
      [renamed.id],
    );
    expect(linked).toEqual([{ canonical_name: 'Halcyon' }]);
    const graph = await send(
      lucia,
      'GET',
      `/v1/graph?space_ids=${space}&entities=true&include=proposed`,
    );
    const drawn = graph
      .json()
      .nodes.filter((n: { kind: string }) => n.kind === 'entity')
      .map((n: { label: string }) => n.label);
    expect(drawn.sort()).toEqual(['Halcyon', 'Lucia']);
    // Off the graph, not erased.
    expect(
      await sql(`SELECT 1 FROM entities WHERE space_id = $1 AND canonical_name = 'Halcion'`, [
        space,
      ]),
    ).toHaveLength(1);

    const before = await claimOf(old.id);
    expect(before.claim).toMatchObject({ review_state: 'superseded', superseded_by: renamed.id });
    expect(before.history.map((h) => h.event_type)).toEqual([
      'claim.proposed',
      'claim.source_marked',
      'claim.superseded',
    ]);
    // The new one is new, so the ordinary tap counts. The kept one was there before the correction.
    await accepted(renamed.id);
    expect((await accept(cutter.id)).statusCode).toBe(409);
    await accepted(cutter.id, { expected_version: 3 });
  });

  it('moves a kept citation onto the words the note has now', async () => {
    const voice = await note([HEARD]);
    // The model quoted the whole sentence, the misheard name included.
    await read([{ ...CUTTER, quote: HEARD }]);
    const cutter = await inQueue(CUTTER.statement);
    await corrected(voice, 0, FIXED);
    await read([{ ...CUTTER, quote: FIXED }]);
    const { claim, support } = await claimOf(cutter.id);
    expect(claim).toMatchObject({ review_state: 'proposed', source_corrected: false });
    expect(support.map((s) => s.excerpt)).toEqual([FIXED]);
  });

  it('a comma starts no reading and marks nothing', async () => {
    const voice = await note([HEARD]);
    await read([wings('Halcion')]);
    await corrected(voice, 0, HEARD.replace('imprimiendo, pero', 'imprimiendo; Pero'));
    expect(await inQueue(wings('Halcion').statement)).toMatchObject({
      source_corrected: false,
      version: 1,
    });
    await brainWorker();
    expect(await lease()).toEqual([]);
  });

  it('a changed speaker is a changed line: the words were somebody else’s', async () => {
    const voice = await note(['I will pay the printer on Friday.'], space, ['speaker_1']);
    await read([{ statement: 'speaker_1 will pay the printer.', quote: 'I will pay the printer' }]);
    await corrected(voice, 0, 'I will pay the printer on Friday.', lucia, 'Ines');
    await read([{ statement: 'Ines will pay the printer.', quote: 'I will pay the printer' }]);
    expect((await queue()).map((item) => item.statement)).toEqual(['Ines will pay the printer.']);
  });
});

describe('readings and corrections that cross', () => {
  it('refuses the result of a job leased before the correction', async () => {
    const voice = await note([HEARD]);
    await brainWorker();
    const [old] = await lease();
    await corrected(voice, 0, FIXED);
    expect(await answer(old!, [wings('Halcion')])).toMatchObject({ stale: true, proposed: 0 });
    expect(await queue()).toEqual([]);

    expect(await read([wings('Halcyon')])).toMatchObject({ proposed: 1 });
    expect((await queue()).map((item) => item.statement)).toEqual([wings('Halcyon').statement]);
  });

  it('refuses a job from before jobs carried a version, by its words, and reads again', async () => {
    const voice = await note([HEARD]);
    await brainWorker();
    const [old] = await lease();
    await sql(
      `UPDATE ai_jobs SET payload = payload - 'text_version' - 'evidence_id' WHERE id = $1`,
      [old!.id],
    );
    // Corrected by the server of that time, which told nobody.
    await sql(
      `UPDATE document_segments SET content = $2, original_content = content, edited_at = now()
        WHERE id = $1`,
      [voice.lines[0], FIXED],
    );
    expect(await answer(old!, [wings('Halcion')])).toMatchObject({ stale: true });
    expect(await read([wings('Halcyon')])).toMatchObject({ proposed: 1 });
  });

  it('several quick corrections end in one reading, of the last text', async () => {
    const voice = await note([HEARD]);
    await read([wings('Halcion')]);
    await corrected(voice, 0, HEARD.replace('Halcion', 'Halcyne'));
    await brainWorker(); // This one is queued, and the next corrections arrive before it runs.
    await corrected(voice, 0, HEARD.replace('Halcion', 'Alcyon'));
    await corrected(voice, 0, FIXED);
    await brainWorker();
    const jobs = await lease();
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.payload.segments[0]!.text).toBe(FIXED);
    await answer(jobs[0]!, [wings('Halcyon')]);
    expect((await queue()).map((item) => item.statement)).toEqual([wings('Halcyon').statement]);
  });

  it('a correction before the first reading leaves one reading', async () => {
    const voice = await note([HEARD]);
    await corrected(voice, 0, FIXED);
    await brainWorker(); // Both the first reading and the second are queued.
    const jobs = await lease();
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.payload.segments[0]!.text).toBe(FIXED);
  });

  it('applying the same result twice changes nothing the second time', async () => {
    const voice = await note([HEARD]);
    await read([wings('Halcion'), CUTTER]);
    await corrected(voice, 0, FIXED);
    await brainWorker();
    const [job] = await lease();
    await answer(job!, [wings('Halcyon'), CUTTER]);
    const once = await queue();
    // The worker's answer was applied and its job record was lost: the lease comes round again.
    await sql(
      `UPDATE ai_jobs SET status = 'leased', lease_until = now() + interval '5 minutes'
        WHERE id = $1`,
      [job!.id],
    );
    await answer(job!, [wings('Halcyon'), CUTTER]);
    expect(await queue()).toEqual(once);
  });

  it('a person accepting at the same moment either comes first or is refused', async () => {
    for (let round = 0; round < 12; round += 1) {
      const voice = await note([`${HEARD} ${round}`]);
      const statement = `${wings('Halcion').statement} ${round}`;
      await read([{ ...wings('Halcion'), statement }]);
      const { id } = await inQueue(statement);
      const [tap, fix] = await Promise.all([accept(id), correct(voice, 0, `${FIXED} ${round}`)]);
      expect(fix.statusCode, fix.body).toBe(200);
      const { claim } = await claimOf(id);
      if (tap.statusCode === 200) {
        // Accepted first, so the correction found a belief and cast doubt on it.
        expect(claim).toMatchObject({ review_state: 'accepted', source_corrected: true });
        expect(claim.needs_review_reason).toMatch(/no longer contains/);
      } else {
        expect(tap.statusCode, tap.body).toBe(409);
        expect(claim).toMatchObject({ review_state: 'proposed', source_corrected: true });
      }
      await sql(`UPDATE outbox_jobs SET status = 'succeeded' WHERE status = 'pending'`);
    }
  });

  it('does not deadlock with retractions, acceptances and readings of the same claims', async () => {
    const voice = await note(['The Halcion wings are printing now.', 'The Halcion tail is glued.']);
    const spare = await note(['Unrelated Porto line about the hangar.']);
    await sql(`UPDATE outbox_jobs SET status = 'succeeded' WHERE status = 'pending'`);
    const cite = (line: number, excerpt: string) => ({
      support: [{ evidence_id: voice.id, segment_id: voice.lines[line], excerpt }],
    });
    for (let round = 0; round < 6; round += 1) {
      const root = await propose({
        statement: `Root ${round}`,
        ...cite(0, 'The Halcion wings are printing'),
      });
      const leaves = await Promise.all(
        [0, 1, 2].map((n) =>
          propose({
            statement: `Leaf ${round}.${n}`,
            depends_on: [root],
            ...cite(1, 'The Halcion tail is glued'),
          }),
        ),
      );
      const name = round % 2 === 0 ? 'Halcyon' : 'Halcion';
      const responses = await Promise.all([
        send(lucia, 'PATCH', `/v1/evidence/${voice.id}/transcript`, {
          client_command_id: randomUUID(),
          segments: [
            { id: voice.lines[1], content: `The ${name} tail is glued.` },
            { id: voice.lines[0], content: `The ${name} wings are printing now.` },
          ],
        }),
        send(lucia, 'POST', `/v1/claims/${root}/retract`, {
          client_command_id: randomUUID(),
          reason: 'Not so.',
        }),
        ...leaves.map((id) => accept(id)),
        send(lucia, 'POST', `/v1/claims/${leaves[0]}/correct`, {
          client_command_id: randomUUID(),
          statement: `Leaf ${round} reworded`,
          reason: 'Clearer.',
          support: [{ evidence_id: voice.id, segment_id: voice.lines[0] }],
        }),
        corrected(spare, 0, `Unrelated Porto line number ${round}.`),
      ]);
      for (const response of responses) {
        if (response) expect(response.statusCode, response.body).toBeLessThan(500);
      }
    }
  });
});

describe('accepting after the note was corrected', () => {
  it('needs the version the person saw, on the route and in the batch', async () => {
    const voice = await note([HEARD]);
    await read([wings('Halcion')]);
    const seen = await inQueue(wings('Halcion').statement);
    await corrected(voice, 0, FIXED);

    // A client that has never heard of versions, one that has and saw the claim before, and an
    // accept that waited in a phone's outbox.
    for (const body of [{}, { expected_version: seen.version }]) {
      const response = await accept(seen.id, body);
      expect(response.statusCode, response.body).toBe(409);
      expect(response.json().type).toMatch(/version-conflict/);
    }
    for (const envelope of [{}, { expected_version: seen.version }]) {
      expect(await batch('claim.accept', { claim_id: seen.id }, envelope)).toMatchObject({
        status: 'rejected',
        retryable: false,
        problem: { status: 409 },
      });
    }
    expect((await claimOf(seen.id)).claim.review_state).toBe('proposed');

    // Having looked at it again, a person may still say yes.
    const again = await inQueue(wings('Halcion').statement);
    expect(await accepted(again.id, { expected_version: again.version })).toMatchObject({
      review_state: 'accepted',
      version: again.version + 1,
    });
    expect((await claimOf(seen.id)).claim).toMatchObject({
      review_state: 'accepted',
      source_corrected: false,
    });
  });

  it('refuses an accept of a proposal that has been replaced since', async () => {
    const voice = await note([HEARD]);
    await read([wings('Halcion')]);
    const old = await inQueue(wings('Halcion').statement);
    await corrected(voice, 0, FIXED);
    await read([wings('Halcyon')]);
    expect(await batch('claim.accept', { claim_id: old.id })).toMatchObject({
      status: 'rejected',
      retryable: false,
    });
    const edit = await batch('claim.correct', {
      claim_id: old.id,
      statement: 'Something else.',
      reason: 'x',
    });
    expect(edit).toMatchObject({ status: 'rejected', problem: { status: 409 } });
    expect((await queue()).map((item) => item.review_state)).toEqual(['proposed']);
  });

  it('with extraction off, or failing, the proposals stay with their warning', async () => {
    const voice = await note([HEARD]);
    await read([wings('Halcion')]);
    process.env.ROBBIE_EXTRACTION_ENABLED = '0';
    await corrected(voice, 0, FIXED);
    await brainWorker();
    expect(await lease()).toEqual([]);
    expect(await inQueue(wings('Halcion').statement)).toMatchObject({ source_corrected: true });

    // Turned on: a person asks for the note, the model fails for good, and it can be asked again.
    process.env.ROBBIE_EXTRACTION_ENABLED = '1';
    const again = () =>
      send(lucia, 'POST', '/v1/evidence/reread-corrected', {
        client_command_id: randomUUID(),
        space_id: space,
      });
    expect((await again()).json()).toEqual({ notes: 1, marked: 0, doubted: 0, more: false });
    await brainWorker();
    const [failing] = await lease();
    await send(worker, 'POST', `/v1/workers/jobs/${failing!.id}/fail`, {
      error_code: 'model_down',
      message: 'no answer',
      retryable: false,
    });
    expect(await inQueue(wings('Halcion').statement)).toMatchObject({ source_corrected: true });

    expect((await again()).json()).toMatchObject({ notes: 1 });
    await read([wings('Halcyon')]);
    expect((await queue()).map((item) => item.statement)).toEqual([wings('Halcyon').statement]);
    expect((await again()).json()).toMatchObject({ notes: 0 });
  });

  it('a reading that found nothing it could show replaces nothing', async () => {
    const voice = await note([HEARD]);
    await read([wings('Halcion')]);
    await corrected(voice, 0, FIXED);
    // A quotation the note does not contain.
    expect(
      await read([{ statement: 'Halcyon is finished.', quote: 'Halcyon is completely finished' }]),
    ).toMatchObject({ rejectedUngrounded: 1, superseded: 0 });
    expect(await inQueue(wings('Halcion').statement)).toMatchObject({ source_corrected: true });
  });
});

describe('what a person already decided', () => {
  it('an accepted claim is put in doubt with its dependents, and offered the new wording', async () => {
    const voice = await note([HEARD]);
    await read([wings('Halcion'), CUTTER]);
    const old = await inQueue(wings('Halcion').statement);
    const cutter = await inQueue(CUTTER.statement);
    await accepted(old.id);
    await accepted(cutter.id);
    const dependent = await propose({ statement: 'The tail is next.', depends_on: [old.id] });
    await accepted(dependent, { user_assertion: true });
    expect(await queue()).toEqual([]);

    await corrected(voice, 0, FIXED);
    expect((await claimOf(old.id)).claim).toMatchObject({
      review_state: 'accepted',
      statement: old.statement,
      source_corrected: true,
      needs_review_reason: expect.stringMatching(/no longer contains the passage/),
    });
    expect((await claimOf(dependent)).claim.needs_review_reason).toMatch(/depends on/);
    // Its passage is intact, so it stands.
    expect((await claimOf(cutter.id)).claim).toMatchObject({
      needs_review_since: null,
      source_corrected: false,
    });

    expect(await read([wings('Halcyon'), CUTTER])).toMatchObject({ proposed: 1, corrections: 1 });
    const offered = await inQueue(wings('Halcyon').statement);
    expect(offered.correction_of).toEqual({ claim_id: old.id, statement: old.statement });
    // Neither is proposed again, and nothing accepted has moved.
    expect((await queue()).filter((i) => i.statement === CUTTER.statement)).toEqual([]);
    expect((await claimOf(old.id)).claim.review_state).toBe('accepted');

    const other = await accept(offered.id, { replaces_claim_id: cutter.id });
    expect(other.statusCode).toBe(400);
    expect(await accepted(offered.id, { replaces_claim_id: old.id })).toMatchObject({
      superseded_claim_id: old.id,
    });
    expect((await claimOf(old.id)).claim).toMatchObject({
      review_state: 'superseded',
      superseded_by: offered.id,
    });
    expect((await queue()).map((item) => item.id)).toEqual([dependent]);
    expect((await claimOf(offered.id)).claim.replaces).toEqual([
      { claim_id: old.id, statement: old.statement },
    ]);

    // "What did we believe" before the replacement was accepted still finds the old one.
    const [{ at }] = (await sql<{ at: string }>(
      `SELECT (created_at + interval '1 millisecond')::text AS at FROM claims WHERE id = $1`,
      [offered.id],
    )) as [{ at: string }];
    const then = await send(
      lucia,
      'GET',
      `/v1/claims/as-of?space_ids=${space}&known_at=${encodeURIComponent(new Date(at).toISOString())}`,
    );
    expect(then.json().items.map((i: { id: string }) => i.id)).toContain(old.id);
  });

  it('a client that does not know of corrections withdraws nothing by accepting one', async () => {
    const voice = await note([HEARD]);
    // Quoted without the name, so the passage survives and only the wording is out of date.
    await read([{ ...wings('Halcion'), quote: 'las partes grandes de las alas ya se están' }]);
    const old = await inQueue(wings('Halcion').statement);
    await accepted(old.id);
    await corrected(voice, 0, FIXED);
    expect((await claimOf(old.id)).claim.needs_review_reason).toMatch(/may change what it says/);
    await read([{ ...wings('Halcyon'), quote: 'las partes grandes de las alas ya se están' }]);
    const offered = await inQueue(wings('Halcyon').statement);
    expect(offered.correction_of?.claim_id).toBe(old.id);

    expect(await batch('claim.accept', { claim_id: offered.id })).toMatchObject({
      status: 'accepted',
    });
    expect((await claimOf(old.id)).claim).toMatchObject({
      review_state: 'accepted',
      needs_review_reason: expect.stringMatching(/accepted beside it/),
    });
  });

  it('a refused claim stays refused and is not proposed again', async () => {
    const voice = await note([HEARD]);
    await read([wings('Halcion'), CUTTER]);
    const cutter = await inQueue(CUTTER.statement);
    const refused = await send(lucia, 'POST', `/v1/claims/${cutter.id}/retract`, {
      client_command_id: randomUUID(),
      reason: 'Not worth keeping.',
    });
    expect(refused.statusCode).toBe(200);
    const [rejected] = await sql<{ id: string }>(
      `UPDATE claims SET review_state = 'rejected' WHERE statement = $1 AND space_id = $2
       RETURNING id`,
      [wings('Halcion').statement, space],
    );
    await corrected(voice, 0, `${HEARD} Y nada más.`);
    await read([wings('Halcion'), CUTTER]);
    expect(await queue()).toEqual([]);
    expect((await claimOf(rejected!.id)).claim).toMatchObject({
      review_state: 'rejected',
      source_corrected: false,
      version: 1,
    });
  });

  it('a person’s own wording is kept, and their own proposal is not the model’s to replace', async () => {
    const voice = await note([HEARD]);
    await read([wings('Halcion')]);
    const old = await inQueue(wings('Halcion').statement);
    const edited = await send(lucia, 'POST', `/v1/claims/${old.id}/correct`, {
      client_command_id: randomUUID(),
      statement: wings('Halcyon').statement,
      reason: 'Misheard.',
    });
    const mine = edited.json().superseded_by as string;
    const typed = await propose({
      statement: 'Halcion wings: check the printer tomorrow.',
      support: [{ evidence_id: voice.id, segment_id: voice.lines[0], excerpt: 'Para Halcion' }],
    });

    await corrected(voice, 0, FIXED);
    expect(await read([wings('Halcyon')])).toMatchObject({ proposed: 0, superseded: 0 });
    expect((await claimOf(mine)).claim).toMatchObject({
      review_state: 'accepted',
      needs_review_since: null,
    });
    // Theirs was marked, because its line changed, and waits for them.
    expect((await queue()).map((i) => [i.id, i.source_corrected])).toEqual([[typed, true]]);
  });
});

describe('undoing a correction', () => {
  it('clears only the doubt the missing passage raised, and withdraws the new wording', async () => {
    const voice = await note([HEARD, 'The Porto hangar is booked for March.']);
    await read([wings('Halcion'), CUTTER]);
    const old = await inQueue(wings('Halcion').statement);
    await accepted(old.id);
    const dependent = await propose({ statement: 'The tail is next.', depends_on: [old.id] });
    await accepted(dependent, { user_assertion: true });
    const premise = await propose({ statement: 'The printer works.' });
    await accepted(premise, { user_assertion: true });
    const elsewhere = await propose({
      statement: 'Lucia has the cutter.',
      depends_on: [premise],
    });
    await accepted(elsewhere, { user_assertion: true });
    await send(lucia, 'POST', `/v1/claims/${premise}/retract`, {
      client_command_id: randomUUID(),
      reason: 'It broke.',
    });

    await corrected(voice, 0, FIXED);
    await read([wings('Halcyon'), CUTTER]);
    expect(await queue()).toHaveLength(5);

    await corrected(voice, 0, HEARD);
    for (const id of [old.id, dependent]) {
      expect((await claimOf(id)).claim).toMatchObject({
        review_state: 'accepted',
        needs_review_since: null,
        needs_review_reason: null,
        source_corrected: false,
      });
    }
    expect((await claimOf(elsewhere)).claim.needs_review_reason).toMatch(/It broke/);

    await read([wings('Halcion'), CUTTER]);
    expect((await queue()).map((i) => i.statement).sort()).toEqual(
      ['Lucia has the cutter.', CUTTER.statement].sort(),
    );
  });

  it('clears the mark of a proposal whose words are back, without a model', async () => {
    process.env.ROBBIE_EXTRACTION_ENABLED = '1';
    const voice = await note([HEARD]);
    await read([wings('Halcion')]);
    process.env.ROBBIE_EXTRACTION_ENABLED = '0';
    await corrected(voice, 0, FIXED);
    await corrected(voice, 0, HEARD);
    const back = await inQueue(wings('Halcion').statement);
    expect(back).toMatchObject({ source_corrected: false, version_required: true, version: 3 });
    expect((await accept(back.id)).statusCode).toBe(409);
    await accepted(back.id, { expected_version: back.version });
    expect((await claimOf(back.id)).claim).toMatchObject({ version_required: false });
  });

  it('a claim resting on two doubtful ones stays in doubt while one of them is', async () => {
    const voice = await note(['The Halcion wings are printing.', 'The Halcion tail is glued on.']);
    await sql(`UPDATE outbox_jobs SET status = 'succeeded' WHERE status = 'pending'`);
    const roots: string[] = [];
    for (const [line, excerpt] of [
      'Halcion wings are printing',
      'Halcion tail is glued',
    ].entries()) {
      const id = await propose({
        statement: `Root ${line}`,
        support: [{ evidence_id: voice.id, segment_id: voice.lines[line], excerpt }],
      });
      await accepted(id);
      roots.push(id);
    }
    const leaf = await propose({ statement: 'It can fly.', depends_on: roots });
    await accepted(leaf, { user_assertion: true });
    await corrected(voice, 0, 'The Halcyon wings are printing.');
    await corrected(voice, 1, 'The Halcyon tail is glued on.');
    await corrected(voice, 0, 'The Halcion wings are printing.');
    expect((await claimOf(leaf)).claim.needs_review_since).not.toBeNull();
    await corrected(voice, 1, 'The Halcion tail is glued on.');
    expect((await claimOf(leaf)).claim.needs_review_since).toBeNull();
  });
});

describe('notes of several lines', () => {
  const LINES = ['The Halcion wings are printing.', 'Ines pays the hangar in Porto on Monday.'];
  const first = { statement: 'The Halcion wings are printing.', quote: 'The Halcion wings are' };
  const second = {
    statement: 'Ines pays the hangar in Porto on Monday.',
    quote: 'Ines pays the hangar in Porto',
    line: 1,
  };

  it('a partial correction marks only what cites the changed line', async () => {
    const voice = await note(LINES);
    await read([first, second]);
    const other = await inQueue(second.statement);
    await corrected(voice, 0, LINES[0]!.replace('Halcion', 'Halcyon'));
    expect(await inQueue(second.statement)).toMatchObject({ source_corrected: false, version: 1 });
    await accepted(other.id); // Untouched, so the ordinary tap still counts.
    await read([
      {
        statement: 'The Halcyon wings are printing.',
        quote: 'The Halcyon wings are',
      },
      second,
    ]);
    expect((await queue()).map((i) => i.statement)).toEqual(['The Halcyon wings are printing.']);
  });

  it('a claim that cites two lines is examined when one of them changes', async () => {
    const voice = await note(LINES);
    await sql(`UPDATE outbox_jobs SET status = 'succeeded' WHERE status = 'pending'`);
    const both = {
      support: [
        {
          evidence_id: voice.id,
          segment_id: voice.lines[0],
          excerpt: 'Halcion wings are printing',
        },
        { evidence_id: voice.id, segment_id: voice.lines[1], excerpt: 'hangar in Porto' },
      ],
    };
    const waiting = await propose({ statement: 'Halcion needs the hangar.', ...both });
    const believed = await propose({ statement: 'Halcion is on schedule.', ...both });
    await accepted(believed);
    await corrected(voice, 0, LINES[0]!.replace('Halcion', 'Halcyon'));
    const cited = (await claimOf(waiting)).support;
    expect(cited.filter((s) => s.source_corrected).map((s) => s.segment_id)).toEqual([
      voice.lines[0],
    ]);
    expect(cited).toHaveLength(2);
    expect((await claimOf(believed)).claim.needs_review_since).not.toBeNull();
    // Reaffirming it is a decision about the note as it is now, so it names the version too.
    expect((await accept(believed)).statusCode).toBe(409);
    const { version } = (await claimOf(believed)).claim;
    await accepted(believed, { expected_version: version });
    expect((await claimOf(believed)).claim).toMatchObject({
      needs_review_since: null,
      source_corrected: false,
    });
  });
});

describe('who may do this, and where', () => {
  it('a read-only member can neither correct nor ask for a reading, but sees the marks', async () => {
    const voice = await note([HEARD]);
    await read([wings('Halcion')]);
    const { mariana } = home;
    const added = await send(lucia, 'POST', `/v1/spaces/${space}/members`, {
      user_id: mariana.userId,
      role: 'reader',
    });
    expect(added.statusCode, added.body).toBe(204);
    const response = await correct(voice, 0, FIXED, mariana);
    expect(response.statusCode, response.body).toBe(403);
    expect(await inQueue(wings('Halcion').statement)).toMatchObject({ source_corrected: false });
    const ask = await send(mariana, 'POST', '/v1/evidence/reread-corrected', {
      client_command_id: randomUUID(),
      space_id: space,
    });
    expect(ask.statusCode).toBe(403);

    await corrected(voice, 0, FIXED);
    const [seen] = await queue(mariana);
    expect(seen).toMatchObject({ source_corrected: true });
    expect((await accept(seen!.id, { expected_version: seen!.version }, mariana)).statusCode).toBe(
      403,
    );
  });

  it('another person’s space is not there, for a correction, a reading or a reference', async () => {
    const voice = await note([HEARD]);
    await read([wings('Halcion')]);
    const mine = await inQueue(wings('Halcion').statement);
    for (const who of [home.ines, home.mariana]) {
      expect((await correct(voice, 0, FIXED, who)).statusCode).toBe(404);
      const ask = await send(who, 'POST', '/v1/evidence/reread-corrected', {
        client_command_id: randomUUID(),
        space_id: space,
      });
      expect(ask.statusCode).toBe(404);
      const own = await send(who, 'POST', '/v1/claims/proposals', {
        client_command_id: randomUUID(),
        space_id: who.personalSpaceId,
        statement: `A proposal by ${who.username}`,
      });
      // Naming a claim one cannot see answers like naming one that never existed.
      const answers = [];
      for (const replaces of [mine.id, randomUUID()]) {
        const response = await accept(
          own.json().claim_id,
          { user_assertion: true, replaces_claim_id: replaces },
          who,
        );
        answers.push([response.statusCode, response.json().detail]);
      }
      expect(answers[0]).toEqual(answers[1]);
      expect(answers[0]![0]).toBe(400);
    }
    expect(await inQueue(wings('Halcion').statement)).toMatchObject({ version: 1 });
  });

  it('the same misheard sentence in another space is left as it is', async () => {
    const theirs = home.mariana.personalSpaceId;
    await note([HEARD], theirs);
    await read([wings('Halcion')]);
    const before = await queue(home.mariana, theirs);
    expect(before.map((item) => item.statement)).toContain(wings('Halcion').statement);
    const voice = await note([HEARD]);
    await read([wings('Halcion')]);
    await corrected(voice, 0, FIXED);
    await read([wings('Halcyon')]);
    expect(await queue(home.mariana, theirs)).toEqual(before);
  });

  it('the database refuses a correction link across spaces', async () => {
    const here = await propose({ statement: 'Here.' });
    const [there] = await sql<{ id: string }>(
      `INSERT INTO claims (organization_id, space_id, statement) VALUES ($1,$2,'There.')
       RETURNING id`,
      [home.organizationId, lucia.personalSpaceId],
    );
    await expect(
      sql('UPDATE claims SET proposed_correction_of = $2 WHERE id = $1', [here, there!.id]),
    ).rejects.toThrow(/share one space/);
  });
});

describe('notes corrected before the server did this', () => {
  it('are found, marked and read again when a person asks', async () => {
    const voice = await note([HEARD]);
    await read([wings('Halcion'), CUTTER]);
    const commas = await note(['The hangar, in Porto, is booked for March.']);
    await read([{ statement: 'The hangar is booked.', quote: 'is booked for March' }]);
    const cutter = await inQueue(CUTTER.statement);
    // As the old server left it: jobs without a version, new words, no marks.
    await sql(
      `UPDATE ai_jobs SET payload = payload - 'text_version' - 'evidence_id' WHERE space_id = $1`,
      [space],
    );
    const quietly = (of: Note, content: string) =>
      sql(
        `UPDATE document_segments SET content = $2, original_content = content, edited_at = now(),
                                      edited_by = $3 WHERE id = $1`,
        [of.lines[0], content, lucia.userId],
      );
    await quietly(voice, FIXED);
    await quietly(commas, 'The hangar in Porto is booked for March.');

    const ask = await send(lucia, 'POST', '/v1/evidence/reread-corrected', {
      client_command_id: randomUUID(),
      space_id: space,
    });
    expect(ask.statusCode, ask.body).toBe(202);
    expect(ask.json()).toEqual({ notes: 1, marked: 2, doubted: 0, more: false });
    expect(await inQueue(wings('Halcion').statement)).toMatchObject({ source_corrected: true });

    await read([wings('Halcyon'), CUTTER]);
    expect((await queue()).map((i) => i.statement).sort()).toEqual(
      [wings('Halcyon').statement, CUTTER.statement, 'The hangar is booked.'].sort(),
    );
    expect((await inQueue(CUTTER.statement)).id).toBe(cutter.id);
  });
});

describe('what no model can settle', () => {
  const PAYS = 'Alice will pay the hangar.';
  const QUOTE = 'pay the hangar';

  it('a model repeating a proposal does not let an older accept through', async () => {
    const voice = await note(['Alice will pay the hangar']);
    await read([{ statement: PAYS, quote: QUOTE }]);
    const seen = await inQueue(PAYS);
    await corrected(voice, 0, 'Alice will not pay the hangar');
    expect(await read([{ statement: PAYS, quote: QUOTE }])).toMatchObject({ kept: 1, proposed: 0 });

    const now = await inQueue(PAYS);
    // The correction may have reversed it, so the warning stays too.
    expect(now).toMatchObject({ id: seen.id, source_corrected: true, version_required: true });
    for (const envelope of [{}, { expected_version: seen.version }]) {
      expect(await batch('claim.accept', { claim_id: seen.id }, envelope)).toMatchObject({
        status: 'rejected',
        problem: { status: 409 },
      });
    }
    expect(
      await batch('claim.accept', { claim_id: seen.id }, { expected_version: now.version }),
    ).toMatchObject({ status: 'accepted' });
  });

  it('also when the change was elsewhere in the line and the warning is lifted', async () => {
    const voice = await note([HEARD]);
    await read([CUTTER]);
    const { id } = await inQueue(CUTTER.statement);
    await corrected(voice, 0, FIXED);
    await read([CUTTER]);
    expect(await inQueue(CUTTER.statement)).toMatchObject({
      source_corrected: false,
      version_required: true,
    });
    expect(await batch('claim.accept', { claim_id: id })).toMatchObject({ status: 'rejected' });
  });

  it('a claim of an untouched line is kept beside its new wording, and marked', async () => {
    const voice = await note(['The Halcion wings are ready.', 'It ships from Porto on Friday.']);
    const ships = (name: string) => ({
      statement: `${name} ships from Porto on Friday.`,
      quote: 'It ships from Porto on Friday',
      line: 1,
    });
    await read([ships('Halcion')]);
    await corrected(voice, 0, 'The Halcyon wings are ready.');
    expect(await read([ships('Halcyon')])).toMatchObject({ proposed: 1, superseded: 0, marked: 1 });
    expect(await inQueue(ships('Halcyon').statement)).toMatchObject({ source_corrected: false });
    const old = await inQueue(ships('Halcion').statement);
    expect(old).toMatchObject({ source_corrected: true, version_required: true, version: 2 });
    expect((await accept(old.id)).statusCode).toBe(409);
  });
});

describe('an accepted claim whose quotation survived', () => {
  const believe = async (
    text: string,
    statement: string,
    excerpt: string | null,
    speaker?: string,
  ) => {
    const voice = await note([text], space, [speaker ?? null]);
    await sql(`UPDATE outbox_jobs SET status = 'succeeded' WHERE status = 'pending'`);
    const id = await propose({
      statement,
      support: [
        { evidence_id: voice.id, segment_id: voice.lines[0], ...(excerpt ? { excerpt } : {}) },
      ],
    });
    await accepted(id);
    return { voice, id };
  };
  const BEFORE = 'Halcion called, the hangar is ours and we move';

  it.each([
    ['a negation', BEFORE, 'Halcion called, the hangar is ours and we never move'],
    ['a date', `${BEFORE} on Monday`, `${BEFORE} on Sunday`],
    ['a number', `${BEFORE} 15 boxes`, `${BEFORE} 50 boxes`],
    ['a word of the claim', BEFORE, 'Halcion booked, the hangar is ours and we move'],
  ])('is put in doubt by %s, and undoing it lifts the doubt', async (_, before, after) => {
    const { voice, id } = await believe(before, 'The hangar was booked.', 'the hangar is ours');
    // First a change that means nothing to the claim: undoing everything has to undo it as well.
    await corrected(voice, 0, before.replace('Halcion', 'Alcyon'));
    expect((await claimOf(id)).claim.needs_review_since).toBeNull();
    await corrected(voice, 0, after);
    expect((await claimOf(id)).claim).toMatchObject({
      review_state: 'accepted',
      needs_review_reason: expect.stringMatching(/may change what it says/),
    });
    // Another change of the same line does not lift it; the original words do.
    await corrected(voice, 0, after.replace('Halcion', 'Halcyon'));
    expect((await claimOf(id)).claim.needs_review_since).not.toBeNull();
    await corrected(voice, 0, before);
    expect((await claimOf(id)).claim.needs_review_since).toBeNull();
  });

  it('is put in doubt by another speaker', async () => {
    const { voice, id } = await believe(
      BEFORE,
      'The hangar was booked.',
      'the hangar is ours',
      'Ines',
    );
    await corrected(voice, 0, BEFORE, lucia, 'Lucia');
    expect((await claimOf(id)).claim.needs_review_since).not.toBeNull();
  });

  it('stands when an unrelated name is fixed, with or without a quotation', async () => {
    for (const excerpt of ['the hangar is ours', null]) {
      const { voice, id } = await believe(BEFORE, `The hangar was booked (${excerpt}).`, excerpt);
      await corrected(voice, 0, BEFORE.replace('Halcion', 'Halcyon'));
      expect((await claimOf(id)).claim).toMatchObject({
        needs_review_since: null,
        source_corrected: false,
        version: 2,
      });
    }
  });
});

describe('a citation of the note without a line', () => {
  it('is examined against the whole note', async () => {
    const voice = await note(['Halcion called.', 'The hangar is ours.', 'We move the boxes.']);
    await sql(`UPDATE outbox_jobs SET status = 'succeeded' WHERE status = 'pending'`);
    const cite = async (statement: string, excerpt?: string) =>
      propose({ statement, support: [{ evidence_id: voice.id, ...(excerpt ? { excerpt } : {}) }] });
    const waiting = await cite('Somebody has a place.');
    const quoted = await cite('It was booked.', 'ours. We move');
    const loose = await cite('It was rented.');
    await accepted(quoted);
    await accepted(loose);

    await corrected(voice, 0, 'Halcyon called.');
    expect((await claimOf(waiting)).claim).toMatchObject({ source_corrected: true });
    expect((await accept(waiting)).statusCode).toBe(409);
    for (const id of [quoted, loose]) {
      expect((await claimOf(id)).claim.needs_review_since).toBeNull();
    }

    await corrected(voice, 1, 'The hangar is theirs.');
    expect((await claimOf(quoted)).claim.needs_review_reason).toMatch(/no longer contains/);
    expect((await claimOf(loose)).claim.needs_review_since).toBeNull();
    await corrected(voice, 2, 'We never move the boxes.');
    expect((await claimOf(loose)).claim.needs_review_reason).toMatch(/may change/);

    await corrected(voice, 0, 'Halcion called.');
    await corrected(voice, 1, 'The hangar is ours.');
    await corrected(voice, 2, 'We move the boxes.');
    for (const id of [quoted, loose]) {
      expect((await claimOf(id)).claim.needs_review_since).toBeNull();
    }
    expect((await claimOf(waiting)).claim).toMatchObject({
      source_corrected: false,
      version_required: true,
    });
  });
});

describe('asking for a whole space', () => {
  const ask = async () => {
    const response = await send(lucia, 'POST', '/v1/evidence/reread-corrected', {
      client_command_id: randomUUID(),
      space_id: space,
    });
    expect(response.statusCode, response.body).toBe(202);
    return response.json() as { notes: number; marked: number; more: boolean };
  };
  /** Notes corrected by the old server, each with one proposal, in one statement. */
  const oldNotes = (count: number, before: string, after: string) =>
    sql(
      `WITH n AS (
         INSERT INTO evidence (organization_id, space_id, kind, ingest_state)
         SELECT $1, $2, 'audio', 'segmented' FROM generate_series(1, $3::int) RETURNING id
       ), l AS (
         INSERT INTO document_segments (organization_id, space_id, evidence_id, ordinal, content,
                                        original_content, edited_at)
         SELECT $1, $2, id, 0, $5, $4, now() + interval '1 second' FROM n RETURNING id, evidence_id
       ), c AS (
         INSERT INTO claims (organization_id, space_id, statement)
         SELECT $1, $2, 'Old ' || id FROM l RETURNING id, statement
       )
       INSERT INTO claim_support (organization_id, space_id, claim_id, evidence_id, segment_id)
       SELECT $1, $2, c.id, l.evidence_id, l.id FROM l JOIN c ON c.statement = 'Old ' || l.id`,
      [home.organizationId, space, count, before, after],
    );
  const reached = async () =>
    (
      await sql<{ n: number }>(
        `SELECT count(DISTINCT payload ->> 'evidence_id')::int AS n FROM outbox_jobs
          WHERE space_id = $1 AND job_type = 'transcript.reread'`,
        [space],
      )
    )[0]!.n;

  it('reaches every note while the first ones are still queued', async () => {
    await oldNotes(230, 'Halcion flies.', 'Halcyon flies.');
    expect(await ask()).toMatchObject({ notes: 100, marked: 100, more: true });
    expect(await ask()).toMatchObject({ notes: 100, more: true });
    expect(await ask()).toMatchObject({ notes: 30, more: false });
    expect(await reached()).toBe(230);
    expect(await ask()).toMatchObject({ notes: 0, more: false });
  });

  it('gets past notes with nothing to read, and ends with extraction off', async () => {
    await oldNotes(120, 'The hangar, is ours.', 'The hangar is ours.');
    await oldNotes(110, 'Halcion flies.', 'Halcyon flies.');
    process.env.ROBBIE_EXTRACTION_ENABLED = '0';
    let calls = 0;
    for (let more = true; more; calls += 1) {
      ({ more } = await ask());
      await brainWorker();
      expect(calls).toBeLessThan(5);
    }
    expect(await reached()).toBe(110);
    // Later, with extraction on, all of them can be asked for again.
    process.env.ROBBIE_EXTRACTION_ENABLED = '1';
    await sql(
      `UPDATE evidence SET reading_requested_at = reading_requested_at - interval '1 hour'
        WHERE space_id = $1`,
      [space],
    );
    for (let more = true; more;) {
      ({ more } = await ask());
      await brainWorker();
    }
    const [jobs] = await sql<{ n: number }>(
      `SELECT count(*)::int AS n FROM ai_jobs WHERE space_id = $1 AND status = 'pending'`,
      [space],
    );
    expect(jobs!.n).toBe(110);
  });
});

describe('locks', () => {
  it('unrelated work in the space does not wait for claims being changed', async () => {
    const [one, other] = [await note(['The Halcion wing.']), await note(['The Porto hangar.'])];
    await sql(`UPDATE outbox_jobs SET status = 'succeeded' WHERE status = 'pending'`);
    const cite = (n: Note) => ({ support: [{ evidence_id: n.id, segment_id: n.lines[0] }] });
    const held = await propose({ statement: 'About the wing.', ...cite(one) });
    const free = await propose({ statement: 'About the hangar.', ...cite(other) });
    const gone = await propose({ statement: 'About something else.' });

    const client = await db.migratorPool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT 1 FROM claims WHERE id = $1 FOR UPDATE', [held]);
      let finished = false;
      const waiting = correct(one, 0, 'The Halcyon wing.').then((response) => {
        finished = true;
        return response;
      });
      await corrected(other, 0, 'The Lisbon hangar.');
      expect((await claimOf(free)).claim.source_corrected).toBe(true);
      const retracted = await send(lucia, 'POST', `/v1/claims/${gone}/retract`, {
        client_command_id: randomUUID(),
        reason: 'No.',
      });
      expect(retracted.statusCode).toBe(200);
      expect(finished).toBe(false);
      await client.query('COMMIT');
      expect((await waiting).statusCode).toBe(200);
    } finally {
      client.release();
    }
  });

  it('a claim that appears under a premise while it is being locked is not missed', async () => {
    const root = await propose({ statement: 'The wing is done.' });
    const middle = await propose({ statement: 'The tail is next.', depends_on: [root] });
    const client = await db.migratorPool.connect();
    try {
      await client.query('BEGIN');
      // What `claim.propose` does: hold the premise, then write the edge.
      await client.query('SELECT 1 FROM claims WHERE id = $1 FOR SHARE', [middle]);
      const { rows } = await client.query<{ id: string }>(
        `INSERT INTO claims (organization_id, space_id, statement) VALUES ($1,$2,'Then we fly.')
         RETURNING id`,
        [home.organizationId, space],
      );
      const retracting = send(lucia, 'POST', `/v1/claims/${root}/retract`, {
        client_command_id: randomUUID(),
        reason: 'It broke.',
      });
      await expect
        .poll(async () => (await sql(`SELECT 1 FROM pg_locks WHERE NOT granted`)).length)
        .toBeGreaterThan(0);
      await client.query(
        `INSERT INTO claim_dependencies (organization_id, space_id, dependent_claim_id,
                                         depends_on_claim_id) VALUES ($1,$2,$3,$4)`,
        [home.organizationId, space, rows[0]!.id, middle],
      );
      await client.query('COMMIT');
      const response = await retracting;
      expect(response.statusCode, response.body).toBe(200);
      expect((await claimOf(rows[0]!.id)).claim.needs_review_reason).toMatch(/It broke/);
    } finally {
      client.release();
    }
  });
});
