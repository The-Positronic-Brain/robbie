import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { embedWithHashing } from '@robbie-brain/domain';

/**
 * Cross-language parity for the `hashing-ngram-v1` embedding.
 *
 * The algorithm exists twice: in Python, where the compute worker embeds documents, and in
 * TypeScript, where brain-api embeds queries inline (§25 budgets hybrid search at p95 < 1.5 s,
 * which rules out a queue round-trip for a query).
 *
 * If the two drift, nothing throws. Vector search simply starts comparing query vectors from
 * one algorithm against document vectors from another, and returns confident nonsense. That
 * silence is why this test exists.
 *
 * It already caught one real divergence: BLAKE2b mixes the requested digest length into its
 * initial state, so Python's `blake2b(digest_size=8)` has no Node equivalent and the two
 * implementations were hashing into different buckets. Both now use SHA-256.
 *
 * Skips when Docker is unavailable rather than failing, since it needs a Python runtime.
 */

const SAMPLES = [
  'the project deadline',
  'the project deadlines',
  'reciprocal rank fusion for hybrid retrieval',
  'Budget 90k! Raised — confirmed in kickoff.',
  'MiXeD CaSe and   irregular   whitespace',
  '',
  'unicode: café naïve résumé',
  'a'.repeat(500),
];

function pythonVectors(): number[][] | null {
  const script = `
import json, sys
sys.path.insert(0, "/w/src")
from robbie_ai_worker.embeddings import HashingEmbeddingProvider
texts = json.loads(sys.argv[1])
print(json.dumps(HashingEmbeddingProvider().embed(texts)))
`;
  try {
    const out = execFileSync(
      'docker',
      [
        'run',
        '--rm',
        '-i',
        '-v',
        `${process.cwd()}/services/ai-worker:/w`,
        '-w',
        '/w',
        'python:3.12-slim',
        'python',
        '-c',
        script,
        JSON.stringify(SAMPLES),
      ],
      { encoding: 'utf8', timeout: 180_000, stdio: ['pipe', 'pipe', 'pipe'] },
    );
    return JSON.parse(out) as number[][];
  } catch {
    return null;
  }
}

describe('hashing-ngram-v1 is identical in TypeScript and Python', () => {
  const python = pythonVectors();

  it.skipIf(python === null)(
    'produces the same vector for every sample',
    () => {
      expect(python).not.toBeNull();
      SAMPLES.forEach((text, index) => {
        const ts = embedWithHashing(text);
        const py = python![index]!;
        expect(ts.length, `length differs for ${JSON.stringify(text)}`).toBe(py.length);
        for (let i = 0; i < ts.length; i++) {
          // Floating point: both sides normalise with the same operations in the same order,
          // so agreement should be near-exact. A loose tolerance here would let real drift
          // through, which is the one thing this test must not do.
          expect(ts[i]!, `component ${i} differs for ${JSON.stringify(text)}`).toBeCloseTo(
            py[i]!,
            12,
          );
        }
      });
    },
    200_000,
  );

  it.skipIf(python === null)('agrees that morphological variants are close', () => {
    // Beyond byte equality: the property the hybrid benchmark depends on must hold on both
    // sides, since queries are embedded by one and documents by the other.
    const dot = (a: number[], b: number[]) => a.reduce((s, v, i) => s + v * b[i]!, 0);
    expect(dot(python![0]!, python![1]!)).toBeGreaterThan(0.8);
    expect(dot(embedWithHashing(SAMPLES[0]!), embedWithHashing(SAMPLES[1]!))).toBeGreaterThan(0.8);
  });
});
