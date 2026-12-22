import { Type, type Static } from '@sinclair/typebox';
import { Timestamp, Uuid } from './primitives.js';
import { Organization, OrganizationRole, SpaceRole } from './tenancy.js';

/**
 * Local accounts, the people of an installation, and who shares a space (ADR 0026, 0030).
 *
 * Two audiences read people here and get different shapes. `Person` is what anybody choosing
 * whom to invite needs. `ManagedPerson` is for an administrator, and says nothing about spaces:
 * administering somebody is not a way to learn what they keep.
 */

const Username = Type.String({
  // Case is accepted and folded; the stored form is lowercase.
  pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{1,31}$',
  description: 'Letters, digits, dot, dash and underscore. Not case-sensitive.',
});
const DisplayName = Type.String({ minLength: 1, maxLength: 100, pattern: '\\S' });
const SpaceName = Type.String({ minLength: 1, maxLength: 200, pattern: '\\S' });
const NewPassword = Type.String({
  minLength: 12,
  maxLength: 256,
  description: 'At least 12 characters. Any characters; nothing else is required of it.',
});

/** Every field is bounded and none is described in a way that hints at what was wrong. */
export const LoginBody = Type.Object({
  username: Type.String({ minLength: 1, maxLength: 64 }),
  password: Type.String({ minLength: 1, maxLength: 256 }),
});
export type LoginBody = Static<typeof LoginBody>;

export const SetupBody = Type.Object({
  /** As the administrator read it out. Case, spaces and dashes do not matter. */
  code: Type.String({ minLength: 8, maxLength: 64 }),
  password: NewPassword,
});
export type SetupBody = Static<typeof SetupBody>;

export const LocalSession = Type.Object({
  access_token: Type.String({ description: 'Send as `Authorization: Bearer`. Opaque.' }),
  token_type: Type.Literal('Bearer'),
  /** The absolute limit. A session left unused ends sooner. */
  expires_at: Timestamp,
  user: Type.Object({
    id: Uuid,
    display_name: Type.String(),
    username: Type.String(),
  }),
  /** What to send as `X-Robbie-Organization`: the first of `organizations`. */
  organization_id: Uuid,
  organizations: Type.Array(
    Type.Composite([Organization, Type.Object({ role: OrganizationRole })]),
  ),
});
export type LocalSession = Static<typeof LocalSession>;

export const ChangePasswordBody = Type.Object({
  current_password: Type.String({ minLength: 1, maxLength: 256 }),
  new_password: NewPassword,
});
export type ChangePasswordBody = Static<typeof ChangePasswordBody>;

export const Person = Type.Object({
  id: Uuid,
  display_name: Type.String(),
  /** Null for somebody who signs in through an identity provider. */
  username: Type.Union([Type.String(), Type.Null()]),
});
export type Person = Static<typeof Person>;

export const PersonList = Type.Object({
  items: Type.Array(Person),
  next_cursor: Type.Union([Type.String(), Type.Null()]),
});
export type PersonList = Static<typeof PersonList>;

export const ManagedPerson = Type.Composite([
  Person,
  Type.Object({
    role: OrganizationRole,
    created_at: Timestamp,
    disabled_at: Type.Union([Timestamp, Type.Null()]),
    /** False until a first setup code is redeemed. */
    has_password: Type.Boolean(),
    /** When a code that is still waiting to be used expires. The code itself is not kept. */
    setup_code_expires_at: Type.Union([Timestamp, Type.Null()]),
  }),
]);
export type ManagedPerson = Static<typeof ManagedPerson>;

export const ManagedPersonList = Type.Object({
  items: Type.Array(ManagedPerson),
  next_cursor: Type.Union([Type.String(), Type.Null()]),
});
export type ManagedPersonList = Static<typeof ManagedPersonList>;

export const CreatePersonBody = Type.Object({
  display_name: DisplayName,
  username: Username,
  /** Defaults to `member`. Never above the caller's own role. */
  role: Type.Optional(OrganizationRole),
});
export type CreatePersonBody = Static<typeof CreatePersonBody>;

/** Shown once. Only a digest is stored, so a lost code is replaced and never looked up. */
export const SetupCode = Type.Object({
  user_id: Uuid,
  setup_code: Type.String(),
  expires_at: Timestamp,
});
export type SetupCode = Static<typeof SetupCode>;

export const UpdatePersonBody = Type.Object(
  {
    display_name: Type.Optional(DisplayName),
    role: Type.Optional(OrganizationRole),
    disabled: Type.Optional(Type.Boolean()),
  },
  { minProperties: 1 },
);
export type UpdatePersonBody = Static<typeof UpdatePersonBody>;

export const CreateSpaceBody = Type.Object({
  name: SpaceName,
  kind: Type.Union([Type.Literal('project'), Type.Literal('home')]),
});
export type CreateSpaceBody = Static<typeof CreateSpaceBody>;

export const RenameSpaceBody = Type.Object({ name: SpaceName });
export type RenameSpaceBody = Static<typeof RenameSpaceBody>;

export const SpaceMember = Type.Composite([
  Person,
  Type.Object({ role: SpaceRole, created_at: Timestamp }),
]);
export type SpaceMember = Static<typeof SpaceMember>;

export const SpaceMemberList = Type.Object({
  items: Type.Array(SpaceMember),
  next_cursor: Type.Union([Type.String(), Type.Null()]),
});
export type SpaceMemberList = Static<typeof SpaceMemberList>;

export const AddSpaceMemberBody = Type.Object(
  {
    role: SpaceRole,
    /** Somebody you already share a space with. */
    user_id: Type.Optional(Uuid),
    username: Type.Optional(
      Type.String({
        minLength: 1,
        maxLength: 64,
        description: 'Matched exactly, after trimming and lower-casing.',
      }),
    ),
  },
  { oneOf: [{ required: ['user_id'] }, { required: ['username'] }] },
);
/** Exactly one of the two, which `Static` cannot say. */
export type AddSpaceMemberBody = { role: SpaceRole } & (
  { user_id: string; username?: never } | { user_id?: never; username: string }
);

export const SetSpaceMemberRoleBody = Type.Object({ role: SpaceRole });
export type SetSpaceMemberRoleBody = Static<typeof SetSpaceMemberRoleBody>;
