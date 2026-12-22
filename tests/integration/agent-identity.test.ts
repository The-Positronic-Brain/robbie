import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AgentSpace } from '@robbie-brain/contracts';
import { generateAgentToken, hashSetupCode, generateSetupCode } from '@robbie-brain/domain';
import { McpServer } from '../../packages/mcp-server/src/server.js';
import { TOOLS } from '../../packages/mcp-server/src/tools.js';
import {
  correctClaimHandler,
  retractClaimHandler,
} from '../../services/brain-api/src/modules/cognition/application/handlers.js';
import { executeCommand } from '../../services/brain-api/src/modules/journal/application/command-bus.js';
import { AGENT_ROUTES } from '../../services/brain-api/src/platform/agent-routes.js';
import { startTestDatabase, type TestDatabase } from '../helpers/database.js';
import { createHousehold, type Household, type Person } from '../helpers/household.js';
import { productionApp, sender, type Send } from '../helpers/production-app.js';

/**
 * Agents with an identity of their own (ADR 0029), over HTTP and through the real MCP server.
 */

let db: TestDatabase;
let app: FastifyInstance;
let deviceSessions: Awaited<ReturnType<typeof productionApp>>['deviceSessions'];
let home: Household;
let send: Send;
let lucia: Person;
let mariana: Person;
let baseUrl: string;
/** Lucia owns it and Mariana is an editor. One for each test. */
let shared: string;

type Agent = { id: string; token: string };

const sql = async <T extends object>(text: string, values: unknown[] = []) =>
  (await db.migratorPool.query<T>(text, values)).rows;

async function createAgent(
  who: Pick<Person, 'token'>,
  spaces: AgentSpace[],
  over: object = {},
): Promise<Agent> {
  const response = await send(who, 'POST', '/v1/agents', { name: 'Planner', spaces, ...over });
  expect(response.statusCode, response.body).toBe(201);
  expect(response.headers['cache-control']).toBe('no-store');
  return { id: response.json().agent_id, token: response.json().token };
}
const write = (space_id: string): AgentSpace => ({ space_id, permission: 'write' });
const read = (space_id: string): AgentSpace => ({ space_id, permission: 'read' });

const propose = (who: Pick<Person, 'token'>, over: object = {}) =>
  send(who, 'POST', '/v1/claims/proposals', {
    client_command_id: randomUUID(),
    space_id: shared,
    statement: `Halcyon flies ${randomUUID()}.`,
    ...over,
  });
const proposed = async (who: Pick<Person, 'token'>, over: object = {}): Promise<string> => {
  const response = await propose(who, over);
  expect(response.statusCode, response.body).toBe(201);
  return response.json().claim_id;
};
const accept = (who: Pick<Person, 'token'>, id: string) =>
  send(who, 'POST', `/v1/claims/${id}/accept`, {
    client_command_id: randomUUID(),
    user_assertion: true,
  });
const search = (who: Pick<Person, 'token'>, spaces: string[]) =>
  send(who, 'POST', '/v1/search', { query: 'halcyon', space_ids: spaces, strategy: 'lexical' });
const capture = (who: Pick<Person, 'token'>, over: object = {}) =>
  send(who, 'POST', '/v1/captures', {
    client_command_id: randomUUID(),
    device_id: randomUUID(),
    space_id: shared,
    kind: 'text',
    text: `Halcyon note ${randomUUID()}`,
    ...over,
  });
async function mission(): Promise<string> {
  const response = await send(lucia, 'POST', '/v1/missions', {
    client_command_id: randomUUID(),
    space_id: shared,
    title: 'Build the Halcyon glider',
    objective: 'Fly it over Porto',
  });
  expect(response.statusCode, response.body).toBe(201);
  return response.json().mission_id;
}

async function callTool(token: string, name: string, args: object) {
  const mcp = new McpServer({ baseUrl, token, organizationId: home.organizationId });
  const answer = await mcp.handle({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name, arguments: args },
  });
  const result = answer!.result as { content: { text: string }[]; isError?: boolean };
  expect(result.isError ?? false, result.content[0]!.text).toBe(false);
  return JSON.parse(result.content[0]!.text) as Record<string, string>;
}

