import type { Pool } from 'pg';
import { withTenantTransaction, type TenantClient } from '@robbie/db';
import { reciprocalRankFusion } from '@robbie/domain';
import type { SearchHit, SearchResponse } from '@robbie/contracts';
import { scopeRequired } from '../../../platform/problem.js';

/**
 * Hybrid retrieval (spec §12.1).
 *
 * The pipeline in §12.1 has thirteen stages. This implements the ones the MVP needs:
 *
 *   1. mandatory scope: organization + explicit spaces
 *   2. permission and sensitivity filters
 *   3. temporal validity
 *   4. lexical search
 *   5. vector search
 *   9. reciprocal rank fusion
 *  11. deduplication
 *  12. evidence expansion — every hit carries citations
 *
 * Multi-hop relations (6), prospective triggers (7), mission affinity (8) and reranking (10)
 * are later phases. Reranking in particular is gated on the benchmark showing it earns its
 * latency (§12.4, §3.14).
 *
 * Exact vector search, no HNSW. pgvector's approximate index filters AFTER the scan, so a
 * tenant-scoped query can silently return fewer rows than exist — in a multi-tenant system
 * that is a correctness bug, not a speed/accuracy trade-off (§6.3, §12.2). The evaluation
 * suite is where approximation gets compared against exact results before it is adopted.
 */

export type RetrievalStrategy = 'lexical' | 'vector' | 'hybrid';

export interface HybridSearchParams {
  query: string;
  spaceIds: readonly string[];
  limit?: number;
  asOf?: string;
  maxSensitivity?: string;
  strategy?: RetrievalStrategy;
  /** Query embedding, supplied by the caller. Absent means the vector arm is skipped. */
  queryVector?: readonly number[];
  modelId?: string;
}

const SENSITIVITY_ORDER = ['public', 'internal', 'confidential', 'secret'] as const;

interface SegmentHit {
  segment_id: string;
  evidence_id: string;
  space_id: string;
  title: string | null;
  created_at: string;
  start_offset: number;
  end_offset: number;
  snippet: string;
  score: number;
}

/** Shared filters — the ones §12.1 makes mandatory rather than optional. */
const SCOPE_PREDICATE = `
  s.organization_id = $2
  AND s.space_id = ANY($3::uuid[])
  AND s.deleted_at IS NULL
  AND e.deleted_at IS NULL
  AND e.review_state NOT IN ('retracted', 'rejected', 'superseded')
  AND e.sensitivity = ANY($4::text[])
  AND (e.valid_from IS NULL OR e.valid_from <= $5::timestamptz)
  AND (e.valid_to   IS NULL OR e.valid_to   >  $5::timestamptz)`;

async function lexicalArm(
  client: TenantClient,
  params: {
    query: string;
    organizationId: string;
    spaceIds: readonly string[];
    sensitivities: readonly string[];
    asOf: string;
    limit: number;
  },
): Promise<SegmentHit[]> {
  const { rows } = await client.query<SegmentHit>(
    `SELECT s.id AS segment_id, s.evidence_id, s.space_id, e.title, e.created_at,
            s.start_offset, s.end_offset,
            ts_headline('simple', s.content, websearch_to_tsquery('simple', $1),
                        'MaxFragments=1, MaxWords=40, MinWords=15') AS snippet,
            ts_rank_cd(s.search_vector, websearch_to_tsquery('simple', $1)) AS score
     FROM document_segments s
     JOIN evidence e ON e.id = s.evidence_id
     WHERE ${SCOPE_PREDICATE}
       AND s.search_vector @@ websearch_to_tsquery('simple', $1)
     ORDER BY score DESC, s.id
     LIMIT $6`,
    [
      params.query,
      params.organizationId,
      params.spaceIds,
      params.sensitivities,
      params.asOf,
      params.limit,
    ],
  );
  return rows;
}

async function vectorArm(
  client: TenantClient,
  params: {
    queryVector: readonly number[];
    modelId: string;
    organizationId: string;
    spaceIds: readonly string[];
    sensitivities: readonly string[];
    asOf: string;
    limit: number;
  },
): Promise<SegmentHit[]> {
  const literal = `[${params.queryVector.join(',')}]`;
  const { rows } = await client.query<SegmentHit>(
    // `<=>` is cosine distance, so smaller is closer; the score is inverted to keep every arm
    // "higher is better" before fusion. RRF only reads the ordering, but a consistent sign
    // keeps the debug output from being quietly misleading.
    `SELECT s.id AS segment_id, s.evidence_id, s.space_id, e.title, e.created_at,
            s.start_offset, s.end_offset,
            left(s.content, 240) AS snippet,
            1 - (emb.embedding <=> $1::vector) AS score
     FROM segment_embeddings emb
     JOIN document_segments s ON s.id = emb.segment_id
     JOIN evidence e ON e.id = s.evidence_id
     WHERE ${SCOPE_PREDICATE}
       AND emb.model_id = $6
     ORDER BY emb.embedding <=> $1::vector, s.id
     LIMIT $7`,
    [
      literal,
      params.organizationId,
      params.spaceIds,
      params.sensitivities,
      params.asOf,
      params.modelId,
      params.limit,
    ],
  );
  return rows;
}

