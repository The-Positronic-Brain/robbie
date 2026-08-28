import { createHash } from 'node:crypto';

/**
 * The `hashing-ngram-v1` embedding, in TypeScript.
 *
 * A deliberate second implementation of the algorithm in
 * `services/ai-worker/src/robbie_ai_worker/embeddings.py`. Duplication is normally a smell;
 * here it buys something specific.
 *
 * Documents are embedded asynchronously by the compute worker, which is correct — it is slow,
 * retryable work that must not block a capture. A *query* is different: §25 budgets hybrid
 * search at p95 < 1.5 s, and round-tripping a query through the job queue to get its vector
 * would spend most of that budget on scheduling. So brain-api embeds queries inline.
 *
 * The risk in having two implementations is that they drift, and the failure mode is silent:
 * vector search would return plausible-looking nonsense rather than an error. That is what
 * `tests/integration/embedding-parity.test.ts` exists to prevent — it runs both and requires
 * the vectors to be identical.
 *
 * When a real semantic model is configured (`ROBBIE_EMBEDDING_PROVIDER=sentence-transformers`)
 * this path no longer applies: query embedding then goes through the model gateway (§15,
 * Epic G06), because reimplementing a transformer in TypeScript is not on the table.
 */

const DIMENSIONS = 384;
const NGRAM_SIZE = 4;
const TOKEN_RE = /[a-z0-9]+/g;

export const HASHING_EMBEDDING_MODEL_ID = 'hashing-ngram-v1';
export const HASHING_EMBEDDING_DIMENSIONS = DIMENSIONS;

function features(text: string): string[] {
  const tokens = text.toLowerCase().match(TOKEN_RE) ?? [];
  const out: string[] = [];

  // Each feature counted once. Weighting whole tokens more heavily was measured to HURT:
  // it makes morphological variants share almost nothing, because their token features
  // differ entirely while only their n-grams overlap.
  for (const token of tokens) out.push(`t:${token}`);

  for (const token of tokens) {
    if (token.length <= NGRAM_SIZE) {
      out.push(`g:${token}`);
      continue;
    }
    for (let i = 0; i <= token.length - NGRAM_SIZE; i++) {
      out.push(`g:${token.slice(i, i + NGRAM_SIZE)}`);
    }
  }

  for (let i = 0; i + 1 < tokens.length; i++) out.push(`b:${tokens[i]}_${tokens[i + 1]}`);
  return out;
}

/**
 * SHA-256, truncated to the bytes we need.
 *
 * SHA-256 specifically, because it is byte-identical across Node and Python with no
 * parameters to get wrong. BLAKE2b was the first choice and does not work here: BLAKE2 mixes
 * the requested digest length into its initial state, so Python's `blake2b(digest_size=8)`
 * is not a truncation of BLAKE2b-512, and Node cannot produce the 8-byte variant at all.
 * Feature hashing needs uniform distribution, not cryptographic strength, so truncating is
 * fine — but the two languages agreeing is not optional.
 */
function featureDigest(feature: string): Buffer {
  return createHash('sha256').update(feature, 'utf8').digest();
}

export function embedWithHashing(text: string): number[] {
  const vector = new Array<number>(DIMENSIONS).fill(0);

  for (const feature of features(text)) {
    const digest = featureDigest(feature);
    const index = digest.readUInt32BE(0) % DIMENSIONS;
    // Signed hashing: without it, colliding unrelated features always reinforce each other
    // and similarity drifts upward across the whole corpus.
    const sign = (digest[4]! & 1) === 1 ? 1 : -1;
    vector[index] = (vector[index] ?? 0) + sign;
  }

  // L2 normalise — pgvector's cosine operator assumes unit vectors.
  const norm = Math.sqrt(vector.reduce((sum, v) => sum + v * v, 0));
  return norm === 0 ? vector : vector.map((v) => v / norm);
}
