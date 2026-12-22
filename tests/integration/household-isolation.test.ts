import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { executeCommand } from '../../services/brain-api/src/modules/journal/application/command-bus.js';
import { proposeClaimHandler } from '../../services/brain-api/src/modules/cognition/application/handlers.js';
import { notify } from '../../services/brain-api/src/modules/attention/application/notify.js';
import type { Broadcaster } from '../../services/brain-api/src/modules/journal/infrastructure/broadcaster.js';
import { leaseJobs, runJob } from '../../services/brain-worker/src/queue.js';
import { captureIndexHandler } from '../../services/brain-worker/src/handlers/capture-index.js';
import { startTestDatabase, type TestDatabase } from '../helpers/database.js';
import {
  addPerson,
  as,
  createHousehold,
  type Household,
  type Person,
} from '../helpers/household.js';
import { productionApp, sender, type Send } from '../helpers/production-app.js';

/**
 * Two people in one organization, over HTTP (ADR 0026).
 *
 * Lucia writes about a company called Halcyon in her personal space. The administrator and the
 * other member of the household must not find it by any route, by any id, or by any difference
 * between one error and another. In the shared Porto space Lucia and Mariana see the same things.
 */

const SECRET = 'Halcyon';
/** The capture body asks for one; the server records the authenticated device, here none. */
const NO_DEVICE = '00000000-0000-4000-8000-000000000000';

let db: TestDatabase;
let app: FastifyInstance;
let broadcaster: Broadcaster;
let home: Household;
let send: Send;
/** Everything Lucia made in private, by what it is. */
const hers: Record<
  | 'evidence'
  | 'mission'
  | 'claim'
  | 'entity'
  | 'openLoop'
  | 'decision'
  | 'audio'
  | 'pack'
  | 'upload',
  string
> = {} as never;

const command = (spaceId: string, body: object) => ({
  client_command_id: randomUUID(),
  space_id: spaceId,
  ...body,
});
const capture = (who: Person, spaceId: string, text: string) =>
  send(
    who,
    'POST',
    '/v1/captures',
    command(spaceId, { kind: 'text', device_id: NO_DEVICE, text, title: text }),
  );

async function record(who: Person, spaceId: string, bytes: Buffer, title: string) {
  const opened = await send(who, 'POST', '/v1/uploads', {
    space_id: spaceId,
    kind: 'audio',
    media_type: 'audio/webm',
    byte_size: bytes.length,
    title,
  });
  expect(opened.statusCode).toBe(201);
  const uploadId = opened.json().upload_id as string;
  const done = await send(who, 'PATCH', `/v1/uploads/${uploadId}?offset=0`, bytes);
  expect(done.statusCode).toBe(200);
  return { uploadId, evidenceId: done.json().evidence_id as string };
}

/** What brain-worker does next: makes captures searchable. */
async function index() {
  const jobs = await leaseJobs(db.workerPool, ['capture.index'], {
    workerId: 'household-test',
    batchSize: 50,
  });
  for (const job of jobs) await runJob(db.workerPool, job, captureIndexHandler, () => {});
}

const compile = (who: Person, missionId: string, spaceIds: string[]) =>
  send(who, 'POST', '/v1/context/compile', {
    mission_id: missionId,
    space_ids: spaceIds,
    consumer: { type: 'agent' },
  });

async function sharedSpace(owner: Person, ...members: Person[]) {
  const created = await send(owner, 'POST', '/v1/spaces', { name: 'Porto', kind: 'project' });
  expect(created.statusCode).toBe(201);
  const id = created.json().id as string;
  for (const member of members) {
    const added = await send(owner, 'POST', `/v1/spaces/${id}/members`, {
      username: member.username,
      role: 'editor',
    });
    expect(added.statusCode).toBe(204);
  }
  return id;
}

