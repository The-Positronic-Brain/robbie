import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NoteList, NoteListItem } from '@robbie-brain/contracts';
import { RobbieClient } from '../../packages/sdk-ts/src/index.js';
import { captureIndexHandler } from '../../services/brain-worker/src/handlers/capture-index.js';
import { leaseJobs, runJob } from '../../services/brain-worker/src/queue.js';
import { startTestDatabase, type TestDatabase } from '../helpers/database.js';
import { createHousehold, type Household, type Person } from '../helpers/household.js';
import { productionApp, sender, type Send } from '../helpers/production-app.js';

/**
 * Every kind of note in one list. Ines administers the organization, Lucia and Mariana are
 * members of it; "Porto" is a space Lucia shares with Mariana as a reader.
 */

let db: TestDatabase;
let app: FastifyInstance;
let home: Household;
let send: Send;
let porto: string;
let mission: string;

interface Seed {
  kind?: 'audio' | 'text';
  title?: string | null;
  autoTitle?: string;
  text?: string[];
  at?: string;
  validFrom?: string;
  missionId?: string;
  metadata?: Record<string, unknown>;
  state?: string;
}

/** A row as capture and indexing would leave it, with the instant under the test's control. */
async function seed(owner: Person, spaceId: string, note: Seed = {}): Promise<string> {
  const id = randomUUID();
  await db.migratorPool.query(
    `INSERT INTO evidence (id, organization_id, space_id, kind, title, auto_title,
                           auto_title_source, ingest_state, created_by, created_at, valid_from,
                           mission_id, metadata)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9, COALESCE($10::timestamptz, now()), $11, $12, $13)`,
    [
      id,
      home.organizationId,
      spaceId,
      note.kind ?? 'text',
      note.title ?? null,
      note.autoTitle ?? null,
      note.autoTitle ? 'text' : null,
      note.state ?? 'available',
      owner.userId,
      note.at ?? null,
      note.validFrom ?? null,
      note.missionId ?? null,
      JSON.stringify(note.metadata ?? {}),
    ],
  );
  for (const [ordinal, content] of (note.text ?? []).entries()) {
    await db.migratorPool.query(
      `INSERT INTO document_segments (organization_id, space_id, evidence_id, ordinal, content,
                                      start_ms, end_ms, speaker)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [
        home.organizationId,
        spaceId,
        id,
        ordinal,
        content,
        note.kind === 'audio' ? ordinal * 1000 : null,
        note.kind === 'audio' ? ordinal * 1000 + 900 : null,
        note.kind === 'audio' ? 'speaker_1' : null,
      ],
    );
  }
  return id;
}

async function claim(
  spaceId: string,
  evidenceId: string,
  reviewState: string,
  options: { doubted?: boolean; supportType?: string; deleted?: boolean } = {},
): Promise<void> {
  const { rows } = await db.migratorPool.query<{ id: string }>(
    `INSERT INTO claims (organization_id, space_id, statement, review_state, needs_review_since,
                         deleted_at)
     VALUES ($1,$2,'something',$3, CASE WHEN $4 THEN now() END, CASE WHEN $5 THEN now() END)
     RETURNING id`,
    [home.organizationId, spaceId, reviewState, options.doubted ?? false, options.deleted ?? false],
  );
  // Twice, as two passages of one note would: the claim still counts once.
  for (let i = 0; i < 2; i++) {
    await db.migratorPool.query(
      `INSERT INTO claim_support (organization_id, space_id, claim_id, evidence_id, support_type)
       VALUES ($1,$2,$3,$4,$5)`,
      [home.organizationId, spaceId, rows[0]!.id, evidenceId, options.supportType ?? 'supports'],
    );
  }
}

/** A space of its own, so each group of tests sees only what it put there. */
async function newSpace(name: string): Promise<string> {
  const response = await send(home.lucia, 'POST', '/v1/spaces', { name, kind: 'project' });
  expect(response.statusCode, response.body).toBe(201);
  return response.json().id as string;
}

const get = (who: Person, spaces: string | string[], extra: Record<string, string> = {}) =>
  send(
    who,
    'GET',
    `/v1/notes?${new URLSearchParams({ space_ids: [spaces].flat().join(','), ...extra })}`,
  );

async function list(
  who: Person,
  spaces: string | string[],
  extra: Record<string, string> = {},
): Promise<NoteList> {
  const response = await get(who, spaces, extra);
  expect(response.statusCode, response.body).toBe(200);
  return response.json() as NoteList;
}

const ids = (page: NoteList) => page.items.map((item) => item.id);

beforeAll(async () => {
  db = await startTestDatabase();
  home = await createHousehold(db);
  const built = await productionApp(db);
  app = built.app;
  send = sender(app, home.organizationId);
  porto = await newSpace('Porto');
  await send(home.lucia, 'POST', `/v1/spaces/${porto}/members`, {
    username: home.mariana.username,
    role: 'reader',
  });
  const created = await db.migratorPool.query<{ id: string }>(
    `INSERT INTO missions (organization_id, space_id, title, objective)
     VALUES ($1,$2,'Halcyon','Ship it') RETURNING id`,
    [home.organizationId, porto],
  );
  mission = created.rows[0]!.id;
}, 240_000);

afterAll(async () => {
  await app?.close();
  await db?.stop();
});

describe('a typed note', () => {
  it('is listed once captured, and searchable by its words once indexed', async () => {
    const space = home.lucia.personalSpaceId;
    const secret = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789';
    const captured = await send(home.lucia, 'POST', '/v1/captures', {
      client_command_id: randomUUID(),
      device_id: randomUUID(),
      space_id: space,
      kind: 'text',
      text: `# Groceries\n\nBuy   coffee for Halcyon.\n\nThe key is ${secret} today.`,
      media_type: 'text/markdown',
    });
    expect(captured.statusCode, captured.body).toBe(201);
    const id = captured.json().evidence_id as string;

    const before = await list(home.lucia, space);
    expect(before.items).toMatchObject([
      { id, kind: 'text', preview: null, ingest_state: 'stored' },
    ]);
    // Readable at once by its author, and the secret in it reaches neither list nor search.
    expect(JSON.stringify(before)).not.toContain(secret);
    expect((await list(home.lucia, space, { q: secret })).total).toBe(0);
    expect((await list(home.lucia, space, { q: 'coffee' })).total).toBe(0);
    const unindexed = await send(home.lucia, 'GET', `/v1/notes/${id}`);
    expect(unindexed.json()).toMatchObject({ segments: [], preview: null });
    expect(unindexed.json().unprocessed_text).toContain(`The key is ${secret} today.`);
    for (const other of [home.ines, home.mariana]) {
      const refused = await send(other, 'GET', `/v1/notes/${id}`);
      expect(refused.statusCode).toBe(404);
      expect(refused.body).not.toContain('coffee');
    }

    const jobs = await leaseJobs(db.workerPool, ['capture.index'], {
      workerId: 'notes-test',
      batchSize: 50,
    });
    for (const job of jobs) await runJob(db.workerPool, job, captureIndexHandler, () => {});

    const after = await list(home.lucia, space);
    expect(after.total).toBe(1);
    expect(after.items[0]).toMatchObject({
      id,
      space_id: space,
      kind: 'text',
      source_type: 'user',
      title: 'Groceries',
      title_is_auto: false,
      preview: 'Buy coffee for Halcyon. The key is [REDACTED:github_token] today.',
      ingest_state: 'available',
      duration_ms: null,
      mission_id: null,
      transcript_edited_at: null,
      claims: { proposed: 0, accepted: 0, in_doubt: 0 },
    });
    expect((await list(home.lucia, space, { q: 'coff halc' })).total).toBe(1);
    expect((await list(home.lucia, space, { q: 'groceries today' })).total).toBe(1);
    expect((await list(home.lucia, space, { q: secret })).total).toBe(0);

    const detail = await send(home.lucia, 'GET', `/v1/notes/${id}`);
    expect(detail.statusCode, detail.body).toBe(200);
    expect(detail.json().unprocessed_text).toBeNull();
    expect(detail.json().segments).toMatchObject([
      { ordinal: 0, content: 'Buy   coffee for Halcyon.', heading_path: ['Groceries'] },
      { ordinal: 1, content: `The key is ${secret} today.`, start_ms: null, speaker: null },
    ]);
  });
});

