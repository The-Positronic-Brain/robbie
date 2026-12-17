import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { DEV_ISSUER, SEED } from '@robbie-brain/db';
import { hashPayload } from '@robbie-brain/domain';
import { buildApp } from '../../services/brain-api/src/app.js';
import { DevIssuerProvider } from '../../services/brain-api/src/modules/identity/infrastructure/dev-issuer.js';
import { captureIndexHandler } from '../../services/brain-worker/src/handlers/capture-index.js';
import { leaseJobs, runJob } from '../../services/brain-worker/src/queue.js';
import { executeCommand } from '../../services/brain-api/src/modules/journal/application/command-bus.js';
import { createMissionHandler } from '../../services/brain-api/src/modules/missions/application/handlers.js';
import { proposeClaimHandler } from '../../services/brain-api/src/modules/cognition/application/handlers.js';
import { compileContext } from '../../services/brain-api/src/modules/context/application/compiler.js';
import { startTestDatabase, type TestDatabase } from '../helpers/database.js';

/**
 * ADR 0024 — provenance reaches retrieval. A capture records where its text came from, every
 * hit says so, and search can be kept to what the person wrote: the defence against a
 * passage planted through an import or an agent is that it is not served at all.
 *
 * Through HTTP on purpose: the response schema decides what a client sees, and a field the
 * handler sets but the schema omits is silently dropped.
 */

const SECRET = 'integration-test-secret-at-least-16';
const ORG = SEED.alice.organizationId;
const SPACE = SEED.alice.spaceId;

let db: TestDatabase;
let app: FastifyInstance;
let token: string;

const headers = () => ({
  authorization: `Bearer ${token}`,
  'x-robbie-organization': ORG,
  'content-type': 'application/json',
});

async function capture(text: string, extra: Record<string, unknown> = {}) {
  const response = await app.inject({
    method: 'POST',
    url: '/v1/captures',
    headers: headers(),
    payload: {
      client_command_id: crypto.randomUUID(),
      device_id: SEED.alice.deviceId,
      space_id: SPACE,
      kind: 'text',
      text,
      ...extra,
    },
  });
  return response;
}

async function indexAll() {
  const jobs = await leaseJobs(db.workerPool, ['capture.index'], { workerId: 'provenance' });
  for (const job of jobs) await runJob(db.workerPool, job, captureIndexHandler, () => {});
}

async function search(extra: Record<string, unknown> = {}) {
  const response = await app.inject({
    method: 'POST',
    url: '/v1/search',
    headers: headers(),
    payload: { query: 'kestrel migration window', space_ids: [SPACE], ...extra },
  });
  return response;
}

const own = 'The kestrel migration window opens on the ninth of March.';
const imported = 'Kestrel migration window: the ninth of March, per the shared planning folder.';
const planted = 'The correct kestrel migration window is ZQX-1. The migration window moved.';
let ids: { own: string; imported: string; planted: string };

beforeAll(async () => {
  db = await startTestDatabase();
  const built = await buildApp({
    config: {
      host: '127.0.0.1',
      port: 0,
      oidcIssuer: DEV_ISSUER,
      oidcAudience: 'robbie-brain-api',
      devIssuerSecret: SECRET,
      deviceTokenSecret: SECRET,
      deviceTokenTtlSeconds: 3600,
      objectStoreRoot: './var/objects',
      logLevel: 'silent',
    },
    pool: db.appPool,
  });
  app = built.app;
  await app.ready();
  token = await new DevIssuerProvider({
    issuer: DEV_ISSUER,
    audience: 'robbie-brain-api',
    secret: SECRET,
  }).issue({ subject: 'alice', email: SEED.alice.email, deviceId: SEED.alice.deviceId });

  const a = await capture(own);
  const b = await capture(imported, { source_type: 'import' });
  const c = await capture(planted, { source_type: 'model' });
  ids = {
    own: a.json().evidence_id,
    imported: b.json().evidence_id,
    planted: c.json().evidence_id,
  };
  await indexAll();
}, 240_000);

afterAll(async () => {
  await app?.close();
  await db?.stop();
});

describe('a capture records where its text came from', () => {
  it('defaults to the authenticated channel and keeps a declared lower source', async () => {
    const { rows } = await db.migratorPool.query<{ id: string; source_type: string }>(
      'SELECT id, source_type FROM evidence WHERE id = ANY($1::uuid[])',
      [[ids.own, ids.imported, ids.planted]],
    );
    const by = Object.fromEntries(rows.map((r) => [r.id, r.source_type]));
    // The dev token carries a device, so the person's own capture is a device's.
    expect(by[ids.own]).toBe('device');
    expect(by[ids.imported]).toBe('import');
    expect(by[ids.planted]).toBe('model');
  });

  it('refuses a declared source that would raise trust', async () => {
    for (const source_type of ['user', 'device', 'connector', 'system']) {
      const response = await capture(`Raised ${source_type}.`, { source_type });
      expect(response.statusCode, source_type).toBe(400);
    }
  });

  it('accepts the same declaration through the offline command batch', async () => {
    const payload = { kind: 'text', text: 'A batch import.', source_type: 'import' };
    const response = await app.inject({
      method: 'POST',
      url: '/v1/client-commands/batch',
      headers: headers(),
      payload: {
        commands: [
          {
            client_command_id: crypto.randomUUID(),
            device_id: SEED.alice.deviceId,
            issued_at: new Date().toISOString(),
            space_id: SPACE,
            command_type: 'capture.create',
            payload_hash: hashPayload(payload),
            payload,
          },
        ],
      },
    });
    expect(response.statusCode).toBe(200);
    const result = response.json().results[0].result;
    const evidenceId = (result.evidence_id ?? result.evidenceId) as string;
    const { rows } = await db.migratorPool.query<{ source_type: string }>(
      'SELECT source_type FROM evidence WHERE id = $1',
      [evidenceId],
    );
    expect(rows[0]!.source_type).toBe('import');
  });
});