beforeAll(async () => {
  db = await startTestDatabase();
  home = await createHousehold(db);
  const built = await productionApp(db);
  app = built.app;
  broadcaster = built.broadcaster;
  await app.listen({ host: '127.0.0.1', port: 0 });
  send = sender(app, home.organizationId);

  const { lucia } = home;
  const space = lucia.personalSpaceId;
  const made = async (url: string, body: object, field: string) => {
    const response = await send(lucia, 'POST', url, command(space, body));
    expect(response.statusCode, `${url} ${response.body}`).toBe(201);
    return response.json()[field] as string;
  };
  hers.evidence = await made(
    '/v1/captures',
    {
      kind: 'text',
      device_id: NO_DEVICE,
      text: `${SECRET} offered me a job`,
      title: `${SECRET} offer`,
    },
    'evidence_id',
  );
  hers.mission = await made(
    '/v1/missions',
    { title: `Join ${SECRET}`, objective: `Work at ${SECRET}` },
    'mission_id',
  );
  hers.openLoop = await made(
    '/v1/open-loops',
    { mission_id: hers.mission, question: `When does ${SECRET} answer?` },
    'open_loop_id',
  );
  hers.decision = await made(
    '/v1/decisions',
    { mission_id: hers.mission, title: `Say yes to ${SECRET}`, statement: `Accept ${SECRET}` },
    'decision_id',
  );
  const claim = await executeCommand(
    db.appPool,
    {
      clientCommandId: randomUUID(),
      commandType: 'claim.propose',
      organizationId: home.organizationId,
      spaceId: space,
      actor: { type: 'user', id: lucia.userId },
      payload: {
        missionId: hers.mission,
        statement: `${SECRET} pays well`,
        entities: [{ name: SECRET, kind: 'organization' }],
      },
    },
    proposeClaimHandler,
  );
  hers.claim = claim.result.claimId;
  hers.entity = (
    await db.migratorPool.query('SELECT id FROM entities WHERE canonical_name = $1', [SECRET])
  ).rows[0].id;
  const audio = await record(lucia, space, Buffer.from(`${SECRET} recording`), `${SECRET} call`);
  hers.audio = audio.evidenceId;
  hers.upload = audio.uploadId;
  const pack = await compile(lucia, hers.mission, [space]);
  expect(pack.statusCode, pack.body).toBe(200);
  hers.pack = (
    await db.migratorPool.query('SELECT id FROM context_compilations WHERE mission_id = $1', [
      hers.mission,
    ])
  ).rows[0].id;
  await notify(db.appPool, {
    organizationId: home.organizationId,
    spaceId: space,
    userId: lucia.userId,
    kind: 'ingest',
    priority: 'normal',
    title: `${SECRET} is ready`,
  } as never);
  await index();
}, 240_000);

afterAll(async () => {
  await app?.close();
  await db?.stop();
});

/** Every way to list or look, with Lucia's space named outright. */
const listings = (space: string): ['GET' | 'POST', string, object?][] => [
  ['GET', '/v1/me'],
  ['GET', '/v1/organizations'],
  ['GET', '/v1/spaces'],
  ['GET', '/v1/people'],
  ['GET', '/v1/audit?limit=200'],
  ['GET', `/v1/audit?limit=200&space_ids=${space}`],
  ['GET', '/v1/notifications'],
  ['GET', `/v1/mission-suggestions?space_ids=${space}`],
  ['GET', `/v1/notes?space_ids=${space}`],
  ['GET', `/v1/changes?space_ids=${space}`],
  ['GET', `/v1/missions?space_ids=${space}`],
  ['GET', `/v1/open-loops?space_ids=${space}`],
  ['GET', `/v1/claims/review-queue?space_ids=${space}`],
  ['GET', `/v1/claims/as-of?space_ids=${space}`],
  ['GET', `/v1/graph?space_ids=${space}&entities=true&include=proposed`],
  ['GET', `/v1/entities?space_ids=${space}`],
  ['GET', `/v1/evidence/audio?space_ids=${space}`],
  ['POST', '/v1/search', { query: 'job offer', space_ids: [space] }],
  ['POST', '/v1/search', { query: 'job offer', space_ids: [space], strategy: 'lexical' }],
];