export async function hybridSearch(
  pool: Pool,
  ctx: { userId: string | null; organizationId: string; servicePrincipalId?: string },
  params: HybridSearchParams,
): Promise<SearchResponse & { strategy: RetrievalStrategy }> {
  if (params.spaceIds.length === 0) {
    throw scopeRequired('`space_ids` must list at least one space. There is no implicit scope.');
  }

  const started = Date.now();
  const limit = Math.min(params.limit ?? 20, 100);
  const strategy = params.strategy ?? 'hybrid';
  const sensitivities = params.maxSensitivity
    ? SENSITIVITY_ORDER.slice(0, SENSITIVITY_ORDER.indexOf(params.maxSensitivity as never) + 1)
    : [...SENSITIVITY_ORDER];
  const asOf = params.asOf ?? new Date().toISOString();

  // Over-fetch per arm: fusion needs depth to work with, and one evidence can contribute
  // several segments before it collapses into a single hit with several citations.
  const armLimit = Math.max(limit * 4, 40);

  return withTenantTransaction(
    pool,
    {
      userId: ctx.userId,
      organizationId: ctx.organizationId,
      spaceIds: params.spaceIds,
      ...(ctx.servicePrincipalId ? { servicePrincipalId: ctx.servicePrincipalId } : {}),
    },
    async (client) => {
      const common = {
        organizationId: ctx.organizationId,
        spaceIds: params.spaceIds,
        sensitivities,
        asOf,
        limit: armLimit,
      };

      const useLexical = strategy !== 'vector';
      const useVector = strategy !== 'lexical' && params.queryVector !== undefined;

      const [lexical, vector] = await Promise.all([
        useLexical ? lexicalArm(client, { query: params.query, ...common }) : Promise.resolve([]),
        useVector
          ? vectorArm(client, {
              queryVector: params.queryVector!,
              modelId: params.modelId ?? 'unknown',
              ...common,
            })
          : Promise.resolve([]),
      ]);

      const bySegment = new Map<string, SegmentHit>();
      for (const hit of [...lexical, ...vector]) {
        if (!bySegment.has(hit.segment_id)) bySegment.set(hit.segment_id, hit);
      }

      // Fuse at SEGMENT granularity, then collapse to evidence. Fusing at evidence level
      // first would throw away which passage matched, and the citation is the point (§12.1
      // step 12) — a result a person cannot trace back to a span is not evidence.
      const fused = reciprocalRankFusion([
        { name: 'lexical', items: lexical.map((h) => ({ id: h.segment_id, score: h.score })) },
        { name: 'vector', items: vector.map((h) => ({ id: h.segment_id, score: h.score })) },
      ]);

      const byEvidence = new Map<string, SearchHit>();
      for (const item of fused) {
        const segment = bySegment.get(item.id);
        if (!segment) continue;

        let hit = byEvidence.get(segment.evidence_id);
        if (!hit) {
          if (byEvidence.size >= limit) continue;
          hit = {
            evidence_id: segment.evidence_id,
            space_id: segment.space_id,
            title: segment.title,
            score: item.score,
            matched_by: [...new Set(item.contributions.map((c) => c.arm))] as (
              'lexical' | 'vector'
            )[],
            citations: [],
            created_at: segment.created_at,
          };
          byEvidence.set(segment.evidence_id, hit);
        } else {
          for (const arm of item.contributions.map((c) => c.arm)) {
            if (!hit.matched_by.includes(arm as 'lexical' | 'vector')) {
              hit.matched_by.push(arm as 'lexical' | 'vector');
            }
          }
        }

        hit.citations.push({
          segment_id: segment.segment_id,
          evidence_id: segment.evidence_id,
          start_offset: segment.start_offset,
          end_offset: segment.end_offset,
          snippet: segment.snippet,
        });
      }

      return {
        hits: [...byEvidence.values()],
        searched_space_ids: [...params.spaceIds],
        total_candidates: bySegment.size,
        took_ms: Date.now() - started,
        strategy,
      };
    },
  );
}
