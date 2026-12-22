import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { DEV_CLIENT_SECRET, DEV_ISSUER, SEED, withTenantTransaction } from '@robbie-brain/db';
import { embedWithHashing, HASHING_EMBEDDING_MODEL_ID } from '@robbie-brain/domain';
import { buildApp } from '../../services/brain-api/src/app.js';
import { startTestDatabase, type TestDatabase } from '../helpers/database.js';

/**
 * The compute worker protocol over real HTTP (spec §15.3, Epic G03/G04).
 *
 * The properties under test are mostly about what a worker CANNOT do, because §19.1 lists
 * "worker comprometido" as a threat and this process sits outside the trust boundary.
 */

let db: TestDatabase;
let app: FastifyInstance;
let workerToken: string;
let workerId: string;

const ORG = SEED.alice.organizationId;
const SPACE = SEED.alice.spaceId;

const post = (url: string, body: unknown, token = workerToken) =>
  app.inject({
    method: 'POST',
    url,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    payload: body as object,
  });

/** Enqueue an embed job directly, as the ingest pipeline would. */
async function enqueueEmbedJob(
  segments: { segment_id: string; text: string }[],
  sensitivity = 'internal',
): Promise<string> {
  return withTenantTransaction(
    db.appPool,
    { userId: SEED.alice.userId, organizationId: ORG, spaceIds: [SPACE] },
    async (client) => {
      const { rows } = await client.query<{ id: string }>(
        `INSERT INTO ai_jobs (organization_id, space_id, job_type, payload, sensitivity,
                              required_capability)
         VALUES ($1,$2,'embed',$3::jsonb,$4,'embed') RETURNING id`,
        [ORG, SPACE, JSON.stringify({ segments, dimensions: 384 }), sensitivity],
      );
      return rows[0]!.id;
    },
  );
}

async function createSegment(text: string): Promise<string> {
  return withTenantTransaction(
    db.appPool,
    { userId: SEED.alice.userId, organizationId: ORG, spaceIds: [SPACE] },
    async (client) => {
      const evidence = await client.query<{ id: string }>(
        `INSERT INTO evidence (organization_id, space_id, kind, title, ingest_state)
         VALUES ($1,$2,'text','worker test','available') RETURNING id`,
        [ORG, SPACE],
      );
      const segment = await client.query<{ id: string }>(
        `INSERT INTO document_segments (organization_id, space_id, evidence_id, ordinal, content)
         VALUES ($1,$2,$3,0,$4) RETURNING id`,
        [ORG, SPACE, evidence.rows[0]!.id, text],
      );
      return segment.rows[0]!.id;
    },
  );
}

beforeAll(async () => {
  db = await startTestDatabase();
  const built = await buildApp({
    config: {
      host: '127.0.0.1',
      port: 0,
      oidcIssuer: DEV_ISSUER,
      oidcAudience: 'robbie-brain-api',
      devIssuerSecret: 'integration-test-secret-at-least-16',
      deviceTokenSecret: 'integration-test-secret-at-least-16',
      deviceTokenTtlSeconds: 3600,
      objectStoreRoot: './var/objects',
      logLevel: 'silent',
    },
    pool: db.appPool,
  });
  app = built.app;
  await app.ready();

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

  const registered = await post('/v1/workers/register', {
    name: 'test-worker',
    capabilities: ['embed'],
    sensitivity_ceiling: 'internal',
  });
  workerId = registered.json().worker_id;
}, 240_000);

afterAll(async () => {
  await app?.close();
  await db?.stop();
});

describe('§7.5 — client credentials, never a human session', () => {
  it('issues a token for valid credentials', () => {
    expect(workerToken).toBeTruthy();
  });

  it('rejects a wrong secret', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/v1/auth/token',
      payload: {
        grant_type: 'client_credentials',
        client_id: 'alice-agent',
        client_secret: 'wrong',
      },
    });
    expect(response.statusCode).toBe(401);
  });

  it('gives an unknown client the same answer as a wrong secret', async () => {
    // Distinguishable responses would let an attacker enumerate valid client ids.
    const unknown = await app.inject({
      method: 'POST',
      url: '/v1/auth/token',
      payload: {
        grant_type: 'client_credentials',
        client_id: 'no-such-client',
        client_secret: 'whatever',
      },
    });
    expect(unknown.statusCode).toBe(401);
    expect(unknown.json().detail).toBe('Invalid client credentials.');
  });

  it('refuses a human session token on a worker endpoint', async () => {
    const { DevIssuerProvider } =
      await import('../../services/brain-api/src/modules/identity/infrastructure/dev-issuer.js');
    const provider = new DevIssuerProvider({
      issuer: DEV_ISSUER,
      audience: 'robbie-brain-api',
      secret: 'integration-test-secret-at-least-16',
    });
    const humanToken = await provider.issue({ subject: 'alice' });

    // Signed by the same issuer and otherwise valid — it is rejected because it carries no
    // service-principal claim, which is what keeps §7.5's rule structural.
    const response = await post('/v1/workers/heartbeat', { worker_id: workerId }, humanToken);
    expect(response.statusCode).toBe(401);
  });
});

