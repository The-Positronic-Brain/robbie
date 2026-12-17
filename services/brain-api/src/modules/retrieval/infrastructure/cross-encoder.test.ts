import { describe, expect, it } from 'vitest';
import { buildCrossEncoder, endpointCrossEncoder } from './cross-encoder.js';

const answering = (results: unknown, status = 200): typeof fetch =>
  (async () => new Response(JSON.stringify({ results }), { status })) as typeof fetch;

describe('endpointCrossEncoder', () => {
  it('sends the query and passages to /v1/rerank and returns scores in input order', async () => {
    let seen: { url: string; body: { query: string; documents: string[]; model?: string } } | null =
      null;
    const spy = (async (url: unknown, init?: RequestInit) => {
      seen = { url: String(url), body: JSON.parse(String(init?.body)) };
      // The server may answer in any order; the index says which passage each score is for.
      return new Response(
        JSON.stringify({
          results: [
            { index: 1, relevance_score: 0.9 },
            { index: 0, relevance_score: 0.1 },
          ],
        }),
      );
    }) as typeof fetch;
    const score = endpointCrossEncoder({
      endpoint: 'http://rerank/',
      model: 'm',
      fetchImpl: spy,
    });
    expect(await score('q', ['a', 'b'])).toEqual([0.1, 0.9]);
    expect(seen).toEqual({
      url: 'http://rerank/v1/rerank',
      body: { model: 'm', query: 'q', documents: ['a', 'b'] },
    });
  });

  it('refuses a partial, malformed or out-of-range answer rather than reordering on it', async () => {
    const run = (results: unknown) =>
      endpointCrossEncoder({ endpoint: 'http://x', fetchImpl: answering(results) })('q', [
        'a',
        'b',
      ]);
    await expect(run([{ index: 0, relevance_score: 1 }])).rejects.toThrow(/every passage/);
    await expect(
      run([
        { index: 0, relevance_score: 1 },
        { index: 5, relevance_score: 1 },
      ]),
    ).rejects.toThrow(/unusable/);
    await expect(
      run([
        { index: 0, relevance_score: 'high' },
        { index: 1, relevance_score: 1 },
      ]),
    ).rejects.toThrow(/unusable/);
    await expect(run(undefined)).rejects.toThrow(/every passage/);
  });

  it('surfaces an unreachable or failing endpoint as an error search can degrade on', async () => {
    const down = (async () => {
      throw new Error('ECONNREFUSED');
    }) as typeof fetch;
    await expect(
      endpointCrossEncoder({ endpoint: 'http://x', fetchImpl: down })('q', ['a']),
    ).rejects.toThrow(/unreachable/);
    await expect(
      endpointCrossEncoder({ endpoint: 'http://x', fetchImpl: answering([], 503) })('q', ['a']),
    ).rejects.toThrow(/503/);
  });

  it('is off without an endpoint', () => {
    expect(buildCrossEncoder({})).toBeUndefined();
    expect(buildCrossEncoder({ endpoint: 'http://x' })).toBeTypeOf('function');
  });
});
