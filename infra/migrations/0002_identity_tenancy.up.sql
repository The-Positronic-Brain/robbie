-- 0002 — identity and tenancy (spec §9.1, §7.1).
--
-- Hierarchy: Installation → Organization → {Teams, Members, Spaces}.
-- Every user also owns a personal organization (§7.1), which is what allows organization_id
-- to be NOT NULL everywhere. There is no tenant-less row anywhere in this schema.

CREATE TABLE users (
  id            uuid PRIMARY KEY DEFAULT uuidv7(),
  display_name  text NOT NULL,
  email         citext,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  deleted_at    timestamptz
);

-- Spec §7.5 — the server is an OIDC Relying Party. One user may hold several identities
-- (a work IdP and a personal one) without becoming two users.
CREATE TABLE auth_identities (
  id           uuid PRIMARY KEY DEFAULT uuidv7(),
  user_id      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  issuer       text NOT NULL,
  subject      text NOT NULL,
  email        citext,
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz,
  UNIQUE (issuer, subject)
);

CREATE TABLE organizations (
  id          uuid PRIMARY KEY DEFAULT uuidv7(),
  slug        text NOT NULL UNIQUE,
  name        text NOT NULL,
  kind        text NOT NULL CHECK (kind IN ('personal', 'shared')),
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  deleted_at  timestamptz
);

CREATE TABLE organization_memberships (
  id               uuid PRIMARY KEY DEFAULT uuidv7(),
  organization_id  uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id          uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role             text NOT NULL CHECK (role IN ('owner', 'admin', 'member', 'guest')),
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, user_id)
);

CREATE TABLE teams (
  id               uuid PRIMARY KEY DEFAULT uuidv7(),
  organization_id  uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  slug             text NOT NULL,
  name             text NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, slug)
);

CREATE TABLE team_memberships (
  id          uuid PRIMARY KEY DEFAULT uuidv7(),
  team_id     uuid NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role        text NOT NULL CHECK (role IN ('maintainer', 'member')),
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (team_id, user_id)
);

-- Spec §7.2 — the unit of isolation. Every cognitive object points at exactly one of these.
CREATE TABLE spaces (
  id               uuid PRIMARY KEY DEFAULT uuidv7(),
  organization_id  uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  slug             text NOT NULL,
  name             text NOT NULL,
  kind             text NOT NULL
                     CHECK (kind IN ('personal', 'team', 'project', 'organization', 'home')),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  deleted_at       timestamptz,
  UNIQUE (organization_id, slug)
);

CREATE TABLE space_memberships (
  id          uuid PRIMARY KEY DEFAULT uuidv7(),
  space_id    uuid NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role        text NOT NULL CHECK (role IN ('owner', 'editor', 'contributor', 'reader')),
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (space_id, user_id)
);

-- Spec §17.1 — devices hold tokens and an outbox, so they are first-class principals and can
-- be revoked individually when a phone is lost (§19.1 "robo de token móvil").
CREATE TABLE devices (
  id            uuid PRIMARY KEY DEFAULT uuidv7(),
  user_id       uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name          text NOT NULL,
  platform      text NOT NULL CHECK (platform IN ('web', 'desktop', 'mobile', 'cli', 'edge')),
  public_key    text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  last_seen_at  timestamptz,
  revoked_at    timestamptz
);

-- Spec §7.5 / §15.3 — workers and connectors authenticate as service principals, never by
-- reusing a human session. A worker registered by one organization cannot lease another's job.
CREATE TABLE service_principals (
  id               uuid PRIMARY KEY DEFAULT uuidv7(),
  organization_id  uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name             text NOT NULL,
  kind             text NOT NULL CHECK (kind IN ('worker', 'connector', 'integration')),
  client_id        text NOT NULL UNIQUE,
  secret_hash      text NOT NULL,
  capabilities     jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at       timestamptz NOT NULL DEFAULT now(),
  revoked_at       timestamptz
);

-- Spec §7.4 — narrow, temporary permissions layered on top of roles.
CREATE TABLE grants (
  id               uuid PRIMARY KEY DEFAULT uuidv7(),
  organization_id  uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  space_id         uuid REFERENCES spaces(id) ON DELETE CASCADE,
  subject_type     text NOT NULL CHECK (subject_type IN ('user', 'service_principal', 'device')),
  subject_id       uuid NOT NULL,
  permission       text NOT NULL,
  resource_type    text,
  resource_id      uuid,
  granted_by       uuid REFERENCES users(id),
  reason           text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  expires_at       timestamptz,
  revoked_at       timestamptz
);

CREATE INDEX idx_org_memberships_user ON organization_memberships (user_id);
CREATE INDEX idx_space_memberships_user ON space_memberships (user_id);
CREATE INDEX idx_spaces_org ON spaces (organization_id);
CREATE INDEX idx_teams_org ON teams (organization_id);
CREATE INDEX idx_devices_user ON devices (user_id);
CREATE INDEX idx_grants_subject ON grants (subject_type, subject_id) WHERE revoked_at IS NULL;
CREATE INDEX idx_grants_space ON grants (space_id) WHERE revoked_at IS NULL;
