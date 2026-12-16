import { describe, expect, it } from 'vitest';
import {
  buildQueryEmbedder,
  EmbeddingUnavailable,
  EndpointQueryEmbedder,
  HashingQueryEmbedder,
} from './query-embedder.js';

const answer = (vector: number[], status = 200): typeof fetch =>
  (async () =>
    new Response(JSON.stringify({ data: [{ embedding: vector }] }), { status })) as typeof fetch;

const unit = (n: number) => Array.from({ length: 384 }, (_, i) => (i === 0 ? n : 0));

describe('EndpointQueryEmbedder', () => {
  it('prepends the query prefix to the query and nothing else', async () => {
    let sent: { input: string[] } | undefined;
    const spy = (async (_url: unknown, init?: RequestInit) => {
      sent = JSON.parse(String(init?.body));
      return new Response(JSON.stringify({ data: [{ embedding: unit(1) }] }));
    }) as typeof fetch;
    const embedder = new EndpointQueryEmbedder({
      endpoint: 'http://tei',
      model: 'm',
      queryPrefix: 'Instruct: find it\nQuery:',
      fetchImpl: spy,
    });
    await embedder.embed('where is it');
    expect(sent?.input).toEqual(['Instruct: find it\nQuery:where is it']);
  });

  it('returns the vector the server gave, normalised to unit length', async () => {
    const embedder = new EndpointQueryEmbedder({
      endpoint: 'http://tei',
      model: 'm',
      fetchImpl: answer(unit(5)),
    });
    const v = await embedder.embed('hello');
    expect(v).toHaveLength(384);
    expect(Math.hypot(...v)).toBeCloseTo(1, 6);
  });

  it('records the model id the worker used, which may differ from the served name', () => {
    const e = new EndpointQueryEmbedder({
      endpoint: 'http://x',
      model: 'served',
      modelId: 'recorded',
    });
    expect(e.modelId).toBe('recorded');
    expect(new EndpointQueryEmbedder({ endpoint: 'http://x', model: 'served' }).modelId).toBe(
      'served',
    );
  });

  it('refuses the wrong dimensionality instead of padding it', async () => {
    const embedder = new EndpointQueryEmbedder({
      endpoint: 'http://tei',
      model: 'm',
      fetchImpl: answer([1, 0, 0]),
    });
    await expect(embedder.embed('q')).rejects.toBeInstanceOf(EmbeddingUnavailable);
    await expect(embedder.embed('q')).rejects.toThrow(/3 dimensions/);
  });

  it('reports a failing server and an unreachable one the same way', async () => {
    const failing = new EndpointQueryEmbedder({
      endpoint: 'http://tei',
      model: 'm',
      fetchImpl: answer([], 503),
    });
    await expect(failing.embed('q')).rejects.toBeInstanceOf(EmbeddingUnavailable);

    const down = new EndpointQueryEmbedder({
      endpoint: 'http://tei',
      model: 'm',
      fetchImpl: (async () => {
        throw new TypeError('connect ECONNREFUSED');
      }) as typeof fetch,
    });
    await expect(down.embed('q')).rejects.toThrow(/unreachable/);
  });

  it('posts to /v1/embeddings whatever trailing slashes the base URL has', async () => {
    let seen = '';
    const embedder = new EndpointQueryEmbedder({
      endpoint: 'http://tei:80//',
      model: 'm',
      fetchImpl: (async (url: string) => {
        seen = url;
        return new Response(JSON.stringify({ data: [{ embedding: unit(1) }] }));
      }) as unknown as typeof fetch,
    });
    await embedder.embed('q');
    expect(seen).toBe('http://tei:80/v1/embeddings');
  });
});

describe('buildQueryEmbedder', () => {
  it('defaults to the in-process hashing embedder', () => {
    expect(buildQueryEmbedder({ provider: 'hashing' })).toBeInstanceOf(HashingQueryEmbedder);
  });

  it('refuses an endpoint provider with no endpoint or model', () => {
    expect(() => buildQueryEmbedder({ provider: 'endpoint' })).toThrow(/ROBBIE_EMBEDDING_ENDPOINT/);
  });

  it('refuses an unknown provider rather than quietly using hashing', () => {
    expect(() => buildQueryEmbedder({ provider: 'sentence-transformers' })).toThrow(/Unknown/);
  });
});