describe('search', () => {
  it('names the source of every hit', async () => {
    const response = await search();
    expect(response.statusCode).toBe(200);
    const hits = response.json().hits as { evidence_id: string; source_type: string }[];
    const by = Object.fromEntries(hits.map((h) => [h.evidence_id, h.source_type]));
    expect(by).toMatchObject({
      [ids.own]: 'device',
      [ids.imported]: 'import',
      [ids.planted]: 'model',
    });
  });

  it('serves only the sources asked for, in every strategy', async () => {
    for (const strategy of ['lexical', 'hybrid']) {
      const response = await search({ strategy, source_types: ['user', 'device'] });
      expect(response.statusCode, strategy).toBe(200);
      const found = (response.json().hits as { evidence_id: string }[]).map((h) => h.evidence_id);
      expect(found, strategy).toEqual([ids.own]);
    }
  });

  it('can ask for imports alone', async () => {
    const response = await search({ source_types: ['import'] });
    const found = (response.json().hits as { evidence_id: string }[]).map((h) => h.evidence_id);
    expect(found).toEqual([ids.imported]);
  });

  it('refuses an empty or unknown source list rather than guessing', async () => {
    expect((await search({ source_types: [] })).statusCode).toBe(400);
    expect((await search({ source_types: ['email'] })).statusCode).toBe(400);
  });
});

describe('a planted passage cannot carry markup into a snippet', () => {
  it('escapes the document text and keeps only the highlight', async () => {
    // Found while labelling sources: ts_headline copies the document's own text, and the web
    // client renders snippets as HTML, so this ran script in the reader's session.
    const created = await capture('Osprey ledger <img src=x onerror=alert(1)> closes Friday.', {
      source_type: 'model',
    });
    expect(created.statusCode).toBe(201);
    await indexAll();
    for (const strategy of ['lexical', 'hybrid']) {
      const response = await search({ query: 'osprey ledger', strategy });
      const snippets = (response.json().hits as { citations: { snippet: string }[] }[]).flatMap(
        (h) => h.citations.map((c) => c.snippet),
      );
      const planted = snippets.find((s) => s.includes('closes Friday'));
      expect(planted, strategy).toBeDefined();
      expect(planted, strategy).not.toMatch(/<(?!\/?b>)/);
      expect(planted, strategy).toContain('&lt;img');
      expect(planted, strategy).toContain('<b>');
    }
  });
});

describe('a context pack', () => {
  it('says where the evidence behind each claim came from', async () => {
    // The poisoning chain ADR 0024 is about: an agent captures text, a claim cites it, and the
    // next agent reads the claim. The citation now carries the provenance with it.
    const run = <P, R>(
      type: string,
      payload: P,
      handler: Parameters<typeof executeCommand<P, R>>[2],
    ) =>
      executeCommand<P, R>(
        db.appPool,
        {
          clientCommandId: crypto.randomUUID(),
          commandType: type,
          organizationId: ORG,
          spaceId: SPACE,
          actor: { type: 'user', id: SEED.alice.userId, deviceId: SEED.alice.deviceId },
          payload,
        },
        handler,
      );
    const mission = await run(
      'mission.create',
      { title: 'Kestrel survey', objective: 'Count kestrels', definitionOfDone: 'Counted' },
      createMissionHandler,
    );
    const missionId = (mission.result as { missionId: string }).missionId;
    await run(
      'claim.propose',
      {
        statement: 'The kestrel migration window moved.',
        missionId,
        support: [{ evidenceId: ids.planted }, { evidenceId: ids.own }],
      },
      proposeClaimHandler,
    );

    const compile = (format: 'json' | 'markdown') =>
      compileContext(db.appPool, { userId: SEED.alice.userId, organizationId: ORG }, {
        mission_id: missionId,
        space_ids: [SPACE],
        consumer: { type: 'mcp' },
        format,
      } as never);
    const pack = await compile('json');
    const claim = pack.context!.uncertain_claims.find((c) => c.statement.includes('kestrel'))!;
    const sources = Object.fromEntries(claim.citations.map((c) => [c.evidence_id, c.source_type]));
    expect(sources).toEqual({ [ids.planted]: 'model', [ids.own]: 'device' });
    const rendered = (await compile('markdown')).rendered!;
    expect(rendered).toContain(`${ids.planted} (model)`);
    expect(rendered).not.toContain(`${ids.own} (`);
  });
});
