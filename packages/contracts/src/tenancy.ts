import { Type, type Static } from '@sinclair/typebox';
import { Timestamp, Uuid } from './primitives.js';

/**
 * Spec §7.1 — Installation → Organization → {Teams, Members, Spaces}.
 *
 * Every user also gets a personal organization so that `organization_id` can be NOT NULL on
 * every table (§7.1). There is no "no organization" state to write policies around.
 */
export const OrganizationKind = Type.Union([Type.Literal('personal'), Type.Literal('shared')]);
export type OrganizationKind = Static<typeof OrganizationKind>;

/** Spec §7.1 — a space is the unit of isolation, and its kind sets default expectations. */
export const SpaceKind = Type.Union([
  Type.Literal('personal'),
  Type.Literal('team'),
  Type.Literal('project'),
  Type.Literal('organization'),
  Type.Literal('home'),
]);
export type SpaceKind = Static<typeof SpaceKind>;

/** Spec §7.4 — roles grant broad permissions; grants add narrow, temporary ones. */
export const OrganizationRole = Type.Union([
  Type.Literal('owner'),
  Type.Literal('admin'),
  Type.Literal('member'),
  Type.Literal('guest'),
]);
export type OrganizationRole = Static<typeof OrganizationRole>;

export const SpaceRole = Type.Union([
  Type.Literal('owner'),
  Type.Literal('editor'),
  Type.Literal('contributor'),
  Type.Literal('reader'),
]);
export type SpaceRole = Static<typeof SpaceRole>;

export const TeamRole = Type.Union([Type.Literal('maintainer'), Type.Literal('member')]);
export type TeamRole = Static<typeof TeamRole>;

export const Organization = Type.Object({
  id: Uuid,
  slug: Type.String({ pattern: '^[a-z0-9][a-z0-9-]{1,62}$' }),
  name: Type.String({ minLength: 1, maxLength: 200 }),
  kind: OrganizationKind,
  created_at: Timestamp,
});
export type Organization = Static<typeof Organization>;

export const Space = Type.Object({
  id: Uuid,
  organization_id: Uuid,
  slug: Type.String({ pattern: '^[a-z0-9][a-z0-9-]{1,62}$' }),
  name: Type.String({ minLength: 1, maxLength: 200 }),
  kind: SpaceKind,
  created_at: Timestamp,
});
export type Space = Static<typeof Space>;

export const User = Type.Object({
  id: Uuid,
  display_name: Type.String(),
  email: Type.Union([Type.String({ format: 'email' }), Type.Null()]),
  /** The local account's name (ADR 0026). Null for somebody who signs in through OIDC. */
  username: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  created_at: Timestamp,
});
export type User = Static<typeof User>;

/** Response of GET /v1/me — identity plus the scopes this session may actually use. */
export const MeResponse = Type.Object({
  user: User,
  device_id: Type.Union([Uuid, Type.Null()]),
  organizations: Type.Array(
    Type.Composite([Organization, Type.Object({ role: OrganizationRole })]),
  ),
  spaces: Type.Array(Type.Composite([Space, Type.Object({ role: SpaceRole })])),
});
export type MeResponse = Static<typeof MeResponse>;