/** Every way to name one thing, given an id. Compared against an id that was never issued. */
const byId = (space: string, id: (of: keyof typeof hers) => string) =>
  [
    ['GET', `/v1/missions/${id('mission')}?space_ids=${space}`],
    ['GET', `/v1/missions/${id('mission')}/timeline?space_ids=${space}`],
    ['GET', `/v1/claims/${id('claim')}/provenance?space_ids=${space}`],
    ['GET', `/v1/evidence/${id('audio')}/audio`],
    ['GET', `/v1/evidence/${id('audio')}/content`],
    ['GET', `/v1/evidence/${id('evidence')}/missions`],
    ['POST', '/v1/evidence/reread-corrected', { space_id: space }],
    ['GET', `/v1/context/${id('pack')}?space_ids=${space}`],
    ['GET', `/v1/uploads/${id('upload')}`],
    ['GET', `/v1/spaces/${space}/members`],
    ['POST', `/v1/spaces/${space}/leave`],
    ['PATCH', `/v1/spaces/${space}`, { name: 'Mine now' }],
    [
      'POST',
      '/v1/context/compile',
      { mission_id: id('mission'), space_ids: [space], consumer: { type: 'agent' } },
    ],
    ['POST', `/v1/missions/${id('mission')}/transitions`, { to_state: 'active' }],
    ['POST', `/v1/open-loops/${id('openLoop')}/answer`, { answer: 'x' }],
    ['POST', `/v1/claims/${id('claim')}/accept`, { user_assertion: true }],
    ['POST', `/v1/claims/${id('claim')}/correct`, { statement: 'x', reason: 'x' }],
    ['POST', `/v1/claims/${id('claim')}/retract`, { reason: 'x' }],
    ['POST', `/v1/entities/${id('entity')}/rename`, { space_id: space, name: 'x' }],
    [
      'PATCH',
      `/v1/evidence/${id('audio')}/transcript`,
      { segments: [{ id: id('audio'), content: 'x' }] },
    ],
    ['POST', '/v1/captures', { space_id: space, kind: 'text', device_id: NO_DEVICE, text: 'x' }],
  ] as ['GET' | 'POST' | 'PATCH', string, object?][];

const outcome = async (
  who: Person,
  [method, url, body]: ['GET' | 'POST' | 'PATCH', string, object?],
) => {
  const response = await send(
    who,
    method,
    url,
    body ? { client_command_id: randomUUID(), ...body } : undefined,
  );
  let parsed: Record<string, unknown>;
  try {
    parsed = response.json();
  } catch {
    parsed = { raw: response.body };
  }
  delete parsed.request_id;
  return { status: response.statusCode, body: JSON.stringify(parsed) };
};

