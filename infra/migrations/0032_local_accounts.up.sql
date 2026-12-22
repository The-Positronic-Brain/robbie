-- 0032 — local accounts, and an administrator who cannot read (ADR 0026).
--
-- Security-sensitive from top to bottom. What changes, in order:
--
--   0. The role running this must not be bound by row security.
--   1. Existing spaces that would be left without an owner get an explicit one.
--   2. Accounts: usernames, `disabled_at`, passwords, setup codes and sessions.
--   3. Organization roles stop granting anything on a space. Access is an explicit membership
--      or a live grant, AND current organization membership, AND an enabled account.
--   4. Invariants the database holds whoever writes: one member per personal space, a space
--      keeps an owner, an organization keeps an enabled administrator.
--   5. The compute worker is marked, and is granted each new space.
--   6. Every bootstrap resolver refuses a disabled account.
--   7. Policies that only checked `organization_id`. They were written when isolation meant two
--      organizations; two people now share one.
--   8. The functions the API calls. Each takes its caller from app_current_user_id() and
--      app_current_organization_id(), never from an argument, and checks authority itself.
--
-- Refusals are raised with SQLSTATEs RB403, RB404 and RB409, which brain-api maps to the HTTP
-- status in the name. Their messages are fixed text: none carries a name or an id.
--
-- `search_path` ends in pg_temp throughout. When it is not listed PostgreSQL searches it FIRST,
-- and a temporary table called "users" could then stand in for the real one inside a definer.

-- ---------------------------------------------------------------------------
-- 0. Who is running this
-- ---------------------------------------------------------------------------
-- FORCE ROW LEVEL SECURITY binds a table's owner too, and a SECURITY DEFINER function runs as its
-- owner. So every definer that reads a FORCE table needs an owner that policies do not bind: the
-- job queue's since 0016, resolve_object_space since 0012, device pairing since 0020, and
-- everything below. With any other owner they answer "nothing", which looks like a wrong password
-- or an empty queue, and the updates in this file would quietly change no rows. The container's
-- POSTGRES_USER is a superuser, which is why it was never noticed. BYPASSRLS is all it takes.
DO $$
BEGIN
  IF NOT (SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname = current_user) THEN
    RAISE EXCEPTION 'The migration role "%" must be a superuser or have BYPASSRLS', current_user
      USING HINT = 'As a superuser: ALTER ROLE ' || quote_ident(current_user) || ' BYPASSRLS;';
  END IF;
END
$$;

-- ---------------------------------------------------------------------------
-- 1. Owners for spaces that only had an implicit one
-- ---------------------------------------------------------------------------
-- Until now an organization owner reached every space without a row saying so. The rows are
-- written only where nobody who is still here owns the space: anywhere else the implicit reach is
-- exactly what this migration takes away. An owner's row whose person was deleted, or has left
-- the organization, opens nothing (section 3) and so does not count as one.
CREATE TEMPORARY VIEW present_members AS
  SELECT sm.space_id, sm.user_id, sm.role, sm.created_at
    FROM space_memberships sm
    JOIN spaces s ON s.id = sm.space_id
    JOIN organization_memberships om
      ON om.organization_id = s.organization_id AND om.user_id = sm.user_id
    JOIN users u ON u.id = sm.user_id AND u.deleted_at IS NULL;

-- A 'personal' space several people already use is a shared space by any name. Its kind is
-- corrected rather than anyone's access removed. If its owner is gone the member with the
-- highest role takes over, and not an administrator: they were in it and the administrator was
-- not.
UPDATE space_memberships sm SET role = 'owner'
  FROM (SELECT DISTINCT ON (pm.space_id) pm.space_id, pm.user_id
          FROM present_members pm
          JOIN spaces s ON s.id = pm.space_id AND s.kind = 'personal'
         WHERE (SELECT count(*) FROM space_memberships x WHERE x.space_id = s.id) > 1
           AND NOT EXISTS (SELECT 1 FROM present_members o
                            WHERE o.space_id = s.id AND o.role = 'owner')
         ORDER BY pm.space_id, app_space_role_level(pm.role) DESC, pm.created_at, pm.user_id) heir
 WHERE sm.space_id = heir.space_id AND sm.user_id = heir.user_id;
UPDATE spaces s SET kind = 'project', updated_at = now()
 WHERE s.kind = 'personal'
   AND (SELECT count(*) FROM space_memberships sm WHERE sm.space_id = s.id) > 1
   AND EXISTS (SELECT 1 FROM present_members pm WHERE pm.space_id = s.id);

-- A personal space with one member and no owner belongs to that member.
UPDATE space_memberships sm SET role = 'owner'
  FROM spaces s
 WHERE s.id = sm.space_id AND s.kind = 'personal' AND sm.role <> 'owner'
   AND (SELECT count(*) FROM space_memberships x WHERE x.space_id = s.id) = 1;

-- A personal space whose person is gone, or that never named one, is left as it is: kept, and
-- reachable by nobody. What is in it was somebody's own, and an administrator is not their heir.
-- docs/people-and-spaces.md says how the operator lists these and, knowing whose one is, names
-- its owner.

-- Any other space goes to everyone who administered the organization and so already reached it:
-- its owners, or its admins where there is no owner.
WITH candidates AS (
  SELECT s.id AS space_id, om.user_id,
         dense_rank() OVER (PARTITION BY s.id
                            ORDER BY CASE om.role WHEN 'owner' THEN 0 ELSE 1 END) AS standing
    FROM spaces s
    JOIN organization_memberships om
      ON om.organization_id = s.organization_id AND om.role IN ('owner', 'admin')
    JOIN users u ON u.id = om.user_id AND u.deleted_at IS NULL
   WHERE s.kind <> 'personal'
     AND NOT EXISTS (SELECT 1 FROM present_members pm
                      WHERE pm.space_id = s.id AND pm.role = 'owner')
)
INSERT INTO space_memberships (space_id, user_id, role)
SELECT space_id, user_id, 'owner' FROM candidates WHERE standing = 1
ON CONFLICT (space_id, user_id) DO UPDATE SET role = 'owner';
DROP VIEW present_members;

-- ---------------------------------------------------------------------------
-- 2. Accounts
-- ---------------------------------------------------------------------------

ALTER TABLE users
  -- Lowercase by constraint, so the plain unique index is case-insensitive uniqueness. ASCII
  -- only: two names that look the same and are not is a way to be mistaken for somebody.
  ADD COLUMN username text
    CHECK (username IS NULL OR username ~ '^[a-z0-9][a-z0-9._-]{1,31}$'),
  ADD COLUMN disabled_at timestamptz;
CREATE UNIQUE INDEX users_username ON users (username);

-- `password_hash` is self-describing (`scrypt$N$r$p$salt$hash`), so the cost can be raised
-- without invalidating anybody's password.
CREATE TABLE local_credentials (
  user_id        uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  password_hash  text NOT NULL CHECK (password_hash LIKE 'scrypt$%'),
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE local_setup_codes (
  id           uuid PRIMARY KEY DEFAULT uuidv7(),
  user_id      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  -- SHA-256 of the code. The code is shown once and never stored, like a pairing code (0020).
  code_hash    text NOT NULL UNIQUE,
  -- NULL when it was issued from the server's command line.
  issued_by    uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  consumed_at  timestamptz
);
CREATE INDEX local_setup_codes_by_user ON local_setup_codes (user_id);

CREATE TABLE local_sessions (
  id            uuid PRIMARY KEY DEFAULT uuidv7(),
  user_id       uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  -- SHA-256 of the token. A copy of this table signs nobody in.
  token_hash    text NOT NULL UNIQUE,
  created_at    timestamptz NOT NULL DEFAULT now(),
  last_seen_at  timestamptz NOT NULL DEFAULT now(),
  idle_seconds  integer NOT NULL CHECK (idle_seconds > 0),
  expires_at    timestamptz NOT NULL,
  revoked_at    timestamptz
);
CREATE INDEX local_sessions_by_user ON local_sessions (user_id);

-- FORCE and no policy at all: like device_challenges, reachable only through the functions
-- below. The default privileges of 0001 are taken back as well, so an ordinary query is refused
-- rather than answered with nothing.
ALTER TABLE local_credentials ENABLE ROW LEVEL SECURITY;
ALTER TABLE local_credentials FORCE  ROW LEVEL SECURITY;
ALTER TABLE local_setup_codes ENABLE ROW LEVEL SECURITY;
ALTER TABLE local_setup_codes FORCE  ROW LEVEL SECURITY;
ALTER TABLE local_sessions    ENABLE ROW LEVEL SECURITY;
ALTER TABLE local_sessions    FORCE  ROW LEVEL SECURITY;
REVOKE ALL ON local_credentials, local_setup_codes, local_sessions
  FROM robbie_app, robbie_worker;

-- ---------------------------------------------------------------------------
-- 3. Who may touch a space
-- ---------------------------------------------------------------------------

-- What a grant row confers. app_permission_level answers "how much does this request need" and
-- sends an unknown verb to the top, which is right for a request and wrong for a grant: a typo
-- in a grant would have conferred everything. Here an unknown verb confers nothing.
CREATE FUNCTION app_grant_level(p_permission text) RETURNS integer
LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT CASE
    WHEN (CASE WHEN position('.' in p_permission) > 0 THEN split_part(p_permission, '.', 2)
               ELSE p_permission END)
         IN ('read', 'write', 'create', 'update', 'delete', 'admin')
    THEN app_permission_level(p_permission)
    ELSE 0
  END;
$$;

-- The one place a person's level on a space is computed; has_space_permission and
-- list_user_spaces both read it, so what is listed and what is reachable cannot disagree.
-- Returns 0 for no access. Internal: runs inside the definers below and is granted to nobody.
CREATE FUNCTION app_user_space_level(p_user_id uuid, p_space_id uuid) RETURNS integer
LANGUAGE sql STABLE
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT COALESCE((
    SELECT GREATEST(
      COALESCE((SELECT app_space_role_level(sm.role) FROM space_memberships sm
                 WHERE sm.space_id = s.id AND sm.user_id = p_user_id), 0),
      -- A grant never opens a personal space to a second person, and a grant narrowed to one
      -- resource says nothing about the space around it.
      CASE WHEN s.kind = 'personal' THEN 0 ELSE
        COALESCE((SELECT max(app_grant_level(g.permission)) FROM grants g
                   WHERE g.space_id = s.id
                     AND g.organization_id = s.organization_id
                     AND g.subject_type = 'user' AND g.subject_id = p_user_id
                     AND g.resource_type IS NULL AND g.resource_id IS NULL
                     AND g.revoked_at IS NULL
                     AND (g.expires_at IS NULL OR g.expires_at > now())), 0)
      END)
    FROM spaces s
    JOIN organizations o ON o.id = s.organization_id AND o.deleted_at IS NULL
    JOIN organization_memberships om
      ON om.organization_id = s.organization_id AND om.user_id = p_user_id
    JOIN users u ON u.id = om.user_id AND u.deleted_at IS NULL AND u.disabled_at IS NULL
    WHERE s.id = p_space_id AND s.deleted_at IS NULL
  ), 0);
$$;
REVOKE EXECUTE ON FUNCTION app_user_space_level(uuid, uuid) FROM PUBLIC;

CREATE OR REPLACE FUNCTION has_space_permission(
  p_user_id     uuid,
  p_space_id    uuid,
  p_permission  text
) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  -- A request made as somebody is answered about that person only. The same condition is in
  -- every function below that takes p_user_id. It cannot stop a caller who also chooses
  -- app.user_id (docs/threat-model.md); it stops a route that passes the wrong id.
  SELECT (app_current_user_id() IS NULL OR app_current_user_id() = p_user_id)
     AND app_user_space_level(p_user_id, p_space_id) >= app_permission_level(p_permission);
$$;

CREATE OR REPLACE FUNCTION list_user_spaces(p_user_id uuid, p_organization_id uuid)
RETURNS TABLE (
  id uuid,
  organization_id uuid,
  slug text,
  name text,
  kind text,
  role text,
  created_at timestamptz
)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT s.id, s.organization_id, s.slug, s.name, s.kind,
         -- The membership's own name when it is what decides; otherwise the role that means
         -- the same level as the grant.
         CASE WHEN app_space_role_level(sm.role) = l.level THEN sm.role
              ELSE CASE l.level WHEN 3 THEN 'owner' WHEN 2 THEN 'contributor' ELSE 'reader' END
         END AS role,
         s.created_at
  FROM spaces s
  CROSS JOIN LATERAL (SELECT app_user_space_level(p_user_id, s.id) AS level) l
  LEFT JOIN space_memberships sm ON sm.space_id = s.id AND sm.user_id = p_user_id
  WHERE s.organization_id = p_organization_id
    AND (app_current_user_id() IS NULL OR app_current_user_id() = p_user_id)
    AND l.level > 0
  ORDER BY s.created_at, s.id;
$$;

CREATE OR REPLACE FUNCTION has_space_permission_sp(
  p_service_principal_id uuid,
  p_space_id             uuid,
  p_permission           text
) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM grants g
    JOIN service_principals sp ON sp.id = g.subject_id
    JOIN spaces s ON s.id = p_space_id
    WHERE g.subject_type = 'service_principal'
      AND g.subject_id = p_service_principal_id
      AND g.space_id = p_space_id
      AND g.resource_type IS NULL AND g.resource_id IS NULL
      AND g.revoked_at IS NULL
      AND (g.expires_at IS NULL OR g.expires_at > now())
      AND sp.revoked_at IS NULL
      AND s.deleted_at IS NULL
      -- The principal and the space must belong to the same organization (0011).
      AND sp.organization_id = s.organization_id
      AND app_grant_level(g.permission) >= app_permission_level(p_permission)
  );