describe('§15.2 — a worker cannot raise its own sensitivity ceiling', () => {
  it('clamps a requested ceiling to what the principal is permitted', async () => {
    const response = await post('/v1/workers/register', {
      name: 'greedy-worker',
      capabilities: ['embed'],
      sensitivity_ceiling: 'secret',
    });
    // The seeded principal is capped at 'internal'; asking for 'secret' must not grant it.
    expect(response.json().sensitivity_ceiling).toBe('internal');
  });

  it('does not lease a job above the worker ceiling', async () => {
    const segmentId = await createSegment('A confidential paragraph.');
    await enqueueEmbedJob([{ segment_id: segmentId, text: 'A confidential paragraph.' }], 'secret');

    const response = await post('/v1/workers/jobs/lease', {
      worker_id: workerId,
      capabilities: ['embed'],
      max_jobs: 10,
    });
    const leasedIds = response.json().jobs.map((j: { id: string }) => j.id);

    const secretJobs = await db.migratorPool.query<{ id: string }>(
      `SELECT id FROM ai_jobs WHERE sensitivity = 'secret'`,
    );
    for (const job of secretJobs.rows) {
      expect(leasedIds, 'a secret job must never reach an internal-ceiling worker').not.toContain(
        job.id,
      );
    }
  });
});

describe('§15.3 — lease, execute, complete', () => {
  it('stores embeddings when the result is valid', async () => {
    const text = 'Reciprocal rank fusion combines the lexical and vector arms.';
    const segmentId = await createSegment(text);
    await enqueueEmbedJob([{ segment_id: segmentId, text }]);

    const lease = await post('/v1/workers/jobs/lease', {
      worker_id: workerId,
      capabilities: ['embed'],
      max_jobs: 5,
    });
    const job = lease
      .json()
      .jobs.find((j: { payload: { segments: { segment_id: string }[] } }) =>
        j.payload.segments.some((s) => s.segment_id === segmentId),
      );
    expect(job, 'the enqueued job should be leasable').toBeDefined();

    const completion = await post(`/v1/workers/jobs/${job.id}/complete`, {
      output: {
        embeddings: job.payload.segments.map((s: { segment_id: string; text: string }) => ({
          segment_id: s.segment_id,
          vector: embedWithHashing(s.text),
        })),
      },
      model_id: HASHING_EMBEDDING_MODEL_ID,
      duration_ms: 3,
    });
    expect(completion.json().accepted).toBe(true);

    const stored = await db.migratorPool.query<{ n: string }>(
      'SELECT count(*)::text AS n FROM segment_embeddings WHERE segment_id = $1',
      [segmentId],
    );
    expect(Number(stored.rows[0]!.n)).toBe(1);
  });

  it('records an attempt row for audit (§9.6, G08)', async () => {
    const { rows } = await db.migratorPool.query<{ outcome: string; model_id: string | null }>(
      `SELECT outcome, model_id FROM ai_job_attempts ORDER BY started_at DESC LIMIT 1`,
    );
    expect(rows[0]!.outcome).toBe('succeeded');
    expect(rows[0]!.model_id).toBe(HASHING_EMBEDDING_MODEL_ID);
  });
});

