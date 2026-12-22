import { SignJWT, jwtVerify } from 'jose';
import type { IdentityProvider, VerifiedToken } from '../application/identity-provider.js';

/**
 * A local OIDC-shaped issuer for development (spec §30 decision 3, resolved "port-first").
 *
 * This is a real JWT with real signature verification, real expiry and the same claim
 * structure Zitadel will emit — not a stub that trusts a header. That matters: if the dev
 * path skipped verification, every handler would be written and tested against a security
 * model that does not exist, and the switch to a real provider would surface bugs in
 * production rather than here.
 *
 * What it does NOT do is the Authorization Code + PKCE dance, discovery, or JWKS rotation.
 * Those belong to the provider that replaces it. HS256 with a shared secret is appropriate
 * precisely because it cannot be mistaken for a production configuration — and `loadConfig`
 * refuses to start if this is enabled with NODE_ENV=production.
 */
export class DevIssuerProvider implements IdentityProvider {
  readonly issuer: string;
  readonly #secret: Uint8Array;
  readonly #audience: string;

  constructor(options: { issuer: string; audience: string; secret: string }) {
    if (options.secret.length < 16) {
      throw new Error('ROBBIE_DEV_ISSUER_SECRET must be at least 16 characters');
    }
    this.issuer = options.issuer;
    this.#audience = options.audience;
    this.#secret = new TextEncoder().encode(options.secret);
  }

  async verify(bearerToken: string): Promise<VerifiedToken> {
    const { payload } = await jwtVerify(bearerToken, this.#secret, {
      issuer: this.issuer,
      audience: this.#audience,
    });

    if (!payload.sub) throw new Error('Token has no subject claim');
    if (!payload.exp) throw new Error('Token has no expiry claim');
    // Worker tokens are signed with the same key in development. One must not be read as a
    // person whose subject happens to be the worker's client id (§7.5).
    if (payload.principal_type !== undefined) throw new Error("Not a person's token");

    const deviceId = typeof payload.device_id === 'string' ? payload.device_id : null;
    const email = typeof payload.email === 'string' ? payload.email : null;

    return {
      issuer: this.issuer,
      subject: payload.sub,
      email,
      deviceId,
      expiresAt: new Date(payload.exp * 1000),
    };
  }

  /**
   * Mints a development token. Exposed for the seed CLI and the test suites; there is no HTTP
   * route that issues tokens, so this cannot be reached by a client.
   */
  async issue(options: {
    subject: string;
    email?: string;
    deviceId?: string;
    ttlSeconds?: number;
  }): Promise<string> {
    const ttl = options.ttlSeconds ?? 3600;
    const now = Math.floor(Date.now() / 1000);

    const jwt = new SignJWT({
      ...(options.email ? { email: options.email } : {}),
      ...(options.deviceId ? { device_id: options.deviceId } : {}),
    })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuer(this.issuer)
      .setAudience(this.#audience)
      .setSubject(options.subject)
      .setIssuedAt(now)
      .setExpirationTime(now + ttl);

    return jwt.sign(this.#secret);
  }
}