$$;

-- ---------------------------------------------------------------------------
-- 4. Invariants, held against every writer
-- ---------------------------------------------------------------------------
-- The functions in section 8 check first and refuse politely. These triggers are what makes the
-- rule true for a script, a seed or a future function that forgot. Each takes a row lock on the
-- parent before it looks, and looks in a later statement: under READ COMMITTED that statement
-- sees whatever the transaction it waited for committed, so two writers cannot both pass on
-- what they each saw before the other. NO KEY UPDATE rather than UPDATE, because every capture
-- takes a KEY SHARE lock on its space through a foreign key and must not wait.

CREATE FUNCTION space_memberships_integrity() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_space record;
BEGIN
  IF TG_OP = 'UPDATE'
     AND (NEW.space_id <> OLD.space_id OR NEW.user_id <> OLD.user_id) THEN
    RAISE EXCEPTION 'space_memberships: a membership cannot be moved'
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;

  SELECT s.organization_id, s.kind INTO v_space
    FROM spaces s WHERE s.id = NEW.space_id FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RETURN NEW; -- The foreign key reports it.
  END IF;

  IF TG_OP = 'INSERT' AND NOT EXISTS (
    SELECT 1 FROM organization_memberships om
     WHERE om.organization_id = v_space.organization_id AND om.user_id = NEW.user_id) THEN
    RAISE EXCEPTION 'space_memberships: members must belong to the organization of the space'
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;

  IF v_space.kind = 'personal' THEN
    -- `ON CONFLICT DO NOTHING` runs this trigger too, so the row itself does not count.
    IF EXISTS (SELECT 1 FROM space_memberships sm
                WHERE sm.space_id = NEW.space_id AND sm.user_id <> NEW.user_id) THEN
      RAISE EXCEPTION 'space_memberships: a personal space has exactly one member'
        USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    IF NEW.role <> 'owner' THEN
      RAISE EXCEPTION 'space_memberships: the member of a personal space is its owner'
        USING ERRCODE = 'integrity_constraint_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER space_memberships_integrity
  BEFORE INSERT OR UPDATE ON space_memberships
  FOR EACH ROW EXECUTE FUNCTION space_memberships_integrity();

-- Whether somebody who can still act owns the space, not counting `p_except`. A row naming a
-- disabled or deleted account, or somebody who left the organization, is not an owner.
CREATE FUNCTION app_space_has_owner(p_space_id uuid, p_except uuid) RETURNS boolean
LANGUAGE sql VOLATILE
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1 FROM space_memberships sm
    JOIN spaces s ON s.id = sm.space_id
    JOIN organization_memberships om
      ON om.organization_id = s.organization_id AND om.user_id = sm.user_id
    JOIN users u ON u.id = sm.user_id AND u.deleted_at IS NULL AND u.disabled_at IS NULL
     WHERE sm.space_id = p_space_id AND sm.role = 'owner'
       AND sm.user_id IS DISTINCT FROM p_except);
$$;
REVOKE EXECUTE ON FUNCTION app_space_has_owner(uuid, uuid) FROM PUBLIC;

-- One function for both ends of a space's life: created with an owner, and never left without.
-- Disabling the only owner is allowed (an administrator must be able to close an account); the
-- space then waits for them, or for the operator, and is never handed to anybody.
CREATE FUNCTION space_keeps_an_owner() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_space_id uuid;
BEGIN
  IF TG_TABLE_NAME = 'spaces' THEN
    v_space_id := NEW.id;
  ELSE
    v_space_id := OLD.space_id;
  END IF;
  -- Gone or being deleted: there is nothing left to own.
  PERFORM 1 FROM spaces s
   WHERE s.id = v_space_id AND s.deleted_at IS NULL FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  IF NOT app_space_has_owner(v_space_id, NULL) THEN
    RAISE EXCEPTION 'space_memberships: a space must keep an owner'
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NULL;
END;
$$;
-- Deferred, so a transaction may hand a space over in either order and a cascade that removes
-- the space along with its members is not mistaken for abandoning it.
CREATE CONSTRAINT TRIGGER space_keeps_an_owner
  AFTER UPDATE OR DELETE ON space_memberships
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (OLD.role = 'owner') EXECUTE FUNCTION space_keeps_an_owner();
CREATE CONSTRAINT TRIGGER spaces_start_with_an_owner
  AFTER INSERT ON spaces
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION space_keeps_an_owner();

CREATE FUNCTION app_organization_has_admin(p_organization_id uuid) RETURNS boolean
LANGUAGE sql VOLATILE
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1 FROM organization_memberships om
    JOIN users u ON u.id = om.user_id
     WHERE om.organization_id = p_organization_id AND om.role IN ('owner', 'admin')
       AND u.disabled_at IS NULL AND u.deleted_at IS NULL);
$$;
REVOKE EXECUTE ON FUNCTION app_organization_has_admin(uuid) FROM PUBLIC;

CREATE FUNCTION organization_keeps_an_admin() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_org uuid;
BEGIN
  IF TG_TABLE_NAME = 'users' THEN
    -- In id order, so two of these cannot wait on each other.
    FOR v_org IN
      SELECT om.organization_id FROM organization_memberships om
       WHERE om.user_id = OLD.id AND om.role IN ('owner', 'admin') ORDER BY 1
    LOOP
      PERFORM 1 FROM organizations o
       WHERE o.id = v_org AND o.deleted_at IS NULL FOR NO KEY UPDATE;
      IF FOUND AND NOT app_organization_has_admin(v_org) THEN
        RAISE EXCEPTION 'users: an organization must keep an enabled owner or admin'
          USING ERRCODE = 'integrity_constraint_violation';
      END IF;
    END LOOP;
    RETURN NULL;
  END IF;

  PERFORM 1 FROM organizations o
   WHERE o.id = OLD.organization_id AND o.deleted_at IS NULL FOR NO KEY UPDATE;
  IF FOUND AND NOT app_organization_has_admin(OLD.organization_id) THEN
    RAISE EXCEPTION 'organization_memberships: an organization must keep an enabled owner or admin'
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER organization_keeps_an_admin
  AFTER UPDATE OR DELETE ON organization_memberships
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (OLD.role IN ('owner', 'admin'))
  EXECUTE FUNCTION organization_keeps_an_admin();
-- Lock order: the organization, then the person. The admin_* functions keep it, and they are the
-- only thing in this repository that writes these two columns. A direct UPDATE holds the person's
-- row and reaches for the organization's here, at commit, so against one of those functions it can
-- deadlock; PostgreSQL then aborts one of the two and the rule still holds. A script that does
-- this should first run SELECT 1 FROM organizations WHERE id = ... FOR NO KEY UPDATE.
CREATE CONSTRAINT TRIGGER users_leave_an_admin
  AFTER UPDATE OF disabled_at, deleted_at ON users
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN ((OLD.disabled_at IS NULL AND NEW.disabled_at IS NOT NULL)
                  OR (OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL))
  EXECUTE FUNCTION organization_keeps_an_admin();

-- Changing the kind would be the way around "exactly one member", and moving a space to another
-- organization would carry its members across the tenancy boundary.
CREATE FUNCTION spaces_identity_is_fixed() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF NEW.organization_id <> OLD.organization_id
     OR (NEW.kind <> OLD.kind AND 'personal' IN (NEW.kind, OLD.kind)) THEN
    RAISE EXCEPTION 'spaces: a space cannot change organization, or become or stop being personal'
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER spaces_identity_is_fixed
  BEFORE UPDATE OF kind, organization_id ON spaces
  FOR EACH ROW EXECUTE FUNCTION spaces_identity_is_fixed();

-- app_user_space_level already ignores such a grant. Refusing the row as well means nobody
-- writes one and believes it worked.
CREATE FUNCTION grants_respect_personal_spaces() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF NEW.subject_type = 'user' AND NEW.revoked_at IS NULL
     AND EXISTS (SELECT 1 FROM spaces s WHERE s.id = NEW.space_id AND s.kind = 'personal') THEN
    RAISE EXCEPTION 'grants: a personal space cannot be granted to a person'
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER grants_respect_personal_spaces
  BEFORE INSERT OR UPDATE ON grants
  FOR EACH ROW EXECUTE FUNCTION grants_respect_personal_spaces();

