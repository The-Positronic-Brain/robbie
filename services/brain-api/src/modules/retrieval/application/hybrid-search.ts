import type { Pool } from 'pg';
import { withTenantTransaction, type TenantClient } from '@robbie-brain/db';
import {
  blendWithCrossEncoder,
  buildLexicalQuery,
  HEADLINE_MARKERS_SQL,
  reciprocalRankFusion,
  rerankByCoverage,
  safeSnippet,
  STOPWORDS,
} from '@robbie-brain/domain';
import type { SearchHit, SearchResponse, SourceType } from '@robbie-brain/contracts';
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

/**
 * Scores each passage against the query with a cross-encoder, returned in input order. Higher is
 * more relevant. An implementation that cannot answer should throw: search then keeps the order
 * it already has and reports the stage as degraded.
 */
export type CrossEncoder = (query: string, passages: readonly string[]) => Promise<number[]>;

export interface HybridSearchParams {
  query: string;
  spaceIds: readonly string[];
  limit?: number;
  /**
   * Weight of query-term coverage when reordering the fused candidates. Absent means the
   * default (`DEFAULT_RERANK_WEIGHT`); 0 turns reranking off and leaves RRF order alone.
   */
  rerankWeight?: number;
  /** A cross-encoder for the final reordering. Absent means the stage does not run. */
  crossEncoder?: CrossEncoder;
  /** Weight of the cross-encoder against the incoming order (see `blendWithCrossEncoder`). */
  crossEncoderWeight?: number;
  /** How many of the top segments the cross-encoder reads. Default 20. */
  crossEncoderDepth?: number;
  asOf?: string;
  maxSensitivity?: string;
  /**
   * Only evidence from these sources (ADR 0024). Absent: all. Applied in both arms, before
   * fusion and before the per-evidence cap, so a filtered-out document cannot take a slot
   * that a kept one needed.
   */
  sourceTypes?: readonly SourceType[];
  strategy?: RetrievalStrategy;
  /** Also return evidence one hop away through shared or dependent claims. */
  expand?: boolean;
  /** Query embedding, supplied by the caller. Absent means the vector arm is skipped. */
  queryVector?: readonly number[];
  modelId?: string;
  /** Why no query vector was supplied, when the embedder was asked and could not answer. */
  embeddingFailure?: string;
}

/**
 * Most segments one evidence may contribute to a single arm. Without it a long document that
 * matches everywhere fills the whole arm window and the response collapses to one evidence —
 * a hit list that is accurate and useless. Three keeps a document's best passages as citations
 * while leaving room for the others.
 */
const PER_EVIDENCE_CAP = 3;

/**
 * Chosen on LoCoMo (gains flatten from 4 to 8) and then checked on LongMemEval-S, which was not
 * used to choose it: hybrid turn MRR 0.675 -> 0.807, session recall@5 86 -> 96 (n=94). See
 * ADR 0013 (addendum) for the sweep.
 */
export const DEFAULT_RERANK_WEIGHT = 4;

const SENSITIVITY_ORDER = ['public', 'internal', 'confidential', 'secret'] as const;

interface SegmentHit {
  segment_id: string;
  evidence_id: string;
  space_id: string;
  title: string | null;
  title_is_auto: boolean;
  created_at: string;
  source_type: SourceType;
  start_offset: number;
  end_offset: number;
  snippet: string;
  score: number;
}

/**
 * Shared filters — the ones §12.1 makes mandatory rather than optional — plus the optional
 * source filter (ADR 0024), whose parameter position each arm supplies. A NULL array means
 * "every source".
 */
const scopePredicate = (sourceParam: number): string => `
  s.organization_id = $2
  AND s.space_id = ANY($3::uuid[])
  AND s.deleted_at IS NULL
  AND e.deleted_at IS NULL
  AND e.review_state NOT IN ('retracted', 'rejected', 'superseded')
  AND e.sensitivity = ANY($4::text[])
  AND (e.valid_from IS NULL OR e.valid_from <= $5::timestamptz)
  AND (e.valid_to   IS NULL OR e.valid_to   >  $5::timestamptz)
  AND ($${sourceParam}::text[] IS NULL OR e.source_type = ANY($${sourceParam}::text[]))`;

