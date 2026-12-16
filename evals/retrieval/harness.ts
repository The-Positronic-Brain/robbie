import type { Pool } from 'pg';
import {
  citationPrecision,
  embedWithHashing,
  HASHING_EMBEDDING_MODEL_ID,
  leakageRate,
  ndcgAtK,
  percentile,
  recallAtK,
} from '@robbie-brain/domain';
import { withTenantTransaction } from '@robbie-brain/db';
import {
  hybridSearch,
  type RetrievalStrategy,
} from '../../services/brain-api/src/modules/retrieval/application/hybrid-search.js';
import { CASES, CORPUS, type CorpusDocument, type EvaluationCase } from './dataset.js';

/**
 * The retrieval benchmark (spec §12.4, §27 Fase 3 gate).
 *
 * The gate: "El benchmark recupera evidencia con citas, respeta spaces y supera el baseline
 * lexical en los casos definidos."
 *
 * Three claims, measured separately, because passing two of them is not passing:
 *
 *   1. citations      — every hit traces back to a span (`citation_precision`)
 *   2. respects spaces — nothing from another tenant is ever returned (`leakage_rate`)
 *   3. beats lexical   — on the defined cases (`recall@1`, `nDCG@10`)
 *
 * It runs through `hybridSearch`, the same function the API calls. A benchmark that reaches
 * around the production path measures something nobody runs.
 */

export interface StrategyResult {
  strategy: RetrievalStrategy;
  recallAt1: number;
  recallAt5: number;
  ndcgAt10: number;
  citationPrecision: number;
  leakageRate: number;
  p50LatencyMs: number;
  p95LatencyMs: number;
  perCase: {
    id: string;
    caseType: string;
    hit: boolean;
    rank: number | null;
    leaked: boolean;
  }[];
}

export interface SeededCorpus {
  /** Corpus key → evidence id, so cases can be written against stable names. */
  evidenceIds: Map<string, string>;
}

interface TenantContext {
  userId: string;
  organizationId: string;
  spaceId: string;
}

/**
 * Insert the corpus and embed it.
 *
 * Embedding happens here with the same function the compute worker uses, rather than by
 * running a Python worker: the benchmark measures RETRIEVAL, and making it depend on a
 * separate process would make it flaky for reasons that have nothing to do with ranking.
 * `tests/integration/worker-protocol.test.ts` covers the real HTTP path instead.
 */
export async function seedCorpus(
  pool: Pool,
  tenants: { alice: TenantContext; bob: TenantContext },
  corpus: CorpusDocument[] = CORPUS,
): Promise<SeededCorpus> {
  const evidenceIds = new Map<string, string>();

  for (const doc of corpus) {
    const tenant = tenants[doc.tenant];
    const { segmentText, hashContent } = await import('@robbie-brain/domain');

    await withTenantTransaction(
      pool,
      { userId: tenant.userId, organizationId: tenant.organizationId, spaceIds: [tenant.spaceId] },
      async (client) => {
        const evidence = await client.query<{ id: string }>(
          `INSERT INTO evidence (organization_id, space_id, kind, title, ingest_state,
                                 content_hash, created_by, review_state)
           VALUES ($1,$2,'text',$3,'available',$4,$5,'accepted')
           RETURNING id`,
          [tenant.organizationId, tenant.spaceId, doc.title, hashContent(doc.text), tenant.userId],
        );
        const evidenceId = evidence.rows[0]!.id;
        evidenceIds.set(doc.key, evidenceId);

        await client.query(
          `INSERT INTO evidence_versions (evidence_id, version, text_content, byte_size)
           VALUES ($1, 1, $2, $3)`,
          [evidenceId, doc.text, Buffer.byteLength(doc.text, 'utf8')],
        );

        for (const segment of segmentText(doc.text)) {
          const inserted = await client.query<{ id: string }>(
            `INSERT INTO document_segments (organization_id, space_id, evidence_id, ordinal,
                                            heading_path, content, start_offset, end_offset)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
             RETURNING id`,
            [
              tenant.organizationId,
              tenant.spaceId,
              evidenceId,
              segment.ordinal,
              segment.headingPath,
              segment.content,
              segment.startOffset,
              segment.endOffset,
            ],
          );
          const vector = embedWithHashing(segment.content);
          await client.query(
            `INSERT INTO segment_embeddings (segment_id, model_id, organization_id, space_id,
                                             embedding)
             VALUES ($1,$2,$3,$4,$5::vector)`,
            [
              inserted.rows[0]!.id,
              HASHING_EMBEDDING_MODEL_ID,
              tenant.organizationId,
              tenant.spaceId,
              `[${vector.join(',')}]`,
            ],
          );
        }
      },
    );
  }

  return { evidenceIds };
}

