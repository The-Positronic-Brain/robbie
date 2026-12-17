import type { CrossEncoder } from '../application/hybrid-search.js';

/**
 * The cross-encoder behind the final reordering of hybrid search (ADR 0013, addendum).
 *
 * A cross-encoder reads the question and one passage together and scores how well the passage
 * answers it, which a bi-encoder cannot do. It is slow (one model pass per passage), so search
 * hands it only the top of the already-fused list. The operator runs it as a service speaking
 * the Cohere / Jina `/v1/rerank` wire format, which llama.cpp (`--reranking`), vLLM and Jina
 * all serve:
 *
 *   POST /v1/rerank  {"model", "query", "documents": [...]}
 *   ->               {"results": [{"index": 0, "relevance_score": 0.93}, ...]}
 *
 * Off unless `ROBBIE_RERANK_ENDPOINT` is set. If the endpoint cannot answer, search keeps the
 * order it already had and reports the stage as degraded; it never fails because of it.
 */

export interface EndpointCrossEncoderOptions {
  /** Base URL of the server; `/v1/rerank` is appended. */
  endpoint: string;
  /** Model name sent to the server, which may ignore it. */
  model?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export function endpointCrossEncoder(options: EndpointCrossEncoderOptions): CrossEncoder {
  const url = `${options.endpoint.replace(/\/+$/, '')}/v1/rerank`;
  const timeoutMs = options.timeoutMs ?? 2_000;
  const doFetch = options.fetchImpl ?? fetch;

  return async (query, passages) => {
    if (passages.length === 0) return [];
    let response: Response;
    try {
      response = await doFetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          ...(options.model ? { model: options.model } : {}),
          query,
          documents: passages,
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw new Error(`rerank endpoint unreachable: ${(error as Error).message}`);
    }
    if (!response.ok) throw new Error(`rerank endpoint answered ${response.status}`);

    const body = (await response.json()) as {
      results?: { index?: unknown; relevance_score?: unknown }[];
    };
    // One finite score per passage, or nothing: a partial answer would reorder some passages
    // against a scale the others never saw.
    const scores: (number | undefined)[] = new Array(passages.length).fill(undefined);
    for (const r of body.results ?? []) {
      if (
        typeof r.index !== 'number' ||
        !Number.isInteger(r.index) ||
        r.index < 0 ||
        r.index >= passages.length ||
        typeof r.relevance_score !== 'number' ||
        !Number.isFinite(r.relevance_score)
      ) {
        throw new Error('rerank endpoint returned an unusable result');
      }
      scores[r.index] = r.relevance_score;
    }
    if (scores.some((s) => s === undefined)) {
      throw new Error('rerank endpoint did not score every passage');
    }
    return scores as number[];
  };
}

export function buildCrossEncoder(settings: {
  endpoint?: string | undefined;
  model?: string | undefined;
  timeoutMs?: number | undefined;
}): CrossEncoder | undefined {
  if (!settings.endpoint) return undefined;
  return endpointCrossEncoder({
    endpoint: settings.endpoint,
    ...(settings.model ? { model: settings.model } : {}),
    ...(settings.timeoutMs ? { timeoutMs: settings.timeoutMs } : {}),
  });
}
