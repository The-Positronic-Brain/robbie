import { embedWithHashing, HASHING_EMBEDDING_MODEL_ID } from '@robbie-brain/domain';

/**
 * How a search query becomes a vector (ADR 0013, December review finding 3).
 *
 * Documents are embedded by the compute worker; queries are embedded here, inline, because §25
 * budgets hybrid search at p95 < 1.5 s and a queue round trip would spend it on scheduling. The
 * two MUST use the same model, or the vector arm compares vectors from different spaces and
 * returns confident nonsense — so the embedder reports the `modelId` it speaks, and search
 * filters the stored vectors by it.
 *
 * Two implementations. `hashing` is the in-process default, byte-identical to the worker's.
 * `endpoint` calls an OpenAI-compatible `/v1/embeddings` server the operator runs — Hugging Face
 * text-embeddings-inference, Ollama, llama.cpp, vLLM — serving the same model the worker uses,
 * which is how a semantic model reaches the query path without a transformer in TypeScript.
 */
export interface QueryEmbedder {
  readonly modelId: string;
  embed(query: string): Promise<number[]>;
}

export const DIMENSIONS = 384;

export class HashingQueryEmbedder implements QueryEmbedder {
  readonly modelId = HASHING_EMBEDDING_MODEL_ID;
  async embed(query: string): Promise<number[]> {
    return embedWithHashing(query);
  }
}

export interface EndpointEmbedderOptions {
  /** Base URL of an OpenAI-compatible server, e.g. `http://tei:80`. `/v1/embeddings` is appended. */
  endpoint: string;
  /** Model name sent to the server. */
  model: string;
  /** Recorded on stored vectors; must equal the compute worker's `model_id`. Defaults to `model`. */
  modelId?: string;
  timeoutMs?: number;
  /**
   * Prepended to the query only, never to documents. Instruction-tuned embedders such as
   * Qwen3-Embedding and E5 are trained on `Instruct: …\nQuery:` queries; without it they lose
   * accuracy. It is query-side because the worker embeds documents bare.
   */
  queryPrefix?: string;
  fetchImpl?: typeof fetch;
}

/** Thrown when the endpoint cannot answer. Search reports it as degradation, never as a 500. */
export class EmbeddingUnavailable extends Error {}

export class EndpointQueryEmbedder implements QueryEmbedder {
  readonly modelId: string;
  readonly #url: string;
  readonly #model: string;
  readonly #timeoutMs: number;
  readonly #fetch: typeof fetch;
  readonly #prefix: string;

  constructor(options: EndpointEmbedderOptions) {
    this.#url = `${options.endpoint.replace(/\/+$/, '')}/v1/embeddings`;
    this.#model = options.model;
    this.modelId = options.modelId ?? options.model;
    this.#timeoutMs = options.timeoutMs ?? 1_000;
    this.#fetch = options.fetchImpl ?? fetch;
    this.#prefix = options.queryPrefix ?? '';
  }

  async embed(query: string): Promise<number[]> {
    let response: Response;
    try {
      response = await this.#fetch(this.#url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: this.#model, input: [this.#prefix + query] }),
        signal: AbortSignal.timeout(this.#timeoutMs),
      });
    } catch (error) {
      throw new EmbeddingUnavailable(`embedding endpoint unreachable: ${(error as Error).message}`);
    }
    if (!response.ok) {
      throw new EmbeddingUnavailable(`embedding endpoint answered ${response.status}`);
    }
    const body = (await response.json()) as { data?: { embedding?: number[] }[] };
    const vector = body.data?.[0]?.embedding;
    if (!Array.isArray(vector) || vector.some((v) => typeof v !== 'number')) {
      throw new EmbeddingUnavailable('embedding endpoint returned no vector');
    }
    if (vector.length !== DIMENSIONS) {
      // The pgvector column is fixed at 384; a mismatch is a configuration error to surface,
      // not a vector to pad or truncate into something that silently measures nothing.
      throw new EmbeddingUnavailable(
        `embedding endpoint returned ${vector.length} dimensions; segment_embeddings is vector(${DIMENSIONS})`,
      );
    }
    // Cosine distance assumes unit vectors; normalise whatever the server returned.
    const norm = Math.sqrt(vector.reduce((sum, v) => sum + v * v, 0));
    return norm === 0 ? vector : vector.map((v) => v / norm);
  }
}

export function buildQueryEmbedder(settings: {
  provider: string;
  endpoint?: string | undefined;
  model?: string | undefined;
  modelId?: string | undefined;
  timeoutMs?: number | undefined;
  queryPrefix?: string | undefined;
}): QueryEmbedder {
  if (settings.provider === 'hashing') return new HashingQueryEmbedder();
  if (settings.provider === 'endpoint') {
    if (!settings.endpoint || !settings.model) {
      throw new Error(
        'ROBBIE_EMBEDDING_PROVIDER=endpoint requires ROBBIE_EMBEDDING_ENDPOINT and ' +
          'ROBBIE_EMBEDDING_MODEL.',
      );
    }
    return new EndpointQueryEmbedder({
      endpoint: settings.endpoint,
      model: settings.model,
      ...(settings.modelId ? { modelId: settings.modelId } : {}),
      ...(settings.timeoutMs ? { timeoutMs: settings.timeoutMs } : {}),
      ...(settings.queryPrefix ? { queryPrefix: settings.queryPrefix } : {}),
    });
  }
  throw new Error(
    `Unknown ROBBIE_EMBEDDING_PROVIDER for brain-api: '${settings.provider}'. ` +
      `Use 'hashing' or 'endpoint'.`,
  );
}
