import { describe, expect, it } from 'vitest';
import { hashClientSecret, verifyClientSecret } from './secrets.js';

// A low cost keeps the suite fast; production uses the default.
const COST = 1024;

describe('client secret hashing', () => {
  it('verifies a correct secret', () => {
    const stored = hashClientSecret('correct-horse-battery-staple', COST);
    expect(verifyClientSecret('correct-horse-battery-staple', stored)).toBe(true);
  });

  it('rejects a wrong secret', () => {
    const stored = hashClientSecret('correct-secret', COST);
    expect(verifyClientSecret('wrong-secret', stored)).toBe(false);
  });

  it('rejects a near-miss', () => {
    const stored = hashClientSecret('secret-value', COST);
    expect(verifyClientSecret('secret-valuE', stored)).toBe(false);
  });

  it('salts, so the same secret hashes differently each time', () => {
    expect(hashClientSecret('same', COST)).not.toBe(hashClientSecret('same', COST));
  });

  it('carries its cost parameter, so it can be raised later', () => {
    const stored = hashClientSecret('x', 2048);
    expect(stored.split('$')[1]).toBe('2048');
    expect(verifyClientSecret('x', stored)).toBe(true);
  });

  it('fails closed on a malformed stored value rather than throwing', () => {
    // A legacy plaintext value in the column must deny access, not crash the auth path where
    // the error could be told apart from a wrong secret.
    for (const bad of ['', 'plaintext', 'scrypt$notanumber$aa$bb', 'md5$1$aa$bb', 'a$b$c']) {
      expect(verifyClientSecret('anything', bad), bad).toBe(false);
    }
  });
});
