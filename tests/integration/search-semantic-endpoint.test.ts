import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import { DEV_ISSUER, SEED, withTenantTransaction } from '@robbie-brain/db';
import { buildApp } from '../../services/brain-api/src/app.js';
import { DevIssuerProvider } from '../../services/brain-api/src/modules/identity/infrastructure/dev-issuer.js';
import { startTestDatabase, type TestDatabase } from '../helpers/database.js';

/**
 * ADR 0013 follow-through: documents embedded by a semantic model are findable by a query
 * embedded by the same model, through the HTTP API, and a dead embedding server degrades
 * search to lexical with an explanation instead of failing or comparing across models.
 */

const SECRET = 'integration-test-secret-at-least-16';
const ORG = SEED.alice.organizationId;
const SPACE = SEED.alice.spaceId;
const MODEL = 'test-semantic-model';
const vec = (axis: number) => Array.from({ length: 384 }, (_, i) => (i === axis ? 1 : 0));

let db: TestDatabase;
let app: FastifyInstance;
let embeddings: Server;
let token: string;
let evidenceId: string;
let serverUp = true;

beforeAll(async () => {
  db = await startTestDatabase();

  // A fake embeddings server. "due date" and "deadline" land on the same axis: synonymy, which
  // the hashing provider cannot do and a semantic model can.
  embeddings = createServer((req, res) => {
    if (!serverUp) {
      res.statusCode = 503;
      res.end();
      return;
    }
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const input = (JSON.parse(body) as { input: string[] }).input[0]!;
      const axis = /deadline|due date/i.test(input) ? 3 : 7;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ data: [{ embedding: vec(axis) }] }));
    });
  });
  await new Promise<void>((r) => embeddings.listen(0, '127.0.0.1', r));
  const port = (embeddings.address() as AddressInfo).port;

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
      embedding: { provider: 'endpoint', endpoint: `http://127.0.0.1:${port}`, model: MODEL },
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

  evidenceId = await withTenantTransaction(
    db.appPool,
    { userId: SEED.alice.userId, organizationId: ORG, spaceIds: [SPACE] },
    async (client) => {
      const ev = await client.query<{ id: string }>(
        `INSERT INTO evidence (organization_id, space_id, kind, title, ingest_state)
         VALUES ($1,$2,'text','Project plan','available') RETURNING id`,
        [ORG, SPACE],
      );
      const seg = await client.query<{ id: string }>(
        `INSERT INTO document_segments (organization_id, space_id, evidence_id, ordinal, content)
         VALUES ($1,$2,$3,0,'The submission is due on the first of March.') RETURNING id`,
        [ORG, SPACE, ev.rows[0]!.id],
      );
      await client.query(
        `INSERT INTO segment_embeddings (segment_id, model_id, organization_id, space_id, embedding)
         VALUES ($1,$2,$3,$4,$5::vector)`,
        [seg.rows[0]!.id, MODEL, ORG, SPACE, `[${vec(3).join(',')}]`],
      );
      await client.query(`UPDATE document_segments SET embedded_at = now() WHERE id = $1`, [
        seg.rows[0]!.id,
      ]);
      return ev.rows[0]!.id;
    },
  );
}, 240_000);

afterAll(async () => {
  await app?.close();
  await new Promise((r) => embeddings?.close(r));
  await db?.stop();
});

const search = (query: string, strategy = 'hybrid') =>
  app.inject({
    method: 'POST',
    url: '/v1/search',
    headers: {
      authorization: `Bearer ${token}`,
      'x-robbie-organization': ORG,
      'content-type': 'application/json',
    },
    payload: { query, space_ids: [SPACE], strategy },
  });

describe('semantic query embedding through an endpoint', () => {
  it('finds a document by meaning when the words do not match', async () => {
    // No lexical overlap with the passage; only the semantic arm can find it.
    const response = await search('deadline', 'vector');
    expect(response.statusCode).toBe(200);
    expect(response.json().hits.map((h: { evidence_id: string }) => h.evidence_id)).toEqual([
      evidenceId,
    ]);
  });

  it('degrades to lexical, and says why, when the embedding server is down', async () => {
    serverUp = false;
    try {
      const response = await search('submission', 'hybrid');
      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body.hits.length).toBeGreaterThan(0); // lexical still works
      expect(body.degraded.join(' ')).toContain('embedding endpoint answered 503');
    } finally {
      serverUp = true;
    }
  });
});
