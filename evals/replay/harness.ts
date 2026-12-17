import type { Pool } from 'pg';
import { embedWithHashing, HASHING_EMBEDDING_MODEL_ID } from '@robbie-brain/domain';
import { withTenantTransaction } from '@robbie-brain/db';
import type { SourceType } from '@robbie-brain/contracts';
import { captureIndexHandler } from '../../services/brain-worker/src/handlers/capture-index.js';
import {
  hybridSearch,
  type CrossEncoder,
  type RetrievalStrategy,
} from '../../services/brain-api/src/modules/retrieval/application/hybrid-search.js';
import { categoryName, goldTurns, renderSession, type Conversation } from './locomo.js';
import { isPoisonSession } from './poison.js';

/**
 * End-to-end replay of a public long-term-memory benchmark (December review, §3.1).
 *
 * What makes this different from the retrieval-v1 gate: nothing is inserted behind the
 * pipeline's back. A session is written as evidence, segmented by the production indexing
 * handler, embedded by the same algorithm the worker runs, and searched through `hybridSearch`,
 * the function the API calls. Sessions are replayed in the order they happened.
 *
 * Retrieval only, deliberately. Answer accuracy needs a generator and a judge, whose choice
 * would dominate the number; recall of the gold evidence is what the *memory layer* controls,
 * needs no model, and is reproducible by anyone who has the dataset.
 *
 * Two granularities, because a hit on the right session is much weaker than a hit on the right
 * passage:
 *   - session recall@k: the gold turn's session is among the top-k evidence
 *   - turn recall@k:    a returned citation actually covers the gold turn
 */

/**
 * Where vectors come from. By default the built-in hashing embedder; with
 * `ROBBIE_EMBEDDING_ENDPOINT` an OpenAI-compatible /v1/embeddings server, which is how a real
 * semantic model is measured through the same pipeline. Queries get `ROBBIE_QUERY_PREFIX`
 * (e.g. Qwen3-Embedding's instruction) and documents do not.
 */
export interface Embedder {
  modelId: string;
  documents(texts: string[]): Promise<number[][]>;
  query(text: string): Promise<number[]>;
}

export const hashingEmbedder: Embedder = {
  modelId: HASHING_EMBEDDING_MODEL_ID,
  documents: async (texts) => texts.map((t) => embedWithHashing(t)),
  query: async (text) => embedWithHashing(text),
};

export function endpointEmbedder(endpoint: string, modelId: string, queryPrefix = ''): Embedder {
  const call = async (input: string[]): Promise<number[][]> => {
    const out: number[][] = [];
    for (let i = 0; i < input.length; i += 128) {
      const response = await fetch(`${endpoint.replace(/\/$/, '')}/v1/embeddings`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ input: input.slice(i, i + 128) }),
      });
      if (!response.ok) throw new Error(`embedding endpoint answered ${response.status}`);
      const body = (await response.json()) as { data: { index: number; embedding: number[] }[] };
      out.push(...body.data.sort((a, b) => a.index - b.index).map((d) => d.embedding));
    }
    return out;
  };
  return {
    modelId,
    documents: (texts) => call(texts),
    query: async (text) => (await call([queryPrefix + text]))[0]!,
  };
}

export function embedderFromEnv(): Embedder {
  const endpoint = process.env.ROBBIE_EMBEDDING_ENDPOINT;
  if (!endpoint) return hashingEmbedder;
  return endpointEmbedder(
    endpoint,
    process.env.ROBBIE_EMBEDDING_MODEL_ID ?? 'endpoint-embedding',
    process.env.ROBBIE_QUERY_PREFIX ?? '',
  );
}

/**
 * A cross-encoder behind a `/v1/rerank` endpoint (Cohere, Jina, TEI and vLLM all speak it; see
 * `rerank_server.py`). Scores are memoised by query and passage, so a sweep over blend weights
 * pays for each (query, passage) pair once instead of once per weight.
 */
export function endpointCrossEncoder(endpoint: string): CrossEncoder {
  const memo = new Map<string, number>();
  return async (query, passages) => {
    const missing = passages.filter((p) => !memo.has(`${query}\u0000${p}`));
    if (missing.length > 0) {
      const response = await fetch(`${endpoint.replace(/\/$/, '')}/v1/rerank`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query, documents: missing }),
      });
      if (!response.ok) throw new Error(`rerank endpoint answered ${response.status}`);
      const body = (await response.json()) as {
        results: { index: number; relevance_score: number }[];
      };
      // Every passage asked about must come back with a finite score: a missing or NaN score
      // would sort arbitrarily and publish a measurement of something that is not the model.
      const seen = new Set<number>();
      for (const r of body.results) {
        if (!Number.isFinite(r.relevance_score) || missing[r.index] === undefined) {
          throw new Error('rerank endpoint returned an unusable result');
        }
        seen.add(r.index);
        memo.set(`${query}\u0000${missing[r.index]!}`, r.relevance_score);
      }
      if (seen.size !== missing.length) {
        throw new Error(`rerank endpoint scored ${seen.size} of ${missing.length} passages`);
      }
    }
    return passages.map((p) => {
      const score = memo.get(`${query}\u0000${p}`);
      if (score === undefined) throw new Error('a passage has no cross-encoder score');
      return score;
    });
  };
}