export async function runStrategy(
  pool: Pool,
  tenant: TenantContext,
  seeded: SeededCorpus,
  strategy: RetrievalStrategy,
  cases: EvaluationCase[] = CASES,
): Promise<StrategyResult> {
  const latencies: number[] = [];
  const perCase: StrategyResult['perCase'] = [];
  const recall1: number[] = [];
  const recall5: number[] = [];
  const ndcg: number[] = [];
  const leakage: number[] = [];
  const allHits: { citations: readonly unknown[] }[] = [];

  for (const testCase of cases) {
    const started = Date.now();
    const response = await hybridSearch(
      pool,
      { userId: tenant.userId, organizationId: tenant.organizationId },
      {
        query: testCase.query,
        spaceIds: [tenant.spaceId],
        strategy,
        limit: 10,
        ...(strategy === 'lexical'
          ? {}
          : {
              queryVector: embedWithHashing(testCase.query),
              modelId: HASHING_EMBEDDING_MODEL_ID,
            }),
      },
    );
    latencies.push(Date.now() - started);

    const retrieved = response.hits.map((hit) => hit.evidence_id);
    const expected = testCase.expected
      .map((key) => seeded.evidenceIds.get(key))
      .filter((id): id is string => Boolean(id));
    const forbidden = (testCase.forbidden ?? [])
      .map((key) => seeded.evidenceIds.get(key))
      .filter((id): id is string => Boolean(id));

    recall1.push(recallAtK(retrieved, expected, 1));
    recall5.push(recallAtK(retrieved, expected, 5));
    ndcg.push(ndcgAtK(retrieved, expected, 10));
    leakage.push(leakageRate(retrieved, forbidden));
    allHits.push(...response.hits);

    const rank = expected[0] ? retrieved.indexOf(expected[0]) : -1;
    perCase.push({
      id: testCase.id,
      caseType: testCase.caseType,
      hit: rank === 0,
      rank: rank === -1 ? null : rank + 1,
      leaked: retrieved.some((id) => forbidden.includes(id)),
    });
  }

  const mean = (values: number[]) =>
    values.length === 0 ? 0 : values.reduce((a, b) => a + b, 0) / values.length;

  return {
    strategy,
    recallAt1: mean(recall1),
    recallAt5: mean(recall5),
    ndcgAt10: mean(ndcg),
    citationPrecision: citationPrecision(allHits),
    leakageRate: mean(leakage),
    p50LatencyMs: percentile(latencies, 50),
    p95LatencyMs: percentile(latencies, 95),
    perCase,
  };
}

/** Persist a run so improvements are comparable over time (§12.4). */
export async function recordRun(
  pool: Pool,
  tenant: TenantContext,
  suite: string,
  result: StrategyResult,
  caseCount: number,
): Promise<void> {
  await withTenantTransaction(
    pool,
    { userId: tenant.userId, organizationId: tenant.organizationId, spaceIds: [tenant.spaceId] },
    async (client) => {
      await client.query(
        `INSERT INTO evaluation_runs (organization_id, suite, strategy, model_id, case_count,
                                      recall_at_1, recall_at_5, ndcg_at_10, citation_precision,
                                      leakage_rate, p50_latency_ms, p95_latency_ms, detail)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
        [
          tenant.organizationId,
          suite,
          result.strategy,
          HASHING_EMBEDDING_MODEL_ID,
          caseCount,
          result.recallAt1,
          result.recallAt5,
          result.ndcgAt10,
          result.citationPrecision,
          result.leakageRate,
          result.p50LatencyMs,
          result.p95LatencyMs,
          JSON.stringify({ per_case: result.perCase }),
        ],
      );
    },
  );
}

export function formatComparison(results: StrategyResult[]): string {
  const lines = [
    '',
    '  strategy   recall@1  recall@5  nDCG@10  citations  leakage  p50   p95',
    '  ' + '-'.repeat(66),
  ];
  for (const r of results) {
    lines.push(
      `  ${r.strategy.padEnd(10)} ${r.recallAt1.toFixed(3).padStart(8)}  ` +
        `${r.recallAt5.toFixed(3).padStart(8)}  ${r.ndcgAt10.toFixed(3).padStart(7)}  ` +
        `${r.citationPrecision.toFixed(3).padStart(9)}  ${r.leakageRate.toFixed(3).padStart(7)}  ` +
        `${String(r.p50LatencyMs).padStart(4)}  ${String(r.p95LatencyMs).padStart(4)}`,
    );
  }
  return lines.join('\n');
}
