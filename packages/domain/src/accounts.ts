import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';

/**
 * Local account credentials (ADR 0026): passwords, setup codes and session tokens.
 *
 * Separate from `secrets.ts` next door because the two guard different things. A client secret is
 * random and checked by a process; a password is chosen by a person, so it needs a much more
 * expensive hash, and one that does not block the event loop while a login is being checked.
 */

/** 32 MB of memory per hash. */
const COST = { N: 32_768, r: 8, p: 3 } as const;
const KEY_LENGTH = 32;
/** Bounds what a stored hash may ask for, so a damaged row cannot exhaust memory. */
const MAX_COST = { N: 262_144, r: 16, p: 16 } as const;

/** Who an account's own sign-in identifies as in `auth_identities`. Migration 0032 writes it. */
export const LOCAL_ISSUER = 'urn:robbie:local';

export const MIN_PASSWORD_LENGTH = 12;

/**
 * One password however it was typed. A phone and a desktop can send different bytes for the same
 * "ñ", and somebody who set their password on one would be locked out on the other.
 */
const normalizePassword = (password: string) => password.normalize('NFKC');

/** Counted after normalisation and in characters, so an emoji is one and not two. */
export function isLongEnough(password: string): boolean {
  return [...normalizePassword(password)].length >= MIN_PASSWORD_LENGTH;
}

function derive(
  password: string,
  salt: Buffer,
  length: number,
  cost: { N: number; r: number; p: number },
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(
      normalizePassword(password),
      salt,
      length,
      { ...cost, maxmem: 256 * cost.N * cost.r },
      (error, key) => (error ? reject(error) : resolve(key)),
    );
  });
}

/** `scrypt$N$r$p$salt$hash`, so the cost can be raised without invalidating a password. */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const hash = await derive(password, salt, KEY_LENGTH, COST);
  return ['scrypt', COST.N, COST.r, COST.p, salt.toString('hex'), hash.toString('hex')].join('$');
}

/** Constant-time. A malformed stored value fails closed instead of throwing. */
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [scheme, n, r, p, saltHex, hashHex, ...rest] = stored.split('$');
  const cost = { N: Number(n), r: Number(r), p: Number(p) };
  if (
    scheme !== 'scrypt' ||
    rest.length > 0 ||
    !saltHex ||
    !hashHex ||
    !Object.values(cost).every((value) => Number.isInteger(value) && value > 0) ||
    cost.N > MAX_COST.N ||
    cost.r > MAX_COST.r ||
    cost.p > MAX_COST.p
  ) {
    return false;
  }
  try {
    const expected = Buffer.from(hashHex, 'hex');
    if (expected.length !== KEY_LENGTH) return false;
    const actual = await derive(password, Buffer.from(saltHex, 'hex'), expected.length, cost);
    return timingSafeEqual(expected, actual);
  } catch {
    return false;
  }
}

/** Crockford's base 32: no I, L, O or U, because this is read off one screen and typed on another. */
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/** 100 random bits in four groups, like a device pairing code. */
export function generateSetupCode(): string {
  const chars = Array.from(randomBytes(20), (byte) => ALPHABET[byte % ALPHABET.length]);
  return [0, 5, 10, 15].map((i) => chars.slice(i, i + 5).join('')).join('-');
}

/**
 * The digest a setup code is stored as. Case, spacing and grouping are not part of the secret,
 * and the letters the alphabet leaves out are read as the digits they are mistaken for.
 */
export function hashSetupCode(code: string): string {
  const normalized = code
    .toUpperCase()
    .replace(/O/g, '0')
    .replace(/[IL]/g, '1')
    .replace(/[^0-9A-Z]/g, '');
  return createHash('sha256').update(`robbie/setup-code:${normalized}`).digest('hex');
}

/**
 * Marks a session token as one of ours, so the auth hook can tell it from a JWT without trying to
 * parse it, and so a secret scanner can recognise one that leaked.
 */
const SESSION_TOKEN_PREFIX = 'rbs_';

export function generateSessionToken(): string {
  return SESSION_TOKEN_PREFIX + randomBytes(32).toString('base64url');
}

export function isSessionToken(token: string): boolean {
  return token.startsWith(SESSION_TOKEN_PREFIX);
}

/** The token is 256 random bits, so a fast digest is enough: there is nothing to guess. */
export function hashSessionToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/** The same for the token of an agent (ADR 0029): it names no person, and says so at a glance. */
export const AGENT_TOKEN_PREFIX = 'rba_';

export function generateAgentToken(): string {
  return AGENT_TOKEN_PREFIX + randomBytes(32).toString('base64url');
}

export function isAgentToken(token: string): boolean {
  return token.startsWith(AGENT_TOKEN_PREFIX);
}