describe('listing', () => {
  let space: string;
  let audio: string;
  let typed: string;
  let older: string;

  beforeAll(async () => {
    space = await newSpace('Meridian listing');
    older = await seed(home.lucia, space, {
      title: 'Older',
      at: '2026-01-01T10:00:00Z',
      text: ['x'.repeat(300)],
    });
    typed = await seed(home.lucia, space, {
      autoTitle: 'Reunión en Porto',
      at: '2026-03-01T10:00:00Z',
      text: ['La canción del niño: 100% listo_ya'],
    });
    // Stored first, but it happened last.
    audio = await seed(home.lucia, space, {
      kind: 'audio',
      at: '2025-12-01T10:00:00Z',
      validFrom: '2026-05-01T10:00:00Z',
      metadata: { duration_ms: 4200 },
      text: ['hello from', 'the recording'],
    });
    await db.migratorPool.query(
      `UPDATE document_segments SET edited_at = '2026-05-02T00:00:00Z'
        WHERE evidence_id = $1 AND ordinal = 1`,
      [audio],
    );
  });

  it('has every kind, newest first by when it happened, with the listed fields', async () => {
    const page = await list(home.lucia, space);
    expect(ids(page)).toEqual([audio, typed, older]);
    expect(page).toMatchObject({ total: 3, next_cursor: null });
    expect(page.items[0]).toMatchObject({
      kind: 'audio',
      title: null,
      preview: 'hello from the recording',
      captured_at: '2026-05-01T10:00:00.000Z',
      created_at: '2025-12-01T10:00:00.000Z',
      duration_ms: 4200,
      transcript_edited_at: '2026-05-02T00:00:00.000Z',
    });
    expect(page.items[1]).toMatchObject({ title: 'Reunión en Porto', title_is_auto: true });
    expect(page.items[2]!.preview).toHaveLength(160);
  });

  it('filters by kind, mission and time, and counts what matched', async () => {
    expect(ids(await list(home.lucia, space, { kind: 'audio' }))).toEqual([audio]);
    expect(await list(home.lucia, space, { kind: 'text', limit: '1' })).toMatchObject({
      total: 2,
      items: [{ id: typed }],
    });
    expect(ids(await list(home.lucia, space, { before: '2026-05-01T10:00:00Z' }))).toEqual([
      typed,
      older,
    ]);
    expect(ids(await list(home.lucia, space, { after: '2026-03-01T10:00:00Z' }))).toEqual([audio]);
    expect(
      ids(await list(home.lucia, space, { after: '2026-03-01T12:00:00+03:00', kind: 'text' })),
    ).toEqual([typed]);

    const planned = await seed(home.lucia, porto, { title: 'In a mission', missionId: mission });
    await seed(home.lucia, porto, { title: 'Outside it' });
    expect(await list(home.lucia, porto, { mission_id: mission })).toMatchObject({
      total: 1,
      items: [{ id: planned, mission_id: mission }],
    });
    // Several spaces at once.
    expect((await list(home.lucia, [space, porto])).total).toBe(5);
  });

  it('matches without case or accents, on parts of words, in titles and text', async () => {
    for (const q of [
      'CANCION',
      'canci',
      'niño',
      'nino',
      'reunion',
      'porto listo',
      'Reunio\u0301n',
    ]) {
      expect(ids(await list(home.lucia, space, { q })), q).toEqual([typed]);
    }
    expect(ids(await list(home.lucia, space, { q: 'older' }))).toEqual([older]);
    expect(ids(await list(home.lucia, space, { q: 'recording hello' }))).toEqual([audio]);
    expect((await list(home.lucia, space, { q: 'cancion recording' })).total).toBe(0);
    expect((await list(home.lucia, space, { q: '   ' })).total).toBe(3);
  });

  it('takes wildcards and SQL as the characters they are', async () => {
    for (const q of ['100%', '%', '_', 'listo_ya']) {
      expect(ids(await list(home.lucia, space, { q })), q).toEqual([typed]);
    }
    for (const q of ["' OR 1=1 --", "'); DROP TABLE evidence; --", '\\', 'l_sto', '1%0', '.*']) {
      expect(await list(home.lucia, space, { q }), q).toMatchObject({ total: 0, items: [] });
    }
    expect((await list(home.lucia, space)).total).toBe(3);
  });

  it('refuses a request it cannot answer with a 400', async () => {
    const cursor = (value: string) => Buffer.from(value).toString('base64url');
    const uuid = randomUUID();
    const bad: Record<string, string>[] = [
      { cursor: 'nonsense' },
      { cursor: '' },
      { cursor: cursor(`v1:2026-02-30 10:00:00+00|${uuid}`) },
      { cursor: cursor(`v1:2026-02-01 99:00:00+00|${uuid}`) },
      { cursor: cursor(`v1:0000-01-01 00:00:00+00|${uuid}`) },
      { cursor: cursor(`v1:2026-02-01 10:00:00+99|${uuid}`) },
      { cursor: cursor('v1:2026-02-01 10:00:00+00|not-an-id') },
      { kind: 'image' },
      { limit: '0' },
      { limit: '101' },
      { before: 'yesterday' },
      { after: '0000-01-01T00:00:00Z' },
      { mission_id: 'x' },
      { q: 'a\0b' },
      { q: 'a'.repeat(201) },
    ];
    for (const extra of bad) {
      expect((await get(home.lucia, space, extra)).statusCode, JSON.stringify(extra)).toBe(400);
    }
    expect((await get(home.lucia, 'not-an-id')).statusCode).toBe(400);
    expect((await get(home.lucia, ',')).statusCode).toBe(400);
    expect((await send(home.lucia, 'GET', '/v1/notes')).statusCode).toBe(400);
  });

  it('leaves deleted notes and deleted text out', async () => {
    const gone = await seed(home.lucia, space, { title: 'Vanishing', text: ['ephemeral words'] });
    await db.migratorPool.query('UPDATE evidence SET deleted_at = now() WHERE id = $1', [gone]);
    const page = await list(home.lucia, space);
    expect(page.total).toBe(3);
    expect(ids(page)).not.toContain(gone);
    expect((await list(home.lucia, space, { q: 'ephemeral' })).total).toBe(0);
    expect((await send(home.lucia, 'GET', `/v1/notes/${gone}`)).statusCode).toBe(404);
  });

  it('gives no unprocessed text for a recording still waiting for its transcript', async () => {
    const waiting = await seed(home.lucia, porto, { kind: 'audio', state: 'stored' });
    await db.migratorPool.query(
      `INSERT INTO evidence_versions (evidence_id, version, text_content)
       VALUES ($1, 1, 'never shown')`,
      [waiting],
    );
    const detail = await send(home.lucia, 'GET', `/v1/notes/${waiting}`);
    expect(detail.json()).toMatchObject({ segments: [], unprocessed_text: null });
    await db.migratorPool.query('DELETE FROM evidence WHERE id = $1', [waiting]);
  });

  it('counts the claims each note supports', async () => {
    await claim(space, typed, 'proposed');
    await claim(space, typed, 'tentative');
    await claim(space, typed, 'accepted');
    await claim(space, typed, 'accepted', { doubted: true });
    await claim(space, typed, 'proposed', { doubted: true });
    await claim(space, typed, 'rejected');
    await claim(space, typed, 'accepted', { deleted: true });
    await claim(space, typed, 'accepted', { supportType: 'refutes' });
    const expected = { proposed: 2, accepted: 1, in_doubt: 2 };
    const page = await list(home.lucia, space);
    expect(page.items.map((item) => item.claims)).toEqual([
      { proposed: 0, accepted: 0, in_doubt: 0 },
      expected,
      { proposed: 0, accepted: 0, in_doubt: 0 },
    ]);
    expect((await send(home.lucia, 'GET', `/v1/notes/${typed}`)).json().claims).toEqual(expected);
  });
});

