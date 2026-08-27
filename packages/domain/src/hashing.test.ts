import { describe, expect, it } from 'vitest';
import { canonicalize, hashContent, hashPayload } from './hashing.js';

describe('canonicalize', () => {
  it('is insensitive to key order', () => {
    // The property idempotency depends on: a client that serializes its payload with a
    // different key order is retrying, not issuing a new command.
    expect(canonicalize({ a: 1, b: 2 })).toBe(canonicalize({ b: 2, a: 1 }));
  });

  it('sorts nested keys too', () => {
    expect(canonicalize({ outer: { z: 1, a: 2 } })).toBe(canonicalize({ outer: { a: 2, z: 1 } }));
  });

  it('preserves array order, which is semantic', () => {
    expect(canonicalize([1, 2, 3])).not.toBe(canonicalize([3, 2, 1]));
  });

  it('treats an undefined member as absent', () => {
    expect(canonicalize({ a: 1, b: undefined })).toBe(canonicalize({ a: 1 }));
  });

  it('distinguishes null from absent', () => {
    expect(canonicalize({ a: 1, b: null })).not.toBe(canonicalize({ a: 1 }));
  });
});

describe('hashPayload', () => {
  it('produces a stable digest across key orderings', () => {
    expect(hashPayload({ kind: 'text', text: 'hello' })).toBe(
      hashPayload({ text: 'hello', kind: 'text' }),
    );
  });

  it('changes when content changes', () => {
    expect(hashPayload({ text: 'a' })).not.toBe(hashPayload({ text: 'b' }));
  });

  it('returns lowercase hex sha256', () => {
    expect(hashPayload({})).toMatch(/^[a-f0-9]{64}$/);
  });
});

describe('hashContent', () => {
  it('matches the well-known sha256 of "abc"', () => {
    expect(hashContent('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
  });
});
