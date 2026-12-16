import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SEED, withTenantTransaction } from '@robbie-brain/db';
import { embedWithHashing, HASHING_EMBEDDING_MODEL_ID } from '@robbie-brain/domain';
import { hybridSearch } from '../../services/brain-api/src/modules/retrieval/application/hybrid-search.js';
import { startTestDatabase, type TestDatabase } from '../helpers/database.js';

/**
 * Reranking belongs to the hybrid pipeline. `lexical` and `vector` are single-arm strategies —
 * the ablation baselines the evaluations compare against — so a reranker must not move them.
 */

let db: TestDatabase;
const ORG = SEED.alice.organizationId;
const SPACE = SEED.alice.spaceId;
const ctx = { userId: SEED.alice.userId, organizationId: ORG };
const tenant = { ...ctx, spaceIds: [SPACE] };

const PASSAGES = [
  'budget budget budget budget budget review notes',
  'The budget deadline moved to March after the vendor review.',
  'Unrelated lunch plans for the team on Friday.',
  'Vendor review scheduled; budget unchanged.',
];

beforeAll(async () => {
  db = await startTestDatabase();
  await withTenantTransaction(db.appPool, tenant, async (client) => {
    for (const [i, content] of PASSAGES.entries()) {
      const ev = await client.query<{ id: string }>(
        `INSERT INTO evidence (organization_id, space_id, kind, title, ingest_state)
         VALUES ($1,$2,'text',$3,'available') RETURNING id`,
        [ORG, SPACE, `Doc ${i}`],
      );
      const seg = await client.query<{ id: string }>(
        `INSERT INTO document_segments (organization_id, space_id, evidence_id, ordinal, content)
         VALUES ($1,$2,$3,0,$4) RETURNING id`,
        [ORG, SPACE, ev.rows[0]!.id, content],
      );
      await client.query(
        `INSERT INTO segment_embeddings (segment_id, model_id, organization_id, space_id, embedding)
         VALUES ($1,$2,$3,$4,$5::vector)`,
        [
          seg.rows[0]!.id,
          HASHING_EMBEDDING_MODEL_ID,
          ORG,
          SPACE,
          `[${embedWithHashing(content).join(',')}]`,
        ],
      );
    }
  });
}, 120_000);

afterAll(async () => {
  await db?.stop();
});

const order = async (strategy: 'lexical' | 'vector' | 'hybrid', rerankWeight?: number) =>
  (
    await hybridSearch(db.appPool, ctx, {
      query: 'when is the budget deadline after the vendor review',
      spaceIds: [SPACE],
      strategy,
      limit: 10,
      queryVector: embedWithHashing('when is the budget deadline after the vendor review'),
      modelId: HASHING_EMBEDDING_MODEL_ID,
      ...(rerankWeight === undefined ? {} : { rerankWeight }),
    })
  ).hits.map((h) => h.title);

describe('reranking scope', () => {
  it.each(['lexical', 'vector'] as const)('does not reorder the %s strategy', async (strategy) => {
    expect(await order(strategy)).toEqual(await order(strategy, 0));
    expect(await order(strategy)).toEqual(await order(strategy, 50));
  });

  it('does reorder hybrid, and 0 switches it off', async () => {
    const off = await order('hybrid', 0);
    const on = await order('hybrid', 50);
    expect(on).not.toEqual(off);
    expect(await order('hybrid')).toEqual(await order('hybrid', 4));
  });
});