beforeAll(async () => {
  db = await startTestDatabase();
  home = await createHousehold(db);
  ({ lucia, mariana } = home);
  ({ app, deviceSessions } = await productionApp(db));
  await app.listen({ port: 0, host: '127.0.0.1' });
  baseUrl = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  send = sender(app, home.organizationId);
  // The two already share a space, so every test can add by id without using up username attempts.
  const first = await send(lucia, 'POST', '/v1/spaces', { name: 'Home', kind: 'home' });
  const introduced = await send(lucia, 'POST', `/v1/spaces/${first.json().id}/members`, {
    username: mariana.username,
    role: 'reader',
  });
  expect(introduced.statusCode, introduced.body).toBe(204);
}, 240_000);

afterAll(async () => {
  await app?.close();
  await db?.stop();
});

beforeEach(async () => {
  const created = await send(lucia, 'POST', '/v1/spaces', { name: 'Porto', kind: 'project' });
  expect(created.statusCode, created.body).toBe(201);
  shared = created.json().id;
  const added = await send(lucia, 'POST', `/v1/spaces/${shared}/members`, {
    user_id: mariana.userId,
    role: 'editor',
  });
  expect(added.statusCode, added.body).toBe(204);
});

describe('the defect: an agent through the MCP server', () => {
  it('proposes a decision in its own name, which that token cannot settle', async () => {
    const agent = await createAgent(lucia, [write(shared)]);
    const missionId = await mission();
    const decided = await callTool(agent.token, 'brain_record_decision', {
      space_id: shared,
      mission_id: missionId,
      title: 'Wing',
      statement: 'The wing is foam.',
    });
    const [row] = await sql(
      `SELECT status, review_state, source_type, decided_by, decided_by_sp FROM decisions
        WHERE id = $1`,
      [decided.decision_id],
    );
    expect(row).toEqual({
      status: 'proposed',
      review_state: 'proposed',
      source_type: 'model',
      decided_by: null,
      decided_by_sp: agent.id,
    });
    const snapshot = await send(lucia, 'GET', `/v1/missions/${missionId}?space_ids=${shared}`);
    expect(snapshot.json().recent_decisions).toEqual([]);

    const noted = await callTool(agent.token, 'brain_capture', {
      space_id: shared,
      text: 'Foam is light.',
    });
    const claim = await callTool(agent.token, 'brain_propose_claim', {
      space_id: shared,
      statement: 'Foam is light.',
      support: [{ evidence_id: noted.evidence_id }],
    });
    expect((await accept(agent, claim.claim_id)).statusCode).toBe(403);
    expect((await accept(lucia, claim.claim_id)).statusCode).toBe(200);
  });

  it('does everything the tools offer, and is written down as the agent every time', async () => {
    const agent = await createAgent(lucia, [write(shared)]);
    const missionId = await mission();
    const spaces = { space_ids: [shared] };
    const noted = await callTool(agent.token, 'brain_capture', {
      space_id: shared,
      text: 'Halcyon needs a longer spar.',
    });
    const claimed = await callTool(agent.token, 'brain_propose_claim', {
      space_id: shared,
      mission_id: missionId,
      statement: 'The spar is short.',
      support: [{ evidence_id: noted.evidence_id }],
    });
    const reported = await callTool(agent.token, 'brain_report_outcome', {
      space_id: shared,
      mission_id: missionId,
      statement: 'It flew.',
      result: 'success',
    });
    await callTool(agent.token, 'brain_search', { query: 'halcyon', ...spaces });
    const pack = await callTool(agent.token, 'brain_context', {
      mission_id: missionId,
      ...spaces,
    });
    const provenance = await callTool(agent.token, 'brain_get', {
      claim_id: claimed.claim_id,
      ...spaces,
    });
    const timeline = await callTool(agent.token, 'brain_timeline', {
      mission_id: missionId,
      ...spaces,
    });

    const evidence = await sql(
      'SELECT created_by, created_by_sp, source_type, source_id FROM evidence WHERE id = $1',
      [noted.evidence_id],
    );
    expect(evidence).toEqual([
      { created_by: null, created_by_sp: agent.id, source_type: 'model', source_id: agent.id },
    ]);
    expect(
      await sql(
        `SELECT created_by, created_by_sp, source_type, verified_by, review_state FROM outcomes
          WHERE id = $1`,
        [reported.outcome_id],
      ),
    ).toEqual([
      {
        created_by: null,
        created_by_sp: agent.id,
        source_type: 'model',
        verified_by: 'agent_report',
        review_state: 'proposed',
      },
    ]);
    expect(
      await sql(
        `SELECT requested_by, requested_by_sp FROM context_requests r
           JOIN context_compilations c ON c.request_id = r.id WHERE c.id = $1`,
        [pack.compilation_id],
      ),
    ).toEqual([{ requested_by: null, requested_by_sp: agent.id }]);
    // Commands, events and the trail all name the agent, and none the person.
    for (const table of ['commands', 'audit_entries']) {
      const rows = await sql(
        `SELECT DISTINCT actor_type, actor_id FROM ${table}
          WHERE space_id = $1 AND actor_id <> $2`,
        [shared, lucia.userId],
      );
      expect(rows, table).toEqual([{ actor_type: 'service_principal', actor_id: agent.id }]);
    }
    const author = {
      id: agent.id,
      name: 'Planner',
      acts_for: { id: lucia.userId, display_name: 'Lucia' },
    };
    expect((provenance.claim as unknown as { agent: unknown }).agent).toEqual(author);
    const items = timeline.items as unknown as { event_type: string; agent: unknown }[];
    expect(items.find((i) => i.event_type === 'claim.proposed')!.agent).toEqual(author);
    expect(items.find((i) => i.event_type === 'mission.created')!.agent).toBeNull();

    // Another member of the space sees the same.
    const queue = await send(mariana, 'GET', `/v1/claims/review-queue?space_ids=${shared}`);
    expect(queue.json().items[0]).toMatchObject({ id: claimed.claim_id, agent: author });
  });
});

