import { createHash } from 'node:crypto';

/**
 * Content hashing (spec §9.7 `content_hash`, §11.2 step 4 deduplication).
 *
 * Deduplication and idempotency both compare hashes, so the serialization must be canonical:
 * two structurally identical payloads that differ only in key order have to produce the same
 * digest, or a phone retrying a command would look like a different command.
 */

/** Deterministic JSON: object keys sorted recursively, no incidental whitespace. */
export function canonicalize(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalize).join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    // undefined members are absent members; JSON.stringify agrees, and including them would
    // make the digest depend on whether a key was set explicitly to undefined.
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalize(v)}`).join(',')}}`;
}

export function hashPayload(payload: unknown): string {
  return createHash('sha256').update(canonicalize(payload), 'utf8').digest('hex');
}

export function hashContent(content: string | Uint8Array): string {
  return createHash('sha256').update(content).digest('hex');
}