describe('what Lucia keeps in her personal space', () => {
  it('is there for Lucia, or the rest of this file proves nothing', async () => {
    const { lucia } = home;
    const seen = [];
    for (const [method, url, body] of listings(lucia.personalSpaceId)) {
      const response = await send(lucia, method, url, body);
      expect(response.statusCode, `${url} ${response.body}`).toBe(200);
      if (response.body.includes(SECRET)) seen.push(url.split('?')[0]);
    }
    expect(new Set(seen)).toEqual(
      new Set([
        '/v1/audit',
        '/v1/notifications',
        '/v1/changes',
        '/v1/missions',
        '/v1/mission-suggestions',
        '/v1/notes',
        '/v1/open-loops',
        '/v1/claims/review-queue',
        '/v1/graph',
        '/v1/entities',
        '/v1/evidence/audio',
        '/v1/search',
      ]),
    );
  });

  it.each(['ines', 'mariana'] as const)(
    'is in no listing, search or graph for %s',
    async (name) => {
      const who = home[name];
      const space = home.lucia.personalSpaceId;
      const ids = Object.values(hers);
      for (const [method, url, body] of listings(space)) {
        const response = await send(who, method, url, body);
        // Search repeats the scope it was asked for, whether or not there is anything there.
        const text = response.body.replace(`"searched_space_ids":["${space}"]`, '');
        expect(text, url).not.toContain(SECRET);
        expect(text, url).not.toContain(space);
        for (const id of ids) expect(text, url).not.toContain(id);
      }
    },
  );

  it.each(['ines', 'mariana'] as const)(
    'answers %s about a real id exactly as about one never issued',
    async (name) => {
      const who = home[name];
      const real = byId(home.lucia.personalSpaceId, (of) => hers[of]);
      const invented = byId(randomUUID(), () => randomUUID());
      for (const [index, request] of real.entries()) {
        const actual = await outcome(who, request);
        const expected = await outcome(who, invented[index]!);
        expect(actual, `${request[0]} ${request[1]}`).toEqual(expected);
        expect([400, 403, 404], request[1]).toContain(actual.status);
        // 400 would mean the request never got as far as the question.
        if (actual.status === 400) throw new Error(`malformed probe: ${request[1]} ${actual.body}`);
      }
    },
  );

  it('is in no row of any table the API role can read as somebody else', async () => {
    const tables = await db.migratorPool.query<{ name: string }>(
      `SELECT c.relname AS name FROM pg_class c
        WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p') ORDER BY 1`,
    );
    const space = home.lucia.personalSpaceId;
    const secrets = [SECRET, space, ...Object.values(hers)];
    const look = (who: Person, table: string) =>
      as(db.appPool, home.organizationId, who.userId, [space, who.personalSpaceId], async (c) => {
        const { rows } = await c.query<{ row: string }>(
          `SELECT to_jsonb(t)::text AS row FROM ${table} t`,
        );
        return rows.filter(({ row }) => secrets.some((secret) => row.includes(secret))).length;
      });
    let visibleToHer = 0;
    for (const { name } of tables.rows) {
      for (const who of [home.ines, home.mariana]) {
        const found = await look(who, name).catch((error: { code: string }) => {
          // No privilege on the table at all, or on one of its columns.
          expect(error.code, name).toBe('42501');
          return 0;
        });
        expect(found, `${name} as ${who.username}`).toBe(0);
      }
      visibleToHer += (await look(home.lucia, name).catch(() => 0)) > 0 ? 1 : 0;
    }
    // The same query does find them for the person whose they are.
    expect(visibleToHer).toBeGreaterThan(15);
  });

  it('cannot be linked to from outside, which would confirm that it exists', async () => {
    const { mariana } = home;
    const mine = mariana.personalSpaceId;
    const probes: [string, (id: string) => object, keyof typeof hers][] = [
      ['/v1/open-loops', (id) => ({ question: 'x', mission_id: id }), 'mission'],
      ['/v1/decisions', (id) => ({ title: 'x', statement: 'x', mission_id: id }), 'mission'],
      [
        '/v1/decisions',
        (id) => ({ title: 'x', statement: 'x', supersedes_decision_id: id }),
        'decision',
      ],
      ['/v1/outcomes', (id) => ({ statement: 'x', result: 'success', mission_id: id }), 'mission'],
      [
        '/v1/outcomes',
        (id) => ({ statement: 'x', result: 'success', decision_id: id }),
        'decision',
      ],
      ['/v1/claims/proposals', (id) => ({ statement: 'x', mission_id: id }), 'mission'],
      ['/v1/claims/proposals', (id) => ({ statement: 'x', depends_on: [id] }), 'claim'],
      [
        '/v1/claims/proposals',
        (id) => ({ statement: 'x', support: [{ evidence_id: id }] }),
        'evidence',
      ],
      ['/v1/missions', (id) => ({ title: 'x', objective: 'x', intent_id: id }), 'mission'],
    ];
    for (const [url, body, of] of probes) {
      const ask = async (id: string) => {
        const response = await send(mariana, 'POST', url, command(mine, body(id)));
        // Repeating the caller's own id back to them says nothing.
        return [response.statusCode, String(response.json().detail).replace(id, 'ID')];
      };
      const [status, detail] = await ask(hers[of]);
      expect(status, `${url} ${of}`).toBeGreaterThanOrEqual(400);
      expect(status, `${url} ${of} ${detail}`).toBeLessThan(500);
      expect([status, detail], `${url} ${of}`).toEqual(await ask(randomUUID()));
    }
  });

  it('is not given away by a command id or a recording two people happen to share', async () => {
    const id = randomUUID();
    const post = (who: Person, text: string) =>
      send(who, 'POST', '/v1/captures', {
        client_command_id: id,
        space_id: who.personalSpaceId,
        kind: 'text',
        device_id: NO_DEVICE,
        text,
      });
    expect((await post(home.lucia, 'hers')).statusCode).toBe(201);
    expect((await post(home.mariana, 'mine')).statusCode).toBe(201);

    // The same bytes as Lucia's recording. It used to be stored for the first person only.
    const bytes = Buffer.from(`${SECRET} recording`);
    const { evidenceId } = await record(home.mariana, home.mariana.personalSpaceId, bytes, 'call');
    const played = await send(home.mariana, 'GET', `/v1/evidence/${evidenceId}/content`);
    expect(played.statusCode).toBe(200);
    expect(played.rawPayload.equals(bytes)).toBe(true);
    // Whoever signs in next on this browser must not be served it from the cache.
    expect(played.headers['cache-control']).toBe('private, no-cache');
  });

  it('is not hinted at when somebody names a space the same', async () => {
    const slugs = await Promise.all(
      [home.lucia, home.mariana].map(async (who) =>
        (await send(who, 'POST', '/v1/spaces', { name: 'Same name', kind: 'home' })).json(),
      ),
    );
    expect(slugs[0].slug).toMatch(/^same-name-[0-9a-f]{12}$/);
    expect(slugs[1].slug).toMatch(/^same-name-[0-9a-f]{12}$/);
  });
});

