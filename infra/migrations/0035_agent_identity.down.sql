-- Back to 0034. Security-sensitive: the schema before has no agents, so none may be left able to act.
--
-- It refuses to run, changing nothing, while a live agent exists: its token would stop working with
-- nobody told. Revoke each one first, in the application, by its person. To list them:
--
--   SELECT id, name, organization_id, acts_for FROM service_principals
--    WHERE kind = 'agent' AND revoked_at IS NULL;
--
-- Nor while a note or an outcome written by an agent exists. The schema before can only call that
-- outcome checked by a person, or by a machine, and has nowhere to say who wrote the note. There is no
-- step that settles these: stay on 0035, or restore a backup made before it. To list them:
--
--   SELECT 'evidence' AS kind, id, space_id FROM evidence WHERE created_by_sp IS NOT NULL
--   UNION ALL
--   SELECT 'outcome', id, space_id FROM outcomes WHERE verified_by = 'agent_report';
--
-- A revoked agent stays, because claims and decisions name it as their author. It becomes
-- a revoked 'integration' with a client id nobody can sign in with. Whose agent it was is still in
-- `granted_by` of its grants. Migrating up again does not turn it back into an agent.

DO $$
DECLARE
  v_count bigint;
BEGIN
  -- Bound by policies, the check below would count nothing.
  IF NOT (SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname = current_user) THEN
    RAISE EXCEPTION 'The migration role "%" must be a superuser or have BYPASSRLS', current_user;
  END IF;
  -- Nobody creates one between the count and the drop.
  LOCK TABLE service_principals, evidence, outcomes IN ACCESS EXCLUSIVE MODE;
  SELECT count(*) INTO v_count FROM service_principals WHERE kind = 'agent' AND revoked_at IS NULL;
  IF v_count > 0 THEN
    RAISE EXCEPTION '% live agent(s) exist, and the schema before 0035 has none; nothing was changed', v_count
      USING HINT = 'Revoke each one first. The query that lists them is at the top of 0035_agent_identity.down.sql.';
  END IF;
  SELECT (SELECT count(*) FROM evidence WHERE created_by_sp IS NOT NULL)
       + (SELECT count(*) FROM outcomes WHERE verified_by = 'agent_report') INTO v_count;
  IF v_count > 0 THEN
    RAISE EXCEPTION '% note(s) and outcome(s) were written by an agent, and the schema before 0035 cannot say so; nothing was changed', v_count
      USING HINT = 'Stay on 0035, or restore a backup made before it. The query that lists them is at the top of 0035_agent_identity.down.sql.';
  END IF;
END
$$;

DROP FUNCTION revoke_agent(uuid);
DROP FUNCTION replace_agent_token(uuid, text, timestamptz);
DROP FUNCTION update_agent(uuid, text, uuid[], text[]);
DROP FUNCTION create_agent(text, text, timestamptz, uuid[], text[]);
DROP FUNCTION list_agents();
DROP FUNCTION app_set_agent_spaces(uuid, uuid[], text[]);
DROP FUNCTION app_lock_agent(uuid);
DROP FUNCTION resolve_agent_token(text);
DROP TRIGGER setup_code_ends_agents ON local_setup_codes;
DROP FUNCTION setup_code_ends_agents();
DROP FUNCTION app_end_agent(uuid);
DROP TRIGGER membership_ends_agent_grants ON space_memberships;
DROP TRIGGER membership_ends_agent_grants ON organization_memberships;
DROP FUNCTION membership_ends_agent_grants();
DROP FUNCTION agent_author(uuid);
DROP TRIGGER compute_workers_are_not_agents ON compute_workers;
DROP FUNCTION compute_workers_are_not_agents();
DROP TRIGGER grants_to_agents ON grants;
DROP FUNCTION grants_to_agents();
DROP TRIGGER agents_keep_their_person ON service_principals;
DROP FUNCTION agents_keep_their_person();

-- The two functions of 0032, as they were.
CREATE OR REPLACE FUNCTION app_end_space_access(p_space_id uuid, p_user_id uuid) RETURNS void
LANGUAGE sql
SET search_path = pg_catalog, public, pg_temp
AS $$
  DELETE FROM space_memberships WHERE space_id = p_space_id AND user_id = p_user_id;
  -- A grant left behind would keep the door open that this closes.
  UPDATE grants SET revoked_at = now()
   WHERE space_id = p_space_id AND subject_type = 'user' AND subject_id = p_user_id
     AND revoked_at IS NULL;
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

DROP POLICY service_principals_in_org ON service_principals;
CREATE POLICY service_principals_in_org ON service_principals FOR SELECT USING (
  organization_id = app_current_organization_id()
);

ALTER TABLE outcomes
  DROP CONSTRAINT outcomes_verified_by_check,
  ADD CONSTRAINT outcomes_verified_by_check
    CHECK (verified_by IN ('user_assertion', 'automated_check', 'external_receipt'));

ALTER TABLE evidence
  DROP CONSTRAINT evidence_of_an_agent,
  DROP CONSTRAINT evidence_one_author,
  DROP COLUMN created_by_sp;

DROP INDEX service_principals_by_person;
ALTER TABLE service_principals
  DROP CONSTRAINT service_principals_credential,
  DROP CONSTRAINT service_principals_kind_check;
UPDATE service_principals
   SET kind = 'integration', client_id = 'revoked-agent-' || id, secret_hash = 'none'
 WHERE kind = 'agent';
ALTER TABLE service_principals
  DROP COLUMN acts_for,
  DROP COLUMN token_hash,
  DROP COLUMN token_expires_at,
  ALTER COLUMN client_id SET NOT NULL,
  ALTER COLUMN secret_hash SET NOT NULL,
  ADD CONSTRAINT service_principals_kind_check
    CHECK (kind IN ('worker', 'connector', 'integration'));