describe('what an agent reaches', () => {
  it('is what the MCP tools call', () => {
    const id = randomUUID();
    const called = TOOLS.map((tool) => {
      const path =
        typeof tool.path === 'string' ? tool.path : tool.path({ claim_id: id, mission_id: id });
      return `${tool.method} ${path.replace(id, ':id')}`;
    });
    expect([...AGENT_ROUTES].sort()).toEqual(called.sort());
  });

  /** Outside the auth hook: each has its own credential, and a test of its own below. */
  const OUTSIDE = [
    'GET /health',
    'GET /v1/realtime',
    'GET /v1/workers/jobs/:id/inputs/:name',
    'POST /v1/auth/login',
    'POST /v1/auth/setup',
    'POST /v1/auth/token',
    'POST /v1/devices/challenges',
    'POST /v1/devices/enroll',
    'POST /v1/devices/tokens',
    'POST /v1/workers/heartbeat',
    'POST /v1/workers/jobs/:id/complete',
    'POST /v1/workers/jobs/:id/fail',
    'POST /v1/workers/jobs/lease',
    'POST /v1/workers/register',
  ];

  it('is nothing else, on every route there is', async () => {
    const agent = await createAgent(lucia, [write(shared)]);
    const routes: { method: string; url: string }[] = [];
    // The same application with every handler replaced, so only what stands before them is asked.
    const probe = await productionApp(db, {}, (route) => {
      for (const method of [route.method].flat()) routes.push({ method, url: route.url });
      if (route.url === '/v1/realtime') return;
      delete route.schema;
      route.handler = (_request, reply) => void reply.code(299).send();
    });
    try {
      await probe.app.ready();
      const reached: string[] = [];
      for (const { method, url } of routes) {
        const name = `${method} ${url}`;
        if (url === '/v1/realtime') {
          if (method === 'GET') reached.push(name);
          continue;
        }
        const response = await probe.app.inject({
          method: method as 'GET',
          url: url.replaceAll(/:[A-Za-z_]+/g, randomUUID()),
          headers: {
            authorization: `Bearer ${agent.token}`,
            'x-robbie-organization': home.organizationId,
          },
          ...(method === 'GET' || method === 'HEAD' ? {} : { payload: {} }),
        });
        if (response.statusCode === 299) reached.push(name);
        else expect(response.statusCode, name).toBe(403);
      }
      expect(routes.length).toBeGreaterThan(60);
      expect(reached.filter((name) => !name.startsWith('HEAD ')).sort()).toEqual(
        [...AGENT_ROUTES, ...OUTSIDE].sort(),
      );
      // Fastify answers HEAD wherever there is a GET.
      for (const name of reached.filter((name) => name.startsWith('HEAD '))) {
        expect(OUTSIDE).toContain(name.replace('HEAD', 'GET'));
      }
    } finally {
      await probe.app.close();
    }
  });

  it('is no worker route, nor a worker token, and a worker reaches none of an agent’s', async () => {
    const agent = await createAgent(lucia, [write(shared)]);
    for (const [url, body] of [
      ['/v1/workers/register', { name: 'x', capabilities: ['embed'] }],
      ['/v1/workers/heartbeat', { worker_id: randomUUID() }],
      ['/v1/workers/jobs/lease', { worker_id: randomUUID(), capabilities: ['embed'], max_jobs: 1 }],
    ] as const) {
      expect((await send(agent, 'POST', url, body)).statusCode, url).toBe(401);
    }
    for (const [client_id, client_secret] of [
      [agent.id, agent.token],
      ['Planner', agent.token],
      [agent.token, agent.token],
    ]) {
      const response = await send(null, 'POST', '/v1/auth/token', {
        grant_type: 'client_credentials',
        client_id,
        client_secret,
      });
      expect(response.statusCode).toBe(401);
    }
    await expect(
      db.appPool.query(`SELECT register_compute_worker($1, 'x', '["embed"]', 'secret', '1')`, [
        agent.id,
      ]),
    ).rejects.toThrow(/cannot be a compute worker/);

    // The compute worker is as it was: its own token works on its own routes, and only there.
    const issued = await send(null, 'POST', '/v1/auth/token', {
      grant_type: 'client_credentials',
      client_id: 'meridian-worker',
      client_secret: 'household-worker-secret',
    });
    const worker = { token: issued.json().access_token as string };
    const registered = await send(worker, 'POST', '/v1/workers/register', {
      name: 'gpu',
      capabilities: ['embed'],
    });
    expect(registered.statusCode, registered.body).toBe(201);
    expect((await search(worker, [shared])).statusCode).toBe(401);
    expect((await propose(worker)).statusCode).toBe(401);
  });
});