-- ---------------------------------------------------------------------------
-- 5. The compute worker
-- ---------------------------------------------------------------------------
-- Nothing existing is marked. Marking a principal gives it every space created afterwards, and
-- which one that should be is not something a migration can know.
ALTER TABLE service_principals
  ADD COLUMN is_compute_worker boolean NOT NULL DEFAULT false,
  ADD CONSTRAINT service_principals_compute_worker_kind
    CHECK (NOT is_compute_worker OR kind = 'worker');
COMMENT ON COLUMN service_principals.is_compute_worker IS
  'The installation''s own compute worker: granted write on every space when it is created.';

-- 0005 let any member read every column of these rows, the secret hash included. No route did,
-- and none needs to.
REVOKE SELECT ON service_principals FROM robbie_app, robbie_worker;
GRANT SELECT (id, organization_id, name, kind, client_id, capabilities, max_sensitivity,
              is_compute_worker, created_at, revoked_at)
  ON service_principals TO robbie_app, robbie_worker;

-- A job's payload is content. Any principal registered as a worker could lease any job of its
-- organization, whether or not it held a grant on the job's space, so an agent somebody set up
-- for one project was handed the text of everyone's private notes. Same function as 0016 plus
-- the one condition.
CREATE OR REPLACE FUNCTION lease_ai_jobs(
  p_worker_id            uuid,
  p_service_principal_id uuid,
  p_capabilities         text[],
  p_max_jobs             integer,
  p_lease_seconds        integer
) RETURNS TABLE (
  id uuid,
  job_type text,
  payload jsonb,
  lease_until timestamptz,
  attempts integer
)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_org uuid;
  v_ceiling text;
  v_registered jsonb;
  v_allowed text[];
  v_capabilities text[];
  v_spaces uuid[];
BEGIN
  SELECT w.organization_id, w.sensitivity_ceiling, w.capabilities
    INTO v_org, v_ceiling, v_registered
  FROM compute_workers w
  WHERE w.id = p_worker_id
    AND w.service_principal_id = p_service_principal_id
    AND w.revoked_at IS NULL;

  IF v_org IS NULL THEN
    RETURN;
  END IF;

  -- What it registered with, intersected with what it is asking for now.
  SELECT array_agg(c) INTO v_capabilities
  FROM unnest(p_capabilities) AS c
  WHERE v_registered ? c;

  IF v_capabilities IS NULL OR array_length(v_capabilities, 1) IS NULL THEN
    RETURN;
  END IF;

  -- Only the spaces it holds a write grant on. Also false once the principal is revoked.
  SELECT array_agg(s.id) INTO v_spaces
  FROM spaces s
  WHERE s.organization_id = v_org
    AND has_space_permission_sp(p_service_principal_id, s.id, 'write');

  IF v_spaces IS NULL THEN
    RETURN;
  END IF;

  v_allowed := (ARRAY['public','internal','confidential','secret'])
                 [1:array_position(ARRAY['public','internal','confidential','secret'], v_ceiling)];

  RETURN QUERY
  WITH claimable AS (
    SELECT j.id FROM ai_jobs j
    WHERE j.organization_id = v_org
      AND j.space_id = ANY(v_spaces)
      AND j.required_capability = ANY(v_capabilities)
      AND j.sensitivity = ANY(v_allowed)
      AND j.run_after <= now()
      AND (j.status = 'pending' OR (j.status = 'leased' AND j.lease_until < now()))
    ORDER BY j.priority DESC, j.run_after
    FOR UPDATE SKIP LOCKED
    LIMIT p_max_jobs
  )
  UPDATE ai_jobs j
  SET status = 'leased',
      leased_by_worker = p_worker_id,
      leased_at = now(),
      lease_until = now() + make_interval(secs => p_lease_seconds::double precision),
      attempts = j.attempts + 1,
      updated_at = now()
  FROM claimable c
  WHERE j.id = c.id
  RETURNING j.id, j.job_type, j.payload, j.lease_until, j.attempts;
END;
$$;