describe('§19.3 — worker output is untrusted and validated before it is written', () => {
  async function leaseOne(text: string) {
    const segmentId = await createSegment(text);
    await enqueueEmbedJob([{ segment_id: segmentId, text }]);
    const lease = await post('/v1/workers/jobs/lease', {
      worker_id: workerId,
      capabilities: ['embed'],
      max_jobs: 10,
    });
    const job = lease
      .json()
      .jobs.find((j: { payload: { segments: { segment_id: string }[] } }) =>
        j.payload.segments.some((s) => s.segment_id === segmentId),
      );
    return { job, segmentId };
  }

  it('rejects a result of the wrong shape', async () => {
    const { job } = await leaseOne('Shape validation.');
    const response = await post(`/v1/workers/jobs/${job.id}/complete`, {
      output: { not_embeddings: 'nonsense' },
    });
    expect(response.json().accepted).toBe(false);
  });

  it('rejects vectors of the wrong dimensionality', async () => {
    const { job, segmentId } = await leaseOne('Dimension validation.');
    const response = await post(`/v1/workers/jobs/${job.id}/complete`, {
      output: { embeddings: [{ segment_id: segmentId, vector: [1, 2, 3] }] },
    });
    expect(response.json().accepted).toBe(false);
  });

  it('rejects NaN and Infinity', async () => {
    // JSON has no NaN literal, so a hostile worker would send it as a string or a huge
    // number; the check exists because a poisoned vector corrupts every future search.
    const { job, segmentId } = await leaseOne('Finite validation.');
    const vector = embedWithHashing('Finite validation.');
    vector[0] = Number.POSITIVE_INFINITY;
    const response = await post(`/v1/workers/jobs/${job.id}/complete`, {
      output: { embeddings: [{ segment_id: segmentId, vector }] },
    });
    expect(response.json().accepted).toBe(false);
  });

  it('rejects a result naming a segment that was not in the job', async () => {
    // The important one: otherwise a compromised worker could overwrite the embedding of any
    // segment it can guess the id of, poisoning retrieval for a document it never saw.
    const other = await createSegment('A segment this job never touched.');
    const { job } = await leaseOne('Segment scope validation.');
    const response = await post(`/v1/workers/jobs/${job.id}/complete`, {
      output: { embeddings: [{ segment_id: other, vector: embedWithHashing('x') }] },
    });
    expect(response.json().accepted).toBe(false);

    const stored = await db.migratorPool.query<{ n: string }>(
      'SELECT count(*)::text AS n FROM segment_embeddings WHERE segment_id = $1',
      [other],
    );
    expect(Number(stored.rows[0]!.n)).toBe(0);
  });

  it('refuses to complete a job the worker never leased', async () => {
    const segmentId = await createSegment('Never leased.');
    const jobId = await enqueueEmbedJob([{ segment_id: segmentId, text: 'Never leased.' }]);
    const response = await post(`/v1/workers/jobs/${jobId}/complete`, {
      output: { embeddings: [{ segment_id: segmentId, vector: embedWithHashing('x') }] },
    });
    expect(response.statusCode).toBe(404);
  });
});

