-- 0035 — an agent is somebody, and not the person it works for (ADR 0029).
--
-- Security-sensitive: a new credential, a new branch of the permission check, and a policy.
--
-- An agent used to hold a device credential, which acts for its owner, so what it wrote was stored
-- as the person's own word. It is now a service principal of kind 'agent' that names the person it
-- acts for, and it can never do more than that person can do at that moment.

DO $$
BEGIN
  IF NOT (SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname = current_user) THEN
    RAISE EXCEPTION 'The migration role "%" must be a superuser or have BYPASSRLS', current_user;
  END IF;
END
$$;

-- ---------------------------------------------------------------------------
-- 1. The agent
-- ---------------------------------------------------------------------------

ALTER TABLE service_principals
  ALTER COLUMN client_id DROP NOT NULL,
  ALTER COLUMN secret_hash DROP NOT NULL,
  ADD COLUMN acts_for uuid REFERENCES users(id),
  ADD COLUMN token_hash text UNIQUE,
  ADD COLUMN token_expires_at timestamptz,
  DROP CONSTRAINT service_principals_kind_check,
  ADD CONSTRAINT service_principals_kind_check
    CHECK (kind IN ('worker', 'connector', 'integration', 'agent')),
  -- An agent has no client id and no secret, so there is nothing to present at /v1/auth/token;
  -- the others have no token and nobody they act for. A live agent always has a token.
  ADD CONSTRAINT service_principals_credential CHECK (
    CASE WHEN kind = 'agent'
      THEN acts_for IS NOT NULL AND client_id IS NULL AND secret_hash IS NULL
           AND (token_hash IS NOT NULL OR revoked_at IS NOT NULL)
      ELSE acts_for IS NULL AND token_hash IS NULL AND token_expires_at IS NULL
           AND client_id IS NOT NULL AND secret_hash IS NOT NULL
    END);
CREATE INDEX service_principals_by_person ON service_principals (acts_for)
  WHERE acts_for IS NOT NULL;
COMMENT ON COLUMN service_principals.acts_for IS
  'For an agent, the person it acts for. It never has more access than they have now.';
-- 0032 lists the columns the API may read; these three are not added to it.

-- Whose agent it is decides what it can reach, so it is said once.
CREATE FUNCTION agents_keep_their_person() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF 'agent' IN (OLD.kind, NEW.kind)
     AND (NEW.kind, NEW.acts_for, NEW.organization_id)
         IS DISTINCT FROM (OLD.kind, OLD.acts_for, OLD.organization_id) THEN
    RAISE EXCEPTION 'service_principals: an agent cannot change hands or kind'
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER agents_keep_their_person
  BEFORE UPDATE ON service_principals
  FOR EACH ROW EXECUTE FUNCTION agents_keep_their_person();

-- 0005 let every member of the organization read these rows. An agent's name is its person's.
DROP POLICY service_principals_in_org ON service_principals;
CREATE POLICY service_principals_in_org ON service_principals FOR SELECT USING (
  organization_id = app_current_organization_id()
  AND (kind <> 'agent'
       OR acts_for = app_current_user_id()
       OR id = app_current_service_principal_id())
);

-- ---------------------------------------------------------------------------
-- 2. What it can reach: the lower of its own grant and what its person has now
-- ---------------------------------------------------------------------------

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
      -- Read each time, so a person who leaves, is disabled or loses a role takes their agents
      -- with them at the next statement.
      AND (sp.kind <> 'agent'
           OR app_user_space_level(sp.acts_for, s.id) >= app_permission_level(p_permission))
  );
$$;

