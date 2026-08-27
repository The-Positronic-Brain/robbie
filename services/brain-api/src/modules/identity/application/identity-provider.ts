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
}
