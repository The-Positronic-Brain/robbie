import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SEED, withTenantTransaction } from '@robbie-brain/db';
import { embedWithHashing, HASHING_EMBEDDING_MODEL_ID } from '@robbie-brain/domain';
import {
  hybridSearch,
  type CrossEncoder,
} from '../../services/brain-api/src/modules/retrieval/application/hybrid-search.js';
import { startTestDatabase, type TestDatabase } from '../helpers/database.js';

/**
 * The cross-encoder stage (ADR 0013, addendum) belongs to the hybrid pipeline only, may be told
 * how much to count, and must never make search fail: a model that cannot answer leaves the
 * order alone and says so in `degraded`.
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

const QUERY = 'when is the budget deadline after the vendor review';

const search = (
  strategy: 'lexical' | 'vector' | 'hybrid',
  extra: { crossEncoder?: CrossEncoder; crossEncoderWeight?: number; crossEncoderDepth?: number },
) =>
  hybridSearch(db.appPool, ctx, {
    query: QUERY,
    spaceIds: [SPACE],
    strategy,
    limit: 10,
    rerankWeight: 0,
    queryVector: embedWithHashing(QUERY),
    modelId: HASHING_EMBEDDING_MODEL_ID,
    ...extra,
  });

const titles = async (...args: Parameters<typeof search>) =>
  (await search(...args)).hits.map((h) => h.title);

/** A cross-encoder that has decided the lunch passage is the best answer, whatever it says. */
const prefersLunch: CrossEncoder = async (_q, passages) =>
  passages.map((p) => (p.includes('lunch') ? 1 : 0));

describe('cross-encoder stage', () => {
  it('is not run unless one is supplied', async () => {
    const out = await search('hybrid', {});
    expect((out.degraded ?? []).join(' ')).not.toMatch(/cross-encoder/);
  });

  it('lets a dominant cross-encoder decide the order of the head', async () => {
    const out = await titles('hybrid', { crossEncoder: prefersLunch, crossEncoderWeight: 1000 });
    expect(out[0]).toBe('Doc 2');
  });

  it('counts for nothing at weight 0', async () => {
    expect(await titles('hybrid', { crossEncoder: prefersLunch, crossEncoderWeight: 0 })).toEqual(
      await titles('hybrid', {}),
    );
  });

  it('does not move the single-arm strategies', async () => {
    for (const strategy of ['lexical', 'vector'] as const) {
      expect(
        await titles(strategy, { crossEncoder: prefersLunch, crossEncoderWeight: 1000 }),
      ).toEqual(await titles(strategy, {}));
    }
  });

  it('reads only the configured depth of the list', async () => {
    let read = 0;
    await search('hybrid', {
      crossEncoder: async (_q, passages) => {
        read = passages.length;
        return passages.map(() => 0);
      },
      crossEncoderDepth: 2,
    });
    expect(read).toBe(2);
  });

  it('keeps the existing order and reports it when the cross-encoder fails', async () => {
    const out = await search('hybrid', {
      crossEncoder: async () => {
        throw new Error('rerank endpoint unreachable: ECONNREFUSED');
      },
      crossEncoderWeight: 1000,
    });
    expect(out.hits.map((h) => h.title)).toEqual(await titles('hybrid', {}));
    expect(out.degraded?.join(' ')).toMatch(/cross-encoder unavailable.*ECONNREFUSED/);
  });
});