CREATE FUNCTION grants_to_agents() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF NEW.subject_type = 'service_principal' AND NEW.revoked_at IS NULL
     AND EXISTS (SELECT 1 FROM service_principals sp
                  WHERE sp.id = NEW.subject_id AND sp.kind = 'agent'
                    AND (NEW.granted_by IS DISTINCT FROM sp.acts_for
                         OR NEW.space_id IS NULL
                         OR NEW.permission NOT IN ('read', 'write'))) THEN
    RAISE EXCEPTION 'grants: only its person gives an agent access, to read or write one space'
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER grants_to_agents
  BEFORE INSERT OR UPDATE ON grants
  FOR EACH ROW EXECUTE FUNCTION grants_to_agents();

-- Every worker function starts from a row here, so this closes all of them to an agent.
CREATE FUNCTION compute_workers_are_not_agents() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM service_principals sp
              WHERE sp.id = NEW.service_principal_id AND sp.kind = 'agent') THEN
    RAISE EXCEPTION 'An agent cannot be a compute worker.' USING ERRCODE = 'RB403';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER compute_workers_are_not_agents
  BEFORE INSERT OR UPDATE OF service_principal_id ON compute_workers
  FOR EACH ROW EXECUTE FUNCTION compute_workers_are_not_agents();

-- ---------------------------------------------------------------------------
-- 3. Who wrote it
-- ---------------------------------------------------------------------------

ALTER TABLE evidence
  ADD COLUMN created_by_sp uuid REFERENCES service_principals(id),
  ADD CONSTRAINT evidence_one_author CHECK (created_by IS NULL OR created_by_sp IS NULL),
  -- 'user' and 'device' mean the person said it (ADR 0024).
  ADD CONSTRAINT evidence_of_an_agent
    CHECK (created_by_sp IS NULL OR source_type NOT IN ('user', 'device'));

-- 'user_assertion' says a person vouched for the result. An agent's own word is not that.
ALTER TABLE outcomes
  DROP CONSTRAINT outcomes_verified_by_check,
  ADD CONSTRAINT outcomes_verified_by_check
    CHECK (verified_by IN ('user_assertion', 'automated_check', 'external_receipt', 'agent_report'));