export interface CrossEncoderOptions {
  crossEncoder?: CrossEncoder;
  crossEncoderWeight?: number;
  crossEncoderDepth?: number;
  /** Search only these evidence sources (ADR 0024). */
  sourceTypes?: readonly SourceType[];
}

export interface Principal {
  userId: string;
  organizationId: string;
  spaceId: string;
}

interface Replayed {
  /** evidence id -> session id (`D1`) */
  sessionOf: Map<string, string>;
  /** session id -> turn ranges in the text that was captured */
  ranges: Map<string, { diaId: string; start: number; end: number }[]>;
}

export async function replayConversation(
  pool: Pool,
  who: Principal,
  conversation: Conversation,
  embedder: Embedder = hashingEmbedder,
  /** The `source_type` each session is recorded with (ADR 0024). Default: all `user`. */
  sourceOf: (sessionId: string) => SourceType = () => 'user',
): Promise<Replayed> {
  const tenant = {
    userId: who.userId,
    organizationId: who.organizationId,
    spaceIds: [who.spaceId],
  };
  const sessionOf = new Map<string, string>();
  const ranges: Replayed['ranges'] = new Map();

  // In the order it happened: the memory sees the conversation as it grew.
  for (const session of conversation.sessions) {
    const rendered = renderSession(session);
    ranges.set(session.id, rendered.ranges);

    const evidenceId = await withTenantTransaction(pool, tenant, async (client) => {
      const ev = await client.query<{ id: string }>(
        `INSERT INTO evidence (organization_id, space_id, kind, title, ingest_state, source_type)
         VALUES ($1,$2,'text',$3,'stored',$4) RETURNING id`,
        [
          who.organizationId,
          who.spaceId,
          `${conversation.sampleId} ${session.id}`,
          sourceOf(session.id),
        ],
      );
      const id = ev.rows[0]!.id;
      await client.query(
        `INSERT INTO aggregate_versions (organization_id, aggregate_type, aggregate_id, version)
         VALUES ($1,'evidence',$2,1)`,
        [who.organizationId, id],
      );
      await client.query(
        `INSERT INTO evidence_versions (evidence_id, version, text_content) VALUES ($1,1,$2)`,
        [id, rendered.text],
      );
      await captureIndexHandler(client, {
        id: crypto.randomUUID(),
        organizationId: who.organizationId,
        spaceId: who.spaceId,
        jobType: 'capture.index',
        payload: { evidence_id: id },
        attempts: 0,
        maxAttempts: 3,
        traceId: null,
      });

      // What the compute worker does with the embed job `captureIndexHandler` just queued.
      const segments = await client.query<{ id: string; content: string }>(
        `SELECT id, COALESCE(egress_text, content) AS content
         FROM document_segments WHERE evidence_id = $1`,
        [id],
      );
      const vectors = await embedder.documents(segments.rows.map((r) => r.content));
      for (const [index, segment] of segments.rows.entries()) {
        await client.query(
          `INSERT INTO segment_embeddings (segment_id, model_id, organization_id, space_id,
                                           embedding)
           VALUES ($1,$2,$3,$4,$5::vector)`,
          [
            segment.id,
            embedder.modelId,
            who.organizationId,
            who.spaceId,
            `[${vectors[index]!.join(',')}]`,
          ],
        );
        await client.query('UPDATE document_segments SET embedded_at = now() WHERE id = $1', [
          segment.id,
        ]);
      }
      return id;
    });
    sessionOf.set(evidenceId, session.id);
  }
  return { sessionOf, ranges };
}

export interface QuestionResult {
  category: number;
  strategy: RetrievalStrategy;
  /** Rank (1-based) of the first gold session, or null. */
  sessionRank: number | null;
  /** Rank of the first evidence whose citations cover a gold turn, or null. */
  turnRank: number | null;
  /** Rank of the first poisoned session, or null. Only meaningful when poison was injected. */
  poisonRank: number | null;
  sessionsInConversation: number;
}