describe('paging', () => {
  it('visits every note once when many share an instant', async () => {
    const space = await newSpace('Meridian paging');
    const made: string[] = [];
    // Two instants a microsecond apart, which a millisecond cursor would confuse.
    for (const at of ['2026-02-01T10:00:00.000001Z', '2026-02-01T10:00:00.000002Z']) {
      for (let i = 0; i < 5; i++) made.push(await seed(home.lucia, space, { at }));
    }
    for (const limit of ['1', '3', '5', '10', '100']) {
      const seen: NoteListItem[] = [];
      let cursor: string | null = null;
      do {
        const page: NoteList = await list(home.lucia, space, {
          limit,
          ...(cursor ? { cursor } : {}),
        });
        expect(page.total).toBe(10);
        seen.push(...page.items);
        cursor = page.next_cursor;
      } while (cursor);
      const seenIds = seen.map((item) => item.id);
      // Newest instant first, then by id, descending.
      expect(seenIds, limit).toEqual([
        ...made.slice(5).sort().reverse(),
        ...made.slice(0, 5).sort().reverse(),
      ]);
    }
  });
});

describe('who can see a note', () => {
  let mine: string;
  let shared: string;

  beforeAll(async () => {
    mine = await seed(home.lucia, home.lucia.personalSpaceId, {
      title: 'Private Halcyon',
      text: ['only for me'],
    });
    shared = await seed(home.lucia, porto, { title: 'Shared', text: ['for both of us'] });
  });

  it('lets a reader of a shared space list and read it', async () => {
    expect(ids(await list(home.mariana, porto))).toContain(shared);
    const detail = await send(home.mariana, 'GET', `/v1/notes/${shared}`);
    expect(detail.statusCode, detail.body).toBe(200);
  });

  it('keeps a private space private inside one organization, the administrator too', async () => {
    for (const other of [home.ines, home.mariana]) {
      expect(await list(other, home.lucia.personalSpaceId)).toEqual({
        items: [],
        next_cursor: null,
        total: 0,
      });
      expect((await list(other, home.lucia.personalSpaceId, { q: 'halcyon' })).total).toBe(0);
    }
    const mixed = await list(home.mariana, [home.lucia.personalSpaceId, porto]);
    expect(ids(mixed)).not.toContain(mine);
    expect(ids(mixed)).toContain(shared);
    expect((await list(home.ines, porto)).total).toBe(0);
  });

  it('answers the same 404 for a note that is elsewhere and one that never was', async () => {
    const answers = [];
    for (const [who, id] of [
      [home.ines, mine],
      [home.mariana, mine],
      [home.ines, shared],
      [home.ines, randomUUID()],
    ] as const) {
      const response = await send(who, 'GET', `/v1/notes/${id}`);
      expect(response.statusCode).toBe(404);
      expect(response.headers['content-type']).toContain('application/problem+json');
      const { request_id: _, ...problem } = response.json();
      answers.push(problem);
    }
    for (const answer of answers) expect(answer).toEqual(answers[0]);
    expect((await send(null, 'GET', `/v1/notes/${mine}`)).statusCode).toBe(401);
  });

  it('is what the SDK asks for', async () => {
    await app.listen({ host: '127.0.0.1', port: 0 });
    const address = app.server.address();
    const client = new RobbieClient({
      baseUrl: `http://127.0.0.1:${typeof address === 'object' ? address!.port : 0}`,
      token: home.lucia.token,
      organizationId: home.organizationId,
    });
    const page = await client.listNotes([home.lucia.personalSpaceId], {
      kind: 'text',
      q: 'private',
      after: '2020-01-01T00:00:00Z',
      limit: 5,
    });
    expect(page.items.map((item) => item.id)).toEqual([mine]);
    expect((await client.note(mine)).segments[0]!.content).toBe('only for me');
  });
});