-- The rest of a job's life asks the same thing as leasing it: a principal that is still live, still
-- holding a write grant on the job's space, on a worker that is not revoked. Revoking any of the
-- three used to stop the next lease and not the job in hand. When a lease counts as current is
-- unchanged (0024): a completion must be inside it, and a failure may still be looked up after.
CREATE OR REPLACE FUNCTION hold_job_lease(
  p_job_id               uuid,
  p_service_principal_id uuid,
  p_attempt              integer
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  PERFORM 1
    FROM ai_jobs j
    JOIN compute_workers w ON w.id = j.leased_by_worker
   WHERE j.id = p_job_id
     AND j.status = 'leased'
     AND j.lease_until > now()
     AND j.attempts = p_attempt
     AND w.service_principal_id = p_service_principal_id
     AND w.revoked_at IS NULL
     AND has_space_permission_sp(p_service_principal_id, j.space_id, 'write')
     FOR SHARE OF j;
  RETURN FOUND;
END;
$$;

CREATE OR REPLACE FUNCTION resolve_leased_job(
  p_job_id               uuid,
  p_service_principal_id uuid,
  p_require_unexpired    boolean
) RETURNS TABLE (
  id uuid,
  organization_id uuid,
  space_id uuid,
  job_type text,
  payload jsonb,
  attempts integer,
  leased_by_worker uuid
)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT j.id, j.organization_id, j.space_id, j.job_type, j.payload, j.attempts,
         j.leased_by_worker
  FROM ai_jobs j
  JOIN compute_workers w ON w.id = j.leased_by_worker
  WHERE j.id = p_job_id
    AND j.status = 'leased'
    AND w.service_principal_id = p_service_principal_id
    AND w.revoked_at IS NULL
    AND has_space_permission_sp(p_service_principal_id, j.space_id, 'write')
    AND (NOT p_require_unexpired OR j.lease_until > now());
$$;

-- Took the job's id and nothing else, and trusted its caller to have asked hold_job_lease first.
-- It asks by itself now, so it needs to be told who is finishing and which attempt.
DROP FUNCTION finish_ai_job(uuid, boolean, boolean, text, text, text, text, integer, jsonb);
CREATE FUNCTION finish_ai_job(
  p_job_id        uuid,
  p_service_principal_id uuid,
  p_attempt       integer,
  p_succeeded     boolean,
  p_retryable     boolean,
  p_error_code    text,
  p_error_message text,
  p_model_id      text,
  p_prompt_version text,
  p_duration_ms   integer,
  p_result        jsonb
) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_org uuid;
  v_attempt integer;
  v_worker uuid;
BEGIN
  IF NOT hold_job_lease(p_job_id, p_service_principal_id, p_attempt) THEN
    RAISE EXCEPTION 'This job is no longer leased to this worker.' USING ERRCODE = 'RB409';
  END IF;

  SELECT organization_id, attempts, leased_by_worker INTO v_org, v_attempt, v_worker
  FROM ai_jobs WHERE id = p_job_id;

  IF v_org IS NULL THEN
    RETURN;
  END IF;

  IF p_succeeded THEN
    UPDATE ai_jobs
    SET status = 'succeeded', completed_at = now(), updated_at = now(),
        lease_until = NULL, last_error = NULL
    WHERE id = p_job_id;
  ELSE
    UPDATE ai_jobs
    SET status = CASE WHEN p_retryable AND attempts < max_attempts THEN 'pending' ELSE 'dead' END,
        last_error = left(p_error_message, 2000),
        lease_until = NULL,
        run_after = now() + make_interval(
          secs => least(300, power(2, attempts))::double precision),
        updated_at = now()
    WHERE id = p_job_id;
  END IF;

  INSERT INTO ai_job_attempts (ai_job_id, organization_id, attempt, worker_id, model_id,
                               prompt_version, outcome, error_code, error_message,
                               duration_ms, result)
  VALUES (p_job_id, v_org, v_attempt, v_worker, p_model_id, p_prompt_version,
          CASE WHEN p_succeeded THEN 'succeeded' ELSE 'failed' END,
          p_error_code, p_error_message, p_duration_ms, p_result)
  ON CONFLICT (ai_job_id, attempt) DO NOTHING;
END;
$$;
REVOKE EXECUTE ON FUNCTION finish_ai_job(uuid, uuid, integer, boolean, boolean, text, text, text,
                                         text, integer, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION finish_ai_job(uuid, uuid, integer, boolean, boolean, text, text, text,
                                        text, integer, jsonb) TO robbie_app;

-- The definers this file does not replace, with pg_temp last like the rest.
ALTER FUNCTION resolve_service_principal(text) SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION register_compute_worker(uuid, text, jsonb, text, text)
  SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION worker_heartbeat(uuid, uuid) SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION touch_device_token(uuid) SET search_path = pg_catalog, public, pg_temp;

-- ---------------------------------------------------------------------------
-- 6. Bootstrap resolvers refuse a disabled account
-- ---------------------------------------------------------------------------
-- These run on every request and nothing caches their answer, so disabling somebody takes
-- effect on their next request whatever credential they hold.

CREATE OR REPLACE FUNCTION resolve_auth_identity(p_issuer text, p_subject text)
RETURNS TABLE (user_id uuid, display_name text, email text)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT u.id, u.display_name, u.email::text
  FROM auth_identities ai
  JOIN users u ON u.id = ai.user_id
  WHERE ai.issuer = p_issuer
    AND ai.subject = p_subject
    AND u.deleted_at IS NULL AND u.disabled_at IS NULL;
$$;

CREATE OR REPLACE FUNCTION list_user_organizations(p_user_id uuid)
RETURNS TABLE (
  id uuid,
  slug text,
  name text,
  kind text,
  role text,
  created_at timestamptz
)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT o.id, o.slug, o.name, o.kind, om.role, o.created_at
  FROM organizations o
  JOIN organization_memberships om ON om.organization_id = o.id
  JOIN users u ON u.id = om.user_id AND u.deleted_at IS NULL AND u.disabled_at IS NULL
  WHERE om.user_id = p_user_id
    AND (app_current_user_id() IS NULL OR app_current_user_id() = p_user_id)
    AND o.deleted_at IS NULL
  ORDER BY o.created_at;
$$;

CREATE OR REPLACE FUNCTION resolve_user_device(p_user_id uuid, p_device_id uuid)
RETURNS TABLE (id uuid, name text, platform text)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT d.id, d.name, d.platform
  FROM devices d
  JOIN users u ON u.id = d.user_id AND u.deleted_at IS NULL AND u.disabled_at IS NULL
  WHERE d.id = p_device_id
    AND d.user_id = p_user_id
    AND (app_current_user_id() IS NULL OR app_current_user_id() = p_user_id)
    AND d.revoked_at IS NULL;
$$;

CREATE OR REPLACE FUNCTION enroll_device(
  p_code_hash      text,
  p_name           text,
  p_platform       text,
  p_public_key     text,
  p_key_algorithm  text
) RETURNS TABLE (device_id uuid, user_id uuid, organization_id uuid)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_enrollment device_enrollments%ROWTYPE;
  v_device_id  uuid;
  v_user_id    uuid;
BEGIN
  -- The account first, then the code: the same order as disabling and resetting an account, so
  -- the two cannot deadlock and a code cannot be redeemed by an account being closed.
  SELECT u.id INTO v_user_id
    FROM users u
   WHERE u.id = (SELECT e.user_id FROM device_enrollments e WHERE e.code_hash = p_code_hash)
     AND u.deleted_at IS NULL AND u.disabled_at IS NULL
     FOR NO KEY UPDATE;
  IF v_user_id IS NULL THEN
    RETURN;
  END IF;

  UPDATE device_enrollments e
     SET consumed_at = now()
   WHERE e.code_hash = p_code_hash
     AND e.consumed_at IS NULL
     AND e.expires_at > now()
     AND EXISTS (SELECT 1 FROM organization_memberships om
                  WHERE om.user_id = e.user_id AND om.organization_id = e.organization_id)
  RETURNING e.* INTO v_enrollment;

  IF v_enrollment.id IS NULL THEN
    RETURN;
  END IF;

  INSERT INTO devices (user_id, name, platform, public_key, key_algorithm, enrolled_at,
                       last_seen_at)
  VALUES (v_enrollment.user_id, p_name, p_platform, p_public_key, p_key_algorithm, now(), now())
  RETURNING id INTO v_device_id;

  UPDATE device_enrollments SET device_id = v_device_id WHERE id = v_enrollment.id;

  RETURN QUERY SELECT v_device_id, v_enrollment.user_id, v_enrollment.organization_id;
END;
$$;

CREATE OR REPLACE FUNCTION issue_device_challenge(
  p_device_id   uuid,
  p_nonce_hash  text,
  p_ttl_seconds integer
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ok boolean;
BEGIN
  SELECT true INTO v_ok
  FROM devices d
  JOIN users u ON u.id = d.user_id AND u.deleted_at IS NULL AND u.disabled_at IS NULL
  WHERE d.id = p_device_id AND d.revoked_at IS NULL AND d.public_key IS NOT NULL;

  IF v_ok IS NOT TRUE THEN
    RETURN false;
  END IF;

  -- Housekeeping on the way past (0020).
  DELETE FROM device_challenges WHERE expires_at < now() - interval '1 hour';

  INSERT INTO device_challenges (device_id, nonce_hash, expires_at)
  VALUES (p_device_id, p_nonce_hash, now() + make_interval(secs => p_ttl_seconds));

  RETURN true;
END;
$$;

CREATE OR REPLACE FUNCTION redeem_device_challenge(
  p_device_id   uuid,
  p_nonce_hash  text
) RETURNS TABLE (user_id uuid, public_key text, key_algorithm text)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_challenge_id uuid;
BEGIN
  UPDATE device_challenges c
     SET consumed_at = now()
   WHERE c.device_id = p_device_id
     AND c.nonce_hash = p_nonce_hash
     AND c.consumed_at IS NULL
     AND c.expires_at > now()
  RETURNING c.id INTO v_challenge_id;

  IF v_challenge_id IS NULL THEN
    RETURN;
  END IF;

  RETURN QUERY
    SELECT d.user_id, d.public_key, d.key_algorithm
    FROM devices d
    JOIN users u ON u.id = d.user_id AND u.deleted_at IS NULL AND u.disabled_at IS NULL
    WHERE d.id = p_device_id AND d.revoked_at IS NULL AND d.public_key IS NOT NULL;
END;
$$;

CREATE OR REPLACE FUNCTION resolve_device_session(p_device_id uuid)
RETURNS TABLE (user_id uuid, issuer text, subject text, organization_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT u.id, ai.issuer, ai.subject,
         (SELECT e.organization_id FROM device_enrollments e
           WHERE e.device_id = d.id ORDER BY e.created_at DESC LIMIT 1)
  FROM devices d
  JOIN users u ON u.id = d.user_id AND u.deleted_at IS NULL AND u.disabled_at IS NULL
  JOIN auth_identities ai ON ai.user_id = u.id
  WHERE d.id = p_device_id
    AND d.revoked_at IS NULL
  ORDER BY ai.created_at
  LIMIT 1;
$$;

-- Written for whoever could read a space at the time; an account that is disabled gets none.
-- brain-api calls this from a transaction with no user, once a job has finished. A request made
-- as somebody may only notify that person, and the space has to be the organization's.
CREATE OR REPLACE FUNCTION notify_user(
  p_organization_id   uuid,
  p_space_id          uuid,
  p_user_id           uuid,
  p_kind              text,
  p_priority          text,
  p_title             text,
  p_body              text,
  p_subject_type      text,
  p_subject_id        uuid,
  p_dedupe_key        text,
  p_interrupt         boolean,
  p_interrupt_reason  text
) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_id uuid;
BEGIN
  IF app_current_user_id() IS NOT NULL AND app_current_user_id() <> p_user_id THEN
    RETURN NULL;
  END IF;

  PERFORM 1 FROM organization_memberships om
   JOIN users u ON u.id = om.user_id AND u.deleted_at IS NULL AND u.disabled_at IS NULL
   WHERE om.organization_id = p_organization_id AND om.user_id = p_user_id;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  IF p_space_id IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM spaces s
                      WHERE s.id = p_space_id AND s.organization_id = p_organization_id
                        AND app_user_space_level(p_user_id, s.id) > 0) THEN
    RETURN NULL;
  END IF;

  INSERT INTO notifications (organization_id, space_id, user_id, kind, priority, title, body,
                             subject_type, subject_id, dedupe_key, interrupt, interrupt_reason)
  VALUES (p_organization_id, p_space_id, p_user_id, p_kind, p_priority, p_title, p_body,
          p_subject_type, p_subject_id, p_dedupe_key, p_interrupt, p_interrupt_reason)
  ON CONFLICT (user_id, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING
  RETURNING id INTO v_id;

  RETURN v_id;
END;
$$;

CREATE OR REPLACE FUNCTION attention_state(p_user_id uuid)
RETURNS TABLE (
  quiet_from                  time,
  quiet_to                    time,
  time_zone                   text,
  max_interruptions_per_hour  integer,
  min_priority                text,
  urgent_overrides_quiet      boolean,
  interruptions_last_hour     integer
)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT
    p.quiet_from,
    p.quiet_to,
    COALESCE(p.time_zone, 'UTC'),
    COALESCE(p.max_interruptions_per_hour, 4),
    COALESCE(p.min_priority, 'normal'),
    COALESCE(p.urgent_overrides_quiet, true),
    (SELECT count(*)::integer FROM notifications n
      WHERE n.user_id = p_user_id
        AND n.interrupt
        AND n.created_at > now() - interval '1 hour')
  FROM (SELECT p_user_id AS user_id) AS me
  LEFT JOIN attention_preferences p ON p.user_id = me.user_id
  WHERE (app_current_user_id() IS NULL OR app_current_user_id() = p_user_id);
$$;

-- As in 0018. The guard is list_user_spaces', which answers for nobody but the caller; it is
-- repeated because this one reads content tables on the way.
CREATE OR REPLACE FUNCTION resolve_object_space(
  p_user_id         uuid,
  p_organization_id uuid,
  p_object_type     text,
  p_object_id       uuid
) RETURNS TABLE (space_id uuid)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF NOT (app_current_user_id() IS NULL OR app_current_user_id() = p_user_id) THEN
    RETURN;
  END IF;

  -- An explicit CASE per type rather than dynamic SQL over a caller-supplied table name:
  -- this function is SECURITY DEFINER, and a table name interpolated into a query here would
  -- be a privilege-escalation primitive.
  RETURN QUERY
  SELECT s.space_id
  FROM (
    SELECT m.space_id, m.organization_id FROM missions m
      WHERE p_object_type = 'mission' AND m.id = p_object_id AND m.deleted_at IS NULL
    UNION ALL
    SELECT c.space_id, c.organization_id FROM claims c
      WHERE p_object_type = 'claim' AND c.id = p_object_id AND c.deleted_at IS NULL
    UNION ALL
    SELECT o.space_id, o.organization_id FROM open_loops o
      WHERE p_object_type = 'open_loop' AND o.id = p_object_id AND o.deleted_at IS NULL
    UNION ALL
    SELECT x.space_id, x.organization_id FROM claim_contradictions x
      WHERE p_object_type = 'contradiction' AND x.id = p_object_id
    UNION ALL
    SELECT d.space_id, d.organization_id FROM decisions d
      WHERE p_object_type = 'decision' AND d.id = p_object_id AND d.deleted_at IS NULL
    UNION ALL
    SELECT u.space_id, u.organization_id FROM upload_sessions u
      WHERE p_object_type = 'upload_session' AND u.id = p_object_id
    UNION ALL
    SELECT e.space_id, e.organization_id FROM evidence e
      WHERE p_object_type = 'evidence' AND e.id = p_object_id AND e.deleted_at IS NULL
  ) s
  WHERE s.organization_id = p_organization_id
    -- The caller must already be able to reach the space. Without this the function would
    -- report the location of any object in the installation.
    AND s.space_id IN (SELECT id FROM list_user_spaces(p_user_id, p_organization_id));
END;
$$;

-- What a change stream may still carry: the spaces of its scope its holder can read now, or NULL
-- when the credential that opened it no longer signs anybody in. Asked before each delivery,
-- because a socket outlives the request that was authorized to open it.
CREATE FUNCTION realtime_scope(
  p_user_id          uuid,
  p_organization_id  uuid,
  p_space_ids        uuid[],
  p_session_id       uuid,
  p_device_id        uuid
) RETURNS uuid[]
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT CASE
    WHEN NOT (app_current_user_id() IS NULL OR app_current_user_id() = p_user_id) THEN NULL
    WHEN NOT EXISTS (
      SELECT 1 FROM users u
      JOIN organization_memberships om ON om.user_id = u.id
      JOIN organizations o ON o.id = om.organization_id AND o.deleted_at IS NULL
       WHERE u.id = p_user_id AND om.organization_id = p_organization_id
         AND u.deleted_at IS NULL AND u.disabled_at IS NULL)
    THEN NULL
    -- The same three conditions as resolve_local_session. A stream does not count as use, or a
    -- tab left open would keep its session alive for as long as the machine is on.
    WHEN p_session_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM local_sessions ls
       WHERE ls.id = p_session_id AND ls.user_id = p_user_id
         AND ls.revoked_at IS NULL AND ls.expires_at > now()
         AND ls.last_seen_at + make_interval(secs => ls.idle_seconds) > now())
    THEN NULL
    WHEN p_device_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM devices d
       WHERE d.id = p_device_id AND d.user_id = p_user_id AND d.revoked_at IS NULL)
    THEN NULL
    ELSE COALESCE(
      (SELECT array_agg(s.id) FROM unnest(p_space_ids) AS wanted(id)
         JOIN spaces s ON s.id = wanted.id AND s.organization_id = p_organization_id
        WHERE app_user_space_level(p_user_id, s.id) > 0),
      ARRAY[]::uuid[])
  END;
$$;

-- ---------------------------------------------------------------------------
-- 7. Policies that only asked which organization
-- ---------------------------------------------------------------------------

-- A notification's title describes the thing it is about, so losing the space has to lose the
-- notification as well.
DROP POLICY notifications_read ON notifications;
CREATE POLICY notifications_read ON notifications FOR SELECT USING (
  user_id = app_current_user_id() AND organization_id = app_current_organization_id()
  AND (space_id IS NULL OR has_space_permission(app_current_user_id(), space_id, 'read'))
);
DROP POLICY notifications_update ON notifications;
CREATE POLICY notifications_update ON notifications FOR UPDATE
  USING (
    user_id = app_current_user_id() AND organization_id = app_current_organization_id()
    AND (space_id IS NULL OR has_space_permission(app_current_user_id(), space_id, 'read'))
  )
  WITH CHECK (user_id = app_current_user_id()
              AND organization_id = app_current_organization_id());

-- An entry with no space was readable by the whole organization. It is now for the person who
-- acted, the person acted upon, and, for acts on people and the organization itself, its
-- administrators. By action and not by resource: a deleted space leaves its entries with a NULL
-- space_id, and "who was added to it" is about a person too without being administration.
CREATE FUNCTION app_is_organization_admin() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1 FROM organization_memberships om
    JOIN users u ON u.id = om.user_id AND u.deleted_at IS NULL AND u.disabled_at IS NULL
     WHERE om.organization_id = app_current_organization_id()
       AND om.user_id = app_current_user_id()
       AND om.role IN ('owner', 'admin'));
$$;

DROP POLICY audit_read ON audit_entries;
CREATE POLICY audit_read ON audit_entries FOR SELECT USING (
  organization_id = app_current_organization_id()
  AND CASE
    WHEN space_id IS NOT NULL THEN has_space_permission(app_current_user_id(), space_id, 'read')
    ELSE (actor_type = 'user' AND actor_id = app_current_user_id())
      OR (resource_type = 'user' AND resource_id = app_current_user_id())
      OR (action IN ('person.create', 'person.rename', 'person.role', 'person.disable',
                     'person.enable', 'person.setup_code', 'account.password_set',
                     'account.password_change')
          AND app_is_organization_admin())
  END
);
-- The trail is only worth reading if an entry about a space comes from somebody who could reach
-- it, and says who that was. Entries without a space are written by the definers below and by
-- nothing else.
DROP POLICY audit_insert ON audit_entries;
CREATE POLICY audit_insert ON audit_entries FOR INSERT TO robbie_app WITH CHECK (
  organization_id = app_current_organization_id()
  AND app_can_access_space(space_id, 'read')
  AND ((actor_type = 'user' AND actor_id = app_current_user_id())
    OR (actor_type = 'service_principal' AND actor_id = app_current_service_principal_id()))
);
DROP POLICY audit_worker_insert ON audit_entries;
CREATE POLICY audit_worker_insert ON audit_entries FOR INSERT TO robbie_worker
  WITH CHECK (app_worker_in_job_scope(organization_id, space_id)
              AND actor_type = 'system' AND actor_id IS NULL);

DROP POLICY outbox_tenant_read ON outbox_jobs;
CREATE POLICY outbox_tenant_read ON outbox_jobs FOR SELECT TO robbie_app USING (
  organization_id = app_current_organization_id()
  AND app_can_access_space(space_id, 'read')
);

-- aggregate_versions had no space at all. Its owner is the space of the events that moved it.
-- The default covers a writer that names no space; it is the one the transaction asked for.
ALTER TABLE aggregate_versions
  ADD COLUMN space_id uuid REFERENCES spaces(id) ON DELETE CASCADE
    DEFAULT ((app_current_space_ids())[1]);
UPDATE aggregate_versions av SET space_id = e.space_id
  FROM (SELECT DISTINCT ON (aggregate_type, aggregate_id) aggregate_type, aggregate_id, space_id
          FROM events ORDER BY aggregate_type, aggregate_id, sequence) e
 WHERE e.aggregate_type = av.aggregate_type AND e.aggregate_id = av.aggregate_id;
DROP POLICY aggregate_versions_all ON aggregate_versions;
CREATE POLICY aggregate_versions_read ON aggregate_versions FOR SELECT TO robbie_app USING (
  organization_id = app_current_organization_id() AND app_can_access_space(space_id, 'read')
);
CREATE POLICY aggregate_versions_insert ON aggregate_versions FOR INSERT TO robbie_app
  WITH CHECK (
    organization_id = app_current_organization_id() AND app_can_access_space(space_id, 'write')
  );
CREATE POLICY aggregate_versions_update ON aggregate_versions FOR UPDATE TO robbie_app
  USING (
    organization_id = app_current_organization_id() AND app_can_access_space(space_id, 'write')
  )
  WITH CHECK (
    organization_id = app_current_organization_id() AND app_can_access_space(space_id, 'write')
  );
CREATE POLICY aggregate_versions_worker_read ON aggregate_versions FOR SELECT TO robbie_worker
  USING (app_worker_in_job_scope(organization_id, space_id));

-- One client_command_id per organization meant a second person using an id already taken in a
-- space they cannot see got a unique violation: an error about a row they may not know exists.
ALTER TABLE idempotency_keys DROP CONSTRAINT idempotency_keys_pkey;
ALTER TABLE idempotency_keys ADD PRIMARY KEY (organization_id, space_id, client_command_id);

-- The same for stored objects, with a worse symptom. The key was the content hash alone, so the
-- second person to store the same recording got no row: their upload was accepted and then
-- could be neither played nor transcribed, which both broke it and told them that somebody
-- else already had those bytes. One row per space now; the bytes on disk stay shared, which
-- nobody can observe. evidence_versions referenced the hash, which is no longer unique; the
-- trigger asks the stricter question instead, whether the evidence's own space has the object.
ALTER TABLE evidence_versions DROP CONSTRAINT evidence_versions_content_hash_fkey;
ALTER TABLE objects DROP CONSTRAINT objects_pkey;
ALTER TABLE objects ADD PRIMARY KEY (space_id, content_hash);

CREATE FUNCTION evidence_versions_object_exists() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  -- Reads as the writer, like claim_entities_integrity: an invisible object is a missing one.
  IF NEW.content_hash IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM evidence e
    JOIN objects o ON o.space_id = e.space_id AND o.content_hash = NEW.content_hash
     WHERE e.id = NEW.evidence_id) THEN
    RAISE EXCEPTION 'evidence_versions: the stored object is not in the evidence''s space'
      USING ERRCODE = 'foreign_key_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER evidence_versions_object_exists
  BEFORE INSERT OR UPDATE OF content_hash, evidence_id ON evidence_versions
  FOR EACH ROW EXECUTE FUNCTION evidence_versions_object_exists();

