import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { DEV_CLIENT_SECRET, DEV_ISSUER, SEED } from '@robbie-brain/db';
import { hashPayload } from '@robbie-brain/domain';
import { buildApp } from '../../services/brain-api/src/app.js';
import { DevIssuerProvider } from '../../services/brain-api/src/modules/identity/infrastructure/dev-issuer.js';
import { executeCommand } from '../../services/brain-api/src/modules/journal/application/command-bus.js';
import {
  answerOpenLoopHandler,
  transitionMissionHandler,
} from '../../services/brain-api/src/modules/missions/application/handlers.js';
import { startTestDatabase, type TestDatabase } from '../helpers/database.js';

/**
 * `GET /v1/open-loops` and the mission commands in the offline batch (ADR 0023 addendum).
 *
 * Two properties matter most. The list must show exactly what `GET /v1/missions` would show
 * (tenant transaction plus explicit organization and space filters) and must never present an
 * agent's suggestion as a settled answer. And the batch must carry no authority of its own:
 * mission commands run the same handlers, so the rules written there are the rules that apply.
 */

const SECRET = 'integration-test-secret-at-least-16';
const ORG = SEED.alice.organizationId;
const SPACE = SEED.alice.spaceId;

let db: TestDatabase;
let app: FastifyInstance;
let storeRoot: string;
let aliceToken: string;
let bobToken: string;
let agentToken: string;
let otherSpace: string;

const asUser = (token: string, organizationId = ORG) => ({
  authorization: `Bearer ${token}`,
  'x-robbie-organization': organizationId,
  'content-type': 'application/json',
});

const asAgent = () => ({
  authorization: `Bearer ${agentToken}`,
  'x-robbie-organization': ORG,
  'content-type': 'application/json',
});

const agent = { type: 'service_principal' as const, id: SEED.alice.servicePrincipalId };

/** What an agent's request reaches: the same command bus and handler the routes call. */
const asAgentCommand = <P, R>(
  commandType: string,
  payload: P,
  handler: Parameters<typeof executeCommand<P, R>>[2],
) =>
  executeCommand(
    db.appPool,
    {
      clientCommandId: crypto.randomUUID(),
      commandType,
      organizationId: ORG,
      spaceId: SPACE,
      actor: agent,
      payload,
      requestId: crypto.randomUUID(),
      traceId: crypto.randomUUID(),
    },
    handler,
  );

const post = (url: string, payload: unknown, token = aliceToken, org = ORG) =>
  app.inject({ method: 'POST', url, headers: asUser(token, org), payload: payload as object });

const list = (query: string, token = aliceToken, org = ORG) =>
  app.inject({ method: 'GET', url: `/v1/open-loops?${query}`, headers: asUser(token, org) });

async function createMission(title: string): Promise<string> {
  const res = await post('/v1/missions', {
    client_command_id: crypto.randomUUID(),
    space_id: SPACE,
    title,
    objective: `Objective of ${title}`,
  });
  expect(res.statusCode).toBe(201);
  return res.json().mission_id as string;
}

async function createLoop(question: string, missionId?: string, space = SPACE): Promise<string> {
  const res = await post('/v1/open-loops', {
    client_command_id: crypto.randomUUID(),
    space_id: space,
    question,
    ...(missionId ? { mission_id: missionId } : {}),
  });
  expect(res.statusCode).toBe(201);
  return res.json().open_loop_id as string;
}

function envelope(commandType: string, payload: unknown, overrides: Record<string, unknown> = {}) {
  return {
    client_command_id: crypto.randomUUID(),
    device_id: SEED.alice.deviceId,
    issued_at: new Date().toISOString(),
    space_id: SPACE,
    command_type: commandType,
    payload_hash: hashPayload(payload),
    payload,
    ...overrides,
  };
}

const versionOf = async (missionId: string): Promise<number> => {
  const { rows } = await db.migratorPool.query<{ version: number }>(
    `SELECT version FROM aggregate_versions WHERE aggregate_id = $1`,
    [missionId],
  );
  return rows[0]!.version;
};