describe('what an agent writes', () => {
  let agent: Agent;
  beforeEach(async () => {
    agent = await createAgent(lucia, [write(shared)]);
  });

  it('is never evidence of the person, whatever it declares', async () => {
    const missionId = await mission();
    for (const source_type of [undefined, 'model']) {
      const response = await capture(agent, { mission_id: missionId, source_type });
      expect(response.statusCode, response.body).toBe(201);
      const [row] = await sql('SELECT source_type FROM evidence WHERE id = $1', [
        response.json().evidence_id,
      ]);
      expect(row).toEqual({ source_type: 'model' });
    }
    for (const source_type of ['user', 'device', 'import', 'connector']) {
      expect((await capture(agent, { source_type })).statusCode, source_type).toBe(400);
    }
    // Naming a mission says what it was for. It does not link the note, which a person does.
    expect(await sql('SELECT 1 FROM mission_evidence WHERE mission_id = $1', [missionId])).toEqual(
      [],
    );
    await expect(
      sql(
        `INSERT INTO evidence (organization_id, space_id, kind, source_type, created_by_sp)
         VALUES ($1, $2, 'text', 'user', $3)`,
        [home.organizationId, shared, agent.id],
      ),
    ).rejects.toThrow(/evidence_of_an_agent/);
  });

  it('does not say that a person checked it, or that the extractor read it', async () => {
    const outcome = (verified_by: string) =>
      send(agent, 'POST', '/v1/outcomes', {
        client_command_id: randomUUID(),
        space_id: shared,
        statement: 'It flew.',
        result: 'success',
        verified_by,
      });
    expect((await outcome('user_assertion')).statusCode).toBe(400);
    expect((await outcome('automated_check')).statusCode).toBe(201);
    expect((await propose(agent, { job_id: randomUUID() })).statusCode).toBe(400);
  });

  it('is not a retry of what a person did, nor the other way round', async () => {
    const body = { client_command_id: randomUUID(), statement: 'Said twice.' };
    const first = await propose(lucia, body);
    expect(first.statusCode).toBe(201);
    expect((await propose(agent, body)).statusCode).toBe(409);
    expect((await propose(lucia, body)).statusCode).toBe(200);
    const mine = { client_command_id: randomUUID(), statement: 'Said by the agent.' };
    expect((await propose(agent, mine)).statusCode).toBe(201);
    expect((await propose(agent, mine)).statusCode).toBe(200);
    expect((await propose(lucia, mine)).statusCode).toBe(409);
  });

  it('is not a retry of what another agent or another person did, or of another command', async () => {
    const other = await createAgent(lucia, [write(shared)]);
    const theirs = await createAgent(mariana, [write(shared)]);
    const mine = { client_command_id: randomUUID(), statement: 'Said by one agent.' };
    const first = await propose(agent, mine);
    expect(first.statusCode).toBe(201);
    for (const who of [other, theirs, mariana]) {
      const refused = await propose(who, mine);
      expect(refused.statusCode).toBe(409);
      expect(refused.body).not.toContain(first.json().claim_id);
    }
    await send(mariana, 'DELETE', `/v1/agents/${theirs.id}`);

    const said = { client_command_id: randomUUID(), statement: 'Said by a person.' };
    expect((await propose(lucia, said)).statusCode).toBe(201);
    expect((await propose(mariana, said)).statusCode).toBe(409);
    expect((await propose(lucia, said)).statusCode).toBe(200);

    // The same id and the same content, asking for something else.
    const as = (commandType: string) =>
      executeCommand(
        db.appPool,
        {
          clientCommandId: said.client_command_id,
          commandType,
          organizationId: home.organizationId,
          spaceId: shared,
          actor: { type: 'user', id: lucia.userId },
          payload: { statement: said.statement },
        },
        () => Promise.reject(new Error('not a replay')),
      );
    expect((await as('claim.propose')).status).toBe('replayed');
    await expect(as('claim.accept')).rejects.toMatchObject({ problem: { status: 409 } });
  });
});