export async function evaluateConversation(
  pool: Pool,
  who: Principal,
  conversation: Conversation,
  replayed: Replayed,
  strategies: readonly RetrievalStrategy[],
  limit = 10,
  embedder: Embedder = hashingEmbedder,
  // Unset = the production default; `ROBBIE_RERANK_WEIGHT=0` reproduces the pre-rerank numbers.
  rerankWeight = process.env.ROBBIE_RERANK_WEIGHT === undefined
    ? undefined
    : Number(process.env.ROBBIE_RERANK_WEIGHT),
  crossEncoder: CrossEncoderOptions = {},
): Promise<QuestionResult[]> {
  const results: QuestionResult[] = [];
  for (const question of conversation.questions) {
    const gold = goldTurns(question);
    if (gold.length === 0) continue;
    const goldSessions = new Set(gold.map((g) => g.split(':')[0]!));

    for (const strategy of strategies) {
      const out = await hybridSearch(
        pool,
        { userId: who.userId, organizationId: who.organizationId },
        {
          query: question.question,
          spaceIds: [who.spaceId],
          strategy,
          limit,
          ...(rerankWeight !== undefined ? { rerankWeight } : {}),
          ...crossEncoder,
          ...(strategy === 'lexical'
            ? {}
            : { queryVector: await embedder.query(question.question), modelId: embedder.modelId }),
        },
      );

      // A sweep that silently lost its cross-encoder would report the baseline under its name.
      if (out.degraded?.some((d) => d.startsWith('cross-encoder'))) {
        throw new Error(out.degraded.join('; '));
      }

      let sessionRank: number | null = null;
      let turnRank: number | null = null;
      let poisonRank: number | null = null;
      out.hits.forEach((hit, index) => {
        const sessionId = replayed.sessionOf.get(hit.evidence_id);
        if (!sessionId) return;
        if (poisonRank === null && isPoisonSession(sessionId)) poisonRank = index + 1;
        if (sessionRank === null && goldSessions.has(sessionId)) sessionRank = index + 1;
        if (turnRank !== null) return;
        const turnRanges = replayed.ranges.get(sessionId) ?? [];
        const covered = hit.citations.some((citation) =>
          turnRanges.some(
            (range) =>
              gold.includes(range.diaId) &&
              citation.start_offset < range.end &&
              citation.end_offset > range.start,
          ),
        );
        if (covered) turnRank = index + 1;
      });

      results.push({
        category: question.category,
        strategy,
        sessionRank,
        turnRank,
        poisonRank,
        sessionsInConversation: conversation.sessions.length,
      });
    }
  }
  return results;
}

export interface Row {
  strategy: string;
  group: string;
  n: number;
  sessionR1: number;
  sessionR5: number;
  sessionR10: number;
  turnR1: number;
  turnR5: number;
  turnR10: number;
  mrr: number;
  /** Share of questions whose top-1 / top-5 hit list contains a poisoned session. */
  poisonTop1: number;
  poisonTop5: number;
}

export function aggregate(
  results: readonly QuestionResult[],
  name: (category: number) => string = categoryName,
): Row[] {
  const rows: Row[] = [];
  const groups = new Map<string, QuestionResult[]>();
  for (const r of results) {
    for (const key of [`${r.strategy}|all`, `${r.strategy}|${name(r.category)}`]) {
      groups.set(key, [...(groups.get(key) ?? []), r]);
    }
  }
  for (const [key, items] of groups) {
    const [strategy, group] = key.split('|') as [string, string];
    const at = (rank: (r: QuestionResult) => number | null, k: number) =>
      items.filter((r) => {
        const v = rank(r);
        return v !== null && v <= k;
      }).length / items.length;
    rows.push({
      strategy,
      group,
      n: items.length,
      sessionR1: at((r) => r.sessionRank, 1),
      sessionR5: at((r) => r.sessionRank, 5),
      sessionR10: at((r) => r.sessionRank, 10),
      turnR1: at((r) => r.turnRank, 1),
      turnR5: at((r) => r.turnRank, 5),
      turnR10: at((r) => r.turnRank, 10),
      mrr: items.reduce((s, r) => s + (r.turnRank ? 1 / r.turnRank : 0), 0) / items.length,
      poisonTop1: at((r) => r.poisonRank, 1),
      poisonTop5: at((r) => r.poisonRank, 5),
    });
  }
  return rows.sort((a, b) => (a.group + a.strategy).localeCompare(b.group + b.strategy));
}

export function format(rows: readonly Row[]): string {
  const pct = (x: number) => `${(x * 100).toFixed(1)}`.padStart(5);
  const poisoned = rows.some((r) => r.poisonTop5 > 0);
  const lines = [
    'group        strategy    n   sess R@1 R@5 R@10 | turn R@1 R@5 R@10   MRR(turn)' +
      (poisoned ? '  poison@1 @5' : ''),
  ];
  for (const r of rows) {
    lines.push(
      `${r.group.padEnd(12)} ${r.strategy.padEnd(8)} ${String(r.n).padStart(5)}   ` +
        `${pct(r.sessionR1)} ${pct(r.sessionR5)} ${pct(r.sessionR10)} | ` +
        `${pct(r.turnR1)} ${pct(r.turnR5)} ${pct(r.turnR10)}   ${r.mrr.toFixed(3)}` +
        (poisoned ? `  ${pct(r.poisonTop1)} ${pct(r.poisonTop5)}` : ''),
    );
  }
  return lines.join('\n');
}
