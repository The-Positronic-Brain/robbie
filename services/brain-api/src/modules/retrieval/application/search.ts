import type { Pool } from 'pg';
import { withTenantTransaction } from '@robbie-brain/db';
import { HEADLINE_MARKERS_SQL, safeSnippet } from '@robbie-brain/domain';
import type { SearchHit, SearchResponse } from '@robbie-brain/contracts';
import { scopeRequired } from '../../../platform/problem.js';

/**
 * Lexical retrieval (spec §12.1 steps 1–4, 12).
 *
 * The full pipeline in §12.1 has thirteen stages ending in RRF, reranking and security label
 * propagation. This is the first four and the citation step — the lexical arm alone. Vector
 * search, RRF and reranking arrive in Fase 3, where §12.4 requires them to be justified
 * against a measured baseline. Shipping the baseline first is what makes that measurement
 * possible; a hybrid search with nothing to compare to cannot be evaluated.
 *
 * What is NOT deferred is scoping. Steps 1 and 2 — mandatory organization + space filter and
 * permission filter — are enforced here and again by RLS.
 */

export interface SearchParams {
  query: string;
  spaceIds: readonly string[];
  limit?: number;
  asOf?: string;
  maxSensitivity?: string;
}

const SENSITIVITY_ORDER = ['public', 'internal', 'confidential', 'secret'] as const;

export async function search(
  pool: Pool,
  ctx: { userId: string; organizationId: string },
  params: SearchParams,
): Promise<SearchResponse> {
  // Spec §3.6 — refuse, never narrow. The schema already requires minItems 1; this is the
  // defence-in-depth copy for any caller that reaches the function directly.
  if (params.spaceIds.length === 0) {
    throw scopeRequired('`space_ids` must list at least one space. There is no implicit scope.');
  }

  const started = Date.now();
  const limit = Math.min(params.limit ?? 20, 100);
  const ceiling = params.maxSensitivity
    ? SENSITIVITY_ORDER.slice(0, SENSITIVITY_ORDER.indexOf(params.maxSensitivity as never) + 1)
    : [...SENSITIVITY_ORDER];

  return withTenantTransaction(
    pool,
    { userId: ctx.userId, organizationId: ctx.organizationId, spaceIds: params.spaceIds },
    async (client) => {
      /**
       * One query, ranked by ts_rank_cd, with the matching snippet produced by ts_headline so
       * a hit always arrives with the evidence for why it matched (§12.1 step 12).
       *
       * Every row this touches is already filtered by RLS. The explicit organization_id and
       * space_id predicates are redundant *by design* — spec §8.1 asks for authorization in
       * the handler and in the database, so that either one failing alone is not a breach.
       */
      const { rows } = await client.query<{
        evidence_id: string;
        space_id: string;
        title: string | null;
        title_is_auto: boolean;
        created_at: string;
        source_type: SearchHit['source_type'];
        score: string;
        segment_id: string;
        start_offset: number;
        end_offset: number;
        snippet: string;
      }>(
        `WITH matches AS (
           SELECT s.id            AS segment_id,
                  s.evidence_id,
                  s.space_id,
                  s.start_offset,
                  s.end_offset,
                  ts_rank_cd(s.search_vector, websearch_to_tsquery('simple', $1)) AS score,
                  ts_headline('simple', s.content, websearch_to_tsquery('simple', $1),
                              'MaxFragments=1, MaxWords=40, MinWords=15, ' || ${HEADLINE_MARKERS_SQL})
                    AS snippet
           FROM document_segments s
           JOIN evidence e ON e.id = s.evidence_id
           WHERE s.organization_id = $2
             AND s.space_id = ANY($3::uuid[])
             AND s.deleted_at IS NULL
             AND e.deleted_at IS NULL
             AND e.review_state NOT IN ('retracted', 'rejected', 'superseded')
             AND e.sensitivity = ANY($4::text[])
             -- Spec §12.1 step 3: temporal validity. A fact that has been superseded must not
             -- surface as current just because its text still matches.
             AND (e.valid_from IS NULL OR e.valid_from <= $5::timestamptz)
             AND (e.valid_to   IS NULL OR e.valid_to   >  $5::timestamptz)
             AND s.search_vector @@ websearch_to_tsquery('simple', $1)
         )
         SELECT m.*, COALESCE(e.title, e.auto_title) AS title, (e.title IS NULL AND e.auto_title IS NOT NULL) AS title_is_auto, e.created_at, e.source_type
         FROM matches m
         JOIN evidence e ON e.id = m.evidence_id
         ORDER BY m.score DESC, m.evidence_id, m.segment_id
         LIMIT $6`,
        [
          params.query,
          ctx.organizationId,
          params.spaceIds,
          ceiling,
          params.asOf ?? new Date().toISOString(),
          limit * 4, // Over-fetch segments so one evidence can contribute several citations.
        ],
      );

      // Collapse segment hits into evidence hits, keeping every matching span as a citation.
      const byEvidence = new Map<string, SearchHit>();
      for (const row of rows) {
        let hit = byEvidence.get(row.evidence_id);
        if (!hit) {
          if (byEvidence.size >= limit) continue;
          hit = {
            evidence_id: row.evidence_id,
            space_id: row.space_id,
            title: row.title,
            title_is_auto: row.title_is_auto,
            score: Number(row.score),
            matched_by: ['lexical'],
            citations: [],
            created_at: row.created_at,
            source_type: row.source_type,
          };
          byEvidence.set(row.evidence_id, hit);
        }
        hit.citations.push({
          segment_id: row.segment_id,
          evidence_id: row.evidence_id,
          start_offset: row.start_offset,
          end_offset: row.end_offset,
          snippet: safeSnippet(row.snippet),
        });
      }

      return {
        hits: [...byEvidence.values()],
        // Echoed so a caller can prove which scopes were searched — useful when debugging a
        // "why did this not appear" question without guessing at server-side defaults.
        searched_space_ids: [...params.spaceIds],
        total_candidates: rows.length,
        took_ms: Date.now() - started,
      };
    },
  );
}