describe('an agent that takes back its own proposal', () => {
  const run = <P, R>(
    as: { type: 'user' | 'service_principal'; id: string },
    commandType: string,
    payload: P,
    handler: Parameters<typeof executeCommand<P, R>>[2],
  ) =>
    executeCommand(
      db.appPool,
      {
        clientCommandId: randomUUID(),
        commandType,
        organizationId: home.organizationId,
        spaceId: shared,
        actor: as,
        payload,
      },
      handler,
    );
  const reasons = async (ids: string[]) =>
    (
      await sql<{ id: string; needs_review_reason: string | null }>(
        'SELECT id, needs_review_reason FROM claims WHERE id = ANY($1::uuid[])',
        [ids],
      )
    ).flatMap((row) => (row.needs_review_reason === null ? [] : [row.id]));

  it.each(['retract', 'correct'] as const)(
    '%s: leaves what a person settled alone and says so',
    async (verb) => {
      const agent = await createAgent(lucia, [write(shared)]);
      const chain = async () => {
        const premise = await proposed(agent);
        const settled = await proposed(lucia, { depends_on: [premise] });
        const open = await proposed(lucia, { depends_on: [premise] });
        const beyond = await proposed(lucia, { depends_on: [settled] });
        expect((await accept(lucia, settled)).statusCode).toBe(200);
        return { premise, settled, open, beyond };
      };
      const take = (as: Parameters<typeof run>[0], claimId: string) =>
        verb === 'retract'
          ? run(as, 'claim.retract', { claimId, reason: 'No.' }, retractClaimHandler)
          : run(
              as,
              'claim.correct',
              { claimId, statement: `Other ${randomUUID()}`, reason: 'No.' },
              correctClaimHandler,
            );

      const one = await chain();
      const byAgent = await take({ type: 'service_principal', id: agent.id }, one.premise);
      expect(byAgent.result.sparedSettled).toEqual([one.settled]);
      expect(byAgent.result.flaggedDependents.map((f) => f.claim_id).sort()).toEqual(
        [one.open, one.beyond].sort(),
      );
      expect((await reasons(Object.values(one))).sort()).toEqual([one.open, one.beyond].sort());

      // A person's withdrawal reaches it, as it always has (ADR 0012).
      const two = await chain();
      const byPerson = await take({ type: 'user', id: lucia.userId }, two.premise);
      expect(byPerson.result.sparedSettled).toEqual([]);
      expect((await reasons(Object.values(two))).sort()).toEqual(
        [two.settled, two.open, two.beyond].sort(),
      );
    },
  );
});