async function lexicalArm(
  client: TenantClient,
  params: {
    query: string;
    organizationId: string;
    spaceIds: readonly string[];
    sensitivities: readonly string[];
    asOf: string;
    limit: number;
    sourceTypes: readonly string[] | null;
  },
): Promise<SegmentHit[]> {
  const parsed = buildLexicalQuery(params.query);
  if (parsed.mode === 'none') return [];
  // `or` is a to_tsquery expression built from sanitised words; `websearch` keeps the author's
  // own operators. Never interpolate user text: only this fixed function name varies.
  const tsq = parsed.mode === 'or' ? 'to_tsquery' : 'websearch_to_tsquery';
  const { rows } = await client.query<SegmentHit>(
    `WITH ranked AS (
       SELECT s.id AS segment_id, s.evidence_id, s.space_id, COALESCE(e.title, e.auto_title) AS title, (e.title IS NULL AND e.auto_title IS NOT NULL) AS title_is_auto, e.created_at,
              e.source_type, s.start_offset, s.end_offset,
              ts_headline('simple', s.content, ${tsq}('simple', $1),
                          'MaxFragments=1, MaxWords=40, MinWords=15, ' || ${HEADLINE_MARKERS_SQL})
                AS snippet,
              ts_rank_cd(s.search_vector, ${tsq}('simple', $1)) AS score,
              row_number() OVER (
                PARTITION BY s.evidence_id
                ORDER BY ts_rank_cd(s.search_vector, ${tsq}('simple', $1)) DESC, s.id
              ) AS within_evidence
       FROM document_segments s
       JOIN evidence e ON e.id = s.evidence_id
       WHERE ${scopePredicate(8)}
         AND s.search_vector @@ ${tsq}('simple', $1)
     )
     SELECT segment_id, evidence_id, space_id, title, title_is_auto, created_at, source_type,
            start_offset,
            end_offset, snippet, score
     FROM ranked
     WHERE within_evidence <= $7
     ORDER BY score DESC, segment_id
     LIMIT $6`,
    [
      parsed.text,
      params.organizationId,
      params.spaceIds,
      params.sensitivities,
      params.asOf,
      params.limit,
      PER_EVIDENCE_CAP,
      params.sourceTypes,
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
    sourceTypes: readonly string[] | null;
  },
): Promise<SegmentHit[]> {
  const literal = `[${params.queryVector.join(',')}]`;
  const { rows } = await client.query<SegmentHit>(
    // `<=>` is cosine distance, so smaller is closer; the score is inverted to keep every arm
    // "higher is better" before fusion. RRF only reads the ordering, but a consistent sign
    // keeps the debug output from being quietly misleading.
    `WITH ranked AS (
       SELECT s.id AS segment_id, s.evidence_id, s.space_id, COALESCE(e.title, e.auto_title) AS title, (e.title IS NULL AND e.auto_title IS NOT NULL) AS title_is_auto, e.created_at,
              e.source_type, s.start_offset, s.end_offset,
              left(s.content, 240) AS snippet,
              1 - (emb.embedding <=> $1::vector) AS score,
              row_number() OVER (
                PARTITION BY s.evidence_id ORDER BY emb.embedding <=> $1::vector, s.id
              ) AS within_evidence
       FROM segment_embeddings emb
       JOIN document_segments s ON s.id = emb.segment_id
       JOIN evidence e ON e.id = s.evidence_id
       WHERE ${scopePredicate(9)}
         AND emb.model_id = $6
     )
     SELECT segment_id, evidence_id, space_id, title, title_is_auto, created_at, source_type,
            start_offset,
            end_offset, snippet, score
     FROM ranked
     WHERE within_evidence <= $8
     ORDER BY score DESC, segment_id
     LIMIT $7`,
    [
      literal,
      params.organizationId,
      params.spaceIds,
      params.sensitivities,
      params.asOf,
      params.modelId,
      params.limit,
      PER_EVIDENCE_CAP,
      params.sourceTypes,
    ],
  );
  return rows;
}

/**
 * Why a search that asked for the vector arm did not get a full one. Without this the response
 * of a degraded search is indistinguishable from a good one that simply found little — the
 * quiet failure ADR 0013 accepted when it left the semantic provider unwired from the query
 * path. Reported in `degraded`, never thrown: lexical results are still correct results.
 */
async function vectorDegradation(
  client: TenantClient,
  params: { organizationId: string; spaceIds: readonly string[]; modelId: string },
): Promise<string[]> {
  const { rows } = await client.query<{ matching: string; other: string; pending: string }>(
    `SELECT
       count(*) FILTER (WHERE emb.model_id = $3)::text  AS matching,
       count(*) FILTER (WHERE emb.model_id <> $3)::text AS other,
       (SELECT count(*) FROM document_segments s
         WHERE s.organization_id = $1 AND s.space_id = ANY($2::uuid[])
           AND s.deleted_at IS NULL AND s.embedded_at IS NULL)::text AS pending
     FROM segment_embeddings emb
     WHERE emb.organization_id = $1 AND emb.space_id = ANY($2::uuid[])`,
    [params.organizationId, params.spaceIds, params.modelId],
  );
  const row = rows[0];
  const notes: string[] = [];
  if (row && Number(row.matching) === 0 && Number(row.other) > 0) {
    notes.push(
      `vector arm empty: documents in scope are embedded with a different model than the ` +
        `query ('${params.modelId}'); results are lexical only`,
    );
  }
  if (row && Number(row.pending) > 0) {
    notes.push(`${row.pending} segment(s) in scope are not embedded yet and cannot match`);
  }
  return notes;
}

export interface RelatedEvidence {
  evidence_id: string;
  space_id: string;
  title: string | null;
  title_is_auto: boolean;
  source_type: SourceType;
  /** The evidence among the hits that led here. */
  from_evidence_id: string;
  via: {
    claim_id: string;
    statement: string;
    relation: 'shares_claim' | 'dependency' | 'dependent';
  };
}

/**
 * One hop through the claim graph from the evidence a search found (§12.1 step 6).
 *
 * "Which other documents bear on what this one established?" — the multi-hop question lexical
 * and vector similarity cannot ask, because the other document may share no words with the
 * query. The hop runs through *accepted-and-live claims*, so retracted and superseded beliefs
 * never bridge two documents, and every result names the claim that connects it. A relation a
 * person cannot inspect is not a reason to show a document.
 */
async function expandThroughClaims(
  client: TenantClient,
  params: {
    evidenceIds: readonly string[];
    organizationId: string;
    spaceIds: readonly string[];
    sensitivities: readonly string[];
    sourceTypes: readonly string[] | null;
    limit: number;
  },
): Promise<RelatedEvidence[]> {
  if (params.evidenceIds.length === 0) return [];
  const { rows } = await client.query<{
    evidence_id: string;
    space_id: string;
    title: string | null;
    title_is_auto: boolean;
    source_type: SourceType;
    from_evidence_id: string;
    claim_id: string;
    statement: string;
    relation: RelatedEvidence['via']['relation'];
  }>(
    `WITH live AS (
       SELECT id, statement FROM claims
       WHERE organization_id = $2 AND space_id = ANY($3::uuid[])
         AND deleted_at IS NULL AND retracted_at IS NULL AND superseded_by IS NULL
         AND review_state = 'accepted' AND sensitivity = ANY($4::text[])
     ),
     seed AS (
       SELECT DISTINCT cs.claim_id, cs.evidence_id AS from_evidence_id
       FROM claim_support cs JOIN live ON live.id = cs.claim_id
       WHERE cs.evidence_id = ANY($1::uuid[])
         AND cs.support_type = 'supports' AND cs.deleted_at IS NULL
     ),
     linked AS (
       SELECT claim_id AS via_claim, from_evidence_id, 'shares_claim' AS relation FROM seed
       UNION ALL
       SELECT d.depends_on_claim_id, s.from_evidence_id, 'dependency'
       FROM seed s JOIN claim_dependencies d ON d.dependent_claim_id = s.claim_id
       UNION ALL
       SELECT d.dependent_claim_id, s.from_evidence_id, 'dependent'
       FROM seed s JOIN claim_dependencies d ON d.depends_on_claim_id = s.claim_id
     )
     SELECT DISTINCT ON (e.id) e.id AS evidence_id, e.space_id,
            COALESCE(e.title, e.auto_title) AS title, (e.title IS NULL AND e.auto_title IS NOT NULL) AS title_is_auto, e.source_type,
            l.from_evidence_id,
            l.via_claim AS claim_id, live.statement, l.relation
     FROM linked l
     JOIN live ON live.id = l.via_claim
     JOIN claim_support cs2 ON cs2.claim_id = l.via_claim
          AND cs2.support_type = 'supports' AND cs2.deleted_at IS NULL
     JOIN evidence e ON e.id = cs2.evidence_id
     WHERE e.id <> ALL($1::uuid[])
       AND e.organization_id = $2 AND e.space_id = ANY($3::uuid[])
       AND e.deleted_at IS NULL
       AND e.review_state NOT IN ('retracted', 'rejected', 'superseded')
       AND e.sensitivity = ANY($4::text[])
       AND ($6::text[] IS NULL OR e.source_type = ANY($6::text[]))
     ORDER BY e.id, (l.relation = 'shares_claim') DESC, l.via_claim
     LIMIT $5`,
    [
      params.evidenceIds,
      params.organizationId,
      params.spaceIds,
      params.sensitivities,
      params.limit,
      params.sourceTypes,
    ],
  );
  return rows.map((r) => ({
    evidence_id: r.evidence_id,
    space_id: r.space_id,
    title: r.title,
    title_is_auto: r.title_is_auto,
    source_type: r.source_type,
    from_evidence_id: r.from_evidence_id,
    via: { claim_id: r.claim_id, statement: r.statement, relation: r.relation },
  }));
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
      // Reranking may call another service from inside it.
      readOnly: true,
    },
    async (client) => {
      const common = {
        organizationId: ctx.organizationId,
        spaceIds: params.spaceIds,
        sensitivities,
        asOf,
        limit: armLimit,
        sourceTypes:
          params.sourceTypes && params.sourceTypes.length > 0 ? params.sourceTypes : null,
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

      const degraded: string[] = [];
      if (strategy !== 'lexical') {
        if (params.queryVector === undefined) {
          degraded.push(
            params.embeddingFailure
              ? `vector arm skipped: ${params.embeddingFailure}; results are lexical only`
              : 'vector arm skipped: no query embedding was supplied',
          );
        } else {
          degraded.push(
            ...(await vectorDegradation(client, {
              organizationId: ctx.organizationId,
              spaceIds: params.spaceIds,
              modelId: params.modelId ?? 'unknown',
            })),
          );
        }
      }

      const bySegment = new Map<string, SegmentHit>();
      for (const hit of [...lexical, ...vector]) {
        if (!bySegment.has(hit.segment_id)) bySegment.set(hit.segment_id, hit);
      }

      // Fuse at SEGMENT granularity, then collapse to evidence. Fusing at evidence level
      // first would throw away which passage matched, and the citation is the point (§12.1
      // step 12) — a result a person cannot trace back to a span is not evidence.
      const rrf = reciprocalRankFusion([
        { name: 'lexical', items: lexical.map((h) => ({ id: h.segment_id, score: h.score })) },
        { name: 'vector', items: vector.map((h) => ({ id: h.segment_id, score: h.score })) },
      ]);

      let fused = rrf;
      // Reranking is a stage of the hybrid pipeline. A single-arm strategy is an ablation
      // baseline (or a caller asking for exactly that arm) and must stay what it says it is.
      const rerankWeight =
        strategy === 'hybrid' ? (params.rerankWeight ?? DEFAULT_RERANK_WEIGHT) : 0;
      if (rerankWeight > 0 && rrf.length > 1) {
        // Only the head of the list is worth reading text for.
        const head = rrf.slice(0, 60);
        const { rows } = await client.query<{ id: string; content: string }>(
          `SELECT id, COALESCE(egress_text, content) AS content
           FROM document_segments WHERE id = ANY($1::uuid[])`,
          [head.map((h) => h.id)],
        );
        const text = new Map(rows.map((r) => [r.id, r.content]));
        const order = rerankByCoverage(
          params.query,
          head.map((h) => ({ id: h.id, score: h.score, text: text.get(h.id) ?? '' })),
          { weight: rerankWeight, stopwords: STOPWORDS },
        );
        const byId = new Map(head.map((h) => [h.id, h]));
        fused = [...order.map((o) => byId.get(o.id)!), ...rrf.slice(60)];
      }

      if (strategy === 'hybrid' && params.crossEncoder && fused.length > 1) {
        const depth = Math.min(params.crossEncoderDepth ?? 20, fused.length);
        const top = fused.slice(0, depth);
        const { rows } = await client.query<{ id: string; content: string }>(
          `SELECT id, COALESCE(egress_text, content) AS content
           FROM document_segments WHERE id = ANY($1::uuid[])`,
          [top.map((h) => h.id)],
        );
        const text = new Map(rows.map((r) => [r.id, r.content]));
        try {
          const scores = await params.crossEncoder(
            params.query,
            top.map((h) => text.get(h.id) ?? ''),
          );
          const byId = new Map(top.map((h) => [h.id, h]));
          const blended = blendWithCrossEncoder(
            top.map((h) => h.id),
            scores,
            params.crossEncoderWeight ?? 1,
          );
          fused = [...blended.map((id) => byId.get(id)!), ...fused.slice(depth)];
        } catch (error) {
          degraded.push(`cross-encoder unavailable: ${(error as Error).message}`);
        }
      }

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
            title_is_auto: segment.title_is_auto,
            score: item.score,
            matched_by: [...new Set(item.contributions.map((c) => c.arm))] as (
              'lexical' | 'vector'
            )[],
            citations: [],
            created_at: segment.created_at,
            source_type: segment.source_type,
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
          // Escaped here, once, for every arm: the text is the document's own (see safeSnippet).
          snippet: safeSnippet(segment.snippet),
        });
      }

      const hits = [...byEvidence.values()];
      const related = params.expand
        ? await expandThroughClaims(client, {
            evidenceIds: hits.map((h) => h.evidence_id),
            organizationId: ctx.organizationId,
            spaceIds: params.spaceIds,
            sensitivities,
            sourceTypes: common.sourceTypes,
            limit: 10,
          })
        : undefined;

      return {
        hits,
        searched_space_ids: [...params.spaceIds],
        total_candidates: bySegment.size,
        took_ms: Date.now() - started,
        strategy,
        ...(degraded.length > 0 ? { degraded } : {}),
        ...(related ? { related } : {}),
      };
    },
  );
}
