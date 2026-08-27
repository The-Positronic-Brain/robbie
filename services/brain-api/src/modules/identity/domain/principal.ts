/**
 * Who is making a request (spec §7.5).
 *
 * Humans and machines are separate kinds, not one type with a flag. §7.5 is explicit that
 * service principals use client credentials or device keys and "nunca sesiones humanas
 * reutilizadas" — modelling them as one thing is how that rule gets broken by accident.
 */

export interface UserPrincipal {
  kind: 'user';
  userId: string;
  deviceId: string | null;
  /** OIDC issuer and subject that authenticated this session. */
  issuer: string;
  subject: string;
}

export interface ServicePrincipal {
  kind: 'service_principal';
  servicePrincipalId: string;
  organizationId: string;
  capabilities: readonly string[];
}

export type Principal = UserPrincipal | ServicePrincipal;

export const isUser = (p: Principal): p is UserPrincipal => p.kind === 'user';
