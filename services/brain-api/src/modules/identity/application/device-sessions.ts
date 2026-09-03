import { hkdfSync, randomBytes, createHash } from 'node:crypto';
import { SignJWT, jwtVerify, decodeJwt } from 'jose';

/**
 * Device sessions (spec §7.5 — "claves de dispositivo, nunca sesiones humanas reutilizadas").
 *
 * A device token is issued by this server, not by the OIDC provider, and that is a deliberate
 * separation rather than a shortcut. The provider answers "which person is this"; a device key
 * answers "which registered device is this, acting for that person". Folding the second into
 * the first would mean either teaching every future identity provider about device keys, or
 * minting something that looks like a human session — which is the thing §7.5 forbids.
 *
 * The issuer string is distinct for the same reason, and the signing key is derived rather
 * than shared: even where an installation configures one secret, the key that signs device
 * tokens is not the key that signs anything else, so a token minted for one purpose cannot be
 * presented for the other.
 */

export const DEVICE_SESSION_ISSUER = 'urn:robbie:device-session';

export interface DeviceSessionClaims {
  deviceId: string;
  userId: string;
  expiresAt: Date;
}

export class DeviceSessions {
  readonly #key: Uint8Array;
  readonly #audience: string;
  readonly #ttlSeconds: number;

  constructor(options: { secret: string; audience: string; ttlSeconds?: number }) {
    if (options.secret.length < 16) {
      throw new Error('The device-session secret must be at least 16 characters');
    }
    // HKDF with a fixed info string: the same configured secret yields a different key here
    // than it does for the dev issuer, so the two token families cannot be cross-signed even
    // in the local profile where one secret is configured for both.
    this.#key = new Uint8Array(
      hkdfSync('sha256', options.secret, 'robbie/device-sessions', 'v1', 32),
    );
    this.#audience = options.audience;
    // Short by design. A device can mint another whenever it likes, so the only thing a long
    // life buys is a longer window in which a revoked device keeps working.
    this.#ttlSeconds = options.ttlSeconds ?? 3600;
  }

  get ttlSeconds(): number {
    return this.#ttlSeconds;
  }

  /**
   * Whether this token claims to be a device session at all.
   *
   * Reads the unverified issuer, which is safe because nothing is trusted on the strength of
   * it: the answer only decides which verifier gets to reject the token.
   */
  owns(token: string): boolean {
    try {
      return decodeJwt(token).iss === DEVICE_SESSION_ISSUER;
    } catch {
      return false;
    }
  }

  async issue(session: { deviceId: string; userId: string }): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({ uid: session.userId })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuer(DEVICE_SESSION_ISSUER)
      .setAudience(this.#audience)
      .setSubject(session.deviceId)
      .setIssuedAt(now)
      .setExpirationTime(now + this.#ttlSeconds)
      .sign(this.#key);
  }

  async verify(token: string): Promise<DeviceSessionClaims> {
    const { payload } = await jwtVerify(token, this.#key, {
      issuer: DEVICE_SESSION_ISSUER,
      audience: this.#audience,
    });
    if (!payload.sub) throw new Error('Device token has no subject');
    if (typeof payload.uid !== 'string') throw new Error('Device token has no user');
    if (!payload.exp) throw new Error('Device token has no expiry');
    return {
      deviceId: payload.sub,
      userId: payload.uid,
      expiresAt: new Date(payload.exp * 1000),
    };
  }
}

/**
 * A pairing code a person can read aloud or type on a phone keyboard.
 *
 * Crockford's alphabet minus the letters that look like digits: no I, L, O or U. 20 characters
 * of it is about 93 bits, which is far more than the single-use, ten-minute window needs — the
 * excess is free and removes any argument about whether the code could be guessed.
 */
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

export function generateEnrollmentCode(): string {
  const bytes = randomBytes(20);
  const chars = Array.from(bytes, (b) => ALPHABET[b % ALPHABET.length]);
  // Grouped for reading aloud. The groups are stripped before hashing, so a person who types
  // the dashes and one who does not both end up with the same code.
  return [0, 5, 10, 15].map((i) => chars.slice(i, i + 5).join('')).join('-');
}

/** Normalises what a person typed: case, spacing and grouping are not part of the secret. */
export function normalizeEnrollmentCode(code: string): string {
  return code.toUpperCase().replace(/[^0-9A-Z]/g, '');
}

export function hashEnrollmentCode(code: string): string {
  return createHash('sha256').update(normalizeEnrollmentCode(code)).digest('hex');
}

export function generateNonce(): { nonce: string; hash: string } {
  const raw = randomBytes(32);
  const nonce = raw.toString('base64url');
  return { nonce, hash: createHash('sha256').update(nonce).digest('hex') };
}

export function hashNonce(nonce: string): string {
  return createHash('sha256').update(nonce).digest('hex');
}