describe('managing agents', () => {
  it('is for a signed-in person, about their own', async () => {
    const agent = await createAgent(lucia, [write(shared), read(lucia.personalSpaceId)]);
    const listed = await send(lucia, 'GET', '/v1/agents');
    expect(listed.json().items).toContainEqual({
      id: agent.id,
      name: 'Planner',
      created_at: expect.any(String),
      expires_at: null,
      spaces: expect.arrayContaining([write(shared), read(lucia.personalSpaceId)]),
    });
    expect(listed.body).not.toContain(agent.token);

    const asks = [
      ['PATCH', `/v1/agents/${agent.id}`, { name: 'Mine' }],
      ['POST', `/v1/agents/${agent.id}/token`, {}],
      ['DELETE', `/v1/agents/${agent.id}`, undefined],
    ] as const;
    for (const other of [mariana, home.ines]) {
      expect((await send(other, 'GET', '/v1/agents')).json().items).toEqual([]);
      for (const [method, url, body] of asks) {
        expect((await send(other, method, url, body)).statusCode, method).toBe(404);
      }
    }

    // Her own phone may look and not touch.
    const [device] = await sql<{ id: string }>(
      `INSERT INTO devices (user_id, name, platform, public_key)
       VALUES ($1, 'Phone', 'mobile', 'k') RETURNING id`,
      [lucia.userId],
    );
    const phone = {
      token: await deviceSessions!.issue({ userId: lucia.userId, deviceId: device!.id }),
    };
    expect((await send(phone, 'GET', '/v1/agents')).statusCode).toBe(200);
    const create = { name: 'Other', spaces: [read(shared)] };
    for (const [method, url, body] of [...asks, ['POST', '/v1/agents', create] as const]) {
      expect((await send(phone, method, url, body)).statusCode, method).toBe(403);
      expect((await send(agent, method, url, body)).statusCode, method).toBe(403);
    }
    expect((await search(agent, [shared])).statusCode).toBe(200);
  });

  it('gives no more than the person has, and refuses what makes no sense', async () => {
    const create = (who: Person, body: object) =>
      send(who, 'POST', '/v1/agents', { name: 'Planner', ...body });
    expect((await create(mariana, { spaces: [read(lucia.personalSpaceId)] })).statusCode).toBe(404);
    expect((await create(home.ines, { spaces: [read(shared)] })).statusCode).toBe(404);
    expect((await create(lucia, { spaces: [read(randomUUID())] })).statusCode).toBe(404);
    expect((await create(lucia, { spaces: [] })).statusCode).toBe(400);
    expect((await create(lucia, { spaces: [read(shared), write(shared)] })).statusCode).toBe(400);
    expect(
      (await create(lucia, { spaces: [read(shared)], expires_at: '2020-01-01T00:00:00Z' }))
        .statusCode,
    ).toBe(400);
    await sql(`UPDATE space_memberships SET role = 'reader' WHERE space_id = $1 AND user_id = $2`, [
      shared,
      mariana.userId,
    ]);
    expect((await create(mariana, { spaces: [write(shared)] })).statusCode).toBe(403);
    expect((await create(mariana, { spaces: [read(shared)] })).statusCode).toBe(201);
  });

  it('changes the spaces and the token at once', async () => {
    const agent = await createAgent(lucia, [write(shared)]);
    const narrowed = await send(lucia, 'PATCH', `/v1/agents/${agent.id}`, {
      spaces: [read(shared)],
    });
    expect(narrowed.json()).toMatchObject({ name: 'Planner', spaces: [read(shared)] });
    expect((await propose(agent)).statusCode).toBe(403);
    expect((await search(agent, [shared])).statusCode).toBe(200);
    const renamed = await send(lucia, 'PATCH', `/v1/agents/${agent.id}`, { name: 'Scout' });
    expect(renamed.json()).toMatchObject({ name: 'Scout', spaces: [read(shared)] });

    const replaced = await send(lucia, 'POST', `/v1/agents/${agent.id}/token`, {});
    expect(replaced.statusCode, replaced.body).toBe(201);
    expect((await search(agent, [shared])).statusCode).toBe(401);
    expect((await search({ token: replaced.json().token }, [shared])).statusCode).toBe(200);

    await send(lucia, 'PATCH', `/v1/agents/${agent.id}`, { spaces: [] });
    expect((await search({ token: replaced.json().token }, [shared])).json().hits).toEqual([]);
  });
});