const batch = (commands: unknown[], headers = asUser(aliceToken)) =>
  app.inject({
    method: 'POST',
    url: '/v1/client-commands/batch',
    headers,
    payload: { commands },
  });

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

  const issuer = new DevIssuerProvider({
    issuer: DEV_ISSUER,
    audience: 'robbie-brain-api',
    secret: SECRET,
  });
  aliceToken = await issuer.issue({
    subject: 'alice',
    email: SEED.alice.email,
    deviceId: SEED.alice.deviceId,
  });
  bobToken = await issuer.issue({
    subject: 'bob',
    email: SEED.bob.email,
    deviceId: SEED.bob.deviceId,
  });
  const token = await app.inject({
    method: 'POST',
    url: '/v1/auth/token',
    payload: {
      grant_type: 'client_credentials',
      client_id: 'alice-agent',
      client_secret: DEV_CLIENT_SECRET,
    },
  });
  agentToken = token.json().access_token;

  const second = await db.migratorPool.query<{ id: string }>(
    `INSERT INTO spaces (organization_id, slug, name, kind)
     VALUES ($1,'porto','Porto','project') RETURNING id`,
    [ORG],
  );
  otherSpace = second.rows[0]!.id;
}, 240_000);

afterAll(async () => {
  await app?.close();
  await db?.stop();
  if (storeRoot) await rm(storeRoot, { recursive: true, force: true });
});