describe('ADR 0022 — extract_claims over the wire', () => {
  it('turns a grounded result into a proposal and a fabricated quote into nothing', async () => {
    const text = 'The vendor retainer is capped at four thousand per month.';
    const segmentId = await createSegment(text);
    await withTenantTransaction(
      db.appPool,
      { userId: SEED.alice.userId, organizationId: ORG, spaceIds: [SPACE] },
      (client) =>
        client.query(
          `INSERT INTO ai_jobs (organization_id, space_id, job_type, payload, sensitivity,
                                required_capability)
           VALUES ($1,$2,'extract_claims',$3::jsonb,'internal','extract_claims')`,
          [ORG, SPACE, JSON.stringify({ segments: [{ segment_id: segmentId, text }] })],
        ),
    );

    // The worker must announce the capability to be handed the job.
    const registered = await post('/v1/workers/register', {
      name: 'extractor',
      capabilities: ['extract_claims'],
      sensitivity_ceiling: 'internal',
    });
    expect(registered.statusCode, registered.body).toBe(201);
    const lease = await post('/v1/workers/jobs/lease', {
      worker_id: registered.json().worker_id,
      capabilities: ['extract_claims'],
      max_jobs: 5,
    });
    expect(lease.statusCode, lease.body).toBe(200);
    const job = lease.json().jobs[0];
    expect(job.job_type).toBe('extract_claims');

    const completion = await post(`/v1/workers/jobs/${job.id}/complete`, {
      output: {
        claims: [
          {
            statement: 'The vendor retainer is capped at 4k a month.',
            segment_id: segmentId,
            quote: 'retainer is capped at four thousand per month',
          },
          {
            statement: 'The vendor retainer is uncapped.',
            segment_id: segmentId,
            quote: 'the retainer is not capped at all',
          },
        ],
      },
      model_id: 'test-model',
      prompt_version: 'extract-v1',
    });
    expect(completion.statusCode).toBe(200);

    const claims = await db.migratorPool.query<{ statement: string; review_state: string }>(
      `SELECT statement, review_state FROM claims WHERE statement LIKE 'The vendor retainer%'`,
    );
    expect(claims.rows).toEqual([
      { statement: 'The vendor retainer is capped at 4k a month.', review_state: 'proposed' },
    ]);

    const attempt = await db.migratorPool.query<{ result: { rejectedUngrounded: number } }>(
      `SELECT result FROM ai_job_attempts WHERE ai_job_id = $1`,
      [job.id],
    );
    expect(attempt.rows[0]!.result.rejectedUngrounded).toBe(1);
  });

  it('keeps only the entities the cited segment actually names (§9.4)', async () => {
    const text = 'Mariana signed the Northwind renewal in Lisbon.';
    const segmentId = await createSegment(text);
    await withTenantTransaction(
      db.appPool,
      { userId: SEED.alice.userId, organizationId: ORG, spaceIds: [SPACE] },
      (client) =>
        client.query(
          `INSERT INTO ai_jobs (organization_id, space_id, job_type, payload, sensitivity,
                                required_capability)
           VALUES ($1,$2,'extract_claims',$3::jsonb,'internal','extract_claims')`,
          [ORG, SPACE, JSON.stringify({ segments: [{ segment_id: segmentId, text }] })],
        ),
    );
    const registered = await post('/v1/workers/register', {
      name: 'entity-extractor',
      capabilities: ['extract_claims'],
      sensitivity_ceiling: 'internal',
    });
    expect(registered.statusCode, registered.body).toBe(201);
    const lease = await post('/v1/workers/jobs/lease', {
      worker_id: registered.json().worker_id,
      capabilities: ['extract_claims'],
      max_jobs: 5,
    });
    const job = lease
      .json()
      .jobs.find((j: { job_type: string }) => j.job_type === 'extract_claims');
    expect(job).toBeDefined();

    const completion = await post(`/v1/workers/jobs/${job.id}/complete`, {
      output: {
        claims: [
          {
            statement: 'Mariana signed the Northwind renewal in Lisbon.',
            segment_id: segmentId,
            quote: 'signed the Northwind renewal',
          },
          {
            statement: 'The renewal runs for two years.',
            segment_id: segmentId,
            quote: 'signed the Northwind renewal in Lisbon',
          },
        ],
        entities: [
          { name: 'Mariana', kind: 'person' },
          { name: 'northwind', kind: 'organization' },
          { name: 'Lisbon', kind: 'place' },
          // Not in the segment: injected text cannot plant a person.
          { name: 'Contoso', kind: 'organization' },
          // A kind the server does not know.
          { name: 'renewal', kind: 'event' },
        ],
      },
      model_id: 'test-model',
      prompt_version: 'extract-v5',
    });
    expect(completion.statusCode, completion.body).toBe(200);

    const linked = await db.migratorPool.query<{ canonical_name: string; entity_type: string }>(
      `SELECT en.canonical_name, en.entity_type
         FROM claim_entities ce
         JOIN entities en ON en.id = ce.entity_id
         JOIN claims c ON c.id = ce.claim_id
        WHERE c.statement LIKE 'Mariana signed%'
        ORDER BY en.canonical_name`,
    );
    expect(linked.rows).toEqual([
      { canonical_name: 'Lisbon', entity_type: 'place' },
      { canonical_name: 'Mariana', entity_type: 'person' },
      { canonical_name: 'northwind', entity_type: 'organization' },
    ]);
    // The second claim names nobody, so it is linked to nobody, though the segment names three.
    const second = await db.migratorPool.query(
      `SELECT 1 FROM claim_entities ce JOIN claims c ON c.id = ce.claim_id
        WHERE c.statement = 'The renewal runs for two years.'`,
    );
    expect(second.rows).toHaveLength(0);
    const attempt = await db.migratorPool.query<{ result: { entitiesUnlinked: number } }>(
      `SELECT result FROM ai_job_attempts WHERE ai_job_id = $1`,
      [job.id],
    );
    expect(attempt.rows[0]!.result.entitiesUnlinked).toBe(1);
  });

  it('takes a speaker label as naming the person who said the line', async () => {
    const text = 'I will present the quarterly figures on Monday.';
    const segmentId = await createSegment(text);
    // The job says what the line says; one that does not was made before a correction (ADR 0028).
    await db.migratorPool.query(`UPDATE document_segments SET speaker = 'Tomás' WHERE id = $1`, [
      segmentId,
    ]);
    await withTenantTransaction(
      db.appPool,
      { userId: SEED.alice.userId, organizationId: ORG, spaceIds: [SPACE] },
      (client) =>
        client.query(
          `INSERT INTO ai_jobs (organization_id, space_id, job_type, payload, sensitivity,
                                required_capability)
           VALUES ($1,$2,'extract_claims',$3::jsonb,'internal','extract_claims')`,
          [
            ORG,
            SPACE,
            JSON.stringify({ segments: [{ segment_id: segmentId, text, speaker: 'Tomás' }] }),
          ],
        ),
    );
    const registered = await post('/v1/workers/register', {
      name: 'speaker-extractor',
      capabilities: ['extract_claims'],
      sensitivity_ceiling: 'internal',
    });
    const lease = await post('/v1/workers/jobs/lease', {
      worker_id: registered.json().worker_id,
      capabilities: ['extract_claims'],
      max_jobs: 5,
    });
    const job = lease
      .json()
      .jobs.find((j: { job_type: string }) => j.job_type === 'extract_claims');
    const completion = await post(`/v1/workers/jobs/${job.id}/complete`, {
      output: {
        claims: [
          {
            statement: 'Tomas will present the quarterly figures on Monday.',
            segment_id: segmentId,
            quote: 'present the quarterly figures on Monday',
          },
        ],
        entities: [{ name: 'Tomas', kind: 'person' }],
      },
      model_id: 'test-model',
      prompt_version: 'extract-v5',
    });
    expect(completion.statusCode, completion.body).toBe(200);
    const linked = await db.migratorPool.query<{ canonical_name: string }>(
      `SELECT en.canonical_name FROM claim_entities ce
         JOIN entities en ON en.id = ce.entity_id
         JOIN claims c ON c.id = ce.claim_id
        WHERE c.statement LIKE 'Tomas will present%'`,
    );
    expect(linked.rows).toEqual([{ canonical_name: 'Tomas' }]);
  });

  it('drops malformed entities instead of failing valid claims', async () => {
    const text = 'The archive migration finishes before the audit.';
    const segmentId = await createSegment(text);
    await withTenantTransaction(
      db.appPool,
      { userId: SEED.alice.userId, organizationId: ORG, spaceIds: [SPACE] },
      (client) =>
        client.query(
          `INSERT INTO ai_jobs (organization_id, space_id, job_type, payload, sensitivity,
                                required_capability)
           VALUES ($1,$2,'extract_claims',$3::jsonb,'internal','extract_claims')`,
          [ORG, SPACE, JSON.stringify({ segments: [{ segment_id: segmentId, text }] })],
        ),
    );
    const registered = await post('/v1/workers/register', {
      name: 'sloppy-extractor',
      capabilities: ['extract_claims'],
      sensitivity_ceiling: 'internal',
    });
    const lease = await post('/v1/workers/jobs/lease', {
      worker_id: registered.json().worker_id,
      capabilities: ['extract_claims'],
      max_jobs: 5,
    });
    const job = lease
      .json()
      .jobs.find((j: { job_type: string }) => j.job_type === 'extract_claims');
    const completion = await post(`/v1/workers/jobs/${job.id}/complete`, {
      output: {
        claims: [
          {
            statement: 'The archive migration finishes before the audit.',
            segment_id: segmentId,
            quote: 'archive migration finishes before the audit',
          },
        ],
        // Over the schema's limit: the list goes, the claim stays.
        entities: Array.from({ length: 61 }, (_, i) => ({ name: `Name ${i}`, kind: 'person' })),
      },
      model_id: 'test-model',
      prompt_version: 'extract-v4+entities-v1',
    });
    expect(completion.statusCode, completion.body).toBe(200);
    const claims = await db.migratorPool.query(
      `SELECT 1 FROM claims WHERE statement = 'The archive migration finishes before the audit.'`,
    );
    expect(claims.rows).toHaveLength(1);
  });

  it('gives claims made before entities their entities, without creating any claim', async () => {
    const text = 'Ines moved the Halcyon kickoff to Porto.';
    const segmentId = await createSegment(text);
    const claimId = await withTenantTransaction(
      db.appPool,
      { userId: SEED.alice.userId, organizationId: ORG, spaceIds: [SPACE] },
      async (client) => {
        const claim = await client.query<{ id: string }>(
          `INSERT INTO claims (organization_id, space_id, statement, review_state)
           VALUES ($1,$2,'Ines moved the Halcyon kickoff to Porto.','accepted') RETURNING id`,
          [ORG, SPACE],
        );
        await client.query(
          `INSERT INTO claim_support (organization_id, space_id, claim_id, segment_id, excerpt)
           VALUES ($1,$2,$3,$4,'moved the Halcyon kickoff')`,
          [ORG, SPACE, claim.rows[0]!.id, segmentId],
        );
        return claim.rows[0]!.id;
      },
    );
    const { DevIssuerProvider } =
      await import('../../services/brain-api/src/modules/identity/infrastructure/dev-issuer.js');
    const human = await new DevIssuerProvider({
      issuer: DEV_ISSUER,
      audience: 'robbie-brain-api',
      secret: 'integration-test-secret-at-least-16',
    }).issue({ subject: 'alice' });
    const asAlice = (body: unknown) =>
      app.inject({
        method: 'POST',
        url: '/v1/entities/backfill',
        headers: {
          authorization: `Bearer ${human}`,
          'x-robbie-organization': ORG,
          'content-type': 'application/json',
        },
        payload: body as object,
      });

    const claimsBefore = await db.migratorPool.query('SELECT count(*)::int AS n FROM claims');
    const queued = await asAlice({ space_ids: [SPACE] });
    expect(queued.statusCode, queued.body).toBe(202);
    expect(queued.json().claims).toBeGreaterThanOrEqual(1);
    // Asking again while the job waits queues nothing new for the same claims.
    expect((await asAlice({ space_ids: [SPACE] })).json()).toEqual({ jobs: 0, claims: 0 });

    const registered = await post('/v1/workers/register', {
      name: 'entity-backfiller',
      capabilities: ['extract_entities'],
      sensitivity_ceiling: 'internal',
    });
    expect(registered.statusCode, registered.body).toBe(201);
    const lease = await post('/v1/workers/jobs/lease', {
      worker_id: registered.json().worker_id,
      capabilities: ['extract_entities'],
      max_jobs: 5,
    });
    expect(lease.statusCode, lease.body).toBe(200);
    const job = lease
      .json()
      .jobs.find((j: { job_type: string }) => j.job_type === 'extract_entities');
    expect(job).toBeDefined();
    // The worker sees statements, never the note.
    expect(JSON.stringify(job.payload)).not.toContain('excerpt');
    expect(job.payload.claims).toEqual(
      expect.arrayContaining([
        { claim_id: claimId, statement: 'Ines moved the Halcyon kickoff to Porto.' },
      ]),
    );

    const completion = await post(`/v1/workers/jobs/${job.id}/complete`, {
      output: {
        entities: [
          { name: 'Ines', kind: 'person' },
          { name: 'Halcyon', kind: 'project' },
          { name: 'Porto', kind: 'place' },
          { name: 'Contoso', kind: 'organization' },
        ],
      },
      model_id: 'test-model',
      prompt_version: 'entities-v1',
    });
    expect(completion.statusCode, completion.body).toBe(200);

    const linked = await db.migratorPool.query<{ canonical_name: string }>(
      `SELECT en.canonical_name FROM claim_entities ce JOIN entities en ON en.id = ce.entity_id
        WHERE ce.claim_id = $1 ORDER BY 1`,
      [claimId],
    );
    expect(linked.rows.map((r) => r.canonical_name)).toEqual(['Halcyon', 'Ines', 'Porto']);
    const claimsAfter = await db.migratorPool.query('SELECT count(*)::int AS n FROM claims');
    expect(claimsAfter.rows[0].n).toBe(claimsBefore.rows[0].n);
  });

  it('never hands a backfill job to a worker that only extracts claims', async () => {
    const { DevIssuerProvider } =
      await import('../../services/brain-api/src/modules/identity/infrastructure/dev-issuer.js');
    const human = await new DevIssuerProvider({
      issuer: DEV_ISSUER,
      audience: 'robbie-brain-api',
      secret: 'integration-test-secret-at-least-16',
    }).issue({ subject: 'alice' });
    const text = 'Lucia owns the Meridian budget.';
    const segmentId = await createSegment(text);
    await withTenantTransaction(
      db.appPool,
      { userId: SEED.alice.userId, organizationId: ORG, spaceIds: [SPACE] },
      async (client) => {
        const claim = await client.query<{ id: string }>(
          `INSERT INTO claims (organization_id, space_id, statement, review_state)
           VALUES ($1,$2,$3,'accepted') RETURNING id`,
          [ORG, SPACE, text],
        );
        await client.query(
          `INSERT INTO claim_support (organization_id, space_id, claim_id, segment_id)
           VALUES ($1,$2,$3,$4)`,
          [ORG, SPACE, claim.rows[0]!.id, segmentId],
        );
      },
    );
    const queued = await app.inject({
      method: 'POST',
      url: '/v1/entities/backfill',
      headers: {
        authorization: `Bearer ${human}`,
        'x-robbie-organization': ORG,
        'content-type': 'application/json',
      },
      payload: { space_ids: [SPACE] },
    });
    expect(queued.json().jobs).toBeGreaterThanOrEqual(1);

    // A worker from before the backfill announces only extract_claims.
    const old = await post('/v1/workers/register', {
      name: 'claims-only-worker',
      capabilities: ['extract_claims'],
      sensitivity_ceiling: 'internal',
    });
    const lease = await post('/v1/workers/jobs/lease', {
      worker_id: old.json().worker_id,
      capabilities: ['extract_claims'],
      max_jobs: 10,
    });
    expect(lease.statusCode, lease.body).toBe(200);
    expect(
      lease.json().jobs.some((j: { job_type: string }) => j.job_type === 'extract_entities'),
    ).toBe(false);
  });

  it('refuses a backfill asked for with a worker credential', async () => {
    const asWorker = await post('/v1/entities/backfill', { space_ids: [SPACE] });
    expect([401, 403]).toContain(asWorker.statusCode);
  });

  it('refuses an extract_claims result that does not match the schema', async () => {
    await withTenantTransaction(
      db.appPool,
      { userId: SEED.alice.userId, organizationId: ORG, spaceIds: [SPACE] },
      (client) =>
        client.query(
          `INSERT INTO ai_jobs (organization_id, space_id, job_type, payload, sensitivity,
                                required_capability)
           VALUES ($1,$2,'extract_claims',$3::jsonb,'internal','extract_claims')`,
          [ORG, SPACE, JSON.stringify({ segments: [] })],
        ),
    );
    const registered = await post('/v1/workers/register', {
      name: 'extractor-2',
      capabilities: ['extract_claims'],
      sensitivity_ceiling: 'internal',
    });
    const lease = await post('/v1/workers/jobs/lease', {
      worker_id: registered.json().worker_id,
      capabilities: ['extract_claims'],
      max_jobs: 5,
    });
    const job = lease.json().jobs[0];
    const completion = await post(`/v1/workers/jobs/${job.id}/complete`, {
      output: { claims: 'not a list' },
    });
    expect(completion.json().accepted).toBe(false);
  });
});

describe('§15.3 — a worker cannot reach another tenant', () => {
  it('does not lease jobs belonging to another organization', async () => {
    const bobJob = await withTenantTransaction(
      db.appPool,
      {
        userId: SEED.bob.userId,
        organizationId: SEED.bob.organizationId,
        spaceIds: [SEED.bob.spaceId],
      },
      async (client) => {
        const { rows } = await client.query<{ id: string }>(
          `INSERT INTO ai_jobs (organization_id, space_id, job_type, payload, sensitivity,
                                required_capability)
           VALUES ($1,$2,'embed','{"segments":[],"dimensions":384}'::jsonb,'internal','embed')
           RETURNING id`,
          [SEED.bob.organizationId, SEED.bob.spaceId],
        );
        return rows[0]!.id;
      },
    );

    const lease = await post('/v1/workers/jobs/lease', {
      worker_id: workerId,
      capabilities: ['embed'],
      max_jobs: 10,
    });
    expect(lease.json().jobs.map((j: { id: string }) => j.id)).not.toContain(bobJob);
  });
});