-- A context pack is filed under one space and may draw on several. Reading it needed only the
-- one it was filed under, so a pack compiled from a shared space and a private one could be read
-- in full by the other members of the shared space.
CREATE FUNCTION app_can_read_every_space(p_space_ids uuid[]) RETURNS boolean
LANGUAGE sql STABLE
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT NOT EXISTS (
    SELECT 1 FROM unnest(p_space_ids) AS s(id)
     WHERE NOT (
       (app_current_user_id() IS NOT NULL
        AND has_space_permission(app_current_user_id(), s.id, 'read'))
       OR (app_current_service_principal_id() IS NOT NULL
           AND has_space_permission_sp(app_current_service_principal_id(), s.id, 'read'))));
$$;

DROP POLICY context_requests_read ON context_requests;
CREATE POLICY context_requests_read ON context_requests FOR SELECT USING (
  organization_id = app_current_organization_id()
  AND app_can_access_space(space_id, 'read')
  AND app_can_read_every_space(requested_space_ids)
);
-- The request row is itself filtered, so asking whether it is visible asks the whole question.
DROP POLICY context_compilations_read ON context_compilations;
CREATE POLICY context_compilations_read ON context_compilations FOR SELECT USING (
  organization_id = app_current_organization_id()
  AND app_can_access_space(space_id, 'read')
  AND EXISTS (SELECT 1 FROM context_requests r WHERE r.id = context_compilations.request_id)
);
DROP POLICY context_items_read ON context_items;
CREATE POLICY context_items_read ON context_items FOR SELECT USING (
  organization_id = app_current_organization_id()
  AND app_can_access_space(space_id, 'read')
  AND EXISTS (SELECT 1 FROM context_compilations c WHERE c.id = context_items.compilation_id)
);

-- Linking an identity to a person is how somebody becomes that person. Nothing in the API writes
-- here, and now nothing in the API can.
DROP POLICY auth_identities_self ON auth_identities;
CREATE POLICY auth_identities_self ON auth_identities FOR SELECT
  USING (user_id = app_current_user_id());

-- 0005 meant these two to show the other members of the organization. Both read
-- organization_memberships from inside its own policy, so every direct query of either table by
-- the API's role failed with "infinite recursion" and nothing had ever used one. One's own rows
-- are all the API needs; other people come from the functions of section 8, which decide how much
-- of them to show and to whom.
DROP POLICY users_self_and_co_members ON users;
CREATE POLICY users_self ON users FOR SELECT USING (id = app_current_user_id());
DROP POLICY org_memberships_visible ON organization_memberships;
CREATE POLICY org_memberships_own ON organization_memberships FOR SELECT USING (
  organization_id = app_current_organization_id() AND user_id = app_current_user_id()
);

-- ---------------------------------------------------------------------------
-- 8a. Internal helpers. Granted to nobody: they run inside the functions of 8b and from the
--     migrator's command line.
-- ---------------------------------------------------------------------------

CREATE FUNCTION app_organization_role_rank(p_role text) RETURNS integer
LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT CASE p_role WHEN 'owner' THEN 4 WHEN 'admin' THEN 3 WHEN 'member' THEN 2
                     WHEN 'guest' THEN 1 ELSE 0 END;
$$;

