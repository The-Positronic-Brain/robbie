-- 0011 — service principals as first-class actors (spec §7.4, §7.5, §26, Epic B07).
--
-- The gap this closes: every policy written so far resolves permission through
-- app_current_user_id(). A service principal has no user id, so an agent could read and write
-- nothing at all — which makes §26's requirement, "handoff de una misión entre dos agentes",
-- impossible to satisfy.
--
-- The wrong fix is to let an agent borrow the permissions of the person who set it up. §7.5 is
-- explicit that service principals authenticate on their own and "nunca sesiones humanas
-- reutilizadas", and an agent inheriting a human's authority is exactly how a prompt injection
-- turns into a privileged write.
--
-- So an agent's access comes from GRANTS and nothing else (§7.4): narrow, revocable,
-- optionally expiring rows naming this principal, this space and this permission. An agent
-- with no grant can do nothing. Revoking the grant ends its access immediately, with no
-- change to any policy.

CREATE OR REPLACE FUNCTION has_space_permission_sp(
  p_service_principal_id uuid,
  p_space_id             uuid,
  p_permission           text
) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM grants g
    JOIN service_principals sp ON sp.id = g.subject_id
    JOIN spaces s ON s.id = p_space_id
    WHERE g.subject_type = 'service_principal'
      AND g.subject_id = p_service_principal_id
      AND g.space_id = p_space_id
      AND g.revoked_at IS NULL
      AND (g.expires_at IS NULL OR g.expires_at > now())
      AND sp.revoked_at IS NULL
      -- The principal and the space must belong to the same organization. Without this a
      -- grant row naming a foreign space would cross the tenancy boundary.
      AND sp.organization_id = s.organization_id
      AND app_permission_level(g.permission) >= app_permission_level(p_permission)
  );
$$;

REVOKE EXECUTE ON FUNCTION has_space_permission_sp(uuid, uuid, text) FROM PUBLIC;
-- robbie_worker needs this too: app_can_access_space now calls it, and a role that cannot
-- execute the function gets an ERROR rather than a clean denial. A distinguishable error is a
-- weak existence oracle (§8.4), and it also breaks the worker outright.
GRANT EXECUTE ON FUNCTION has_space_permission_sp(uuid, uuid, text) TO robbie_app, robbie_worker;

-- Extend the shared predicate rather than duplicating policies per actor type. Every existing
-- policy that calls app_can_access_space now covers agents too, and there is exactly one place
-- where "may this actor touch this space" is decided.
CREATE OR REPLACE FUNCTION app_can_access_space(p_space_id uuid, p_permission text)
RETURNS boolean
LANGUAGE sql STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT p_space_id = ANY (app_current_space_ids())
     AND (
       -- A human actor.
       (app_current_user_id() IS NOT NULL
        AND has_space_permission(app_current_user_id(), p_space_id, p_permission))
       -- Or an agent acting on its own authority, through an explicit grant.
       OR (app_current_service_principal_id() IS NOT NULL
           AND has_space_permission_sp(app_current_service_principal_id(), p_space_id,
                                       p_permission))
     );
$$;

-- ---------------------------------------------------------------------------
-- Agent authorship
-- ---------------------------------------------------------------------------
-- `created_by` is a foreign key to users, so an agent cannot be recorded in it. Widening that
-- column to "any principal" would have been easier and wrong: §0.5 requires the system never
-- to obscure "cuándo actuó un modelo, una política o una persona", and a single polymorphic
-- author column makes exactly that distinction unrecoverable.
--
-- Two nullable columns, mutually exclusive, so the question "did a person or an agent assert
-- this" is answerable by looking at the row — and stays answerable years later.

ALTER TABLE claims       ADD COLUMN created_by_sp uuid REFERENCES service_principals(id);
ALTER TABLE observations ADD COLUMN created_by_sp uuid REFERENCES service_principals(id);
ALTER TABLE missions     ADD COLUMN created_by_sp uuid REFERENCES service_principals(id);
ALTER TABLE outcomes     ADD COLUMN created_by_sp uuid REFERENCES service_principals(id);

ALTER TABLE claims ADD CONSTRAINT claims_one_author
  CHECK (created_by IS NULL OR created_by_sp IS NULL);
ALTER TABLE observations ADD CONSTRAINT observations_one_author
  CHECK (created_by IS NULL OR created_by_sp IS NULL);
ALTER TABLE missions ADD CONSTRAINT missions_one_author
  CHECK (created_by IS NULL OR created_by_sp IS NULL);
ALTER TABLE outcomes ADD CONSTRAINT outcomes_one_author
  CHECK (created_by IS NULL OR created_by_sp IS NULL);

CREATE INDEX idx_claims_created_by_sp ON claims (created_by_sp)
  WHERE created_by_sp IS NOT NULL;