describe('the shared space', () => {
  it('is written and read by both, and not by the administrator until invited', async () => {
    const { ines, lucia, mariana } = home;
    const porto = await sharedSpace(lucia, mariana);
    expect((await capture(lucia, porto, 'Flights to Porto booked')).statusCode).toBe(201);
    expect((await capture(mariana, porto, 'Hotel in Porto booked')).statusCode).toBe(201);
    const read = async (who: Person) => {
      const response = await send(who, 'GET', `/v1/changes?space_ids=${porto}`);
      return response.json().items?.length ?? 0;
    };
    expect(await read(lucia)).toBeGreaterThanOrEqual(2);
    expect(await read(mariana)).toBe(await read(lucia));
    await index();
    for (const [who, found] of [
      [lucia, true],
      [mariana, true],
      [ines, false],
    ] as const) {
      const hits = await send(who, 'POST', '/v1/search', { query: 'Porto', space_ids: [porto] });
      expect(hits.body.includes('Flights') && hits.body.includes('Hotel'), who.username).toBe(
        found,
      );
    }
    expect(await read(ines)).toBe(0);
    expect((await capture(ines, porto, 'Hello?')).statusCode).toBe(404);

    // /v1/me is what every client builds its space picker from.
    const me = (await send(mariana, 'GET', '/v1/me')).json();
    expect(me.user.username).toBe('mariana');
    expect(me.organizations).toMatchObject([{ id: home.organizationId, role: 'member' }]);
    const spaces = me.spaces as { id: string; kind: string; role: string; name: string }[];
    expect(spaces.find((space) => space.id === porto)).toMatchObject({
      name: 'Porto',
      kind: 'project',
      role: 'editor',
    });
    expect(spaces.find((space) => space.id === mariana.personalSpaceId)).toMatchObject({
      kind: 'personal',
      role: 'owner',
    });

    await send(lucia, 'POST', `/v1/spaces/${porto}/members`, {
      username: ines.username,
      role: 'reader',
    });
    expect(await read(ines)).toBe(await read(lucia));
    // A reader knows the space, so the refusal can say what the matter is.
    expect((await capture(ines, porto, 'Hello?')).statusCode).toBe(403);
  });

  it('does not show a pack compiled partly from a private space', async () => {
    const { lucia, mariana } = home;
    const porto = await sharedSpace(lucia, mariana);
    const mission = (
      await send(
        lucia,
        'POST',
        '/v1/missions',
        command(porto, { title: 'Porto', objective: 'Go to Porto' }),
      )
    ).json().mission_id as string;
    const packs = async () =>
      (
        await as(db.appPool, home.organizationId, mariana.userId, [porto], (c) =>
          c.query('SELECT id FROM context_compilations WHERE mission_id = $1', [mission]),
        )
      ).rows.length;
    expect((await compile(lucia, mission, [porto, lucia.personalSpaceId])).statusCode).toBe(200);
    expect(await packs()).toBe(0);
    expect((await compile(lucia, mission, [porto])).statusCode).toBe(200);
    expect(await packs()).toBe(1);
    // Naming a space one cannot read leaves no trace of it and changes nothing.
    expect((await compile(mariana, mission, [porto, lucia.personalSpaceId])).statusCode).toBe(200);
    expect(await packs()).toBe(2);
  });

  it('takes its notifications with it when somebody leaves', async () => {
    const { lucia, mariana } = home;
    const porto = await sharedSpace(lucia, mariana);
    await notify(db.appPool, {
      organizationId: home.organizationId,
      spaceId: porto,
      userId: mariana.userId,
      kind: 'ingest',
      priority: 'normal',
      title: 'Boarding passes',
    } as never);
    const inbox = async () => (await send(mariana, 'GET', '/v1/notifications')).body;
    expect(await inbox()).toContain('Boarding passes');
    expect((await send(mariana, 'POST', `/v1/spaces/${porto}/leave`)).statusCode).toBe(204);
    expect(await inbox()).not.toContain('Boarding passes');
  });
});