-- The agent behind a row and whose it is, for somebody who reads a space it was ever let into.
-- NULL for a person, for the compute worker, and for an agent of spaces the caller cannot read.
CREATE FUNCTION agent_author(p_id uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT jsonb_build_object(
           'id', sp.id, 'name', sp.name,
           'acts_for', jsonb_build_object('id', u.id, 'display_name', u.display_name))
    FROM service_principals sp
    JOIN users u ON u.id = sp.acts_for
   WHERE sp.id = p_id AND sp.kind = 'agent'
     AND sp.organization_id = app_current_organization_id()
     AND EXISTS (SELECT 1 FROM grants g
                  WHERE g.subject_type = 'service_principal' AND g.subject_id = sp.id
                    AND app_can_access_space(g.space_id, 'read'));
$$;

-- ---------------------------------------------------------------------------
-- 4. Ending one
-- ---------------------------------------------------------------------------

-- Internal. The row stays, because what the agent wrote names it.
CREATE FUNCTION app_end_agent(p_agent_id uuid) RETURNS void
LANGUAGE sql
SET search_path = pg_catalog, public, pg_temp
AS $$
  UPDATE service_principals SET revoked_at = now(), token_hash = NULL
   WHERE id = p_agent_id AND kind = 'agent' AND revoked_at IS NULL;
  UPDATE grants SET revoked_at = now()
   WHERE subject_type = 'service_principal' AND subject_id = p_agent_id AND revoked_at IS NULL;
$$;

-- Coming back should not quietly bring back an agent. The permission check already refuses while
-- its person is out; this ends the grant, so that it is still refused when they return. On the
-- tables and not in the functions that remove people, because an operator does it with SQL.
--
-- A person can also be in a space by a grant and no membership, and may keep one after losing the
-- membership. The agent's grant ends all the same: giving it again is one request.
--
-- A cascade that is deleting the space or the organization fires it too, and deletes the grants
-- before or after; either way there is nothing left to end.
CREATE FUNCTION membership_ends_agent_grants() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF TG_TABLE_NAME = 'space_memberships' THEN
    UPDATE grants g SET revoked_at = now() FROM service_principals sp
     WHERE g.space_id = OLD.space_id AND g.revoked_at IS NULL
       AND g.subject_type = 'service_principal' AND sp.id = g.subject_id
       AND sp.acts_for = OLD.user_id;
  ELSE
    UPDATE grants g SET revoked_at = now() FROM service_principals sp
     WHERE sp.organization_id = OLD.organization_id AND sp.acts_for = OLD.user_id
       AND g.subject_type = 'service_principal' AND g.subject_id = sp.id
       AND g.revoked_at IS NULL;
  END IF;
  RETURN NULL;
END;
$$;
CREATE TRIGGER membership_ends_agent_grants
  AFTER DELETE ON space_memberships
  FOR EACH ROW EXECUTE FUNCTION membership_ends_agent_grants();
CREATE TRIGGER membership_ends_agent_grants
  AFTER DELETE ON organization_memberships
  FOR EACH ROW EXECUTE FUNCTION membership_ends_agent_grants();

-- As in 0032, and the person's agents too. Not left to the trigger: somebody who is in the space by
-- a grant can leave it, and then no membership is deleted.
CREATE OR REPLACE FUNCTION app_end_space_access(p_space_id uuid, p_user_id uuid) RETURNS void
LANGUAGE sql
SET search_path = pg_catalog, public, pg_temp
AS $$
  DELETE FROM space_memberships WHERE space_id = p_space_id AND user_id = p_user_id;
  -- A grant left behind would keep the door open that this closes.
  UPDATE grants SET revoked_at = now()
   WHERE space_id = p_space_id AND revoked_at IS NULL
     AND ((subject_type = 'user' AND subject_id = p_user_id)
       OR (subject_type = 'service_principal' AND subject_id IN (
             SELECT sp.id FROM service_principals sp WHERE sp.acts_for = p_user_id)));
$$;

-- redeem_setup_code (0032) ends everything that was signed in as the person. An agent token made
-- by whoever held the account must not outlive that. Marking the code used is the one moment that
-- happens, so it hangs from there.
CREATE FUNCTION setup_code_ends_agents() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  PERFORM app_end_agent(sp.id) FROM service_principals sp
    WHERE sp.acts_for = NEW.user_id AND sp.revoked_at IS NULL;
  RETURN NULL;
END;
$$;
CREATE TRIGGER setup_code_ends_agents
  AFTER UPDATE OF consumed_at ON local_setup_codes
  FOR EACH ROW WHEN (OLD.consumed_at IS NULL AND NEW.consumed_at IS NOT NULL)
  EXECUTE FUNCTION setup_code_ends_agents();

-- ---------------------------------------------------------------------------
-- 5. What the API calls
-- ---------------------------------------------------------------------------

-- Token to agent, on every request. It answers one exact hash and nothing else.
CREATE FUNCTION resolve_agent_token(p_token_hash text)
RETURNS TABLE (agent_id uuid, organization_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT sp.id, sp.organization_id
    FROM service_principals sp
    JOIN users u ON u.id = sp.acts_for AND u.deleted_at IS NULL AND u.disabled_at IS NULL
    JOIN organizations o ON o.id = sp.organization_id AND o.deleted_at IS NULL
    JOIN organization_memberships om
      ON om.organization_id = sp.organization_id AND om.user_id = sp.acts_for
   WHERE sp.token_hash = p_token_hash
     AND sp.kind = 'agent'
     AND sp.revoked_at IS NULL
     AND (sp.token_expires_at IS NULL OR sp.token_expires_at > now());
$$;

-- Internal: the caller's own live agent, locked. Anybody else's is as if it did not exist.
CREATE FUNCTION app_lock_agent(p_agent_id uuid) RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  PERFORM app_require_member();
  PERFORM 1 FROM service_principals sp
   WHERE sp.id = p_agent_id AND sp.kind = 'agent' AND sp.revoked_at IS NULL
     AND sp.acts_for = app_current_user_id()
     AND sp.organization_id = app_current_organization_id()
     FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'No such agent.' USING ERRCODE = 'RB404';
  END IF;
END;
$$;

-- Internal: exactly these spaces, each with the permission at the same position.
CREATE FUNCTION app_set_agent_spaces(p_agent_id uuid, p_space_ids uuid[], p_permissions text[])
RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_wanted record;
  v_level  integer;
BEGIN
  -- Held against whoever is taking the person out at this moment. Without it, that transaction
  -- would not see the new grant and this one would not see that they left. The space first, as
  -- everything that removes a member does.
  PERFORM 1 FROM organization_memberships om
   WHERE om.organization_id = app_current_organization_id() AND om.user_id = app_current_user_id()
     FOR KEY SHARE;
  PERFORM app_require_member();
  PERFORM 1 FROM spaces s WHERE s.id = ANY (p_space_ids) ORDER BY s.id FOR SHARE;
  PERFORM 1 FROM space_memberships sm
   WHERE sm.space_id = ANY (p_space_ids) AND sm.user_id = app_current_user_id()
   ORDER BY sm.space_id FOR KEY SHARE;

  FOR v_wanted IN
    SELECT w.space_id, w.permission FROM unnest(p_space_ids, p_permissions) AS w(space_id, permission)
  LOOP
    SELECT app_user_space_level(app_current_user_id(), s.id) INTO v_level FROM spaces s
     WHERE s.id = v_wanted.space_id AND s.organization_id = app_current_organization_id();
    IF COALESCE(v_level, 0) = 0 THEN
      RAISE EXCEPTION 'No such space.' USING ERRCODE = 'RB404';
    END IF;
    IF v_level < app_permission_level(v_wanted.permission) THEN
      RAISE EXCEPTION 'You cannot give an agent more than you have in a space.'
        USING ERRCODE = 'RB403';
    END IF;
  END LOOP;

  UPDATE grants SET revoked_at = now()
   WHERE subject_type = 'service_principal' AND subject_id = p_agent_id AND revoked_at IS NULL;
  INSERT INTO grants (organization_id, space_id, subject_type, subject_id, permission,
                      granted_by, reason)
  SELECT app_current_organization_id(), w.space_id, 'service_principal', p_agent_id, w.permission,
         app_current_user_id(), 'Agent (ADR 0029)'
    FROM unnest(p_space_ids, p_permissions) AS w(space_id, permission);
END;
$$;

-- `permission` is what the agent can do now, which may be less than it was given. A space its
-- person can no longer open is not listed.
CREATE FUNCTION list_agents()
RETURNS TABLE (id uuid, name text, created_at timestamptz, expires_at timestamptz, spaces jsonb)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  PERFORM app_require_member();
  RETURN QUERY
    SELECT sp.id, sp.name, sp.created_at, sp.token_expires_at,
           COALESCE((
             SELECT jsonb_agg(jsonb_build_object(
                      'space_id', g.space_id,
                      'permission', CASE WHEN LEAST(l.level, app_grant_level(g.permission)) >= 2
                                         THEN 'write' ELSE 'read' END)
                    ORDER BY g.space_id)
               FROM grants g
              CROSS JOIN LATERAL (
                SELECT app_user_space_level(sp.acts_for, g.space_id) AS level) l
              WHERE g.subject_type = 'service_principal' AND g.subject_id = sp.id
                AND g.revoked_at IS NULL AND l.level > 0), '[]'::jsonb)
      FROM service_principals sp
     WHERE sp.kind = 'agent' AND sp.revoked_at IS NULL
       AND sp.acts_for = app_current_user_id()
       AND sp.organization_id = app_current_organization_id()
     ORDER BY sp.created_at, sp.id;
END;
$$;

CREATE FUNCTION create_agent(
  p_name text, p_token_hash text, p_expires_at timestamptz,
  p_space_ids uuid[], p_permissions text[]
) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_id uuid;
BEGIN
  PERFORM app_require_member();
  INSERT INTO service_principals (organization_id, name, kind, acts_for, token_hash,
                                  token_expires_at)
  VALUES (app_current_organization_id(), p_name, 'agent', app_current_user_id(), p_token_hash,
          p_expires_at)
  RETURNING id INTO v_id;
  PERFORM app_set_agent_spaces(v_id, p_space_ids, p_permissions);
  -- No space in it: only the person reads this entry, and it names none (`app_audit`).
  PERFORM app_audit(app_current_organization_id(), NULL, app_current_user_id(),
                    'agent.create', 'agent', v_id, '{}'::jsonb);
  RETURN v_id;
END;
$$;

-- NULL leaves the name, or the spaces, as they are.
CREATE FUNCTION update_agent(
  p_agent_id uuid, p_name text, p_space_ids uuid[], p_permissions text[]
) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  PERFORM app_lock_agent(p_agent_id);
  UPDATE service_principals SET name = p_name WHERE id = p_agent_id AND p_name IS NOT NULL;
  IF p_space_ids IS NOT NULL THEN
    PERFORM app_set_agent_spaces(p_agent_id, p_space_ids, p_permissions);
  END IF;
  PERFORM app_audit(app_current_organization_id(), NULL, app_current_user_id(),
                    'agent.update', 'agent', p_agent_id,
                    jsonb_build_object('spaces_changed', p_space_ids IS NOT NULL));
END;
$$;

CREATE FUNCTION replace_agent_token(p_agent_id uuid, p_token_hash text, p_expires_at timestamptz)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  PERFORM app_lock_agent(p_agent_id);
  UPDATE service_principals SET token_hash = p_token_hash, token_expires_at = p_expires_at
   WHERE id = p_agent_id;
  PERFORM app_audit(app_current_organization_id(), NULL, app_current_user_id(),
                    'agent.token', 'agent', p_agent_id, '{}'::jsonb);
END;
$$;

CREATE FUNCTION revoke_agent(p_agent_id uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  PERFORM app_lock_agent(p_agent_id);
  PERFORM app_end_agent(p_agent_id);
  PERFORM app_audit(app_current_organization_id(), NULL, app_current_user_id(),
                    'agent.revoke', 'agent', p_agent_id, '{}'::jsonb);
END;
$$;

REVOKE EXECUTE ON FUNCTION agents_keep_their_person() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION grants_to_agents() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION compute_workers_are_not_agents() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION setup_code_ends_agents() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION membership_ends_agent_grants() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION app_end_agent(uuid) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION app_lock_agent(uuid) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION app_set_agent_spaces(uuid, uuid[], text[]) FROM PUBLIC;

REVOKE EXECUTE ON FUNCTION agent_author(uuid) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION resolve_agent_token(text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION list_agents() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION create_agent(text, text, timestamptz, uuid[], text[]) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION update_agent(uuid, text, uuid[], text[]) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION replace_agent_token(uuid, text, timestamptz) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION revoke_agent(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION agent_author(uuid) TO robbie_app;
GRANT EXECUTE ON FUNCTION resolve_agent_token(text) TO robbie_app;
GRANT EXECUTE ON FUNCTION list_agents() TO robbie_app;
GRANT EXECUTE ON FUNCTION create_agent(text, text, timestamptz, uuid[], text[]) TO robbie_app;
GRANT EXECUTE ON FUNCTION update_agent(uuid, text, uuid[], text[]) TO robbie_app;
GRANT EXECUTE ON FUNCTION replace_agent_token(uuid, text, timestamptz) TO robbie_app;
GRANT EXECUTE ON FUNCTION revoke_agent(uuid) TO robbie_app;
