import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SEED, withTenantTransaction } from '@robbie-brain/db';
import { hybridSearch } from '../../services/brain-api/src/modules/retrieval/application/hybrid-search.js';
import { startTestDatabase, type TestDatabase } from '../helpers/database.js';

/**
 * ADR 0013 left the semantic embedding provider unwired from the query path. The failure it
 * allows is silent: documents embedded with one model, a query embedded with another, and a
 * vector arm that returns nothing while looking exactly like a search that found little. The
 * response must say so.
 */

let db: TestDatabase;
const ORG = SEED.alice.organizationId;
const SPACE = SEED.alice.spaceId;
const ctx = { userId: SEED.alice.userId, organizationId: ORG };
const tenant = { ...ctx, spaceIds: [SPACE] };
const vector = `[${Array.from({ length: 384 }, (_, i) => (i === 0 ? 1 : 0)).join(',')}]`;
const queryVector = Array.from({ length: 384 }, (_, i) => (i === 0 ? 1 : 0));

beforeAll(async () => {
  db = await startTestDatabase();
  await withTenantTransaction(db.appPool, tenant, async (client) => {
    const ev = await client.query<{ id: string }>(
      `INSERT INTO evidence (organization_id, space_id, kind, title, ingest_state)
       VALUES ($1,$2,'text','budget','available') RETURNING id`,
      [ORG, SPACE],
    );
    const seg = await client.query<{ id: string }>(
      `INSERT INTO document_segments (organization_id, space_id, evidence_id, ordinal, content)
       VALUES ($1,$2,$3,0,'the budget deadline is march') RETURNING id`,
      [ORG, SPACE, ev.rows[0]!.id],
    );
    await client.query(
      `INSERT INTO segment_embeddings (segment_id, model_id, organization_id, space_id, embedding)
       VALUES ($1,'sentence-transformers-x',$2,$3,$4::vector)`,
      [seg.rows[0]!.id, ORG, SPACE, vector],
    );
  });
}, 120_000);

afterAll(async () => {
  await db?.stop();
});

const search = (extra: Record<string, unknown>) =>
  hybridSearch(db.appPool, ctx, { query: 'budget', spaceIds: [SPACE], ...extra });

describe('search reports when it is degraded', () => {
  it('says so when documents and query use different embedding models', async () => {
    const out = await search({ strategy: 'hybrid', queryVector, modelId: 'hashing-ngram-v1' });
    expect(out.degraded?.join(' ')).toContain('different model');
    expect(out.hits.length, 'lexical results are still returned').toBeGreaterThan(0);
  });

  it('says so when no query embedding was supplied for a vector strategy', async () => {
    const out = await search({ strategy: 'hybrid' });
    expect(out.degraded?.join(' ')).toContain('no query embedding');
  });

  it('stays silent when the vector arm has what it needs', async () => {
    const out = await search({
      strategy: 'hybrid',
      queryVector,
      modelId: 'sentence-transformers-x',
    });
    expect(out.degraded?.join(' ') ?? '').not.toContain('different model');
  });

  it('is not degraded for a lexical search, which asked for nothing more', async () => {
    const out = await search({ strategy: 'lexical' });
    expect(out.degraded).toBeUndefined();
  });
});
