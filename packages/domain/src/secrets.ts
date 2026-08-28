import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

/**
 * Client-secret hashing for service principals (spec §7.5, §19.2).
 *
 * scrypt rather than a plain SHA: a client secret is a credential, and a fast hash makes an
 * offline attack on a leaked `service_principals` row cheap. Node ships scrypt, so this needs
 * no dependency — one less thing in the supply chain for a security-critical path (§19.2
 * dependency scanning).
 *
 * Format: `scrypt$N$salt_hex$hash_hex`, so the cost parameter travels with the hash and can
 * be raised later without invalidating existing credentials.
 */

const KEY_LENGTH = 32;
const DEFAULT_COST = 16_384; // 2^14 — ~50ms, appropriate for a credential checked per token.

export function hashClientSecret(secret: string, cost = DEFAULT_COST): string {
  const salt = randomBytes(16);
  const hash = scryptSync(secret, salt, KEY_LENGTH, { N: cost, r: 8, p: 1 });
  return `scrypt$${cost}$${salt.toString('hex')}$${hash.toString('hex')}`;
}

/**
 * Constant-time verification. A short-circuiting comparison leaks how much of the secret was
 * correct through response timing, which turns a brute-force search from infeasible into a
 * per-byte one.
 */
export function verifyClientSecret(secret: string, stored: string): boolean {
  const parts = stored.split('$');
  if (parts.length !== 4 || parts[0] !== 'scrypt') return false;

  const cost = Number.parseInt(parts[1] ?? '', 10);
  const saltHex = parts[2];
  const hashHex = parts[3];
  if (!Number.isFinite(cost) || !saltHex || !hashHex) return false;

  try {
    const expected = Buffer.from(hashHex, 'hex');
    const actual = scryptSync(secret, Buffer.from(saltHex, 'hex'), expected.length, {
      N: cost,
      r: 8,
      p: 1,
    });
    return timingSafeEqual(expected, actual);
  } catch {
    // A malformed stored value must fail closed, not throw into the caller's error path where
    // it could be distinguished from a wrong secret.
    return false;
  }
}