-- The caller's role in the current organization, or a refusal.
CREATE FUNCTION app_require_member() RETURNS text
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_role text;
BEGIN
  SELECT om.role INTO v_role
    FROM organization_memberships om
    JOIN users u ON u.id = om.user_id AND u.deleted_at IS NULL AND u.disabled_at IS NULL
    JOIN organizations o ON o.id = om.organization_id AND o.deleted_at IS NULL
   WHERE om.organization_id = app_current_organization_id()
     AND om.user_id = app_current_user_id();
  IF v_role IS NULL THEN
    RAISE EXCEPTION 'You are not a member of this organization.' USING ERRCODE = 'RB403';
  END IF;
  RETURN v_role;
END;
$$;

-- As above for an administrator, holding the organization's row. Every administrative act takes
-- this lock first and reads the caller's role after it, so two of them never interleave: an
-- admin being demoted cannot finish an act that started while they still were one, and two
-- people cannot each demote the other as "the other administrator".
CREATE FUNCTION app_require_admin() RETURNS text
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_role text;
BEGIN
  PERFORM 1 FROM organizations o
   WHERE o.id = app_current_organization_id() FOR NO KEY UPDATE;
  v_role := app_require_member();
  IF v_role NOT IN ('owner', 'admin') THEN
    RAISE EXCEPTION 'Only an owner or admin of the organization can do this.'
      USING ERRCODE = 'RB403';
  END IF;
  RETURN v_role;
END;
$$;

-- An administrator and the person they are about to act on.
--
-- An account is one row for the whole installation, so whoever can disable it or reset its
-- password does so in every organization it belongs to. An administrator of one organization
-- must not reach into another that way.
CREATE FUNCTION app_require_authority_over(p_user_id uuid) RETURNS text
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_actor  text := app_require_admin();
  v_target text;
BEGIN
  SELECT om.role INTO v_target
    FROM organization_memberships om
    JOIN users u ON u.id = om.user_id AND u.deleted_at IS NULL
   WHERE om.organization_id = app_current_organization_id() AND om.user_id = p_user_id;
  IF v_target IS NULL THEN
    RAISE EXCEPTION 'No such person in this organization.' USING ERRCODE = 'RB404';
  END IF;
  IF app_organization_role_rank(v_target) > app_organization_role_rank(v_actor) THEN
    RAISE EXCEPTION 'You cannot administer someone whose role is above your own.'
      USING ERRCODE = 'RB403';
  END IF;
  IF EXISTS (SELECT 1 FROM organization_memberships om
              WHERE om.user_id = p_user_id
                AND om.organization_id <> app_current_organization_id()) THEN
    RAISE EXCEPTION 'This account cannot be administered from this organization.'
      USING ERRCODE = 'RB403';
  END IF;
  RETURN v_actor;
END;
$$;

CREATE FUNCTION app_audit(
  p_organization_id uuid, p_space_id uuid, p_actor_id uuid, p_action text,
  p_resource_type text, p_resource_id uuid, p_detail jsonb
) RETURNS void
LANGUAGE sql
SET search_path = pg_catalog, public, pg_temp
AS $$
  -- Roles and ids only. Never a space's name: `detail` is what an administrator reads.
  INSERT INTO audit_entries (organization_id, space_id, actor_type, actor_id, action,
                             resource_type, resource_id, outcome, detail)
  VALUES (p_organization_id, p_space_id,
          CASE WHEN p_actor_id IS NULL THEN 'system' ELSE 'user' END, p_actor_id, p_action,
          p_resource_type, p_resource_id, 'allowed', p_detail);
$$;

-- A new space with its owner and the compute worker's grant. The slug always ends in random
-- characters: slugs are unique per organization, so "porto is taken" would tell somebody about a
-- space they cannot see.
CREATE FUNCTION app_new_space(
  p_organization_id uuid, p_owner_id uuid, p_name text, p_kind text
) RETURNS uuid
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_id   uuid;
  v_stem text;
BEGIN
  v_stem := btrim(left(regexp_replace(lower(p_name), '[^a-z0-9]+', '-', 'g'), 40), '-');
  INSERT INTO spaces (organization_id, slug, name, kind)
  VALUES (p_organization_id,
          CASE WHEN v_stem = '' THEN 'space' ELSE v_stem END
            || '-' || right(replace(gen_random_uuid()::text, '-', ''), 12),
          p_name, p_kind)
  RETURNING id INTO v_id;

  INSERT INTO space_memberships (space_id, user_id, role) VALUES (v_id, p_owner_id, 'owner');

  INSERT INTO grants (organization_id, space_id, subject_type, subject_id, permission,
                      granted_by, reason)
  SELECT p_organization_id, v_id, 'service_principal', sp.id, 'write', p_owner_id,
         'Compute worker (ADR 0026)'
    FROM service_principals sp
   WHERE sp.organization_id = p_organization_id
     AND sp.is_compute_worker AND sp.revoked_at IS NULL;
  RETURN v_id;
END;
$$;

-- Replaces whatever code the person had. The caller holds the account's row.
CREATE FUNCTION app_new_setup_code(
  p_user_id uuid, p_issued_by uuid, p_code_hash text, p_ttl_minutes integer
) RETURNS timestamptz
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_expires timestamptz;
BEGIN
  DELETE FROM local_setup_codes WHERE user_id = p_user_id;
  INSERT INTO local_setup_codes (user_id, issued_by, code_hash, expires_at)
  VALUES (p_user_id, p_issued_by, p_code_hash, now() + make_interval(mins => p_ttl_minutes))
  RETURNING expires_at INTO v_expires;
  RETURN v_expires;
END;
$$;

-- A person, complete: account, local identity, membership, personal space and setup code.
CREATE FUNCTION app_new_person(
  p_organization_id uuid, p_actor_id uuid, p_display_name text, p_username text, p_role text,
  p_code_hash text, p_ttl_minutes integer
) RETURNS TABLE (user_id uuid, expires_at timestamptz)
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_user_id uuid;
  v_expires timestamptz;
BEGIN
  BEGIN
    INSERT INTO users (display_name, username) VALUES (p_display_name, lower(p_username))
    RETURNING id INTO v_user_id;
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'That username is already taken.' USING ERRCODE = 'RB409';
  END;
  -- The subject is the account's id: a username can change hands, an id cannot.
  INSERT INTO auth_identities (user_id, issuer, subject)
  VALUES (v_user_id, 'urn:robbie:local', v_user_id::text);
  INSERT INTO organization_memberships (organization_id, user_id, role)
  VALUES (p_organization_id, v_user_id, p_role);
  PERFORM app_new_space(p_organization_id, v_user_id, 'Personal', 'personal');
  v_expires := app_new_setup_code(v_user_id, p_actor_id, p_code_hash, p_ttl_minutes);
  PERFORM app_audit(p_organization_id, NULL, p_actor_id, 'person.create', 'user', v_user_id,
                    jsonb_build_object('role', p_role));
  RETURN QUERY SELECT v_user_id, v_expires;
END;
$$;

-- The organization an account's own acts are filed under.
CREATE FUNCTION app_audit_own_account(p_user_id uuid, p_action text) RETURNS void
LANGUAGE sql
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT app_audit(om.organization_id, NULL, p_user_id, p_action, 'user', p_user_id, '{}'::jsonb)
    FROM organization_memberships om WHERE om.user_id = p_user_id;
$$;

-- A space the caller can see, locked, and owned by them when `p_as_owner`. A space they cannot
-- see and one that does not exist are the same refusal.
CREATE FUNCTION app_lock_space(p_space_id uuid, p_as_owner boolean) RETURNS text
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_kind text;
BEGIN
  PERFORM app_require_member();
  IF app_user_space_level(app_current_user_id(), p_space_id) = 0 THEN
    RAISE EXCEPTION 'No such space.' USING ERRCODE = 'RB404';
  END IF;
  SELECT s.kind INTO v_kind FROM spaces s
   WHERE s.id = p_space_id AND s.organization_id = app_current_organization_id()
     FOR NO KEY UPDATE;
  -- Asked again now that nobody else can change the membership.
  IF v_kind IS NULL OR app_user_space_level(app_current_user_id(), p_space_id) = 0 THEN
    RAISE EXCEPTION 'No such space.' USING ERRCODE = 'RB404';
  END IF;
  -- The membership itself, not the level: a grant can let somebody work in a space, and does not
  -- make them the one who decides who else does.
  IF p_as_owner AND NOT EXISTS (
    SELECT 1 FROM space_memberships sm
     WHERE sm.space_id = p_space_id AND sm.user_id = app_current_user_id()
       AND sm.role = 'owner') THEN
    RAISE EXCEPTION 'Only an owner of the space can do this.' USING ERRCODE = 'RB403';
  END IF;
  RETURN v_kind;
END;
$$;

-- Refuses to take `p_user_id` away as an owner if nobody else who can act owns the space.
CREATE FUNCTION app_require_another_owner(p_space_id uuid, p_user_id uuid) RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM space_memberships sm
              WHERE sm.space_id = p_space_id AND sm.user_id = p_user_id AND sm.role = 'owner')
     AND NOT app_space_has_owner(p_space_id, p_user_id) THEN
    RAISE EXCEPTION 'A space must keep an owner. Make someone else an owner first.'
      USING ERRCODE = 'RB409';
  END IF;
END;
$$;

CREATE FUNCTION app_end_space_access(p_space_id uuid, p_user_id uuid) RETURNS void
LANGUAGE sql
SET search_path = pg_catalog, public, pg_temp
AS $$
  DELETE FROM space_memberships WHERE space_id = p_space_id AND user_id = p_user_id;
  -- A grant left behind would keep the door open that this closes.
  UPDATE grants SET revoked_at = now()
   WHERE space_id = p_space_id AND subject_type = 'user' AND subject_id = p_user_id
     AND revoked_at IS NULL;
$$;

-- ---------------------------------------------------------------------------
-- 8b. What the API calls: signing in
-- ---------------------------------------------------------------------------

-- The only function that returns a password hash, and only for one exact username. It answers for
-- an account that could sign in; brain-api does the same work when there is no row.
CREATE FUNCTION local_login_lookup(p_username text)
RETURNS TABLE (user_id uuid, password_hash text)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT u.id, c.password_hash
    FROM users u JOIN local_credentials c ON c.user_id = u.id
   WHERE u.username = lower(p_username)
     AND u.deleted_at IS NULL AND u.disabled_at IS NULL;
$$;