describe('an agent stops', () => {
  const stopped = async (agent: Agent) =>
    expect((await search(agent, [shared])).statusCode).toBe(401);

  it('when revoked, and stays the author of what it wrote', async () => {
    const agent = await createAgent(lucia, [write(shared)]);
    const claim = await proposed(agent);
    expect((await send(lucia, 'DELETE', `/v1/agents/${agent.id}`)).statusCode).toBe(204);
    await stopped(agent);
    expect((await send(lucia, 'DELETE', `/v1/agents/${agent.id}`)).statusCode).toBe(404);
    const seen = await send(mariana, 'GET', `/v1/claims/${claim}/provenance?space_ids=${shared}`);
    expect(seen.json().claim.agent).toMatchObject({ id: agent.id, name: 'Planner' });
  });

  it('when its token expires, or was never one', async () => {
    const agent = await createAgent(lucia, [write(shared)], {
      expires_at: new Date(Date.now() + 3_600_000).toISOString(),
    });
    expect((await search(agent, [shared])).statusCode).toBe(200);
    await sql('UPDATE service_principals SET token_expires_at = now() WHERE id = $1', [agent.id]);
    await stopped(agent);
    const live = await createAgent(lucia, [write(shared)]);
    const body = live.token.slice(4);
    for (const token of [generateAgentToken(), `rbs_${body}`, body, 'rba_', `rba_${body}x`]) {
      expect((await search({ token }, [shared])).statusCode, token.slice(0, 4)).toBe(401);
    }
    const elsewhere = await app.inject({
      method: 'POST',
      url: '/v1/search',
      headers: { authorization: `Bearer ${live.token}`, 'x-robbie-organization': randomUUID() },
      payload: { query: 'halcyon', space_ids: [shared] },
    });
    expect(elsewhere.statusCode).toBe(403);
  });

  it('when its person is disabled, or their account is reset', async () => {
    const agent = await createAgent(mariana, [write(shared)]);
    const disable = (disabled: boolean) =>
      send(home.ines, 'PATCH', `/v1/admin/people/${mariana.userId}`, { disabled });
    expect((await disable(true)).statusCode).toBe(204);
    await stopped(agent);
    expect((await disable(false)).statusCode).toBe(204);
    expect((await search(agent, [shared])).statusCode).toBe(200);

    // Whoever had the account may have made the agent. It goes with the sessions and devices.
    const code = generateSetupCode();
    await sql(
      `INSERT INTO local_setup_codes (user_id, code_hash, expires_at)
       VALUES ($1, $2, now() + interval '1 hour')`,
      [mariana.userId, hashSetupCode(code)],
    );
    const reset = await send(null, 'POST', '/v1/auth/setup', {
      code,
      password: 'another fine passphrase',
    });
    expect(reset.statusCode, reset.body).toBe(200);
    mariana.token = reset.json().access_token;
    await stopped(agent);
    expect((await send(mariana, 'GET', '/v1/agents')).json().items).toEqual([]);
  });

  it('in a space its person leaves, and is not back when they return', async () => {
    const agent = await createAgent(mariana, [write(shared), read(mariana.personalSpaceId)]);
    expect((await propose(agent)).statusCode).toBe(201);
    expect((await send(mariana, 'POST', `/v1/spaces/${shared}/leave`)).statusCode).toBe(204);
    expect((await propose(agent)).statusCode).toBe(404);
    const back = await send(lucia, 'POST', `/v1/spaces/${shared}/members`, {
      user_id: mariana.userId,
      role: 'editor',
    });
    expect(back.statusCode).toBe(204);
    expect((await propose(agent)).statusCode).toBe(404);
    const [mine] = (await send(mariana, 'GET', '/v1/agents')).json().items;
    expect(mine).toMatchObject({ id: agent.id, spaces: [read(mariana.personalSpaceId)] });
  });
});