describe('GET /v1/open-loops', () => {
  it('lists open loops by default, with the mission title, and filters by status and mission', async () => {
    const mission = await createMission('Halcyon launch');
    const withMission = await createLoop('Who signs off Halcyon?', mission);
    const loose = await createLoop('Where is Lucia travelling?');
    const answered = await createLoop('Is Meridian ready?');
    expect(
      (
        await post(`/v1/open-loops/${answered}/answer`, {
          client_command_id: crypto.randomUUID(),
          answer: 'Yes',
        })
      ).json().answer_state,
    ).toBe('answered');

    const open = await list(`space_ids=${SPACE}`);
    expect(open.statusCode).toBe(200);
    const items = open.json().items as { id: string; mission_title: string | null }[];
    const ids = items.map((i) => i.id);
    expect(ids).toContain(withMission);
    expect(ids).toContain(loose);
    expect(ids).not.toContain(answered);
    expect(items.find((i) => i.id === withMission)?.mission_title).toBe('Halcyon launch');
    expect(items.find((i) => i.id === loose)?.mission_title).toBeNull();

    const done = (await list(`space_ids=${SPACE}&status=answered`)).json().items as {
      id: string;
      answer: string;
    }[];
    expect(done.map((i) => i.id)).toEqual([answered]);
    expect(done[0]?.answer).toBe('Yes');
    expect((done[0] as { unconfirmed_answer?: unknown }).unconfirmed_answer).toBeNull();

    const byMission = (await list(`space_ids=${SPACE}&mission_id=${mission}`)).json().items as {
      id: string;
    }[];
    expect(byMission.map((i) => i.id)).toEqual([withMission]);
  });

  it('pages with a cursor without repeating or skipping', async () => {
    const mission = await createMission('Paging');
    const created: string[] = [];
    for (let i = 0; i < 5; i += 1) created.push(await createLoop(`Question ${i}`, mission));

    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const res = await list(
        `space_ids=${SPACE}&mission_id=${mission}&limit=2${cursor ? `&cursor=${cursor}` : ''}`,
      );
      expect(res.statusCode).toBe(200);
      const body = res.json() as { items: { id: string }[]; next_cursor: string | null };
      expect(body.items.length).toBeLessThanOrEqual(2);
      seen.push(...body.items.map((i) => i.id));
      cursor = body.next_cursor;
      pages += 1;
    } while (cursor && pages < 10);

    expect(pages).toBe(3);
    expect([...seen].sort()).toEqual([...created].sort());
    expect(new Set(seen).size).toBe(5);

    const bad = await list(`space_ids=${SPACE}&cursor=not-a-cursor`);
    expect(bad.statusCode).toBe(400);

    // Well-shaped cursors with a bad timestamp or uuid are a 400, not a cast error (500).
    const forge = (ts: string, id: string) =>
      Buffer.from(`v1:${ts}|${id}`, 'utf8').toString('base64url');
    const goodId = crypto.randomUUID();
    for (const cursor of [
      forge('yesterday', goodId),
      forge('2026-13-45 99:99:99+00', goodId),
      forge('2026-12-21 10:00:00+00', 'zzzzzzzz-zzzz-zzzz-zzzz-zzzzzzzzzzzz'),
      forge('2026-12-21 10:00:00+00', '12345678901234567890123456789012345-'),
      forge("2026-12-21'; DROP TABLE x;--", goodId),
    ]) {
      const res = await list(`space_ids=${SPACE}&cursor=${cursor}`);
      expect(res.statusCode).toBe(400);
    }
    const ok = await list(`space_ids=${SPACE}&cursor=${forge('2999-01-01 00:00:00+00', goodId)}`);
    expect(ok.statusCode).toBe(200);
  });

  it('exposes an agent-closed legacy answer only as unconfirmed, never as answer', async () => {
    const loop = await createLoop('Legacy closed by an agent');
    await db.migratorPool.query(
      `UPDATE open_loops SET status = 'answered', answer = 'Agent said so', answered_at = now(),
              answered_by = NULL WHERE id = $1`,
      [loop],
    );
    const item = (
      (await list(`space_ids=${SPACE}&status=answered&limit=200`)).json().items as {
        id: string;
        answer: string | null;
        unconfirmed_answer: { is_confirmed: boolean; answer: string } | null;
      }[]
    ).find((i) => i.id === loop)!;
    expect(item.answer).toBeNull();
    expect(item.unconfirmed_answer).toMatchObject({ is_confirmed: false, answer: 'Agent said so' });
  });

  it('shows a caller who can read two spaces only the one they name', async () => {
    await db.migratorPool.query(
      `INSERT INTO grants (organization_id, space_id, subject_type, subject_id, permission,
                           granted_by, reason)
       VALUES ($1,$2,'user',$3,'write',$3,'second space for the test')
       ON CONFLICT DO NOTHING`,
      [ORG, otherSpace, SEED.alice.userId],
    );
    const inPorto = await db.migratorPool.query<{ id: string }>(
      `INSERT INTO open_loops (organization_id, space_id, question)
       VALUES ($1,$2,'Porto budget question') RETURNING id`,
      [ORG, otherSpace],
    );
    const both = (await list(`space_ids=${SPACE},${otherSpace}&limit=200`)).json().items as {
      id: string;
    }[];
    expect(both.map((i) => i.id)).toContain(inPorto.rows[0]!.id);
    const named = (await list(`space_ids=${SPACE}&limit=200`)).json().items as { id: string }[];
    expect(named.map((i) => i.id)).not.toContain(inPorto.rows[0]!.id);
  });

  it('does not reveal a mission in a space the caller did not name', async () => {
    // A loop in the caller's space linked (as legacy or hand-made data could be) to a mission
    // in a space the caller does not read.
    await db.migratorPool.query(
      `INSERT INTO grants (organization_id, space_id, subject_type, subject_id, permission,
                           granted_by, reason)
       VALUES ($1,$2,'user',$3,'write',$3,'second space for the test')
       ON CONFLICT DO NOTHING`,
      [ORG, otherSpace, SEED.alice.userId],
    );
    const hiddenMission = await db.migratorPool.query<{ id: string }>(
      `INSERT INTO missions (organization_id, space_id, title, objective, created_by, source_type,
                             source_id, state)
       VALUES ($1,$2,'Porto hidden mission','o',$3,'user',$3,'draft') RETURNING id`,
      [ORG, otherSpace, SEED.alice.userId],
    );
    const hiddenId = hiddenMission.rows[0]!.id;
    const loop = await createLoop('Linked across spaces');
    await db.migratorPool.query(`UPDATE open_loops SET mission_id = $2 WHERE id = $1`, [
      loop,
      hiddenId,
    ]);

    const named = (await list(`space_ids=${SPACE}&limit=200`)).json().items as {
      id: string;
      mission_id: string | null;
      mission_title: string | null;
    }[];
    const item = named.find((i) => i.id === loop)!;
    expect(item.mission_id).toBeNull();
    expect(item.mission_title).toBeNull();
    expect(JSON.stringify(named)).not.toContain(hiddenId);

    // Filtering by the hidden mission's id must not confirm the link either.
    const probe = await list(`space_ids=${SPACE}&mission_id=${hiddenId}`);
    expect(probe.json().items).toEqual([]);
  });

  it('refuses to create a loop linked to a mission in another space or one that does not exist', async () => {
    const elsewhere = await db.migratorPool.query<{ id: string }>(
      `INSERT INTO missions (organization_id, space_id, title, objective, created_by, source_type,
                             source_id, state)
       VALUES ($1,$2,'Porto other mission','o',$3,'user',$3,'draft') RETURNING id`,
      [ORG, otherSpace, SEED.alice.userId],
    );
    for (const missionId of [elsewhere.rows[0]!.id, crypto.randomUUID()]) {
      const res = await post('/v1/open-loops', {
        client_command_id: crypto.randomUUID(),
        space_id: SPACE,
        question: 'Cross-space link',
        mission_id: missionId,
      });
      expect(res.statusCode).toBe(404);
    }
  });

  it('requires named spaces, like the mission list', async () => {
    expect((await list('limit=5')).statusCode).toBe(400);
  });

  it('shows nothing from another space or another tenant', async () => {
    const hidden = await createLoop('Only visible elsewhere', undefined, SPACE);
    await db.migratorPool.query(
      `INSERT INTO open_loops (organization_id, space_id, question) VALUES ($1,$2,'Porto secret')`,
      [ORG, otherSpace],
    );
    await db.migratorPool.query(
      `INSERT INTO open_loops (organization_id, space_id, question) VALUES ($1,$2,'Mariana secret')`,
      [SEED.bob.organizationId, SEED.bob.spaceId],
    );

    // Alice names her space: the loop in her other space is not returned.
    const mine = (await list(`space_ids=${SPACE}&limit=200`)).json().items as {
      id: string;
      question: string;
    }[];
    expect(mine.map((i) => i.id)).toContain(hidden);
    expect(mine.some((i) => /secret/.test(i.question))).toBe(false);

    // Naming a space in another tenant returns nothing.
    for (const space of [SEED.bob.spaceId]) {
      const res = await list(`space_ids=${space}`);
      expect(res.statusCode).toBe(200);
      expect(res.json().items).toEqual([]);
    }

    // Bob sees nothing of Alice's, whether he names her space under his or her organization.
    const asBob = await list(`space_ids=${SPACE}`, bobToken, SEED.bob.organizationId);
    expect(asBob.statusCode).toBe(200);
    expect(asBob.json().items).toEqual([]);
    const crossed = await list(`space_ids=${SPACE}`, bobToken, ORG);
    expect(crossed.statusCode === 200 ? crossed.json().items : []).toEqual([]);

    // And Bob's own loop is visible to him only.
    const bobs = (
      await list(`space_ids=${SEED.bob.spaceId}`, bobToken, SEED.bob.organizationId)
    ).json().items as { question: string }[];
    expect(bobs.map((i) => i.question)).toContain('Mariana secret');
  });

  it('marks an agent’s suggested answer as a proposal and never as the answer', async () => {
    const loop = await createLoop('Which port does Halcyon use?');
    // Agents do not authenticate to the user routes, so the proposal is made where the route
    // would make it: the same command bus and handler.
    const proposed = await asAgentCommand(
      'open_loop.answer',
      { openLoopId: loop, answer: 'Probably 8443' },
      answerOpenLoopHandler,
    );
    expect(proposed.result).toMatchObject({ answerState: 'proposed' });

    const item = (
      (await list(`space_ids=${SPACE}&limit=200`)).json().items as {
        id: string;
        answer: string | null;
        status: string;
        proposal: { is_proposal: boolean; answer: string; proposed_by_agent_id: string } | null;
      }[]
    ).find((i) => i.id === loop)!;
    expect(item.status).toBe('open');
    expect(item.answer).toBeNull();
    expect(item.proposal).toMatchObject({
      is_proposal: true,
      answer: 'Probably 8443',
      proposed_by_agent_id: SEED.alice.servicePrincipalId,
    });

    // A person dismisses it: the loop stays open and the proposal is gone.
    await post(`/v1/open-loops/${loop}/proposed-answer/dismiss`, {
      client_command_id: crypto.randomUUID(),
    });
    const after = (
      (await list(`space_ids=${SPACE}&limit=200`)).json().items as {
        id: string;
        proposal: unknown;
      }[]
    ).find((i) => i.id === loop)!;
    expect(after.proposal).toBeNull();
  });

  it('is not reachable with an agent credential', async () => {
    const res = await app.inject({
      method: 'GET',
      url: `/v1/open-loops?space_ids=${SPACE}`,
      headers: asAgent(),
    });
    expect([401, 403]).toContain(res.statusCode);
  });
});