-- Open a session for an account whose password was just verified. The verified hash comes back in
-- and must still be the current one: checking a password takes long enough for a reset or a
-- disable to land in between, and that session would otherwise survive it.
CREATE FUNCTION open_local_session(
  p_user_id uuid, p_verified_hash text, p_token_hash text,
  p_absolute_seconds integer, p_idle_seconds integer
) RETURNS TABLE (session_id uuid, expires_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
#variable_conflict use_column
BEGIN
  PERFORM 1 FROM users u
   WHERE u.id = p_user_id AND u.deleted_at IS NULL AND u.disabled_at IS NULL
     FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  PERFORM 1 FROM local_credentials c
   WHERE c.user_id = p_user_id AND c.password_hash = p_verified_hash;
  IF NOT FOUND THEN
    RETURN;
  END IF;

  -- Housekeeping on the way past, as issue_device_challenge does.
  DELETE FROM local_sessions ls
   WHERE ls.user_id = p_user_id AND (ls.expires_at < now() OR ls.revoked_at IS NOT NULL);

  RETURN QUERY
    INSERT INTO local_sessions (user_id, token_hash, idle_seconds, expires_at)
    VALUES (p_user_id, p_token_hash, p_idle_seconds,
            now() + make_interval(secs => p_absolute_seconds))
    RETURNING id, expires_at;
END;
$$;

-- Session token → person, on every request. Records use at most once a minute, or a busy page
-- would write this row constantly.
CREATE FUNCTION resolve_local_session(p_token_hash text)
RETURNS TABLE (user_id uuid, session_id uuid, issuer text, subject text)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_session record;
BEGIN
  SELECT ls.id, ls.user_id, ls.last_seen_at, ls.idle_seconds INTO v_session
    FROM local_sessions ls
    JOIN users u ON u.id = ls.user_id AND u.deleted_at IS NULL AND u.disabled_at IS NULL
   WHERE ls.token_hash = p_token_hash
     AND ls.revoked_at IS NULL
     AND ls.expires_at > now()
     AND ls.last_seen_at + make_interval(secs => ls.idle_seconds) > now();
  IF NOT FOUND THEN
    RETURN;
  END IF;

  IF v_session.last_seen_at
       < now() - make_interval(secs => LEAST(60, v_session.idle_seconds / 4.0)) THEN
    UPDATE local_sessions SET last_seen_at = now() WHERE id = v_session.id;
  END IF;

  RETURN QUERY SELECT v_session.user_id, v_session.id, 'urn:robbie:local'::text,
                      v_session.user_id::text;
END;
$$;

CREATE FUNCTION revoke_local_session(p_session_id uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  UPDATE local_sessions SET revoked_at = now()
   WHERE id = p_session_id AND user_id = app_current_user_id() AND revoked_at IS NULL;
  RETURN FOUND;
END;
$$;

-- Redeem a setup code: set the password, end everything that was signed in, and sign in.
--
-- Everything includes paired devices and codes to pair one. A reset is what somebody does when
-- they no longer trust who holds their account, and a phone paired by the wrong person would
-- otherwise keep working through it.
CREATE FUNCTION redeem_setup_code(
  p_code_hash text, p_password_hash text, p_token_hash text,
  p_absolute_seconds integer, p_idle_seconds integer
) RETURNS TABLE (user_id uuid, session_id uuid, expires_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_user_id uuid;
BEGIN
  -- Account first, code second: the order every other function takes them in.
  SELECT u.id INTO v_user_id FROM users u
   WHERE u.id = (SELECT c.user_id FROM local_setup_codes c WHERE c.code_hash = p_code_hash)
     AND u.deleted_at IS NULL AND u.disabled_at IS NULL
     FOR NO KEY UPDATE;
  IF v_user_id IS NULL THEN
    RETURN;
  END IF;

  -- The single use. Two requests racing on one code meet here, and one finds nothing.
  UPDATE local_setup_codes c SET consumed_at = now()
   WHERE c.code_hash = p_code_hash AND c.consumed_at IS NULL AND c.expires_at > now();
  IF NOT FOUND THEN
    RETURN;
  END IF;

  INSERT INTO local_credentials AS c (user_id, password_hash)
  VALUES (v_user_id, p_password_hash)
  ON CONFLICT (user_id) DO UPDATE SET password_hash = EXCLUDED.password_hash, updated_at = now();

  DELETE FROM local_sessions ls WHERE ls.user_id = v_user_id;
  UPDATE devices d SET revoked_at = now() WHERE d.user_id = v_user_id AND d.revoked_at IS NULL;
  DELETE FROM device_enrollments e WHERE e.user_id = v_user_id AND e.consumed_at IS NULL;

  PERFORM app_audit_own_account(v_user_id, 'account.password_set');

  RETURN QUERY
    INSERT INTO local_sessions (user_id, token_hash, idle_seconds, expires_at)
    VALUES (v_user_id, p_token_hash, p_idle_seconds,
            now() + make_interval(secs => p_absolute_seconds))
    RETURNING user_id, id, expires_at;
END;
$$;

-- The caller's own password, given the hash they just proved they know. Ends their other
-- sessions and any setup code; `p_keep_session` is the one they are using.
CREATE FUNCTION change_local_password(
  p_verified_hash text, p_new_hash text, p_keep_session uuid
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_user_id uuid := app_current_user_id();
BEGIN
  PERFORM 1 FROM users u
   WHERE u.id = v_user_id AND u.deleted_at IS NULL AND u.disabled_at IS NULL FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  UPDATE local_credentials SET password_hash = p_new_hash, updated_at = now()
   WHERE user_id = v_user_id AND password_hash = p_verified_hash;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  DELETE FROM local_sessions
   WHERE user_id = v_user_id AND id IS DISTINCT FROM p_keep_session;
  DELETE FROM local_setup_codes WHERE user_id = v_user_id;
  PERFORM app_audit_own_account(v_user_id, 'account.password_change');
  RETURN true;
END;
$$;

-- ---------------------------------------------------------------------------
-- 8c. What the API calls: administering people
-- ---------------------------------------------------------------------------
-- Nothing here returns, counts or names a space.

CREATE FUNCTION admin_list_people()
RETURNS TABLE (
  id uuid, display_name text, username text, role text, created_at timestamptz,
  disabled_at timestamptz, has_password boolean, setup_code_expires_at timestamptz
)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF app_require_member() NOT IN ('owner', 'admin') THEN
    RAISE EXCEPTION 'Only an owner or admin of the organization can do this.'
      USING ERRCODE = 'RB403';
  END IF;
  RETURN QUERY
    SELECT u.id, u.display_name, u.username, om.role, om.created_at, u.disabled_at,
           EXISTS (SELECT 1 FROM local_credentials c WHERE c.user_id = u.id),
           (SELECT max(c.expires_at) FROM local_setup_codes c
             WHERE c.user_id = u.id AND c.consumed_at IS NULL AND c.expires_at > now())
      FROM organization_memberships om
      JOIN users u ON u.id = om.user_id AND u.deleted_at IS NULL
     WHERE om.organization_id = app_current_organization_id()
     ORDER BY om.created_at, u.id;
END;
$$;

CREATE FUNCTION admin_create_person(
  p_display_name text, p_username text, p_role text, p_code_hash text, p_ttl_minutes integer
) RETURNS TABLE (user_id uuid, expires_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_actor text := app_require_admin();
BEGIN
  IF app_organization_role_rank(p_role) > app_organization_role_rank(v_actor) THEN
    RAISE EXCEPTION 'You cannot give a role above your own.' USING ERRCODE = 'RB403';
  END IF;
  RETURN QUERY SELECT * FROM app_new_person(
    app_current_organization_id(), app_current_user_id(), p_display_name, p_username, p_role,
    p_code_hash, p_ttl_minutes);
END;
$$;

CREATE FUNCTION admin_rename_person(p_user_id uuid, p_display_name text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  PERFORM app_require_authority_over(p_user_id);
  UPDATE users SET display_name = p_display_name, updated_at = now() WHERE id = p_user_id;
  PERFORM app_audit(app_current_organization_id(), NULL, app_current_user_id(),
                    'person.rename', 'user', p_user_id, '{}'::jsonb);
END;
$$;

CREATE FUNCTION admin_set_person_role(p_user_id uuid, p_role text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_actor text := app_require_authority_over(p_user_id);
  v_from  text;
BEGIN
  IF app_organization_role_rank(p_role) > app_organization_role_rank(v_actor) THEN
    RAISE EXCEPTION 'You cannot give a role above your own.' USING ERRCODE = 'RB403';
  END IF;
  SELECT role INTO v_from FROM organization_memberships
   WHERE organization_id = app_current_organization_id() AND user_id = p_user_id;
  IF v_from = p_role THEN
    RETURN;
  END IF;
  UPDATE organization_memberships SET role = p_role
   WHERE organization_id = app_current_organization_id() AND user_id = p_user_id;
  IF NOT app_organization_has_admin(app_current_organization_id()) THEN
    RAISE EXCEPTION 'An organization must keep an enabled owner or admin.'
      USING ERRCODE = 'RB409';
  END IF;
  PERFORM app_audit(app_current_organization_id(), NULL, app_current_user_id(),
                    'person.role', 'user', p_user_id,
                    jsonb_build_object('from', v_from, 'to', p_role));
END;
$$;

CREATE FUNCTION admin_set_person_disabled(p_user_id uuid, p_disabled boolean) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  PERFORM app_require_authority_over(p_user_id);
  IF p_user_id = app_current_user_id() THEN
    RAISE EXCEPTION 'You cannot disable or enable your own account.' USING ERRCODE = 'RB409';
  END IF;
  UPDATE users SET disabled_at = CASE WHEN p_disabled THEN now() END, updated_at = now()
   WHERE id = p_user_id AND (disabled_at IS NOT NULL) <> p_disabled;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  IF p_disabled THEN
    -- Not only refused while disabled: enabling the account again should not bring back a
    -- browser somebody left signed in.
    DELETE FROM local_sessions WHERE user_id = p_user_id;
    DELETE FROM local_setup_codes WHERE user_id = p_user_id;
    DELETE FROM device_enrollments WHERE user_id = p_user_id AND consumed_at IS NULL;
  END IF;
  PERFORM app_audit(app_current_organization_id(), NULL, app_current_user_id(),
                    CASE WHEN p_disabled THEN 'person.disable' ELSE 'person.enable' END,
                    'user', p_user_id, '{}'::jsonb);
END;
$$;

CREATE FUNCTION admin_issue_setup_code(
  p_user_id uuid, p_code_hash text, p_ttl_minutes integer
) RETURNS timestamptz
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_user    record;
  v_expires timestamptz;
BEGIN
  PERFORM app_require_authority_over(p_user_id);
  -- Changing your own password asks for the current one; this would be the way around that for
  -- whoever found an administrator's browser open.
  IF p_user_id = app_current_user_id() THEN
    RAISE EXCEPTION 'Change your own password instead.' USING ERRCODE = 'RB409';
  END IF;
  SELECT u.username, u.disabled_at INTO v_user FROM users u
   WHERE u.id = p_user_id FOR NO KEY UPDATE;
  IF v_user.username IS NULL THEN
    RAISE EXCEPTION 'This person does not have a local account.' USING ERRCODE = 'RB409';
  END IF;
  IF v_user.disabled_at IS NOT NULL THEN
    RAISE EXCEPTION 'Enable this account first.' USING ERRCODE = 'RB409';
  END IF;
  v_expires := app_new_setup_code(p_user_id, app_current_user_id(), p_code_hash, p_ttl_minutes);
  PERFORM app_audit(app_current_organization_id(), NULL, app_current_user_id(),
                    'person.setup_code', 'user', p_user_id, '{}'::jsonb);
  RETURN v_expires;
END;
$$;

-- ---------------------------------------------------------------------------
-- 8d. What the API calls: spaces and their members
-- ---------------------------------------------------------------------------

-- Whom one could invite. Guests are not shown the household.
CREATE FUNCTION list_people() RETURNS TABLE (id uuid, display_name text, username text)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF app_require_member() = 'guest' THEN
    RAISE EXCEPTION 'A guest cannot list the people of the organization.'
      USING ERRCODE = 'RB403';
  END IF;
  RETURN QUERY
    SELECT u.id, u.display_name, u.username
      FROM organization_memberships om
      JOIN users u ON u.id = om.user_id AND u.deleted_at IS NULL AND u.disabled_at IS NULL
     WHERE om.organization_id = app_current_organization_id()
     ORDER BY u.display_name, u.id;
END;
$$;

CREATE FUNCTION create_space(p_name text, p_kind text) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_id uuid;
BEGIN
  IF app_require_member() = 'guest' THEN
    RAISE EXCEPTION 'A guest cannot create a space.' USING ERRCODE = 'RB403';
  END IF;
  IF p_kind IS NULL OR p_kind NOT IN ('project', 'home') THEN
    RAISE EXCEPTION 'Only project and home spaces can be created.' USING ERRCODE = 'RB409';
  END IF;
  v_id := app_new_space(app_current_organization_id(), app_current_user_id(), p_name, p_kind);
  PERFORM app_audit(app_current_organization_id(), v_id, app_current_user_id(),
                    'space.create', 'space', v_id, jsonb_build_object('kind', p_kind));
  RETURN v_id;
END;
$$;

CREATE FUNCTION rename_space(p_space_id uuid, p_name text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  PERFORM app_lock_space(p_space_id, true);
  UPDATE spaces SET name = p_name, updated_at = now() WHERE id = p_space_id;
  PERFORM app_audit(app_current_organization_id(), p_space_id, app_current_user_id(),
                    'space.rename', 'space', p_space_id, '{}'::jsonb);
END;
$$;

CREATE FUNCTION list_space_members(p_space_id uuid)
RETURNS TABLE (id uuid, display_name text, username text, role text, created_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  PERFORM app_require_member();
  IF app_user_space_level(app_current_user_id(), p_space_id) = 0
     OR NOT EXISTS (SELECT 1 FROM spaces s WHERE s.id = p_space_id
                      AND s.organization_id = app_current_organization_id()) THEN
    RAISE EXCEPTION 'No such space.' USING ERRCODE = 'RB404';
  END IF;
  RETURN QUERY
    SELECT u.id, u.display_name, u.username, sm.role, sm.created_at
      FROM space_memberships sm
      JOIN users u ON u.id = sm.user_id AND u.deleted_at IS NULL
      JOIN organization_memberships om
        ON om.user_id = u.id AND om.organization_id = app_current_organization_id()
     WHERE sm.space_id = p_space_id
     ORDER BY sm.created_at, u.id;
END;
$$;

CREATE FUNCTION add_space_member(p_space_id uuid, p_user_id uuid, p_role text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF app_lock_space(p_space_id, true) = 'personal' THEN
    RAISE EXCEPTION 'A personal space has exactly one member. Create a shared space instead.'
      USING ERRCODE = 'RB409';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM organization_memberships om
    JOIN users u ON u.id = om.user_id AND u.deleted_at IS NULL AND u.disabled_at IS NULL
     WHERE om.organization_id = app_current_organization_id() AND om.user_id = p_user_id) THEN
    RAISE EXCEPTION 'No such person in this organization.' USING ERRCODE = 'RB404';
  END IF;
  INSERT INTO space_memberships (space_id, user_id, role) VALUES (p_space_id, p_user_id, p_role)
  ON CONFLICT (space_id, user_id) DO NOTHING;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'This person is already a member of the space.' USING ERRCODE = 'RB409';
  END IF;
  PERFORM app_audit(app_current_organization_id(), p_space_id, app_current_user_id(),
                    'space.member_add', 'user', p_user_id, jsonb_build_object('role', p_role));
END;
$$;

CREATE FUNCTION set_space_member_role(p_space_id uuid, p_user_id uuid, p_role text)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF app_lock_space(p_space_id, true) = 'personal' THEN
    RAISE EXCEPTION 'The member of a personal space is its owner.' USING ERRCODE = 'RB409';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM space_memberships
                  WHERE space_id = p_space_id AND user_id = p_user_id) THEN
    RAISE EXCEPTION 'This person is not a member of the space.' USING ERRCODE = 'RB404';
  END IF;
  IF p_role <> 'owner' THEN
    PERFORM app_require_another_owner(p_space_id, p_user_id);
  END IF;
  UPDATE space_memberships SET role = p_role
   WHERE space_id = p_space_id AND user_id = p_user_id;
  PERFORM app_audit(app_current_organization_id(), p_space_id, app_current_user_id(),
                    'space.member_role', 'user', p_user_id, jsonb_build_object('role', p_role));
END;
$$;

CREATE FUNCTION remove_space_member(p_space_id uuid, p_user_id uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF app_lock_space(p_space_id, true) = 'personal' THEN
    RAISE EXCEPTION 'A personal space has exactly one member.' USING ERRCODE = 'RB409';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM space_memberships
                  WHERE space_id = p_space_id AND user_id = p_user_id) THEN
    RAISE EXCEPTION 'This person is not a member of the space.' USING ERRCODE = 'RB404';
  END IF;
  PERFORM app_require_another_owner(p_space_id, p_user_id);
  PERFORM app_end_space_access(p_space_id, p_user_id);
  PERFORM app_audit(app_current_organization_id(), p_space_id, app_current_user_id(),
                    'space.member_remove', 'user', p_user_id, '{}'::jsonb);
END;
$$;

CREATE FUNCTION leave_space(p_space_id uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF app_lock_space(p_space_id, false) = 'personal' THEN
    RAISE EXCEPTION 'You cannot leave your personal space.' USING ERRCODE = 'RB409';
  END IF;
  PERFORM app_require_another_owner(p_space_id, app_current_user_id());
  PERFORM app_end_space_access(p_space_id, app_current_user_id());
  PERFORM app_audit(app_current_organization_id(), p_space_id, app_current_user_id(),
                    'space.leave', 'user', app_current_user_id(), '{}'::jsonb);
END;
$$;

-- ---------------------------------------------------------------------------
-- Execution rights: closed to everyone, then opened to the API one by one
-- ---------------------------------------------------------------------------

REVOKE EXECUTE ON FUNCTION app_organization_role_rank(text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION app_require_member() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION app_require_admin() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION app_require_authority_over(uuid) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION app_audit(uuid, uuid, uuid, text, text, uuid, jsonb) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION app_new_space(uuid, uuid, text, text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION app_new_setup_code(uuid, uuid, text, integer) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION app_new_person(uuid, uuid, text, text, text, text, integer)
  FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION app_audit_own_account(uuid, text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION app_lock_space(uuid, boolean) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION app_require_another_owner(uuid, uuid) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION app_end_space_access(uuid, uuid) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION space_memberships_integrity() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION space_keeps_an_owner() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION organization_keeps_an_admin() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION grants_respect_personal_spaces() FROM PUBLIC;

-- Evaluated inside policies, so both runtime roles need them.
REVOKE EXECUTE ON FUNCTION app_grant_level(text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION app_is_organization_admin() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION app_can_read_every_space(uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_is_organization_admin() TO robbie_app, robbie_worker;
GRANT EXECUTE ON FUNCTION app_can_read_every_space(uuid[]) TO robbie_app, robbie_worker;

REVOKE EXECUTE ON FUNCTION realtime_scope(uuid, uuid, uuid[], uuid, uuid) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION local_login_lookup(text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION open_local_session(uuid, text, text, integer, integer) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION resolve_local_session(text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION revoke_local_session(uuid) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION redeem_setup_code(text, text, text, integer, integer) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION change_local_password(text, text, uuid) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION admin_list_people() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION admin_create_person(text, text, text, text, integer) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION admin_rename_person(uuid, text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION admin_set_person_role(uuid, text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION admin_set_person_disabled(uuid, boolean) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION admin_issue_setup_code(uuid, text, integer) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION list_people() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION create_space(text, text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION rename_space(uuid, text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION list_space_members(uuid) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION add_space_member(uuid, uuid, text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION set_space_member_role(uuid, uuid, text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION remove_space_member(uuid, uuid) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION leave_space(uuid) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION realtime_scope(uuid, uuid, uuid[], uuid, uuid) TO robbie_app;
GRANT EXECUTE ON FUNCTION local_login_lookup(text) TO robbie_app;
GRANT EXECUTE ON FUNCTION open_local_session(uuid, text, text, integer, integer) TO robbie_app;
GRANT EXECUTE ON FUNCTION resolve_local_session(text) TO robbie_app;
GRANT EXECUTE ON FUNCTION revoke_local_session(uuid) TO robbie_app;
GRANT EXECUTE ON FUNCTION redeem_setup_code(text, text, text, integer, integer) TO robbie_app;
GRANT EXECUTE ON FUNCTION change_local_password(text, text, uuid) TO robbie_app;
GRANT EXECUTE ON FUNCTION admin_list_people() TO robbie_app;
GRANT EXECUTE ON FUNCTION admin_create_person(text, text, text, text, integer) TO robbie_app;
GRANT EXECUTE ON FUNCTION admin_rename_person(uuid, text) TO robbie_app;
GRANT EXECUTE ON FUNCTION admin_set_person_role(uuid, text) TO robbie_app;
GRANT EXECUTE ON FUNCTION admin_set_person_disabled(uuid, boolean) TO robbie_app;
GRANT EXECUTE ON FUNCTION admin_issue_setup_code(uuid, text, integer) TO robbie_app;
GRANT EXECUTE ON FUNCTION list_people() TO robbie_app;
GRANT EXECUTE ON FUNCTION create_space(text, text) TO robbie_app;
GRANT EXECUTE ON FUNCTION rename_space(uuid, text) TO robbie_app;
GRANT EXECUTE ON FUNCTION list_space_members(uuid) TO robbie_app;
GRANT EXECUTE ON FUNCTION add_space_member(uuid, uuid, text) TO robbie_app;
GRANT EXECUTE ON FUNCTION set_space_member_role(uuid, uuid, text) TO robbie_app;
GRANT EXECUTE ON FUNCTION remove_space_member(uuid, uuid) TO robbie_app;
GRANT EXECUTE ON FUNCTION leave_space(uuid) TO robbie_app;
