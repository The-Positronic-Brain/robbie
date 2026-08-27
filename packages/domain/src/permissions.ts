/**
 * Permission levels — the handler-side mirror of migration 0005's SQL functions.
 *
 * Spec §8.1 asks for defence in depth: authorization in the command/query handler AND row
 * policies in PostgreSQL. This module is the first layer. It exists so a request can be
 * refused with a clear 403 before touching the database, rather than surfacing as an empty
 * result set that a caller has to interpret.
 *
 * The two implementations must agree. `tests/rls/permission-parity.test.ts` asserts that by
 * evaluating both over the same matrix — if this table and the SQL ever drift, that test
 * fails rather than one layer silently becoming more permissive than the other.
 */

export type SpaceRole = 'owner' | 'editor' | 'contributor' | 'reader';
export type OrganizationRole = 'owner' | 'admin' | 'member' | 'guest';
export type PermissionVerb = 'read' | 'write' | 'create' | 'update' | 'delete' | 'admin';

const VERB_LEVEL: Record<string, number> = {
  read: 1,
  write: 2,
  create: 2,
  update: 2,
  delete: 3,
  admin: 3,
};

const SPACE_ROLE_LEVEL: Record<SpaceRole, number> = {
  reader: 1,
  contributor: 2,
  editor: 2,
  owner: 3,
};

/** Accepts bare verbs ('read') and the qualified form from spec §8.3 ('claims.read'). */
export function permissionLevel(permission: string): number {
  const verb = permission.includes('.') ? permission.split('.')[1] : permission;
  // Unknown verbs demand the highest level. Fail closed: a typo must never widen access.
  return VERB_LEVEL[verb ?? ''] ?? 3;
}

export function spaceRoleLevel(role: string): number {
  return SPACE_ROLE_LEVEL[role as SpaceRole] ?? 0;
}

export function spaceRoleSatisfies(role: string, permission: string): boolean {
  return spaceRoleLevel(role) >= permissionLevel(permission);
}

/** Spec §7.4 — organization owners and admins reach every space in their organization. */
export function organizationRoleGrantsSpaceAccess(role: string): boolean {
  return role === 'owner' || role === 'admin';
}
