import type { Principal } from '../domain/principal.js';

/**
 * The OIDC Relying Party port (spec §7.5).
 *
 * Deliberately narrow: verify a bearer token, return claims. Everything else about identity —
 * which organizations a user belongs to, which spaces they can read, what roles they hold —
 * stays in this application's own tables, because §7.5 requires that the multi-tenant model
 * is NOT delegated to the identity provider.
 *
 * Swapping the dev issuer for Zitadel in Fase 1 means adding one implementation of this
 * interface. No handler, no policy and no table changes.
 */
export interface VerifiedToken {
  issuer: string;
  subject: string;
  email: string | null;
  /** Present when the token was issued to a registered device (§17.1). */
  deviceId: string | null;
  expiresAt: Date;
}

export interface IdentityProvider {
  readonly issuer: string;
  /** Rejects rather than returning null: a bad token is an error, not an absent value. */
  verify(bearerToken: string): Promise<VerifiedToken>;
}

/** Resolves a verified token to a local principal. Implemented over `resolve_auth_identity`. */
export interface PrincipalResolver {
  resolve(token: VerifiedToken): Promise<Principal | null>;
  /**
   * The same principal, reached by a device key instead of an OIDC token (spec §7.5).
   *
   * Returns the person, with the device attached — a device session acts for its owner and
   * has no identity of its own downstream. It resolves the owner's own issuer/subject so that
   * everything after this point, the journal and the audit trail included, cannot tell which
   * credential was presented; the difference is recorded on the request, not on the principal.
   *
   * Null when the device has been revoked or its owner deleted, which is what makes revocation
   * bite at the next request rather than at the next token.
   */
  resolveDevice(session: { userId: string; deviceId: string }): Promise<Principal | null>;
  /**
   * The same principal, reached by a local account's session token (ADR 0026).
   *
   * There is nothing to verify first: the token is random and the database holds its digest, so
   * looking it up is the check. Null when it was revoked, expired or left idle, or when its
   * owner was disabled.
   */
  resolveLocalSession(token: string): Promise<{ principal: Principal; sessionId: string } | null>;
  /**
   * An agent, by its own token (ADR 0029). A service principal, never the person it acts for.
   *
   * Null when it was revoked or expired, or when that person can no longer sign in to the
   * organization themselves.
   */
  resolveAgent(token: string): Promise<Principal | null>;
}