describe('access ends at once', () => {
  interface Stream {
    frames: { type: string; payload?: unknown }[];
    closed: Promise<number>;
    isOpen: () => boolean;
  }
  /** Opens a change stream the way a browser does and waits until it is ready. */
  async function stream(who: Pick<Person, 'token'>, spaceIds: string[]): Promise<Stream> {
    const issued = await send(who, 'POST', '/v1/realtime/tickets', { space_ids: spaceIds });
    expect(issued.statusCode, issued.body).toBe(201);
    return connect(issued.json().ticket);
  }
  async function connect(ticket: string): Promise<Stream> {
    const { port } = app.server.address() as AddressInfo;
    const socket = new WebSocket(`ws://127.0.0.1:${port}/v1/realtime?ticket=${ticket}`);
    const frames: Stream['frames'] = [];
    const closed = new Promise<number>((resolve) =>
      socket.addEventListener('close', (event) => resolve(event.code)),
    );
    const first = once(socket, 'message');
    socket.addEventListener('message', (event) => frames.push(JSON.parse(String(event.data))));
    await first;
    return { frames, closed, isOpen: () => socket.readyState === WebSocket.OPEN };
  }
  const changes = (s: Stream) => s.frames.filter((frame) => frame.type === 'change').length;
  const settle = () => new Promise((resolve) => setTimeout(resolve, 200));

  it('for a removed member, in the browser and on an open stream', async () => {
    const { lucia, mariana } = home;
    const porto = await sharedSpace(lucia, mariana);
    const hersToo = await stream(mariana, [porto]);
    const owner = await stream(lucia, [porto]);
    await capture(lucia, porto, 'Before');
    await settle();
    expect([changes(hersToo), changes(owner)]).toEqual([1, 1]);

    const removed = await send(lucia, 'DELETE', `/v1/spaces/${porto}/members/${mariana.userId}`);
    expect(removed.statusCode).toBe(204);
    expect(await hersToo.closed).toBe(4401);
    await capture(lucia, porto, 'After');
    await settle();
    expect([changes(hersToo), changes(owner)]).toEqual([1, 2]);
    expect(owner.isOpen()).toBe(true);
    expect((await capture(mariana, porto, 'Still here?')).statusCode).toBe(404);
    expect((await send(mariana, 'GET', '/v1/spaces')).body).not.toContain(porto);
  });

  it('for one space of several, without ending the stream', async () => {
    const { lucia, mariana } = home;
    const porto = await sharedSpace(lucia, mariana);
    const open = await stream(mariana, [porto, mariana.personalSpaceId]);
    await send(lucia, 'DELETE', `/v1/spaces/${porto}/members/${mariana.userId}`);
    await capture(lucia, porto, 'Not for her');
    await capture(mariana, mariana.personalSpaceId, 'For her');
    await settle();
    expect(changes(open)).toBe(1);
    expect(open.isOpen()).toBe(true);
  });

  it('even when the change is made behind the back of the API', async () => {
    const { lucia, mariana } = home;
    const porto = await sharedSpace(lucia, mariana);
    const open = await stream(mariana, [porto]);
    await db.migratorPool.query(
      'DELETE FROM space_memberships WHERE space_id = $1 AND user_id = $2',
      [porto, mariana.userId],
    );
    await capture(lucia, porto, 'Unseen');
    expect(await open.closed).toBe(4401);
    expect(changes(open)).toBe(0);
  });

  it('for a ticket issued before the access ended', async () => {
    const { lucia, mariana } = home;
    const porto = await sharedSpace(lucia, mariana);
    const issued = await send(mariana, 'POST', '/v1/realtime/tickets', { space_ids: [porto] });
    await send(lucia, 'DELETE', `/v1/spaces/${porto}/members/${mariana.userId}`);
    const refused = await connect(issued.json().ticket);
    expect(refused.frames[0]!.type).toBe('error');
    expect(await refused.closed).toBe(4401);
  });

  it('for a disabled person, in the browser, on a device and on both of their streams', async () => {
    const guest = await addPerson(db, home.organizationId, 'Visitor', 'member');
    const device = await db.migratorPool.query<{ id: string }>(
      `INSERT INTO devices (user_id, name, platform, public_key, key_algorithm)
       VALUES ($1, 'phone', 'mobile', 'k', 'ecdsa-p256') RETURNING id`,
      [guest.userId],
    );
    const built = await productionApp(db);
    const phone = {
      token: await built.deviceSessions!.issue({
        deviceId: device.rows[0]!.id,
        userId: guest.userId,
      }),
    };
    await built.app.close();
    const streams = [
      await stream(guest, [guest.personalSpaceId]),
      await stream(phone, [guest.personalSpaceId]),
    ];
    for (const who of [guest, phone]) {
      expect((await send(who, 'GET', '/v1/me')).statusCode).toBe(200);
    }
    const disabled = await send(home.ines, 'PATCH', `/v1/admin/people/${guest.userId}`, {
      disabled: true,
    });
    expect(disabled.statusCode, disabled.body).toBe(204);
    for (const who of [guest, phone]) {
      expect((await send(who, 'GET', '/v1/me')).statusCode).toBe(401);
    }
    expect(await Promise.all(streams.map((s) => s.closed))).toEqual([4401, 4401]);
  });

  it('for a stream whose own session signed out, and not for another of the same person', async () => {
    const guest = await addPerson(db, home.organizationId, 'Twice', 'member');
    const second = (
      await send(null, 'POST', '/v1/auth/login', {
        username: 'twice',
        password: 'a perfectly fine passphrase',
      })
    ).json();
    const kept = await stream(guest, [guest.personalSpaceId]);
    const ended = await stream({ token: second.access_token }, [guest.personalSpaceId]);
    const out = await send({ token: second.access_token }, 'POST', '/v1/auth/logout');
    expect(out.statusCode).toBe(204);
    expect(await ended.closed).toBe(4401);
    expect(kept.isOpen()).toBe(true);
    // The sweep reaches a session ended by the clock or from the command line.
    await db.migratorPool.query('DELETE FROM local_sessions WHERE user_id = $1', [guest.userId]);
    await broadcaster.recheck();
    expect(await kept.closed).toBe(4401);
  });
});

