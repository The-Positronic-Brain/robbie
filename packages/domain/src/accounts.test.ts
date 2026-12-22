import { describe, expect, it } from 'vitest';
import {
  generateAgentToken,
  generateSessionToken,
  generateSetupCode,
  hashPassword,
  hashSessionToken,
  hashSetupCode,
  isLongEnough,
  isAgentToken,
  isSessionToken,
  verifyPassword,
} from './accounts.js';

describe('passwords', () => {
  it('verifies the password it hashed and no other', async () => {
    const stored = await hashPassword('correct horse battery');
    expect(stored).toMatch(/^scrypt\$32768\$8\$3\$[0-9a-f]{32}\$[0-9a-f]{64}$/);
    expect(await verifyPassword('correct horse battery', stored)).toBe(true);
    expect(await verifyPassword('correct horse batterY', stored)).toBe(false);
  });

  it('salts, so the same password never hashes the same twice', async () => {
    expect(await hashPassword('correct horse battery')).not.toBe(
      await hashPassword('correct horse battery'),
    );
  });

  it('treats composed and decomposed accents as the same password', async () => {
    const stored = await hashPassword('mañana será otro día'.normalize('NFC'));
    expect(await verifyPassword('mañana será otro día'.normalize('NFD'), stored)).toBe(true);
  });

  it('fails closed on a malformed stored value', async () => {
    const salt = '00'.repeat(16);
    const hash = '00'.repeat(32);
    for (const stored of [
      '',
      'scrypt$',
      `bcrypt$32768$8$3$${salt}$${hash}`,
      `scrypt$0$8$3$${salt}$${hash}`,
      `scrypt$1073741824$8$3$${salt}$${hash}`,
      `scrypt$32768$8$3$${salt}$`,
      `scrypt$32768$8$3$${salt}$00`,
    ]) {
      expect(await verifyPassword('anything at all', stored), stored).toBe(false);
    }
  });

  it('counts characters towards the minimum', () => {
    expect(isLongEnough('a'.repeat(11))).toBe(false);
    expect(isLongEnough('a'.repeat(12))).toBe(true);
    expect(isLongEnough('🔑'.repeat(6))).toBe(false);
  });
});

describe('setup codes', () => {
  it('ignore case, grouping and the letters people confuse with digits', () => {
    expect(hashSetupCode('abc10-xyz01')).toBe(hashSetupCode('ABCLO XYZOI'));
    expect(hashSetupCode('ABC10-XYZ01')).not.toBe(hashSetupCode('ABC10-XYZ02'));
  });

  it('do not repeat', () => {
    expect(generateSetupCode()).toMatch(/^[0-9A-HJKMNP-TV-Z]{5}(-[0-9A-HJKMNP-TV-Z]{5}){3}$/);
    expect(generateSetupCode()).not.toBe(generateSetupCode());
  });
});

describe('session tokens', () => {
  it('are recognisable and stored as a digest', () => {
    const token = generateSessionToken();
    expect(isSessionToken(token)).toBe(true);
    expect(isSessionToken('eyJhbGciOiJIUzI1NiJ9.e30.x')).toBe(false);
    expect(hashSessionToken(token)).toMatch(/^[0-9a-f]{64}$/);
    expect(hashSessionToken(token)).not.toContain(token);
  });
});

describe('agent tokens', () => {
  it('are told apart from a session at a glance', () => {
    const token = generateAgentToken();
    expect(token).toMatch(/^rba_[A-Za-z0-9_-]{43}$/);
    expect(isAgentToken(token)).toBe(true);
    expect(isSessionToken(token)).toBe(false);
    expect(isAgentToken(generateSessionToken())).toBe(false);
  });
});