describe('mission commands in the client-commands batch', () => {
  it('creates a mission and moves it, as the single routes would', async () => {
    const created = envelope('mission.create', {
      title: 'Drafted on the train',
      objective: 'Plan Meridian',
      priority: 2,
    });
    const first = await batch([created]);
    expect(first.statusCode).toBe(200);
    expect(first.json().accepted).toBe(1);
    const missionId = first.json().results[0].result.missionId as string;
    // The create result carries the version a queued transition must name.
    const version = first.json().results[0].result.version as number;
    expect(version).toBe(1);

    const moved = await batch([
      envelope(
        'mission.transition',
        { mission_id: missionId, to_state: 'active' },
        { expected_version: version },
      ),
      envelope(
        'mission.transition',
        { mission_id: missionId, to_state: 'done', reason: 'Shipped' },
        { expected_version: version + 1 },
      ),
    ]);
    expect(moved.json().accepted).toBe(2);
    const { rows } = await db.migratorPool.query(
      'SELECT state, closed_at FROM missions WHERE id = $1',
      [missionId],
    );
    expect(rows[0].state).toBe('done');
    expect(rows[0].closed_at).not.toBeNull();

    // Visible exactly as a mission created online is.
    const listed = await app.inject({
      method: 'GET',
      url: `/v1/missions?space_ids=${SPACE}`,
      headers: asUser(aliceToken),
    });
    expect((listed.json().items as { id: string }[]).map((m) => m.id)).toContain(missionId);
  });

  it('keeps the handler’s rules: reason required, state machine, unknown mission', async () => {
    const missionId = await createMission('Rules');
    const res = await batch([
      envelope(
        'mission.transition',
        { mission_id: missionId, to_state: 'abandoned' },
        { expected_version: 1 },
      ),
      envelope(
        'mission.transition',
        { mission_id: missionId, to_state: 'review' },
        { expected_version: 1 },
      ),
      envelope(
        'mission.transition',
        { mission_id: crypto.randomUUID(), to_state: 'active' },
        { expected_version: 1 },
      ),
    ]);
    const body = res.json();
    expect(body.results[0].status).toBe('rejected');
    expect(body.results[0].problem.status).toBe(400);
    expect(body.results[1].status).toBe('rejected'); // draft → review is not a legal move
    expect(body.results[2].problem.status).toBe(404);
  });

  it('refuses an agent the whole batch, and the handler refuses it person-only moves', async () => {
    const missionId = await createMission('Agent attempts');
    const agentBatch = await app.inject({
      method: 'POST',
      url: '/v1/client-commands/batch',
      headers: asAgent(),
      payload: {
        commands: [envelope('mission.transition', { mission_id: missionId, to_state: 'active' })],
      },
    });
    expect([401, 403]).toContain(agentBatch.statusCode);

    // The rule itself lives in the handler the batch calls. An agent may move a mission to
    // review but never into 'done'; a person then closes it, through the batch.
    const move = (toState: string, reason?: string) =>
      asAgentCommand(
        'mission.transition',
        { missionId, toState, ...(reason ? { reason } : {}) },
        transitionMissionHandler,
      );
    await move('active');
    await expect(move('done', 'Because')).rejects.toMatchObject({
      problem: { status: 403 },
    });
    await move('review');
    const { rows } = await db.migratorPool.query('SELECT state FROM missions WHERE id = $1', [
      missionId,
    ]);
    expect(rows[0].state).toBe('review');

    const closed = await batch([
      envelope(
        'mission.transition',
        { mission_id: missionId, to_state: 'done', reason: 'Ok' },
        { expected_version: await versionOf(missionId) },
      ),
    ]);
    expect(closed.json().accepted).toBe(1);
  });

  it('requires expected_version for a queued transition, so a stale done cannot close a changed mission', async () => {
    const missionId = await createMission('Stale close');
    const res = await batch([
      envelope('mission.transition', { mission_id: missionId, to_state: 'active' }),
    ]);
    const body = res.json();
    expect(body.accepted).toBe(0);
    expect(body.results[0].status).toBe('rejected');
    expect(body.results[0].problem.status).toBe(400);
    expect(body.results[0].problem.detail).toMatch(/expected_version/);
    expect(body.results[0].retryable).toBe(false);
    const { rows } = await db.migratorPool.query('SELECT state FROM missions WHERE id = $1', [
      missionId,
    ]);
    expect(rows[0].state).toBe('draft');

    // Someone else moves it; the queued close, which names the version it saw, is refused.
    await post(`/v1/missions/${missionId}/transitions`, {
      client_command_id: crypto.randomUUID(),
      to_state: 'active',
    });
    const stale = await batch([
      envelope(
        'mission.transition',
        { mission_id: missionId, to_state: 'done', reason: 'Seen long ago' },
        { expected_version: 1 },
      ),
    ]);
    expect(stale.json().results[0].problem.status).toBe(409);
  });

  it('gives a snapshot whose version, not its revision, moves the mission', async () => {
    const missionId = await createMission('Opened, then started');
    // Something linked to the mission moves the journal position and leaves the version alone.
    await post('/v1/open-loops', {
      client_command_id: crypto.randomUUID(),
      space_id: SPACE,
      mission_id: missionId,
      question: 'Who books Porto?',
      loop_type: 'question',
    });
    const opened = await app.inject({
      method: 'GET',
      url: `/v1/missions/${missionId}?space_ids=${SPACE}`,
      headers: asUser(aliceToken),
    });
    const snapshot = opened.json() as { version: number; revision: number };
    expect(snapshot.version).toBe(await versionOf(missionId));
    expect(snapshot.revision).toBeGreaterThan(snapshot.version);

    const moved = await batch([
      envelope(
        'mission.transition',
        { mission_id: missionId, to_state: 'active' },
        { expected_version: snapshot.version },
      ),
    ]);
    expect(moved.json().results[0].status).toBe('accepted');
  });

  it('returns the version of a mission created directly, too', async () => {
    const res = await post('/v1/missions', {
      client_command_id: crypto.randomUUID(),
      space_id: SPACE,
      title: 'Versioned',
      objective: 'o',
    });
    expect(res.json().version).toBe(1);
  });

  it('reports a version conflict per item and applies nothing for it', async () => {
    const created = await batch([
      envelope('mission.create', { title: 'Versions', objective: 'o' }),
    ]);
    const missionId = created.json().results[0].result.missionId as string;

    const res = await batch([
      envelope(
        'mission.transition',
        { mission_id: missionId, to_state: 'active' },
        {
          expected_version: 99,
        },
      ),
      envelope(
        'mission.transition',
        { mission_id: missionId, to_state: 'active' },
        {
          expected_version: 1,
        },
      ),
    ]);
    const body = res.json();
    expect(body.results[0].status).toBe('rejected');
    expect(body.results[0].problem.status).toBe(409);
    expect(body.results[1].status).toBe('accepted');
    const { rows } = await db.migratorPool.query('SELECT state FROM missions WHERE id = $1', [
      missionId,
    ]);
    expect(rows[0].state).toBe('active');
  });

  it('replays by client_command_id and rejects the same id with a different payload', async () => {
    const command = envelope('mission.create', { title: 'Once', objective: 'o' });
    const first = await batch([command]);
    const second = await batch([command]);
    expect(second.json().replayed).toBe(1);
    expect(second.json().results[0].result.missionId).toBe(
      first.json().results[0].result.missionId,
    );
    const { rows } = await db.migratorPool.query(
      `SELECT count(*)::int AS n FROM missions WHERE title = 'Once'`,
    );
    expect(rows[0].n).toBe(1);

    const changed = { ...command, payload: { title: 'Twice', objective: 'o' } };
    changed.payload_hash = hashPayload(changed.payload);
    const clash = await batch([changed]);
    expect(clash.json().results[0].status).toBe('rejected');
  });

  it('cannot write into a space the caller cannot write to, nor move a mission from another space', async () => {
    const forbiddenSpace = await batch([
      envelope('mission.create', { title: 'Nope', objective: 'o' }, { space_id: SEED.bob.spaceId }),
    ]);
    expect(forbiddenSpace.json().results[0].problem.status).toBe(404);

    const missionId = await createMission('Home space');
    await db.migratorPool.query(
      `INSERT INTO grants (organization_id, space_id, subject_type, subject_id, permission,
                           granted_by, reason)
       VALUES ($1,$2,'user',$3,'write',$3,'second space for the test')
       ON CONFLICT DO NOTHING`,
      [ORG, otherSpace, SEED.alice.userId],
    );
    const wrongSpace = await batch([
      envelope(
        'mission.transition',
        { mission_id: missionId, to_state: 'active' },
        { space_id: otherSpace, expected_version: 1 },
      ),
    ]);
    expect(wrongSpace.json().results[0].problem.status).toBe(404);
    const { rows } = await db.migratorPool.query('SELECT state FROM missions WHERE id = $1', [
      missionId,
    ]);
    expect(rows[0].state).toBe('draft');
  });
});