describe('the compute worker', () => {
  it('processes every space, and its credential opens no route a person uses', async () => {
    const token = await send(null, 'POST', '/v1/auth/token', {
      grant_type: 'client_credentials',
      client_id: 'meridian-worker',
      client_secret: 'household-worker-secret',
    });
    expect(token.statusCode, token.body).toBe(200);
    const worker = { token: token.json().access_token as string };
    const registered = await send(worker, 'POST', '/v1/workers/register', {
      name: 'gpu',
      capabilities: ['embed'],
    });
    expect(registered.statusCode, registered.body).toBe(201);

    // MCP is an HTTP client of these same routes, so what is refused here is refused there.
    const space = home.lucia.personalSpaceId;
    for (const [method, url, body] of [
      ...listings(space),
      ...byId(space, (of) => hers[of]),
      ['GET', '/v1/admin/people'] as ['GET', string],
    ]) {
      const response = await send(
        worker,
        method,
        url,
        body && { client_command_id: randomUUID(), ...body },
      );
      expect(response.statusCode, url).toBe(401);
      expect(response.body, url).not.toContain(SECRET);
    }
  });

  it('is the only one handed work from a space nobody granted it', async () => {
    const other = await db.migratorPool.query<{ id: string }>(
      `INSERT INTO service_principals (organization_id, name, kind, client_id, secret_hash,
                                       capabilities)
       VALUES ($1, 'Somebody''s agent', 'worker', 'some-agent', 'x', '["embed"]'::jsonb)
       RETURNING id`,
      [home.organizationId],
    );
    const space = home.lucia.personalSpaceId;
    await db.migratorPool.query(
      `INSERT INTO ai_jobs (organization_id, space_id, job_type, payload, sensitivity,
                            required_capability)
       VALUES ($1, $2, 'embed', $3, 'internal', 'embed')`,
      [home.organizationId, space, JSON.stringify({ text: SECRET })],
    );
    const lease = async (principal: string) => {
      const registered = await db.migratorPool.query<{ id: string }>(
        `SELECT register_compute_worker($1, 'w', '["embed"]'::jsonb, 'secret', 'test') AS id`,
        [principal],
      );
      const { rows } = await db.appPool.query(
        `SELECT payload FROM lease_ai_jobs($1, $2, ARRAY['embed'], 10, 60)`,
        [registered.rows[0]!.id, principal],
      );
      return JSON.stringify(rows);
    };
    expect(await lease(other.rows[0]!.id)).toBe('[]');
    expect(await lease(home.workerId)).toContain(SECRET);
  });
});
